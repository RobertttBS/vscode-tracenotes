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

export function getHighlightSpans(text: string, targets: string[]): HighlightSpan[] {
    if (!targets.length || !text) { return []; }

    const lower = text.toLowerCase();
    const spans: HighlightSpan[] = [];

    for (const target of targets) {
        if (!target) { continue; }
        const t = target.toLowerCase();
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
