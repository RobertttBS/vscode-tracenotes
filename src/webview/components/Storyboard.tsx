import React, { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from 'react';
import {
    DndContext,
    PointerSensor,
    useSensor,
    useSensors,
    DragStartEvent,
    DragEndEvent,
    DragOverlay,
    useDroppable,
    useDndContext,
} from '@dnd-kit/core';
import {
    arrayMove,
    SortableContext,
    useSortable,
    verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import TraceCard from './TraceCard';
import { postMessage } from '../utils/messaging';
import { keepCentered } from '../utils/keepCentered';
import { useWebviewState } from '../hooks/useWebviewState';
import { VSCodeThemeProvider } from '../hooks/useVSCodeTheme';
import {
    customCollisionDetection,
    findTraceById,
    canNestTrace,
    reconcileTraces,
    isNavEntryValid,
} from '../utils/treeHelpers';
import {
    PENDING_NAV_TTL_MS,
    resolveCurrentNavEntry,
    type PendingNavScope,
} from '../utils/navigationHistory';
import { TracePoint, MAX_DEPTH, TraceTree, ExtensionToWebviewMessage, NavigationHistoryEntry } from '../../types';

// Renders only static, non-heavy UI — no SyntaxHighlighter mount,
// no local state — so drag initiation stays at 60 fps.
const TraceCardPreview: React.FC<{ trace: TracePoint; index: number }> = ({ trace, index }) => {
    const fileName = trace.filePath
        ? trace.filePath.replace(/\\/g, '/').split('/').pop() || trace.filePath
        : null;

    return (
        <div className="trace-card">
            <div className="card-header" style={{ cursor: 'grabbing' }}>
                <span className="card-index">{index + 1}</span>
                {fileName && (
                    <>
                        <span className="card-file">{fileName}</span>
                        <span className="card-line">
                            {trace.lineRange
                                ? `L${trace.lineRange[0] + 1}–${trace.lineRange[1] + 1}`
                                : 'N/A'}
                        </span>
                    </>
                )}
            </div>
            {trace.content && (
                <div className="card-code">
                    <pre style={{
                        margin: 0,
                        padding: '12px',
                        fontSize: 'var(--vscode-editor-font-size, 12px)',
                        fontFamily: 'var(--vscode-editor-font-family, monospace)',
                        lineHeight: '1.5',
                        background: 'var(--vscode-editor-background)',
                        overflowX: 'auto',
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-all',
                    }}>
                        {trace.content}
                    </pre>
                </div>
            )}
            {trace.note && (
                <div className="card-note">
                    <div className="note-display">{trace.note}</div>
                </div>
            )}
        </div>
    );
};

/**
 * Defers rendering of children until the element scrolls into the viewport.
 * Shows a lightweight placeholder to preserve layout space.
 */
const LazyRender: React.FC<{ height?: number; forceVisible?: boolean; children: React.ReactNode }> = ({
    height = 120,
    forceVisible = false,
    children,
}) => {
    const ref = useRef<HTMLDivElement>(null);
    const [visible, setVisible] = useState(forceVisible);

    useEffect(() => {
        if (forceVisible) {
            setVisible(true);
            return;
        }
        if (visible) { return; }
        const el = ref.current;
        if (!el) { return; }

        const observer = new IntersectionObserver(
            ([entry]) => {
                if (entry.isIntersecting) {
                    setVisible(true);
                    observer.disconnect();
                }
            },
            { rootMargin: '200px' }, // pre-load slightly before visible
        );
        observer.observe(el);
        return () => observer.disconnect();
    }, [forceVisible, visible]);

    if (!visible && !forceVisible) {
        return (
            <div
                ref={ref}
                style={{
                    minHeight: height,
                    background: 'var(--vscode-tracenotes-cardBackground, var(--vscode-editor-background, #1e1e1e))',
                    borderRadius: 6,
                    border: '1px solid var(--vscode-tracenotes-cardBorder, var(--vscode-panel-border, #333))',
                    opacity: 0.4,
                }}
            />
        );
    }

    return <>{children}</>;
};

/** Wrapper that makes a TraceCard sortable via dnd-kit */
const SortableTraceCard: React.FC<{
    trace: TracePoint;
    index: number;
    isFocused: boolean;
    autoFocusNote: boolean;
    onCardClick: (trace: TracePoint) => void;
    onUpdateNote: (id: string, note: string) => void;
    onRemove: (id: string) => void;
    onRelocate: (id: string) => void;
    onEnterGroup: (id: string) => void;
    showEnterGroup: boolean;
    canNest: boolean;
}> = React.memo(({ trace, index, isFocused, autoFocusNote, onCardClick, onUpdateNote, onRemove, onRelocate, onEnterGroup, showEnterGroup, canNest }) => {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
        id: trace.id,
    });

    const { setNodeRef: setNestingRef, isOver: isDragOverNesting } = useDroppable({
        id: `nest-${trace.id}`,
        data: { type: 'nesting-zone', targetId: trace.id },
        disabled: !canNest || isDragging,
    });

    const style: React.CSSProperties = {
        transform: CSS.Transform.toString(transform),
        // Disable transition on the dragged item so it doesn't fight the DragOverlay
        transition: isDragging ? undefined : transition,
        cursor: isDragging ? 'grabbing' : 'grab',
        position: 'relative',
    };

    return (
        <div
            ref={setNodeRef}
            id={`trace-card-${trace.id}`}
            className={isFocused ? 'highlight-active' : ''}
            style={style}
            {...attributes}
            {...listeners}
        >
            {/* Ghost placeholder preserves layout; dashed border signals original position */}
            <div className={`trace-card-wrapper ${isDragging ? 'card-ghost' : ''}`} style={{ position: 'relative' }}>
                <LazyRender forceVisible={isFocused}>
                    <TraceCard
                        trace={trace}
                        index={index}
                        autoFocusNote={autoFocusNote}
                        onCardClick={onCardClick}
                        onUpdateNote={onUpdateNote}
                        onRemove={onRemove}
                        onRelocate={onRelocate}
                        onEnterGroup={onEnterGroup}
                        showEnterGroup={showEnterGroup}
                    />
                </LazyRender>

                {/* Nesting Drop Zone Overlay */}
                {showEnterGroup && (
                    <div 
                        ref={setNestingRef} 
                        className={`nesting-drop-zone ${isDragOverNesting ? 'active' : ''} ${!canNest ? 'disabled' : ''}`}
                    >
                        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
                            <NestingIcon />
                            {isDragOverNesting && (
                                <span className="nesting-label">
                                    Move to Child
                                </span>
                            )}
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
});

import { ListIcon, PlusIcon, NestingIcon, BackIcon, BackArrowIcon, ForwardArrowIcon, SearchIcon } from './icons';
import { TreeList } from './TreeList';
import FloatCanvas from './FloatCanvas';
import { useNavigationHistory } from '../hooks/useNavigationHistory';

const ToParentButton: React.FC<{ onToParent: () => void }> = ({ onToParent }) => {
    const { setNodeRef, isOver } = useDroppable({
        id: 'back-button-drop-target',
        data: { type: 'back-button' }
    });

    const { active } = useDndContext();
    const isDraggingAny = !!active;

    return (
        <button
            ref={setNodeRef}
            className={`back-button ${isDraggingAny ? 'drop-active' : ''} ${isOver ? 'drop-over' : ''}`}
            onClick={onToParent}
            style={{
                zIndex: isDraggingAny ? 1000 : 1,
                position: 'relative',
                padding: '4px 12px',
                borderRadius: '4px',
                transition: 'all 0.2s ease',
                border: isDraggingAny
                    ? `2px dashed ${isOver ? 'var(--vscode-button-foreground)' : 'var(--vscode-button-background)'}`
                    : '1px solid transparent',
                transform: isOver ? 'scale(1.1)' : 'scale(1)',
                background: isOver
                    ? 'var(--vscode-button-background)'
                    : isDraggingAny ? 'var(--vscode-input-background)' : undefined,
                color: isOver ? 'var(--vscode-button-foreground)' : undefined,
                boxShadow: isOver ? '0 0 15px rgba(0,0,0,0.5)' : 'none',
            }}
        >
            <span style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                {isOver ? '📥' : <BackIcon />}
                <span>{isOver ? 'Drop to Move to Parent Level' : 'To Parent'}</span>
            </span>
        </button>
    );
};

const StoryboardContent: React.FC = () => {
    // Cached state: hydrated synchronously from vscode.getState(), debounced save on change
    const [traces, setTraces] = useWebviewState<TracePoint[]>('traces', []);
    const [treeName, setTreeName] = useWebviewState<string>('treeName', 'Trace');
    const [currentGroupId, setCurrentGroupId] = useWebviewState<string | null>('currentGroupId', null);
    const [currentDepth, setCurrentDepth] = useWebviewState<number>('currentDepth', 0);
    const [breadcrumb, setBreadcrumb] = useWebviewState<string>('breadcrumb', '');
    const [treeList, setTreeList] = useWebviewState<{ id: string; name: string; active: boolean }[]>('treeList', []);
    const [allTrees, setAllTrees] = useState<TraceTree[] | null>(null);
    const [activeTreeId, setActiveTreeId] = useWebviewState<string>('activeTreeId', '');

    const entryIsValid = useCallback(
        (entry: NavigationHistoryEntry) => isNavEntryValid(entry, treeList, activeTreeId, traces),
        [treeList, activeTreeId, traces],
    );

    const { canGoBack, canGoForward, pushNavigation, goBack, goForward } = useNavigationHistory(entryIsValid);

    // Ref so the stable [] useEffect below always calls the latest pushNavigation/currentNavEntry
    // without re-subscribing the message listener on every render.
    const jumpToFadedTraceRef = useRef<((groupId: string | null, focusId: string) => void) | null>(null);
    const pendingNavRef = useRef<PendingNavScope | null>(null);
    const lastSyncedScopeRef = useRef<{ treeId: string; groupId: string | null }>({
        treeId: activeTreeId,
        groupId: currentGroupId,
    });

    // Ephemeral state (not worth caching across tab switches)
    const [focusedId, setFocusedId] = useState<string | undefined>();
    const [pendingFocusId, setPendingFocusId] = useState<string | null>(null);
    const [isEditingTitle, setIsEditingTitle] = useState(false);
    const [titleInputValue, setTitleInputValue] = useState('');
    const [viewMode, setViewMode] = useState<'trace' | 'list'>('trace');
    const [activeId, setActiveId] = useState<string | null>(null);
    const [isFloating, setIsFloating] = useState(false);

    // Fix race condition in saveTitle
    const isEditingRef = useRef(false);

    const sensors = useSensors(
        useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    );

    // Derive visible traces from the full tree based on currentGroupId
    const visibleTraces = useMemo(() => {
        if (currentGroupId === null) { return traces; }
        const group = findTraceById(currentGroupId, traces);
        return group?.children ?? [];
    }, [traces, currentGroupId]);

    const visibleTraceIds = useMemo(() => visibleTraces.map(t => t.id), [visibleTraces]);

    const activeIndex = activeId ? visibleTraces.findIndex(item => item.id === activeId) : null;
    const activeTrace = activeId ? visibleTraces.find(item => item.id === activeId) : null;

    const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    const stopKeepCenteredRef = useRef<(() => void) | null>(null);

    const scrollToCard = useCallback((id: string) => {
        stopKeepCenteredRef.current?.();
        stopKeepCenteredRef.current = null;
        const el = document.getElementById(`trace-card-${id}`);
        if (!el) { return; }
        const dist = Math.abs(el.getBoundingClientRect().top);
        const behavior: ScrollBehavior = dist > 1500 ? 'instant' : 'smooth';
        el.scrollIntoView({ behavior, block: 'center' });
        // Cards above the target are lazy placeholders that grow once they
        // scroll into view, pushing the target off-centre; re-centre until settled.
        stopKeepCenteredRef.current = keepCentered(el, el.parentElement, behavior);
    }, []);

    useEffect(() => () => { stopKeepCenteredRef.current?.(); }, []);

    // Storyboard owns the sole extension→webview message subscription.
    useEffect(() => {
        const listener = (event: MessageEvent<ExtensionToWebviewMessage>) => {
            const message = event.data;
            if (!message || typeof message.type !== 'string') { return; }
            switch (message.type) {
                case 'syncWorkspace': {
                    const payload = message.payload;
                    setTraces(prev => reconcileTraces(prev, payload.traces));
                    setTreeName(payload.treeName || 'Trace');
                    setCurrentGroupId(payload.activeGroupId);
                    setCurrentDepth(payload.activeDepth);
                    setBreadcrumb(payload.breadcrumb);
                    setTreeList(payload.treeList);
                    if (payload.treeId) {
                        setActiveTreeId(payload.treeId);
                    }

                    const nextTreeId = payload.treeId || lastSyncedScopeRef.current.treeId;
                    const scopeChanged =
                        nextTreeId !== lastSyncedScopeRef.current.treeId ||
                        payload.activeGroupId !== lastSyncedScopeRef.current.groupId;
                    lastSyncedScopeRef.current = {
                        treeId: nextTreeId,
                        groupId: payload.activeGroupId,
                    };

                    const rawPending = pendingNavRef.current;
                    const activePending = rawPending && (Date.now() - rawPending.timestamp) < PENDING_NAV_TTL_MS
                        ? rawPending
                        : null;
                    if (!activePending && rawPending) {
                        pendingNavRef.current = null;
                    }

                    if (activePending && activePending.treeId === nextTreeId && activePending.groupId === payload.activeGroupId) {
                        pendingNavRef.current = null;
                        if (payload.focusId) {
                            setFocusedId(payload.focusId);
                            setPendingFocusId(payload.focusId);
                        } else {
                            setFocusedId(activePending.focusId ?? undefined);
                        }
                    } else if (payload.focusId) {
                        setFocusedId(payload.focusId);
                        setPendingFocusId(payload.focusId);
                    } else if (scopeChanged && !activePending) {
                        setFocusedId(undefined);
                    }
                    break;
                }
                case 'focusCard': {
                    const cardId = message.id;
                    setFocusedId(cardId ?? undefined);
                    if (cardId) {
                        if (scrollTimerRef.current) { clearTimeout(scrollTimerRef.current); }
                        scrollTimerRef.current = setTimeout(() => {
                            scrollTimerRef.current = undefined;
                            requestAnimationFrame(() => {
                                requestAnimationFrame(() => { scrollToCard(cardId); });
                            });
                        }, 200);
                    }
                    break;
                }
                case 'allTreesData': {
                    setAllTrees(message.payload.trees);
                    break;
                }
                case 'jumpToFadedTrace': {
                    jumpToFadedTraceRef.current?.(message.groupId, message.focusId);
                    break;
                }
                case 'minimapLayout': {
                    const root = document.documentElement.style;
                    root.setProperty('--float-card-width', `${message.cardWidth}px`);
                    root.setProperty('--float-col-gap', `${message.columnGap}px`);
                    break;
                }
                default: {
                    const _exhaustive: never = message;
                    void _exhaustive;
                }
            }
        };
        window.addEventListener('message', listener);
        return () => {
            window.removeEventListener('message', listener);
            if (scrollTimerRef.current) { clearTimeout(scrollTimerRef.current); }
        };
    }, [scrollToCard, setActiveTreeId, setBreadcrumb, setCurrentDepth, setCurrentGroupId, setTraces, setTreeList, setTreeName]);

    // Tell the extension we're ready to receive data and get the initial tree list
    useEffect(() => {
        postMessage({ command: 'ready' });
    }, []);

    // Ctrl+Z / Cmd+Z restores the most recently removed card. Text fields keep
    // their native undo: the extension only handles the shortcut outside them.
    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if ((e.key === 'z' || e.key === 'Z') && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
                const target = e.target as HTMLElement | null;
                if (target?.closest('input, textarea, [contenteditable="true"]')) { return; }
                e.preventDefault();
                postMessage({ command: 'undoRemoveTrace' });
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, []);

    // Scroll to a newly created card
    useEffect(() => {
        if (!pendingFocusId) { return; }
        setPendingFocusId(null);
        if (scrollTimerRef.current) { clearTimeout(scrollTimerRef.current); }
        scrollTimerRef.current = setTimeout(() => {
            scrollTimerRef.current = undefined;
            requestAnimationFrame(() => {
                requestAnimationFrame(() => { scrollToCard(pendingFocusId); });
            });
        }, 200);
    }, [pendingFocusId, scrollToCard]);

    const handleDragStart = useCallback((event: DragStartEvent) => {
        setActiveId(event.active.id as string);
    }, []);

    const handleDragEnd = useCallback((event: DragEndEvent) => {
        const { active, over } = event;
        setActiveId(null);
        if (!over) { return; }

        if (over.data.current?.type === 'back-button') {
            postMessage({ command: 'moveToParent', traceId: active.id as string });
            return;
        }

        const isNesting = over.data.current?.type === 'nesting-zone';
        const targetId = over.data.current?.targetId;
        if (isNesting && targetId && active.id !== targetId) {
            postMessage({ command: 'moveToChild', traceId: active.id as string, targetId: targetId });
            return;
        }

        if (active.id === over.id) { return; }

        // 1. Calculate purely for the extension message using current visible scope.
        const oldIndex = visibleTraces.findIndex(t => t.id === active.id);
        const newIndex = visibleTraces.findIndex(t => t.id === over.id);
        if (oldIndex < 0 || newIndex < 0) { return; }

        const messageOrder = arrayMove(visibleTraces, oldIndex, newIndex);

        // Notify extension so it can persist the new order.
        postMessage({
            command: 'reorderTraces',
            orderedIds: messageOrder.map(t => t.id),
        });

        // 2. Strict functional update — re-derive indices from `prev` so we never
        //    overwrite state that may have been updated by a background sync event
        //    while the drag was in progress.
        setTraces(prev => {
            if (currentGroupId === null) {
                // Root level: recalculate against `prev` directly.
                const prevOldIdx = prev.findIndex(t => t.id === active.id);
                const prevNewIdx = prev.findIndex(t => t.id === over.id);
                if (prevOldIdx < 0 || prevNewIdx < 0) { return prev; }
                return arrayMove(prev, prevOldIdx, prevNewIdx);
            }

            // Group level: recursively find the parent and swap its fresh children.
            const updateChildren = (list: TracePoint[]): TracePoint[] =>
                list.map(t => {
                    if (t.id === currentGroupId) {
                        const children = t.children || [];
                        const prevOldIdx = children.findIndex(c => c.id === active.id);
                        const prevNewIdx = children.findIndex(c => c.id === over.id);
                        if (prevOldIdx < 0 || prevNewIdx < 0) { return t; }
                        return { ...t, children: arrayMove(children, prevOldIdx, prevNewIdx) };
                    }
                    if (t.children?.length) {
                        return { ...t, children: updateChildren(t.children) };
                    }
                    return t;
                });
            return updateChildren(prev);
        });
    }, [visibleTraces, currentGroupId]);

    const handleUpdateNote = useCallback((id: string, note: string) => {
        // Recursively update note in the tree so child-level changes
        // produce new object references along the path → triggers re-render.
        const updateNoteInTree = (list: TracePoint[]): TracePoint[] => {
            let changed = false;
            const result = list.map(t => {
                if (changed) return t;
                if (t.id === id) {
                    changed = true;
                    return { ...t, note };
                }
                if (t.children?.length) {
                    const newChildren = updateNoteInTree(t.children);
                    if (newChildren !== t.children) {
                        changed = true;
                        return { ...t, children: newChildren };
                    }
                }
                return t;
            });
            return changed ? result : list;
        };
        setTraces(prev => updateNoteInTree(prev));
        postMessage({ command: 'updateNote', id, note });
    }, []);

    const handleRemove = useCallback((id: string) => {
        postMessage({ command: 'removeTrace', id });
    }, []);

    const handleRelocate = useCallback((id: string) => {
        postMessage({ command: 'relocateTrace', id });
    }, []);

    // Stable currentNavEntry: reads through a ref so the callback identity is
    // constant. This is the keystone of TraceCard memoization — handlers that
    // depend on currentNavEntry (handleCardClick, handleEnterGroup, …) stay
    // stable across focus changes, so SortableTraceCard's React.memo holds and
    // unrelated cards don't re-render on every click.
    const navStateRef = useRef({ activeTreeId, currentGroupId, focusedId });
    useLayoutEffect(() => {
        navStateRef.current = { activeTreeId, currentGroupId, focusedId };
    }, [activeTreeId, currentGroupId, focusedId]);

    const currentNavEntry = useCallback((): NavigationHistoryEntry => {
        const s = navStateRef.current;
        return resolveCurrentNavEntry(
            {
                treeId: s.activeTreeId,
                groupId: s.currentGroupId,
                focusId: s.focusedId ?? null,
            },
            pendingNavRef.current,
        );
    }, []);

    // Keep the ref current so the [] useEffect always calls the latest closure.
    useLayoutEffect(() => {
        jumpToFadedTraceRef.current = (groupId, focusId) => {
            pushNavigation(currentNavEntry());
            pendingNavRef.current = null;
            postMessage({ command: 'jumpToGroup', groupId, focusId });
        };
    }, [pushNavigation, currentNavEntry]);

    const executeHistoryNav = useCallback((entry: NavigationHistoryEntry) => {
        // Record pending target scope so rapid Back/Forward clicks (<50ms) before
        // syncWorkspace arrives never read stale activeTreeId/currentGroupId.
        pendingNavRef.current = {
            treeId: entry.treeId,
            groupId: entry.groupId,
            focusId: entry.focusId,
            timestamp: Date.now(),
        };
        navStateRef.current = {
            ...navStateRef.current,
            focusedId: entry.focusId ?? undefined,
        };
        // Apply the target's focus locally so the highlight updates immediately,
        // even when the extension wouldn't echo a focusCard back (e.g. focusId
        // is null, or the no-op switchTree/jumpToGroup path fires no events).
        setFocusedId(entry.focusId ?? undefined);
        postMessage({
            command: 'navigateToTrace',
            treeId: entry.treeId,
            groupId: entry.groupId,
            focusId: entry.focusId ?? '',
        });
        setViewMode('trace');
    }, []);

    const handleGoBack = useCallback(() => {
        const target = goBack(currentNavEntry(), entryIsValid);
        if (target) executeHistoryNav(target);
    }, [goBack, currentNavEntry, entryIsValid, executeHistoryNav]);

    const handleGoForward = useCallback(() => {
        const target = goForward(currentNavEntry(), entryIsValid);
        if (target) executeHistoryNav(target);
    }, [goForward, currentNavEntry, entryIsValid, executeHistoryNav]);

    const handleEnterGroup = useCallback((id: string) => {
        pushNavigation(currentNavEntry());
        pendingNavRef.current = null;
        postMessage({ command: 'enterGroup', id });
    }, [pushNavigation, currentNavEntry]);

    const handleToParent = useCallback(() => {
        pushNavigation(currentNavEntry());
        pendingNavRef.current = null;
        postMessage({ command: 'exitGroup' });
    }, [pushNavigation, currentNavEntry]);

    const handleFloatNavigate = useCallback((groupId: string | null, focusId: string) => {
        const cur = currentNavEntry();
        if (cur.groupId === groupId && cur.focusId === focusId) {
            setIsFloating(false);
            if (focusId) { scrollToCard(focusId); }
            return;
        }
        pushNavigation(cur);
        pendingNavRef.current = null;
        setIsFloating(false);
        postMessage({ command: 'jumpToGroup', groupId, focusId });
    }, [pushNavigation, currentNavEntry, scrollToCard]);

    const handleAddTrace = useCallback(() => {
        // Capture the pre-creation focus so Back returns there after the new
        // empty card becomes the live cursor (focusedId is set via syncWorkspace).
        pushNavigation(currentNavEntry());
        pendingNavRef.current = null;
        postMessage({ command: 'addEmptyTrace' });
    }, [pushNavigation, currentNavEntry]);

    // Unified card-click handler: every visit (empty card or code card) pushes
    // the previous state to the back stack, so Back/Forward can navigate the
    // sequence of visited cards. For code cards we also dispatch jumpToCode;
    // for empty cards we just take focus.
    const handleCardClick = useCallback((trace: TracePoint) => {
        // Re-clicking the focused card (to re-center the editor) is not a new visit.
        const cur = currentNavEntry();
        if (cur.focusId !== trace.id) {
            pushNavigation(cur);
        }
        if (pendingNavRef.current) {
            pendingNavRef.current = {
                ...pendingNavRef.current,
                focusId: trace.id,
                timestamp: Date.now(),
            };
        }
        navStateRef.current = { ...navStateRef.current, focusedId: trace.id };
        setFocusedId(trace.id);
        if (trace.filePath) {
            postMessage({
                command: 'jumpToCode',
                id: trace.id,
                filePath: trace.filePath,
                range: trace.lineRange ?? [0, 0],
            });
        }
    }, [pushNavigation, currentNavEntry]);

    // Title Editing
    const startEditingTitle = useCallback(() => {
        setTitleInputValue(treeName);
        isEditingRef.current = true;
        setIsEditingTitle(true);
    }, [treeName]);
    const saveTitle = useCallback(() => {
        if (!isEditingRef.current) return;
        isEditingRef.current = false;

        const newName = titleInputValue.trim();
        if (newName && newName !== treeName) {
            setTreeName(newName);
            postMessage({ command: 'renameTree', name: newName });
        }
        setIsEditingTitle(false);
    }, [titleInputValue, treeName]);

    const handleTitleKeyDown = useCallback((e: React.KeyboardEvent) => {
        if (e.nativeEvent.isComposing) { return; } // IME confirm, not a real Enter/Escape
        if (e.key === 'Enter') {
            saveTitle();
        } else if (e.key === 'Escape') {
            setIsEditingTitle(false);
        }
    }, [saveTitle]);

    // Tree Management Handlers
    const handleSwitchTree = useCallback((id: string) => {
        const cur = currentNavEntry();
        if (cur.treeId === id) {
            setViewMode('trace');
            return;
        }
        pushNavigation(cur);
        pendingNavRef.current = null;
        postMessage({ command: 'switchTree', id });
        setViewMode('trace');
    }, [pushNavigation, currentNavEntry]);

    const handleDeleteTree = useCallback((id: string) => {
        postMessage({ command: 'deleteTree', id });
    }, []);

    const handleCreateTree = useCallback((name: string) => {
        postMessage({ command: 'createTree', name });
        setViewMode('trace');
    }, []);

    const handleImportTrace = useCallback(() => {
        postMessage({ command: 'importTrace' });
        setViewMode('trace');
    }, []);

    const handleExportAllData = useCallback(() => {
        postMessage({ command: 'exportAllData' });
    }, []);

    const handleNavigateToTrace = useCallback((treeId: string, groupId: string | null, focusId: string) => {
        const cur = currentNavEntry();
        if (cur.treeId === treeId && cur.groupId === groupId && cur.focusId === focusId) {
            setViewMode('trace');
            return;
        }
        pushNavigation(cur);
        pendingNavRef.current = null;
        postMessage({ command: 'navigateToTrace', treeId, groupId, focusId });
        setViewMode('trace');
    }, [pushNavigation, currentNavEntry]);

    const handleRequestAllTrees = useCallback(() => {
        setAllTrees(null);
        postMessage({ command: 'requestAllTrees' });
    }, []);

    const handleCloseFloat = useCallback(() => setIsFloating(false), []);
    const handleCloseTreeList = useCallback(() => setViewMode('trace'), []);

    if (viewMode === 'list') {
        return (
            <TreeList
                trees={treeList}
                onSelect={handleSwitchTree}
                onCreate={handleCreateTree}
                onDelete={handleDeleteTree}
                onImport={handleImportTrace}
                onExport={handleExportAllData}
                onClose={handleCloseTreeList}
                allTreeData={allTrees}
                onNavigateToTrace={handleNavigateToTrace}
                onRequestAllTrees={handleRequestAllTrees}
            />
        );
    }

    const header = (
        <div className="storyboard-header">
            <button
                className="toolbar-btn list-btn"
                onClick={() => setViewMode('list')}
                data-tooltip="Manage Traces"
                data-tooltip-pos="bottom-left"
                style={{ marginRight: 8 }}
            >
                <ListIcon />
            </button>

            {/* Temporal navigation — always visible */}
            <button
                className="toolbar-btn nav-btn"
                onClick={handleGoBack}
                disabled={!canGoBack}
                data-tooltip="Go Back"
                data-tooltip-pos="bottom-left"
            >
                <BackArrowIcon />
            </button>
            <button
                className="toolbar-btn nav-btn"
                onClick={handleGoForward}
                disabled={!canGoForward}
                data-tooltip="Go Forward"
                data-tooltip-pos="bottom-left"
            >
                <ForwardArrowIcon />
            </button>

            {currentGroupId ? (
                // Group Navigation Header
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: 1, minWidth: 0 }}>
                    <ToParentButton onToParent={handleToParent} />
                    {breadcrumb && <span className="breadcrumb-label">📍 {breadcrumb}</span>}
                </div>
            ) : (
                // Root Level: Show Editable Tree Title
                <div className="tree-title-container">
                    {isEditingTitle ? (
                        <input
                            className="tree-title-input"
                            value={titleInputValue}
                            onChange={(e) => setTitleInputValue(e.target.value)}
                            onBlur={saveTitle}
                            onKeyDown={handleTitleKeyDown}
                            autoFocus
                        />
                    ) : (
                        <div
                            className="tree-title"
                            onClick={startEditingTitle}
                            data-tooltip="Click to rename trace"
                            data-tooltip-pos="bottom-right"
                        >
                            {treeName}
                        </div>
                    )}
                </div>
            )}
            
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginLeft: 'auto' }}>

                <button
                    className="toolbar-btn float-btn"
                    onClick={() => setIsFloating(true)}
                    data-tooltip="Search"
                    data-tooltip-pos="bottom-right"
                >
                    <SearchIcon />
                </button>
                <button
                    className="toolbar-btn add-btn"
                    onClick={handleAddTrace}
                    data-tooltip="Add Empty Note"
                    data-tooltip-pos="bottom-right"
                >
                    <PlusIcon />
                </button>
            </div>
        </div>
    );

    if (visibleTraces.length === 0) {
        return (
            <div className={`storyboard ${activeId ? 'is-dragging-any' : ''}`}>
                <DndContext sensors={sensors} collisionDetection={customCollisionDetection} onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
                    {header}
                    <div className="empty-state">
                        <div className="empty-icon">📌</div>
                        <p>{currentGroupId ? 'No child traces yet.' : 'No traces yet.'}</p>
                        <p className="empty-hint">
                            Select some code and press <kbd>Alt+C</kbd> (or <kbd>Opt+C</kbd>) <br />
                            or run <strong>TraceNotes: Collect Trace</strong>
                        </p>
                    </div>
                </DndContext>
                {isFloating && (
                    <FloatCanvas
                        traces={traces}
                        currentGroupId={currentGroupId}
                        focusedId={focusedId}
                        onNavigate={handleFloatNavigate}
                        onClose={handleCloseFloat}
                    />
                )}
            </div>
        );
    }

    return (
        <div className={`storyboard ${activeId ? 'is-dragging-any' : ''}`}>
            <DndContext sensors={sensors} collisionDetection={customCollisionDetection} onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
                {header}
                <SortableContext items={visibleTraceIds} strategy={verticalListSortingStrategy}>
                    <div className="trace-list">
                        {visibleTraces.map((trace, index) => (
                            <SortableTraceCard
                                key={trace.id}
                                trace={trace}
                                index={index}
                                isFocused={focusedId === trace.id}
                                autoFocusNote={
                                    pendingFocusId === trace.id
                                    && !trace.filePath
                                    && !trace.content
                                    && !trace.note
                                }
                                onCardClick={handleCardClick}
                                onUpdateNote={handleUpdateNote}
                                onRemove={handleRemove}
                                onRelocate={handleRelocate}
                                onEnterGroup={handleEnterGroup}
                                showEnterGroup={currentDepth < MAX_DEPTH - 1}
                                canNest={canNestTrace(currentDepth, activeTrace, trace.id)}
                            />
                        ))}
                    </div>
                </SortableContext>
                {/* dropAnimation={null}: overlay vanishes instantly on drop so the
                    re-rendered list takes over without a positional race condition. */}
                <DragOverlay dropAnimation={null}>
                    {activeId && activeTrace ? (
                        <div className="drag-overlay-active" style={{
                            opacity: 0.7, // 降低透明度，讓下方的 Drop Zone 可見
                            cursor: 'grabbing',
                            transform: 'scale(1.02)', // 稍微放大讓它有浮起來的感覺
                            boxShadow: '0 5px 15px rgba(0,0,0,0.3)'
                        }}>
                            <TraceCardPreview
                                trace={activeTrace}
                                index={activeIndex ?? 0}
                            />
                        </div>
                    ) : null}
                </DragOverlay>
            </DndContext>
            {isFloating && (
                <FloatCanvas
                    traces={traces}
                    currentGroupId={currentGroupId}
                    focusedId={focusedId}
                    onNavigate={handleFloatNavigate}
                    onClose={handleCloseFloat}
                />
            )}
        </div>
    );
};

const Storyboard: React.FC = () => (
    <VSCodeThemeProvider>
        <StoryboardContent />
    </VSCodeThemeProvider>
);

export default Storyboard;
