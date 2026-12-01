import type { NavigationHistoryEntry } from '../../types';

export const MAX_HISTORY = 20;
export const PENDING_NAV_TTL_MS = 2000;

export interface NavHistoryState {
    backStack: NavigationHistoryEntry[];
    forwardStack: NavigationHistoryEntry[];
}

export type EntryValidator = (entry: NavigationHistoryEntry) => boolean;

export interface PendingNavScope {
    treeId: string;
    groupId: string | null;
    focusId: string | null;
    timestamp: number;
}

export function isSameNavEntry(a: NavigationHistoryEntry, b: NavigationHistoryEntry): boolean {
    return a.treeId === b.treeId && a.groupId === b.groupId && a.focusId === b.focusId;
}

export function pushNavEntry(
    state: NavHistoryState,
    current: NavigationHistoryEntry,
): NavHistoryState {
    const last = state.backStack[state.backStack.length - 1];
    if (last && isSameNavEntry(last, current)) {
        if (state.forwardStack.length === 0) {
            return state;
        }
        return {
            backStack: state.backStack,
            forwardStack: [],
        };
    }

    const nextBack = [...state.backStack, current];
    return {
        backStack: nextBack.length > MAX_HISTORY ? nextBack.slice(nextBack.length - MAX_HISTORY) : nextBack,
        forwardStack: [],
    };
}

export function hasValidNavEntry(
    stack: readonly NavigationHistoryEntry[],
    isValid?: EntryValidator,
): boolean {
    if (!isValid) {
        return stack.length > 0;
    }
    return stack.some(isValid);
}

export function popBackNavEntry(
    state: NavHistoryState,
    current: NavigationHistoryEntry,
    isValid: EntryValidator,
): { nextState: NavHistoryState; target: NavigationHistoryEntry | null } {
    let i = state.backStack.length - 1;
    while (i >= 0 && !isValid(state.backStack[i])) {
        i--;
    }
    if (i < 0) {
        if (state.backStack.length === 0) {
            return { nextState: state, target: null };
        }
        return {
            nextState: { backStack: [], forwardStack: state.forwardStack },
            target: null,
        };
    }

    const target = state.backStack[i];
    const nextBack = state.backStack.slice(0, i);
    const rawForward = [...state.forwardStack, current];
    const nextForward = rawForward.length > MAX_HISTORY
        ? rawForward.slice(rawForward.length - MAX_HISTORY)
        : rawForward;

    return {
        nextState: { backStack: nextBack, forwardStack: nextForward },
        target,
    };
}

export function popForwardNavEntry(
    state: NavHistoryState,
    current: NavigationHistoryEntry,
    isValid: EntryValidator,
): { nextState: NavHistoryState; target: NavigationHistoryEntry | null } {
    let i = state.forwardStack.length - 1;
    while (i >= 0 && !isValid(state.forwardStack[i])) {
        i--;
    }
    if (i < 0) {
        if (state.forwardStack.length === 0) {
            return { nextState: state, target: null };
        }
        return {
            nextState: { backStack: state.backStack, forwardStack: [] },
            target: null,
        };
    }

    const target = state.forwardStack[i];
    const nextForward = state.forwardStack.slice(0, i);
    const rawBack = [...state.backStack, current];
    const nextBack = rawBack.length > MAX_HISTORY
        ? rawBack.slice(rawBack.length - MAX_HISTORY)
        : rawBack;

    return {
        nextState: { backStack: nextBack, forwardStack: nextForward },
        target,
    };
}

export function resolveCurrentNavEntry(
    live: NavigationHistoryEntry,
    pending: PendingNavScope | null,
    now: number = Date.now(),
): NavigationHistoryEntry {
    if (pending && (now - pending.timestamp) < PENDING_NAV_TTL_MS) {
        return {
            treeId: pending.treeId,
            groupId: pending.groupId,
            focusId: pending.focusId,
        };
    }
    return live;
}
