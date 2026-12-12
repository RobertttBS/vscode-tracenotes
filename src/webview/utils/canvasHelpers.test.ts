import { describe, it, expect } from 'vitest';
import React from 'react';
import { flattenTraces, getHighlightSpans, highlightMatches, mapSpansToNodeOffsets } from './canvasHelpers';
import { MAX_DEPTH, type TracePoint } from '../../types';

const makeTrace = (id: string, children?: TracePoint[]): TracePoint => ({
    id,
    filePath: `/src/${id}.ts`,
    rangeOffset: [0, 10],
    lineRange: [0, 1],
    content: `const ${id} = 1;`,
    lang: 'typescript',
    note: `note ${id}`,
    timestamp: 1,
    children,
});

describe('flattenTraces', () => {
    it('flattens empty array and leaf nodes with parentId = null', () => {
        expect(flattenTraces([])).toEqual([]);
        const a = makeTrace('a');
        const b = makeTrace('b', []);
        expect(flattenTraces([a, b])).toEqual([
            { trace: a, parentId: null },
            { trace: b, parentId: null },
        ]);
    });

    it('flattens a 10-level (MAX_DEPTH) nested tree in depth-first pre-order with accurate parentIds', () => {
        let current = makeTrace(`d${MAX_DEPTH - 1}`);
        for (let depth = MAX_DEPTH - 2; depth >= 0; depth--) {
            current = makeTrace(`d${depth}`, [current]);
        }

        const flat = flattenTraces([current]);
        expect(flat).toHaveLength(MAX_DEPTH);
        expect(flat[0]).toEqual({ trace: current, parentId: null });
        for (let depth = 1; depth < MAX_DEPTH; depth++) {
            expect(flat[depth].trace.id).toBe(`d${depth}`);
            expect(flat[depth].parentId).toBe(`d${depth - 1}`);
        }
    });
});

describe('highlightMatches & getHighlightSpans', () => {
    it('returns original text when text or targets are empty or contain no match', () => {
        expect(highlightMatches('', ['foo'])).toBe('');
        expect(highlightMatches('hello world', [])).toBe('hello world');
        expect(highlightMatches('hello world', [''])).toBe('hello world');
        expect(highlightMatches('hello world', ['missing'])).toBe('hello world');
    });

    it('merges overlapping and adjacent spans case-insensitively', () => {
        expect(getHighlightSpans('FooBarBaz', ['foo', 'foobar'])).toEqual([{ start: 0, end: 6 }]);
        expect(getHighlightSpans('aaaa', ['aa'])).toEqual([{ start: 0, end: 4 }]);
        expect(getHighlightSpans('Alpha beta alpha', ['ALPHA', 'beta'])).toEqual([
            { start: 0, end: 5 },
            { start: 6, end: 10 },
            { start: 11, end: 16 },
        ]);
    });

    it('keeps offsets inside the original text when lowercasing would lengthen it', () => {
        expect(getHighlightSpans('İİ foo', ['foo'])).toEqual([{ start: 3, end: 6 }]);
        expect(getHighlightSpans('İstanbul', ['İstanbul'])).toEqual([{ start: 0, end: 8 }]);
        expect(getHighlightSpans('bin', ['İ'])).toEqual([]);
    });

    it('renders React <mark> elements preserving original casing from text', () => {
        const mergedNodes = highlightMatches('Hello FooBar world', ['foo', 'oobar']) as React.ReactNode[];
        expect(Array.isArray(mergedNodes)).toBe(true);
        expect(mergedNodes).toHaveLength(3);
        expect(mergedNodes[0]).toBe('Hello ');
        const mark = mergedNodes[1] as React.ReactElement<{ className: string; children: string }>;
        expect(mark.type).toBe('mark');
        expect(mark.props.className).toBe('float-search-highlight');
        expect(mark.props.children).toBe('FooBar');
        expect(mergedNodes[2]).toBe(' world');

        const adjacentNodes = highlightMatches('Hello FooBar world', ['foo', 'bar']) as React.ReactNode[];
        expect(adjacentNodes).toHaveLength(4);
        expect((adjacentNodes[1] as React.ReactElement<{ children: string }>).props.children).toBe('Foo');
        expect((adjacentNodes[2] as React.ReactElement<{ children: string }>).props.children).toBe('Bar');
    });
});

describe('mapSpansToNodeOffsets', () => {
    it('maps concatenated text spans back to text-node ranges across token boundaries', () => {
        // Simulate Prism-highlighted tokens: ["const ", "foo", "Bar", " = 1;"]
        const segments = ['const ', 'foo', 'Bar', ' = 1;'];
        const lengths = segments.map(s => s.length);
        const spans = getHighlightSpans(segments.join(''), ['foobar', 'const']);

        expect(mapSpansToNodeOffsets(lengths, spans)).toEqual([
            { startNode: 0, startOffset: 0, endNode: 0, endOffset: 5 },
            { startNode: 1, startOffset: 0, endNode: 2, endOffset: 3 },
        ]);

        // Skips empty segments and handles adjacent spans within and across nodes
        expect(mapSpansToNodeOffsets([0, 2, 0, 3], [
            { start: 0, end: 2 },
            { start: 2, end: 4 },
        ])).toEqual([
            { startNode: 1, startOffset: 0, endNode: 1, endOffset: 2 },
            { startNode: 3, startOffset: 0, endNode: 3, endOffset: 2 },
        ]);

        expect(mapSpansToNodeOffsets([], [{ start: 0, end: 1 }])).toEqual([]);
        expect(mapSpansToNodeOffsets([3], [])).toEqual([]);
    });
});
