import React from 'react';
import type { TracePoint } from '../../types';

/** Depth-first pre-order flatten; recursion is safe since MAX_DEPTH caps the tree. */
export function flattenTraces(
    traces: TracePoint[],
    parentId: string | null = null,
): { trace: TracePoint; parentId: string | null }[] {
    return traces.flatMap(trace => [
        { trace, parentId },
        ...flattenTraces(trace.children ?? [], trace.id),
    ]);
}

export interface HighlightSpan {
    start: number;
    end: number;
}

export interface NodeTextOffsetRange {
    startNode: number;
    startOffset: number;
    endNode: number;
    endOffset: number;
}

/**
 * Map sorted, non-overlapping character-offset spans in a concatenated string
 * back to (nodeIndex, offset) pairs across the source text segments.
 */
export function mapSpansToNodeOffsets(
    segmentLengths: readonly number[],
    spans: readonly HighlightSpan[],
): NodeTextOffsetRange[] {
    if (!segmentLengths.length || !spans.length) { return []; }

    const result: NodeTextOffsetRange[] = [];
    let nodeIdx = 0;
    let cumStart = 0;
    let cumEnd = segmentLengths[0];

    for (const span of spans) {
        if (span.start >= span.end) { continue; }

        while (nodeIdx < segmentLengths.length && span.start >= cumEnd) {
            cumStart = cumEnd;
            nodeIdx++;
            if (nodeIdx < segmentLengths.length) {
                cumEnd += segmentLengths[nodeIdx];
            }
        }
        if (nodeIdx >= segmentLengths.length) { break; }

        const startNode = nodeIdx;
        const startOffset = Math.max(0, span.start - cumStart);

        while (nodeIdx < segmentLengths.length && span.end > cumEnd) {
            cumStart = cumEnd;
            nodeIdx++;
            if (nodeIdx < segmentLengths.length) {
                cumEnd += segmentLengths[nodeIdx];
            }
        }
        if (nodeIdx >= segmentLengths.length) { break; }

        result.push({
            startNode,
            startOffset,
            endNode: nodeIdx,
            endOffset: span.end - cumStart,
        });
    }

    return result;
}

export function getHighlightSpans(text: string, targets: string[]): HighlightSpan[] {
    if (!targets.length || !text) { return []; }

    // 'İ' (U+0130) is the only character that toLowerCase() lengthens; swap in a same-length placeholder so offsets stay valid.
    const fold = (s: string) => s.replace(/\u0130/g, '\uE000').toLowerCase();
    const lower = fold(text);
    const spans: HighlightSpan[] = [];

    for (const target of targets) {
        if (!target) { continue; }
        const t = fold(target);
        let idx = 0;
        while ((idx = lower.indexOf(t, idx)) !== -1) {
            spans.push({ start: idx, end: idx + t.length });
            idx++;
        }
    }

    if (!spans.length) { return []; }

    // Sort by start position, prefer longer span on ties
    spans.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));

    // Merge overlapping spans
    const merged: HighlightSpan[] = [];
    for (const s of spans) {
        if (!merged.length || s.start >= merged[merged.length - 1].end) {
            merged.push({ ...s });
        } else {
            merged[merged.length - 1].end = Math.max(merged[merged.length - 1].end, s.end);
        }
    }

    return merged;
}

export function highlightMatches(text: string, targets: string[]): React.ReactNode {
    const merged = getHighlightSpans(text, targets);
    if (!merged.length) { return text; }

    const parts: React.ReactNode[] = [];
    let last = 0;
    for (const { start, end } of merged) {
        if (start > last) { parts.push(text.slice(last, start)); }
        parts.push(
            React.createElement('mark', { key: start, className: 'float-search-highlight' }, text.slice(start, end)),
        );
        last = end;
    }
    if (last < text.length) { parts.push(text.slice(last)); }
    return parts;
}
