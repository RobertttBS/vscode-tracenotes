import { describe, it, expect } from 'vitest';
import {
    reconcileTraces,
    getSubtreeDepth,
    canNestTrace,
    customCollisionDetection,
    isNavEntryValid,
} from './treeHelpers';
import { MAX_DEPTH, type TracePoint } from '../../types';

const makeTrace = (id: string, overrides: Partial<TracePoint> = {}): TracePoint => ({
    id,
    filePath: `/src/${id}.ts`,
    rangeOffset: [0, 10],
    lineRange: [0, 1],
    content: `code ${id}`,
    lang: 'typescript',
    note: `note ${id}`,
    timestamp: 100,
    ...overrides,
});

const cloneDeep = <T>(v: T): T => JSON.parse(JSON.stringify(v));

describe('reconcileTraces', () => {
    it('preserves exact tree and node references when syncWorkspace delivers identical JSON', () => {
        const child = makeTrace('c1');
        const root1 = makeTrace('r1', { children: [child], lineRange: [1, 3], highlight: 'blue' });
        const root2 = makeTrace('r2');
        const prev = [root1, root2];
        const next = cloneDeep(prev);

        const reconciled = reconcileTraces(prev, next);
        expect(reconciled).toBe(prev);
        expect(reconciled[0]).toBe(root1);
        expect(reconciled[0].children![0]).toBe(child);
        expect(reconciled[1]).toBe(root2);
    });

    it('replaces only the modified card and ancestor path while preserving sibling references', () => {
        const c1 = makeTrace('c1');
        const c2 = makeTrace('c2');
        const r1 = makeTrace('r1', { children: [c1, c2] });
        const r2 = makeTrace('r2');
        const prev = [r1, r2];

        const next = cloneDeep(prev);
        next[0].children![0].note = 'updated note';

        const reconciled = reconcileTraces(prev, next);
        expect(reconciled).not.toBe(prev);
        expect(reconciled[0]).not.toBe(r1);
        expect(reconciled[0].children![0]).not.toBe(c1);
        expect(reconciled[0].children![0].note).toBe('updated note');
        // Unchanged sibling child & root retain exact references for React.memo
        expect(reconciled[0].children![1]).toBe(c2);
        expect(reconciled[1]).toBe(r2);
    });

    it('detects lineRange, orphaned, highlight, and rangeOffset changes while keeping unchanged children', () => {
        const child = makeTrace('c1');
        const r1 = makeTrace('r1', { children: [child], lineRange: [1, 2], orphaned: false });
        const prev = [r1];

        const nextLine = cloneDeep(prev);
        nextLine[0].lineRange = [5, 6];
        const resLine = reconcileTraces(prev, nextLine);
        expect(resLine[0]).not.toBe(r1);
        expect(resLine[0].children![0]).toBe(child);

        const nextOrphan = cloneDeep(prev);
        nextOrphan[0].orphaned = true;
        const resOrphan = reconcileTraces(prev, nextOrphan);
        expect(resOrphan[0]).not.toBe(r1);
        expect(resOrphan[0].orphaned).toBe(true);
        expect(resOrphan[0].children![0]).toBe(child);
    });

    it('preserves node references when reordered', () => {
        const r1 = makeTrace('r1');
        const r2 = makeTrace('r2');
        const prev = [r1, r2];
        const next = [cloneDeep(r2), cloneDeep(r1)];

        const reconciled = reconcileTraces(prev, next);
        expect(reconciled).not.toBe(prev);
        expect(reconciled[0]).toBe(r2);
        expect(reconciled[1]).toBe(r1);
    });

    it('handles traces missing rangeOffset without crashing', () => {
        const prevNode = makeTrace('no-offset', { rangeOffset: undefined as unknown as [number, number] });
        const prev = [prevNode];
        const sameNext = [makeTrace('no-offset', { rangeOffset: undefined as unknown as [number, number] })];

        expect(reconcileTraces(prev, sameNext)).toBe(prev);
        expect(reconcileTraces(prev, sameNext)[0]).toBe(prevNode);

        const withOffset = [makeTrace('no-offset', { rangeOffset: [0, 5] })];
        const updated = reconcileTraces(prev, withOffset);
        expect(updated).not.toBe(prev);
        expect(updated[0].rangeOffset).toEqual([0, 5]);
    });
});

describe('getSubtreeDepth & canNestTrace', () => {
    it('computes subtree depth (0 for leaf, 1+max for nested)', () => {
        expect(getSubtreeDepth(makeTrace('leaf'))).toBe(0);
        expect(getSubtreeDepth(makeTrace('emptyChildren', { children: [] }))).toBe(0);
        const tree = makeTrace('p', {
            children: [
                makeTrace('c1'),
                makeTrace('c2', { children: [makeTrace('gc1')] }),
            ],
        });
        expect(getSubtreeDepth(tree)).toBe(2);
    });

    it('enforces MAX_DEPTH = 10 including dragged subtree depth and blocks self-nesting', () => {
        const leaf = makeTrace('leaf');
        const deepSubtree = makeTrace('sub', {
            children: [makeTrace('c1', { children: [makeTrace('gc1')] })], // subtreeDepth = 2
        });

        // Self-nesting always blocked
        expect(canNestTrace(0, leaf, 'leaf')).toBe(false);

        // Leaf (depth 0) can nest at currentDepth = 8 (lands at depth 9 < 10), blocked at 9
        expect(canNestTrace(MAX_DEPTH - 2, leaf, 'target')).toBe(true);
        expect(canNestTrace(MAX_DEPTH - 1, leaf, 'target')).toBe(false);

        // Subtree of height 2 at currentDepth = 6 -> 6 + 1 + 2 = 9 < 10 (allowed)
        expect(canNestTrace(6, deepSubtree, 'target')).toBe(true);
        // Subtree of height 2 at currentDepth = 7 -> 7 + 1 + 2 = 10 >= 10 (blocked!)
        expect(canNestTrace(7, deepSubtree, 'target')).toBe(false);

        // Idle state (no activeTrace) checks currentDepth + 1 < MAX_DEPTH
        expect(canNestTrace(MAX_DEPTH - 2, null, 'target')).toBe(true);
        expect(canNestTrace(MAX_DEPTH - 1, null, 'target')).toBe(false);
    });
});

