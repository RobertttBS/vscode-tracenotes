import { describe, it, expect } from 'vitest';
import {
    MAX_HISTORY,
    PENDING_NAV_TTL_MS,
    isSameNavEntry,
    pushNavEntry,
    hasValidNavEntry,
    popBackNavEntry,
    popForwardNavEntry,
    resolveCurrentNavEntry,
    type NavHistoryState,
} from './navigationHistory';
import type { NavigationHistoryEntry } from '../../types';

const entry = (treeId: string, groupId: string | null = null, focusId: string | null = null): NavigationHistoryEntry => ({
    treeId,
    groupId,
    focusId,
});

const emptyState: NavHistoryState = { backStack: [], forwardStack: [] };

describe('navigationHistory', () => {
    it('pushes entries, clears forwardStack, and caps backStack at MAX_HISTORY = 20', () => {
        let state: NavHistoryState = {
            backStack: [],
            forwardStack: [entry('t0', null, 'c0')],
        };

        for (let i = 1; i <= 25; i++) {
            state = pushNavEntry(state, entry('t1', null, `c${i}`));
        }

        expect(state.forwardStack).toEqual([]);
        expect(state.backStack).toHaveLength(MAX_HISTORY);
        expect(state.backStack[0]).toEqual(entry('t1', null, 'c6'));
        expect(state.backStack[MAX_HISTORY - 1]).toEqual(entry('t1', null, 'c25'));
    });

    it('deduplicates consecutive identical entries in pushNavEntry while still clearing forwardStack', () => {
        const s1 = pushNavEntry(emptyState, entry('t1', 'g1', 'c1'));
        const s2 = pushNavEntry(s1, entry('t1', 'g1', 'c1'));
        expect(s2.backStack).toEqual([entry('t1', 'g1', 'c1')]);

        // With non-empty forwardStack, duplicate push still clears forwardStack without duplicating backStack
        const withForward: NavHistoryState = {
            backStack: [entry('t1', 'g1', 'c1')],
            forwardStack: [entry('t1', 'g1', 'c2')],
        };
        const s3 = pushNavEntry(withForward, entry('t1', 'g1', 'c1'));
        expect(s3.backStack).toEqual([entry('t1', 'g1', 'c1')]);
        expect(s3.forwardStack).toEqual([]);

        // Non-consecutive identical entries are preserved
        const s4 = pushNavEntry(s3, entry('t1', 'g1', 'c2'));
        const s5 = pushNavEntry(s4, entry('t1', 'g1', 'c1'));
        expect(s5.backStack).toEqual([
            entry('t1', 'g1', 'c1'),
            entry('t1', 'g1', 'c2'),
            entry('t1', 'g1', 'c1'),
        ]);
    });

    it('hasValidNavEntry respects validator so canGoBack/canGoForward disable when all entries are stale', () => {
        const stack = [entry('deleted-tree', null, 'c1'), entry('t1', 'deleted-group', 'c2')];
        expect(hasValidNavEntry(stack)).toBe(true);
        expect(hasValidNavEntry(stack, () => false)).toBe(false);
        expect(hasValidNavEntry(stack, (e) => e.treeId === 't1' && e.groupId === 'g1')).toBe(false);
        expect(hasValidNavEntry([...stack, entry('t1', null, 'c3')], (e) => e.focusId === 'c3')).toBe(true);
    });

    it('popBackNavEntry skips invalid entries, discards them, and caps forwardStack at MAX_HISTORY', () => {
        const fullForward = Array.from({ length: MAX_HISTORY }, (_, i) => entry('t1', null, `f${i}`));
        const state: NavHistoryState = {
            backStack: [
                entry('t1', null, 'valid1'),
                entry('t1', null, 'stale1'),
                entry('t1', null, 'stale2'),
            ],
            forwardStack: fullForward,
        };
        const validIds = new Set(['valid1', 'current']);
        const { nextState, target } = popBackNavEntry(
            state,
            entry('t1', null, 'current'),
            (e) => validIds.has(e.focusId ?? ''),
        );

        expect(target).toEqual(entry('t1', null, 'valid1'));
        expect(nextState.backStack).toEqual([]);
        expect(nextState.forwardStack).toHaveLength(MAX_HISTORY);
        expect(nextState.forwardStack[0]).toEqual(entry('t1', null, 'f1'));
        expect(nextState.forwardStack[MAX_HISTORY - 1]).toEqual(entry('t1', null, 'current'));
    });

    it('popBackNavEntry and popForwardNavEntry clear all-invalid stacks and return null', () => {
        const state: NavHistoryState = {
            backStack: [entry('dead1'), entry('dead2')],
            forwardStack: [entry('dead3')],
        };
        const backRes = popBackNavEntry(state, entry('t1'), () => false);
        expect(backRes.target).toBeNull();
        expect(backRes.nextState.backStack).toEqual([]);
        expect(backRes.nextState.forwardStack).toEqual([entry('dead3')]);

        const fwdRes = popForwardNavEntry(backRes.nextState, entry('t1'), () => false);
        expect(fwdRes.target).toBeNull();
        expect(fwdRes.nextState.forwardStack).toEqual([]);
    });

    it('popForwardNavEntry skips invalid entries and caps backStack at MAX_HISTORY', () => {
        const fullBack = Array.from({ length: MAX_HISTORY }, (_, i) => entry('t1', null, `b${i}`));
        const state: NavHistoryState = {
            backStack: fullBack,
            forwardStack: [entry('t1', null, 'validFwd'), entry('t1', null, 'staleFwd')],
        };
        const { nextState, target } = popForwardNavEntry(
            state,
            entry('t1', null, 'current'),
            (e) => e.focusId !== 'staleFwd',
        );

        expect(target).toEqual(entry('t1', null, 'validFwd'));
        expect(nextState.forwardStack).toEqual([]);
        expect(nextState.backStack).toHaveLength(MAX_HISTORY);
        expect(nextState.backStack[0]).toEqual(entry('t1', null, 'b1'));
        expect(nextState.backStack[MAX_HISTORY - 1]).toEqual(entry('t1', null, 'current'));
    });

    it('resolveCurrentNavEntry returns pending target scope during <50ms rapid clicks and falls back after TTL', () => {
        const staleLive = entry('treeA', 'groupA', 'cardC');
        const pending = {
            treeId: 'treeB',
            groupId: 'groupB',
            focusId: 'cardB',
            timestamp: 1000,
        };

        // 20ms later (before syncWorkspace updates activeTreeId/currentGroupId)
        expect(resolveCurrentNavEntry(staleLive, pending, 1020)).toEqual(
            entry('treeB', 'groupB', 'cardB'),
        );

        // After TTL expires
        expect(resolveCurrentNavEntry(staleLive, pending, 1000 + PENDING_NAV_TTL_MS)).toEqual(staleLive);
        expect(resolveCurrentNavEntry(staleLive, null, 1020)).toEqual(staleLive);
    });

    it('isSameNavEntry compares treeId, groupId, and focusId strictly', () => {
        expect(isSameNavEntry(entry('t1', 'g1', 'c1'), entry('t1', 'g1', 'c1'))).toBe(true);
        expect(isSameNavEntry(entry('t1', null, 'c1'), entry('t1', 'g1', 'c1'))).toBe(false);
        expect(isSameNavEntry(entry('t1', null, null), entry('t1', null, 'c1'))).toBe(false);
    });
});
