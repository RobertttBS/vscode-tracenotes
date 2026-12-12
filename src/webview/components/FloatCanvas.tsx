import React, { useEffect, useLayoutEffect, useRef, useCallback, useState, useMemo } from 'react';
import { TracePoint } from '../../types';
import { parseQuery, matchTrace, collectHighlightTargets } from '../utils/search';
import { flattenTraces, highlightMatches, getHighlightSpans, mapSpansToNodeOffsets } from '../utils/canvasHelpers';
import { HighlightedCode, mapLanguage } from './HighlightedCode';
import MarkdownNote from './MarkdownNote';
import { useVSCodeTheme } from '../hooks/useVSCodeTheme';

export { flattenTraces, highlightMatches };

const INITIAL_SCALE = 0.6;
const MIN_SCALE = 0.15;
const MAX_SCALE = 1.5;
const PAN_MARGIN = 100; // px of canvas content always kept within the viewport
const SEARCH_HIGHLIGHT_NAME = 'float-search-highlight';
// A search match never spans two of these.
const HIGHLIGHT_BLOCKS = 'p, li, td, th, h1, h2, h3, h4, h5, h6, pre, .float-card-note, .float-card-code';

const FLOAT_CODE_STYLE: React.CSSProperties = {
    padding: 0,
    fontSize: '11px',
    lineHeight: '1.4',
    borderRadius: 0,
    background: 'none',
    border: 'none',
    overflow: 'visible',
};

interface FloatCanvasProps {
    traces: TracePoint[];
    currentGroupId: string | null;
    focusedId?: string;
    onNavigate: (groupId: string | null, focusId: string) => void;
    onClose: () => void;
}

// ─── FloatCard ────────────────────────────────────────────────────────────────

export interface FloatCardTrace {
    id: string;
    filePath: string;
    content: string;
    lang?: string;
    note: string;
    highlight?: TracePoint['highlight'];
}

interface FloatCardProps {
    trace: FloatCardTrace;
    parentId: string | null;
    onNavigate: (groupId: string | null, focusId: string) => void;
    highlightTargets?: string[];
    idPrefix?: string;
    headerSlot?: React.ReactNode;
    isActive?: boolean;
    /** Syntax-highlight code and render the note as markdown. `highlightTargets` is then not applied
     *  by the card: FloatCanvas paints matches with the CSS Custom Highlight API. */
    rich?: boolean;
}

export const FloatCard: React.FC<FloatCardProps> = React.memo(({ trace, parentId, onNavigate, highlightTargets, idPrefix = 'float-card', headerSlot, isActive, rich }) => {
    const fileName = trace.filePath ? trace.filePath.replace(/\\/g, '/').split('/').pop() ?? trace.filePath : '';

    const classNames = [
        'float-card',
        trace.highlight ?? '',
    ].filter(Boolean).join(' ');

    return (
        <div
            id={`${idPrefix}-${trace.id}`}
            className={classNames}
            onClick={(e) => {
                e.stopPropagation();
                onNavigate(parentId, trace.id);
            }}
        >
            <div className="float-card-active-gutter">
                {isActive && <span className="float-card-active-arrow">▶</span>}
            </div>
            {headerSlot}
            {fileName && (
                <div className="float-card-filename">{fileName}</div>
            )}
            {trace.content && (
                rich ? (
                    <div className="float-card-code">
                        <HighlightedCode
                            content={trace.content}
                            lang={mapLanguage(trace.lang ?? '')}
                            customStyle={FLOAT_CODE_STYLE}
                        />
                    </div>
                ) : (
                    <pre className="float-card-code"><code>
                        {highlightTargets?.length ? highlightMatches(trace.content, highlightTargets) : trace.content}
                    </code></pre>
                )
            )}
            {trace.note && (
                rich ? (
                    <MarkdownNote
                        note={trace.note}
                        className="float-card-note"
                    />
                ) : (
                    <div className="float-card-note">
                        {highlightTargets?.length ? highlightMatches(trace.note, highlightTargets) : trace.note}
                    </div>
                )
            )}
        </div>
    );
});

// ─── FloatTree ────────────────────────────────────────────────────────────────

interface FloatTreeProps {
    traces: TracePoint[];
    parentId: string | null;
    onNavigate: (groupId: string | null, focusId: string) => void;
    focusedId?: string;
}