describe('customCollisionDetection', () => {
    const rect = (left: number, top: number, width: number, height: number) => ({
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height,
    });

    const makeContainer = (id: string, type: string) => ({
        id,
        data: { current: { type } },
        rect: { current: null },
        disabled: false,
    });

    it('prioritizes back-button > nesting-zone > card when pointer is within multiple targets', () => {
        const droppableRects = new Map([
            ['card-1', rect(0, 0, 200, 100)],
            ['nest-card-1', rect(120, 0, 80, 100)],
            ['back-button-drop-target', rect(130, 0, 70, 40)],
        ]);
        const droppableContainers = [
            makeContainer('card-1', 'card'),
            makeContainer('nest-card-1', 'nesting-zone'),
            makeContainer('back-button-drop-target', 'back-button'),
        ];

        const baseArgs = {
            active: { id: 'card-2', data: { current: {} }, rect: { current: { initial: null, translated: null } } },
            collisionRect: rect(140, 10, 50, 50),
            droppableRects,
            droppableContainers,
        } as any;

        // Pointer inside all 3 -> back-button wins
        const backHit = customCollisionDetection({ ...baseArgs, pointerCoordinates: { x: 150, y: 20 } });
        expect(backHit.map(c => c.id)).toEqual(['back-button-drop-target']);

        // Pointer inside card-1 and nest-card-1 -> nesting-zone wins
        const nestHit = customCollisionDetection({ ...baseArgs, pointerCoordinates: { x: 150, y: 60 } });
        expect(nestHit.map(c => c.id)).toEqual(['nest-card-1']);

        // Pointer only inside card-1 -> card-1 wins
        const cardHit = customCollisionDetection({ ...baseArgs, pointerCoordinates: { x: 20, y: 60 } });
        expect(cardHit.map(c => c.id)).toEqual(['card-1']);
    });

    it('falls back to closestCorners when pointer is outside all droppable rects', () => {
        const droppableRects = new Map([
            ['card-1', rect(0, 0, 100, 100)],
            ['card-2', rect(0, 200, 100, 100)],
        ]);
        const droppableContainers = [
            makeContainer('card-1', 'card'),
            makeContainer('card-2', 'card'),
        ];
        const hits = customCollisionDetection({
            active: { id: 'drag', data: { current: {} }, rect: { current: { initial: null, translated: null } } },
            collisionRect: rect(0, 190, 100, 100),
            droppableRects,
            droppableContainers,
            pointerCoordinates: { x: 500, y: 500 },
        } as any);
        expect(hits[0]?.id).toBe('card-2');
    });
});

describe('isNavEntryValid', () => {
    const traces: TracePoint[] = [
        makeTrace('r1', { children: [makeTrace('c1'), makeTrace('c2')] }),
        makeTrace('r2'),
    ];
    const treeList = [{ id: 'tree1' }, { id: 'tree2' }];

    it('rejects deleted trees', () => {
        expect(isNavEntryValid({ treeId: 'deleted', groupId: null, focusId: null }, treeList, 'tree1', traces)).toBe(false);
        expect(isNavEntryValid({ treeId: '', groupId: null, focusId: null }, treeList, 'tree1', traces)).toBe(false);
    });

    it('accepts existing non-active trees without requiring active traces lookup', () => {
        expect(isNavEntryValid({ treeId: 'tree2', groupId: 'other-group', focusId: 'other-card' }, treeList, 'tree1', traces)).toBe(true);
    });

    it('validates groupId and focusId against active traces when treeId === activeTreeId', () => {
        expect(isNavEntryValid({ treeId: 'tree1', groupId: null, focusId: 'r2' }, treeList, 'tree1', traces)).toBe(true);
        expect(isNavEntryValid({ treeId: 'tree1', groupId: 'r1', focusId: 'c1' }, treeList, 'tree1', traces)).toBe(true);
        expect(isNavEntryValid({ treeId: 'tree1', groupId: 'r1', focusId: null }, treeList, 'tree1', traces)).toBe(true);

        // Deleted group or deleted focus card in active tree
        expect(isNavEntryValid({ treeId: 'tree1', groupId: 'missing-group', focusId: 'c1' }, treeList, 'tree1', traces)).toBe(false);
        expect(isNavEntryValid({ treeId: 'tree1', groupId: 'r1', focusId: 'missing-card' }, treeList, 'tree1', traces)).toBe(false);
        expect(isNavEntryValid({ treeId: 'tree1', groupId: null, focusId: 'missing-root' }, treeList, 'tree1', traces)).toBe(false);
        // Card moved into another group is no longer in root
        expect(isNavEntryValid({ treeId: 'tree1', groupId: null, focusId: 'c1' }, treeList, 'tree1', traces)).toBe(false);
    });
});
