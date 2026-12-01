import * as vscode from 'vscode';
import { TracePoint, HighlightColor } from './types';

function isOverlapping(t1: TracePoint, t2: TracePoint): boolean {
    if (t1.rangeOffset && t2.rangeOffset)
        return t1.rangeOffset[0] < t2.rangeOffset[1] && t2.rangeOffset[0] < t1.rangeOffset[1];
    if (t1.lineRange && t2.lineRange)
        return t1.lineRange[0] <= t2.lineRange[1] && t2.lineRange[0] <= t1.lineRange[1];
    return false;
}

/** Gutter-icon / line-tint styling per highlight color (plus the uncolored default). */
const HIGHLIGHT_STYLES: Record<'default' | HighlightColor, { icon: string; background: string }> = {
    default: { icon: '#AAAAAA', background: 'rgba(200, 200, 200, 0.05)' },
    red:     { icon: '#F14C4C', background: 'rgba(241, 76, 76, 0.05)' },
    blue:    { icon: '#3794FF', background: 'rgba(55, 148, 255, 0.05)' },
    green:   { icon: '#3AD900', background: 'rgba(58, 217, 0, 0.05)' },
    orange:  { icon: '#FF8800', background: 'rgba(255, 136, 0, 0.05)' },
    purple:  { icon: '#9D00FF', background: 'rgba(157, 0, 255, 0.05)' },
    indigo:  { icon: '#818CF8', background: 'rgba(129, 140, 248, 0.05)' },
    brown:   { icon: '#C8864A', background: 'rgba(200, 134, 74, 0.05)' },
    yellow:  { icon: '#FFCC00', background: 'rgba(255, 204, 0, 0.05)' },
};

let highlightDecorationTypes: Map<'default' | HighlightColor, vscode.TextEditorDecorationType> | undefined;
let fadedDecorationType: vscode.TextEditorDecorationType | undefined;
let flashDecorationType: vscode.TextEditorDecorationType | undefined;
let flashTimer: ReturnType<typeof setTimeout> | undefined;

/** Dispose all decoration types and clear any pending flash timer. */
export function disposeDecorations(): void {
    if (flashTimer) {
        clearTimeout(flashTimer);
        flashTimer = undefined;
    }
    if (highlightDecorationTypes) {
        for (const type of highlightDecorationTypes.values()) {
            type.dispose();
        }
        highlightDecorationTypes.clear();
        highlightDecorationTypes = undefined;
    }
    if (fadedDecorationType) {
        fadedDecorationType.dispose();
        fadedDecorationType = undefined;
    }
    if (flashDecorationType) {
        flashDecorationType.dispose();
        flashDecorationType = undefined;
    }
}

