import { useCallback, useRef } from 'react';
import { useWebviewState } from './useWebviewState';
import { NavigationHistoryEntry } from '../../types';
import {
    pushNavEntry,
    hasValidNavEntry,
    popBackNavEntry,
    popForwardNavEntry,
    type EntryValidator,
} from '../utils/navigationHistory';

export function useNavigationHistory(defaultValidator?: EntryValidator) {
    const [backStack, setBackStack] = useWebviewState<NavigationHistoryEntry[]>('navBackStack', []);
    const [forwardStack, setForwardStack] = useWebviewState<NavigationHistoryEntry[]>('navForwardStack', []);

    // Keep latest stacks in refs so rapid Back/Forward clicks (<50ms) inside the
    // same event batch or before re-render always see the up-to-date stacks.
    const stacksRef = useRef({ backStack, forwardStack });
    stacksRef.current = { backStack, forwardStack };

    const pushNavigation = useCallback((current: NavigationHistoryEntry) => {
        const next = pushNavEntry(stacksRef.current, current);
        stacksRef.current = next;
        setBackStack(next.backStack);
        setForwardStack(next.forwardStack);
    }, [setBackStack, setForwardStack]);

    // Scans from the top of the stack, skipping invalid entries in one pass.
    // Invalid entries are discarded (not moved to the other stack).
    const goBack = useCallback(
        (current: NavigationHistoryEntry, isValid: EntryValidator = defaultValidator ?? (() => true)): NavigationHistoryEntry | null => {
            const { nextState, target } = popBackNavEntry(stacksRef.current, current, isValid);
            if (nextState !== stacksRef.current) {
                stacksRef.current = nextState;
                setBackStack(nextState.backStack);
                setForwardStack(nextState.forwardStack);
            }
            return target;
        },
        [defaultValidator, setBackStack, setForwardStack],
    );

    const goForward = useCallback(
        (current: NavigationHistoryEntry, isValid: EntryValidator = defaultValidator ?? (() => true)): NavigationHistoryEntry | null => {
            const { nextState, target } = popForwardNavEntry(stacksRef.current, current, isValid);
            if (nextState !== stacksRef.current) {
                stacksRef.current = nextState;
                setBackStack(nextState.backStack);
                setForwardStack(nextState.forwardStack);
            }
            return target;
        },
        [defaultValidator, setBackStack, setForwardStack],
    );

    return {
        canGoBack: hasValidNavEntry(backStack, defaultValidator),
        canGoForward: hasValidNavEntry(forwardStack, defaultValidator),
        pushNavigation,
        goBack,
        goForward,
    };
}
