import { closestCorners, pointerWithin, type CollisionDetection } from '@dnd-kit/core';
import { MAX_DEPTH, type NavigationHistoryEntry, type TracePoint } from '../../types';

/**
 * Custom collision: prefer pointer position for immediacy,
 * fall back to closest corners so tall cards don't miss drops
 * when the cursor grazes the boundary edge.
 */
export const customCollisionDetection: CollisionDetection = (args) => {
    const pointerCollisions = pointerWithin(args);
    if (pointerCollisions.length > 0) {
        const containerMap = new Map(args.droppableContainers.map(dc => [dc.id, dc]));

        const backTarget = pointerCollisions.find(
            (c) => containerMap.get(c.id)?.data.current?.type === 'back-button',
        );
        if (backTarget) {
            return [backTarget];
        }

        const nestingTarget = pointerCollisions.find(
            (c) => containerMap.get(c.id)?.data.current?.type === 'nesting-zone',
        );
        if (nestingTarget) {
            return [nestingTarget];
        }

        return pointerCollisions;
    }
    return closestCorners(args);
};

export function findTraceById(id: string, list: readonly TracePoint[]): TracePoint | undefined {
    for (const t of list) {
        if (t.id === id) { return t; }
        if (t.children?.length) {
            const found = findTraceById(id, t.children);
            if (found) { return found; }
        }
    }
    return undefined;
}

/**
 * Maximum child depth relative to `trace`:
 * - leaf (no children) -> 0
 * - parent with only leaf children -> 1
 */
export function getSubtreeDepth(trace: TracePoint): number {
    if (!trace.children || trace.children.length === 0) {
        return 0;
    }
    let maxChild = 0;
    for (const child of trace.children) {
        const d = getSubtreeDepth(child);
        if (d > maxChild) { maxChild = d; }
    }
    return 1 + maxChild;
}

/**
 * Whether `activeTrace` can be nested as a child of `targetTraceId` at `currentDepth`
 * without exceeding `MAX_DEPTH` (`0..MAX_DEPTH - 1`).
 * When `activeTrace` is null/undefined (idle), returns whether `currentDepth` can host child nodes.
 */
export function canNestTrace(
    currentDepth: number,
    activeTrace: TracePoint | null | undefined,
    targetTraceId: string,
    maxDepth: number = MAX_DEPTH,
): boolean {
    if (!activeTrace) {
        return currentDepth + 1 < maxDepth;
    }
    if (activeTrace.id === targetTraceId) {
        return false;
    }
    return currentDepth + 1 + getSubtreeDepth(activeTrace) < maxDepth;
}

function optTuplesEqual(a?: [number, number], b?: [number, number]): boolean {
    if (a === b) { return true; }
    if (!a || !b) { return false; }
    return a[0] === b[0] && a[1] === b[1];
}

/**
 * Reconciles incoming `next` trace tree against `prev`, preserving exact object
 * references for unchanged TracePoint nodes and subtrees so `React.memo` holds
 * across `syncWorkspace` updates.
 */
export function reconcileTraces(prev: TracePoint[], next: TracePoint[]): TracePoint[] {
    if (prev === next) { return prev; }

    const prevMap = new Map<string, TracePoint>();
    for (const item of prev) {
        prevMap.set(item.id, item);
    }

    let anyChanged = prev.length !== next.length;
    const result = next.map((nextNode, idx) => {
        const prevNode = prevMap.get(nextNode.id);
        if (!prevNode) {
            anyChanged = true;
            return nextNode;
        }

        let reconciledChildren = nextNode.children;
        let childrenSame: boolean;

        if (prevNode.children === undefined && nextNode.children === undefined) {
            childrenSame = true;
        } else if (prevNode.children !== undefined && nextNode.children !== undefined) {
            reconciledChildren = reconcileTraces(prevNode.children, nextNode.children);
            childrenSame = reconciledChildren === prevNode.children;
        } else {
            childrenSame = false;
        }

        const scalarsEqual =
            prevNode.filePath === nextNode.filePath &&
            prevNode.content === nextNode.content &&
            prevNode.lang === nextNode.lang &&
            prevNode.note === nextNode.note &&
            prevNode.timestamp === nextNode.timestamp &&
            prevNode.highlight === nextNode.highlight &&
            prevNode.orphaned === nextNode.orphaned &&
            optTuplesEqual(prevNode.rangeOffset, nextNode.rangeOffset) &&
            optTuplesEqual(prevNode.lineRange, nextNode.lineRange);

        if (scalarsEqual && childrenSame) {
            if (prev[idx] !== prevNode) {
                anyChanged = true;
            }
            return prevNode;
        }

        anyChanged = true;
        if (nextNode.children === undefined && prevNode.children === undefined) {
            return nextNode;
        }
        return {
            ...nextNode,
            children: reconciledChildren,
        };
    });

    return anyChanged ? result : prev;
}

/**
 * Validates a navigation history entry against the known tree list and,
 * when `entry.treeId === activeTreeId`, also verifies that `groupId` and
 * `focusId` still exist in `traces`.
 */
export function isNavEntryValid(
    entry: NavigationHistoryEntry,
    treeList: readonly { id: string }[],
    activeTreeId: string,
    traces: readonly TracePoint[],
): boolean {
    if (!entry.treeId || !treeList.some(t => t.id === entry.treeId)) {
        return false;
    }
    if (entry.treeId !== activeTreeId) {
        return true;
    }
    if (entry.groupId !== null) {
        const group = findTraceById(entry.groupId, traces);
        if (!group) { return false; }
        if (entry.focusId) {
            return (group.children ?? []).some(c => c.id === entry.focusId);
        }
        return true;
    }
    if (entry.focusId) {
        return traces.some(t => t.id === entry.focusId);
    }
    return true;
}