const FloatTree: React.FC<FloatTreeProps> = React.memo(({ traces, parentId, onNavigate, focusedId }) => {
    return (
        <>
            {traces.map((trace) => {
                return (
                    <div key={trace.id} className="float-trace-group">
                        <FloatCard
                            trace={trace}
                            parentId={parentId}
                            onNavigate={onNavigate}
                            isActive={trace.id === focusedId}
                            rich
                        />
                        {trace.children && trace.children.length > 0 && (
                            <div className="float-children">
                                <FloatTree
                                    traces={trace.children}
                                    parentId={trace.id}
                                    onNavigate={onNavigate}
                                    focusedId={focusedId}
                                />
                            </div>
                        )}
                    </div>
                );
            })}
        </>
    );
});

// ─── FloatCanvas ──────────────────────────────────────────────────────────────

const FloatCanvas: React.FC<FloatCanvasProps> = ({ traces, currentGroupId, focusedId, onNavigate, onClose }) => {
    const overlayRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLDivElement>(null);
    const panRef = useRef({ x: 20, y: 20 });
    const scaleRef = useRef(INITIAL_SCALE);
    const isDraggingRef = useRef(false);
    const dragStartRef = useRef({ x: 0, y: 0, panX: 0, panY: 0 });
    const dimCacheRef = useRef({ vw: 0, vh: 0, canvasW: 0, canvasH: 0 });
    const rafIdRef = useRef<number | null>(null);

    const [searchQuery, setSearchQuery] = useState('');
    const searchQueryRef = useRef(searchQuery);
    searchQueryRef.current = searchQuery;
    const searchInputRef = useRef<HTMLInputElement>(null);
    // Tree view to restore when the search is cleared
    const treeViewRef = useRef<{ x: number; y: number; scale: number } | null>(null);

    // Keyed on the trimmed text: typing a space must not reset the results view
    const trimmedQuery = searchQuery.trim();
    const parsedQuery = useMemo(() => trimmedQuery ? parseQuery(trimmedQuery) : null, [trimmedQuery]);

    const flattenedTraces = useMemo(() => flattenTraces(traces), [traces]);

    const filteredCards = useMemo(() => {
        if (!parsedQuery) { return null; }
        return flattenedTraces.filter(({ trace }) =>
            matchTrace(parsedQuery, (trace.note ?? '') + '\n' + (trace.content ?? ''))
        );
    }, [parsedQuery, flattenedTraces]);

    const isLight = useVSCodeTheme();

    const highlightTargets = useMemo(() => {
        if (!parsedQuery) return [];
        return collectHighlightTargets(parsedQuery);
    }, [parsedQuery]);

    const applyTransform = useCallback(() => {
        if (canvasRef.current) {
            canvasRef.current.style.transform =
                `translate(${panRef.current.x}px, ${panRef.current.y}px) scale(${scaleRef.current})`;
        }
    }, []);

    const updateDimCache = useCallback(() => {
        if (!overlayRef.current || !canvasRef.current) { return; }
        dimCacheRef.current = {
            vw: overlayRef.current.offsetWidth,
            vh: overlayRef.current.offsetHeight,
            canvasW: canvasRef.current.offsetWidth,
            canvasH: canvasRef.current.offsetHeight,
        };
    }, []);

    const clampPan = useCallback(() => {
        const { vw, vh, canvasW, canvasH } = dimCacheRef.current;
        const cw = canvasW * scaleRef.current;
        const ch = canvasH * scaleRef.current;
        panRef.current.x = Math.min(vw - PAN_MARGIN, Math.max(PAN_MARGIN - cw, panRef.current.x));
        panRef.current.y = Math.min(vh - PAN_MARGIN, Math.max(PAN_MARGIN - ch, panRef.current.y));
    }, []);

    const scheduleDraw = useCallback(() => {
        if (rafIdRef.current !== null) { return; }
        rafIdRef.current = requestAnimationFrame(() => {
            rafIdRef.current = null;
            clampPan();
            applyTransform();
        });
    }, [clampPan, applyTransform]);

    // Center on the last focused card (or current level) after first render
    useEffect(() => {
        applyTransform();

        // rAF ensures the browser has painted the scaled canvas before we measure
        requestAnimationFrame(() => {
            // Populate dimension cache once the canvas is fully laid out
            updateDimCache();

            if (!overlayRef.current) { return; }

            // Prefer centering on the active (last focused) card; fall back to current group level
            let target: HTMLElement | null = null;
            if (focusedId) {
                target = document.getElementById(`float-card-${focusedId}`);
            }
            if (!target && currentGroupId) {
                // Find the parent card, then its .float-children container (= the active level)
                const parentCard = document.getElementById(`float-card-${currentGroupId}`);
                if (parentCard) {
                    const groupDiv = parentCard.parentElement;
                    const childrenContainer = groupDiv?.querySelector(':scope > .float-children') as HTMLElement | null;
                    target = childrenContainer ?? parentCard;
                }
            }
            if (!target) { return; }

            // Use getBoundingClientRect for accurate post-transform positions
            const overlayRect = overlayRef.current.getBoundingClientRect();
            const targetRect = target.getBoundingClientRect();

            const vw = overlayRect.width;
            const vh = overlayRect.height;

            // Shift pan so target center lands at overlay center
            const targetCenterX = targetRect.left - overlayRect.left + targetRect.width / 2;
            const targetCenterY = targetRect.top - overlayRect.top + targetRect.height / 2;

            panRef.current.x += vw / 2 - targetCenterX;
            panRef.current.y += vh / 2 - targetCenterY;
            applyTransform();
        });
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Keep dimension cache fresh on viewport resize (debounced — resize fires continuously)
    useEffect(() => {
        let t: ReturnType<typeof setTimeout>;
        const onResize = () => { clearTimeout(t); t = setTimeout(updateDimCache, 100); };
        window.addEventListener('resize', onResize);
        return () => { window.removeEventListener('resize', onResize); clearTimeout(t); };
    }, [updateDimCache]);

    // Cancel any pending rAF on unmount
    useEffect(() => {
        return () => { if (rafIdRef.current !== null) { cancelAnimationFrame(rafIdRef.current); } };
    }, []);

    // Escape key: first clear search, then close
    useEffect(() => {
        const handler = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                if (searchQueryRef.current) {
                    setSearchQuery('');
                } else {
                    onClose();
                }
            }
        };
        window.addEventListener('keydown', handler);
        return () => window.removeEventListener('keydown', handler);
    }, [onClose]);

    // Auto-focus search input on mount
    useEffect(() => {
        searchInputRef.current?.focus();
    }, []);

    const hasResults = !!filteredCards?.length;

    // Search results share the tree's canvas. Each new query starts centred under the
    // search bar at the current scale; clearing it restores the tree's pan and scale.
    useLayoutEffect(() => {
        if (parsedQuery) {
            treeViewRef.current ??= { ...panRef.current, scale: scaleRef.current };
            updateDimCache();
            const { vw, canvasW } = dimCacheRef.current;
            panRef.current = { x: (vw - canvasW * scaleRef.current) / 2, y: 60 };
        } else if (treeViewRef.current) {
            const { x, y, scale } = treeViewRef.current;
            panRef.current = { x, y };
            scaleRef.current = scale;
            treeViewRef.current = null;
        }
    // hasResults: the canvas may only mount after the query, when trace data changes
    }, [parsedQuery, hasResults, updateDimCache]);

    // Apply transform imperatively so React re-renders (e.g. focusedId / traces updates)
    // never clobber the user's pan/zoom. Declared after the effect above on purpose.
    useLayoutEffect(() => {
        applyTransform();
    }, [parsedQuery, filteredCards, applyTransform]);

    // Refresh dimension cache when the canvas content changes
    useEffect(() => {
        const raf = requestAnimationFrame(() => updateDimCache());
        return () => cancelAnimationFrame(raf);
    }, [filteredCards, traces, updateDimCache]);

    // Highlight search matches in rich results via CSS Custom Highlight API without mutating DOM
    useEffect(() => {
        const highlights = typeof CSS !== 'undefined'
            ? (CSS.highlights as (HighlightRegistry & { set(key: string, value: Highlight): unknown; delete(key: string): boolean }) | undefined)
            : undefined;
        if (!highlights || typeof Highlight === 'undefined') {
            return;
        }
        if (!filteredCards?.length || !highlightTargets.length || !canvasRef.current) {
            highlights.delete(SEARCH_HIGHLIGHT_NAME);
            return;
        }

        const ranges: Range[] = [];
        const blocks = new Map<Element, Text[]>();
        canvasRef.current.querySelectorAll('.float-card-code, .float-card-note').forEach((el) => {
            const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            let node: Node | null;
            while ((node = walker.nextNode())) {
                const block = node.parentElement!.closest(HIGHLIGHT_BLOCKS)!;
                const nodes = blocks.get(block);
                if (nodes) { nodes.push(node as Text); } else { blocks.set(block, [node as Text]); }
            }
        });
        for (const nodes of blocks.values()) {
            const spans = getHighlightSpans(nodes.map(n => n.data).join(''), highlightTargets);
            if (!spans.length) { continue; }
            const lengths = nodes.map(n => n.length);
            for (const { startNode, startOffset, endNode, endOffset } of mapSpansToNodeOffsets(lengths, spans)) {
                const range = document.createRange();
                range.setStart(nodes[startNode], startOffset);
                range.setEnd(nodes[endNode], endOffset);
                ranges.push(range);
            }
        }

        if (ranges.length > 0) {
            highlights.set(SEARCH_HIGHLIGHT_NAME, new Highlight(...ranges));
        } else {
            highlights.delete(SEARCH_HIGHLIGHT_NAME);
        }

        return () => {
            highlights.delete(SEARCH_HIGHLIGHT_NAME);
        };
    }, [highlightTargets, filteredCards, isLight]);

    const handleWheel = useCallback((e: React.WheelEvent) => {
        e.preventDefault();
        if (!canvasRef.current) { return; } // "No results": nothing to pan or zoom
        if (e.ctrlKey || e.metaKey) {
            // Zoom toward cursor position
            const oldScale = scaleRef.current;
            const delta = e.deltaY > 0 ? 0.97 : 1.03;
            const newScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, oldScale * delta));
            const ratio = newScale / oldScale;
            panRef.current.x = e.clientX - (e.clientX - panRef.current.x) * ratio;
            panRef.current.y = e.clientY - (e.clientY - panRef.current.y) * ratio;
            scaleRef.current = newScale;
        } else if (e.shiftKey && e.deltaX === 0) {
            // Windows does not remap shift+scroll to horizontal; do it manually
            panRef.current.x -= e.deltaY;
        } else {
            panRef.current.x -= e.deltaX;
            panRef.current.y -= e.deltaY;
        }
        scheduleDraw();
    }, [scheduleDraw]);

    const handleMouseDown = useCallback((e: React.MouseEvent) => {
        if (!canvasRef.current) { return; }
        // Only initiate drag on the overlay background, not on cards or search UI
        if ((e.target as HTMLElement).closest('.float-card')) { return; }
        // Suppress Windows browser auto-scroll mode triggered by middle mouse button
        if (e.button === 1) { e.preventDefault(); }
        isDraggingRef.current = true;
        dragStartRef.current = {
            x: e.clientX,
            y: e.clientY,
            panX: panRef.current.x,
            panY: panRef.current.y,
        };
        if (overlayRef.current) {
            overlayRef.current.classList.add('dragging');
        }
    }, []);

    const handleMouseMove = useCallback((e: React.MouseEvent) => {
        if (!isDraggingRef.current) { return; }
        const dx = e.clientX - dragStartRef.current.x;
        const dy = e.clientY - dragStartRef.current.y;
        panRef.current.x = dragStartRef.current.panX + dx;
        panRef.current.y = dragStartRef.current.panY + dy;
        scheduleDraw();
    }, [scheduleDraw]);

    const stopDrag = useCallback(() => {
        isDraggingRef.current = false;
        if (overlayRef.current) {
            overlayRef.current.classList.remove('dragging');
        }
    }, []);

    return (
        <div
            ref={overlayRef}
            className="float-overlay"
            onWheel={handleWheel}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={stopDrag}
            onMouseLeave={stopDrag}
        >
            <button
                className="toolbar-btn float-close-btn"
                onClick={onClose}
                data-tooltip="Close (Esc)"
                data-tooltip-pos="bottom-right"
                aria-label="Close"
            >
                ✕
            </button>

            <div className="float-search-bar">
                <input
                    ref={searchInputRef}
                    className="float-search-input"
                    type="text"
                    placeholder='Search notes and code… (try: foo AND bar, "exact phrase", -exclude)'
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => e.stopPropagation()}
                />
                {searchQuery && (
                    <button
                        className="toolbar-btn float-search-clear"
                        onClick={() => { setSearchQuery(''); searchInputRef.current?.focus(); }}
                        onMouseDown={(e) => e.stopPropagation()}
                        aria-label="Clear search"
                    >
                        ✕
                    </button>
                )}
            </div>

            {filteredCards === null ? (
                // Distinct keys: without them React reuses one DOM node for canvas and
                // results, and the canvas's imperative transform leaks into the list.
                <div
                    key="canvas"
                    ref={canvasRef}
                    className="float-canvas"
                >
                    <FloatTree traces={traces} parentId={null} onNavigate={onNavigate} focusedId={focusedId} />
                </div>
            ) : filteredCards.length === 0 ? (
                <div className="float-search-empty">
                    No results for &ldquo;{searchQuery}&rdquo;
                </div>
            ) : (
                <div
                    key="results"
                    ref={canvasRef}
                    className="float-canvas float-search-results"
                >
                    {filteredCards.map(({ trace, parentId }) => (
                        <FloatCard key={trace.id} trace={trace} parentId={parentId} onNavigate={onNavigate} rich />
                    ))}
                </div>
            )}
        </div>
    );
};

export default FloatCanvas;