/** Generate a data URI for the gutter icon with the specified color */
function getGutterIconUri(color: string): vscode.Uri {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path d="M4 2h8a1 1 0 0 1 1 1v11.5a0.5 0.5 0 0 1-0.8 0.4L8 12l-4.2 2.9A0.5 0.5 0 0 1 3 14.5V3a1 1 0 0 1 1-1z" fill="${color}"/></svg>`;
    return vscode.Uri.parse(`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`);
}

/** Create the shared decoration types (call once at activation) */
export function initDecorations(context: vscode.ExtensionContext): void {
    disposeDecorations();
    highlightDecorationTypes = new Map();
    const createHighlightType = (key: 'default' | HighlightColor) => {
        const style = HIGHLIGHT_STYLES[key];
        const type = vscode.window.createTextEditorDecorationType({
            gutterIconPath: getGutterIconUri(style.icon),
            gutterIconSize: 'contain',
            isWholeLine: true,
            backgroundColor: style.background,
        });
        highlightDecorationTypes!.set(key, type);
        context.subscriptions.push(type);
    };

    // Creation order matters: VS Code derives gutter z-order from the order of
    // createTextEditorDecorationType calls. Keep the long-standing sequence
    // default → faded → flash → colors.
    createHighlightType('default');

    fadedDecorationType = vscode.window.createTextEditorDecorationType({
        gutterIconPath: getGutterIconUri('#52525266'), // dark grey
        gutterIconSize: 'contain',
        isWholeLine: true,
        backgroundColor: 'rgba(100, 100, 100, 0.02)', // very subtle grey tint
    });

    flashDecorationType = vscode.window.createTextEditorDecorationType({
        backgroundColor: 'rgba(255, 200, 50, 0.25)',
        isWholeLine: true,
    });

    context.subscriptions.push(fadedDecorationType);
    context.subscriptions.push(flashDecorationType);

    for (const key of Object.keys(HIGHLIGHT_STYLES) as ('default' | HighlightColor)[]) {
        if (key !== 'default') { createHighlightType(key); }
    }

    context.subscriptions.push({ dispose: disposeDecorations });
}

/**
 * Jump to a file/line range, select it, and briefly flash highlight.
 */
export async function handleJump(message: { filePath: string; range: [number, number] }): Promise<void> {
    try {
        const doc = await vscode.workspace.openTextDocument(message.filePath);
        const editor = await vscode.window.showTextDocument(doc, {
            viewColumn: vscode.ViewColumn.One,
            preview: false,
        });

        // An orphaned card's stored range can lie past EOF; clamp instead of throwing.
        const lastLine = Math.max(0, doc.lineCount - 1);
        const startLine = Math.min(Math.max(0, message.range[0]), lastLine);
        const endLine = Math.min(Math.max(startLine, message.range[1]), lastLine);
        const lineContent = doc.lineAt(endLine);
        const range = new vscode.Range(startLine, 0, endLine, lineContent.text.length);

        // Scroll to center
        editor.revealRange(range, vscode.TextEditorRevealType.InCenter);

        // Set selection
        editor.selection = new vscode.Selection(range.start, range.end);

        // Flash effect (500ms) — reuse singleton decoration type
        if (flashTimer) { clearTimeout(flashTimer); flashTimer = undefined; }
        if (flashDecorationType) {
            const flashType = flashDecorationType;
            editor.setDecorations(flashType, [range]);
            flashTimer = setTimeout(() => {
                if (flashDecorationType === flashType) {
                    editor.setDecorations(flashType, []);
                }
                flashTimer = undefined;
            }, 500);
        }
    } catch {
        vscode.window.showErrorMessage(
            `TraceNotes: Could not open file "${message.filePath}". It may have been moved or deleted.`
        );
    }
}

/**
 * Re-render gutter icons & line highlights for the given editor.
 * Active-level traces get full styling (colored if set); all other traces get faded styling.
 */
export function updateDecorations(
    editor: vscode.TextEditor,
    activeTraces: TracePoint[],
    allTraces: TracePoint[],
): void {
    if (!highlightDecorationTypes || !fadedDecorationType) { return; }

    const currentFilePath = editor.document.uri.fsPath;

    // Filter active traces to those in this file and build a fast-lookup set
    const relevantActive = activeTraces.filter(t => t.filePath === currentFilePath);
    const activeIds = new Set(relevantActive.map(t => t.id));

    // Pre-compute vscode.Range for every relevant trace once
    // (positionAt is relatively expensive; share the result across all uses below)
    type TraceWithRange = { trace: TracePoint; range: vscode.Range };

    const toRange = (trace: TracePoint): vscode.Range | null => {
        if (trace.rangeOffset) {
            return new vscode.Range(
                editor.document.positionAt(trace.rangeOffset[0]),
                editor.document.positionAt(trace.rangeOffset[1]),
            );
        }
        if (trace.lineRange) {
            return new vscode.Range(
                new vscode.Position(trace.lineRange[0], 0),
                new vscode.Position(trace.lineRange[1], 0),
            );
        }
        return null;
    };

    const activeWithRanges: TraceWithRange[] = [];
    for (const trace of relevantActive) {
        const range = toRange(trace);
        if (range) { activeWithRanges.push({ trace, range }); }
    }

    // allTraces is already scoped to this file (from getTracesForFile); no extra filePath check needed
    const fadedWithRanges: TraceWithRange[] = [];
    for (const trace of allTraces) {
        if (!activeIds.has(trace.id)) {
            const range = toRange(trace);
            if (range) { fadedWithRanges.push({ trace, range }); }
        }
    }

    // Pre-index active line intervals (sorted, merged) — avoids O(lines) Set expansion
    // and O(lines) per-line checks when carving active lines out of faded ranges.
    const rawIntervals: [number, number][] = activeWithRanges.map(({ range }) => [range.start.line, range.end.line]);
    rawIntervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const activeIntervals: [number, number][] = [];
    for (const [s, e] of rawIntervals) {
        const prev = activeIntervals[activeIntervals.length - 1];
        if (prev && s <= prev[1] + 1) {
            if (e > prev[1]) { prev[1] = e; }
        } else {
            activeIntervals.push([s, e]);
        }
    }

    // Pre-compute overlaps once: active trace id → faded traces that overlap it
    // Avoids the O(N²) per-trace scan that the old inline allTraces.filter() caused
    const overlapsMap = new Map<string, TraceWithRange[]>();
    if (fadedWithRanges.length > 0) {
        for (const { trace: activeTrace } of activeWithRanges) {
            const overlaps: TraceWithRange[] = [];
            for (const fadedItem of fadedWithRanges) {
                if (isOverlapping(activeTrace, fadedItem.trace)) {
                    overlaps.push(fadedItem);
                }
            }
            if (overlaps.length > 0) {
                overlapsMap.set(activeTrace.id, overlaps);
            }
        }
    }

    // Group active traces by highlight color — single pass instead of 9 separate filter calls
    const byColor = new Map<TracePoint['highlight'] | 'default', TraceWithRange[]>();
    for (const item of activeWithRanges) {
        const key = item.trace.highlight ?? 'default';
        let arr = byColor.get(key);
        if (!arr) { arr = []; byColor.set(key, arr); }
        arr.push(item);
    }

    // Build decoration options for a pre-grouped color bucket.
    // Traces with overlapping faded traces are split at overlap boundary lines so the
    // hover on a given span only lists the faded traces that actually cover it.
    const makeOptions = (items: TraceWithRange[]): vscode.DecorationOptions[] =>
        items.flatMap(({ trace, range }) => {
            const ownNote = `**[Note]:** ${trace.note || '\u00A0\u00A0*(empty)*\u00A0\u00A0'}${trace.orphaned ? ' **(Orphaned)**' : ''}`;
            const overlaps = overlapsMap.get(trace.id);
            if (!overlaps?.length) {
                return [{ range, hoverMessage: new vscode.MarkdownString(ownNote) }];
            }

            const boundaries = new Set<number>([range.start.line, range.end.line + 1]);
            for (const o of overlaps) {
                const s = Math.max(range.start.line, o.range.start.line);
                const e = Math.min(range.end.line, o.range.end.line);
                if (s <= e) {
                    boundaries.add(s);
                    boundaries.add(e + 1);
                }
            }
            const pts = Array.from(boundaries).sort((a, b) => a - b);

            type Segment = { start: number; end: number; covering: TraceWithRange[] };
            const segments: Segment[] = [];
            for (let k = 0; k < pts.length - 1; k++) {
                const segStart = pts[k];
                const segEnd = pts[k + 1] - 1;
                const covering = overlaps.filter(
                    o => segStart >= o.range.start.line && segStart <= o.range.end.line,
                );
                const prev = segments[segments.length - 1];
                if (
                    prev &&
                    prev.covering.length === covering.length &&
                    prev.covering.every((o, i) => o.trace.id === covering[i].trace.id)
                ) {
                    prev.end = segEnd;
                } else {
                    segments.push({ start: segStart, end: segEnd, covering });
                }
            }

            return segments.map(seg => {
                const hoverMessage = new vscode.MarkdownString(ownNote);
                for (const { trace: other } of seg.covering) {
                    const noteText = other.note || '\u00A0\u00A0*(empty)*\u00A0\u00A0';
                    const args = encodeURIComponent(JSON.stringify([other.id]));
                    hoverMessage.appendMarkdown(`\n\n---\n**[Note]:** ${noteText}${other.orphaned ? ' **(Orphaned)**' : ''}  [\u00A0↗ Jump to card](command:tracenotes.jumpToFadedTrace?${args})`);
                }
                if (seg.covering.length) {
                    hoverMessage.isTrusted = { enabledCommands: ['tracenotes.jumpToFadedTrace'] };
                }
                return {
                    range: new vscode.Range(
                        seg.start === range.start.line ? range.start : new vscode.Position(seg.start, 0),
                        seg.end === range.end.line ? range.end : new vscode.Position(seg.end, 0),
                    ),
                    hoverMessage,
                };
            });
        });

    /**
     * Split a range into sub-ranges that skip any interval in `activeIntervals`.
     * Returns zero or more non-overlapping ranges covering the same lines minus
     * the active ones.
     */
    function carveOutActiveLines(
        fullRange: vscode.Range,
        hoverMessage: vscode.MarkdownString,
    ): vscode.DecorationOptions[] {
        const start = fullRange.start.line;
        const end = fullRange.end.line;
        if (activeIntervals.length === 0) {
            return [{
                range: new vscode.Range(new vscode.Position(start, 0), new vscode.Position(end, 0)),
                hoverMessage,
            }];
        }
        let lo = 0, hi = activeIntervals.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (activeIntervals[mid][1] < start) { lo = mid + 1; }
            else { hi = mid; }
        }
        const results: vscode.DecorationOptions[] = [];
        let cur = start;
        for (let i = lo; i < activeIntervals.length && cur <= end; i++) {
            const [as, ae] = activeIntervals[i];
            if (as > end) { break; }
            if (as > cur) {
                results.push({
                    range: new vscode.Range(new vscode.Position(cur, 0), new vscode.Position(as - 1, 0)),
                    hoverMessage,
                });
            }
            cur = Math.max(cur, ae + 1);
        }
        if (cur <= end) {
            results.push({
                range: new vscode.Range(new vscode.Position(cur, 0), new vscode.Position(end, 0)),
                hoverMessage,
            });
        }
        return results;
    }

    // --- Faded decorations (all other traces, with active lines carved out) ---
    const fadedDecorations: vscode.DecorationOptions[] = fadedWithRanges.flatMap(({ trace, range }) => {
        const noteText = trace.note || '\u00A0\u00A0*(empty)*\u00A0\u00A0';
        const orphanSuffix = trace.orphaned ? ' **(Orphaned)**' : '';
        const args = encodeURIComponent(JSON.stringify([trace.id]));
        const hoverMessage = new vscode.MarkdownString(
            `**[Note]:** ${noteText}${orphanSuffix}  [\u00A0↗ Jump to card](command:tracenotes.jumpToFadedTrace?${args})`,
        );
        hoverMessage.isTrusted = { enabledCommands: ['tracenotes.jumpToFadedTrace'] };
        return carveOutActiveLines(range, hoverMessage);
    });

    // Apply decorations.
    // Note: setDecorations call order does NOT control gutter icon priority.
    // VS Code determines z-order from the order in which createTextEditorDecorationType()
    // was called at activation time — that order is not configurable after the fact.
    // Gutter conflicts are avoided spatially above: active lines are carved out of faded
    // ranges so no two decoration types ever compete for the same gutter slot.
    for (const [key, type] of highlightDecorationTypes) {
        editor.setDecorations(type, makeOptions(byColor.get(key) ?? []));
    }
    editor.setDecorations(fadedDecorationType, fadedDecorations);
}
