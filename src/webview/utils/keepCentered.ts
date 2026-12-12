/**
 * Keeps a card centred after a programmatic `scrollIntoView`.
 *
 * The trace list renders off-screen cards as fixed-height `LazyRender`
 * placeholders that swap in the real card once it intersects the viewport.
 * `scrollIntoView` computes its destination from the placeholder layout, so
 * any card between the old and new scroll position that renders taller than
 * its placeholder pushes the target down *after* the destination was fixed —
 * the target ends off-centre, sometimes off-screen. (IntersectionObserver's
 * `rootMargin` is ignored in cross-origin iframes such as VS Code webviews,
 * so cards only render once actually visible, i.e. mid-scroll.)
 *
 * This watches the list and the target for size changes during a short
 * settle window and re-issues the centring scroll each time. It stops as
 * soon as the user scrolls or interacts, so it never fights them.
 */

/** Stop correcting this long after the last size change. */
export const SETTLE_IDLE_MS = 800;
/** Hard cap on how long corrections may run. */
export const SETTLE_MAX_MS = 3000;

/** Window events that mean the user has taken over scrolling. */
export const USER_SCROLL_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

interface ResizeObserverLike {
    observe(target: Element): void;
    disconnect(): void;
}

interface EventTargetLike {
    addEventListener(type: string, listener: () => void, options?: AddEventListenerOptions): void;
    removeEventListener(type: string, listener: () => void, options?: EventListenerOptions): void;
}

export interface KeepCenteredDeps {
    createResizeObserver: (callback: () => void) => ResizeObserverLike;
    eventTarget: EventTargetLike;
    setTimeout: (fn: () => void, ms: number) => unknown;
    clearTimeout: (handle: unknown) => void;
}

const defaultDeps = (): KeepCenteredDeps => ({
    createResizeObserver: (cb) => new ResizeObserver(cb),
    eventTarget: window,
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (h) => window.clearTimeout(h as number),
});

/**
 * Re-centre `el` whenever it or `container` changes height, until the layout
 * settles, the cap is hit, or the user interacts. Returns a cancel function.
 */
export function keepCentered(
    el: HTMLElement,
    container: HTMLElement | null,
    behavior: ScrollBehavior,
    deps: KeepCenteredDeps = defaultDeps(),
): () => void {
    let active = true;
    let idleTimer: unknown;
    const heights = new Map<HTMLElement, number>();
    const watched = container && container !== el ? [el, container] : [el];
    for (const node of watched) { heights.set(node, node.offsetHeight); }

    const stop = () => {
        if (!active) { return; }
        active = false;
        observer.disconnect();
        deps.clearTimeout(idleTimer);
        deps.clearTimeout(maxTimer);
        for (const type of USER_SCROLL_EVENTS) {
            deps.eventTarget.removeEventListener(type, stop, { capture: true });
        }
    };

    const armIdle = () => {
        deps.clearTimeout(idleTimer);
        idleTimer = deps.setTimeout(stop, SETTLE_IDLE_MS);
    };

    const observer = deps.createResizeObserver(() => {
        if (!active || !el.isConnected) { stop(); return; }
        // ResizeObserver also fires once on observe(); only act on real changes.
        let changed = false;
        for (const node of watched) {
            const h = node.offsetHeight;
            if (h !== heights.get(node)) { heights.set(node, h); changed = true; }
        }
        if (!changed) { return; }
        el.scrollIntoView({ behavior, block: 'center' });
        armIdle();
    });

    for (const node of watched) { observer.observe(node); }
    for (const type of USER_SCROLL_EVENTS) {
        deps.eventTarget.addEventListener(type, stop, { capture: true, passive: true });
    }
    const maxTimer = deps.setTimeout(stop, SETTLE_MAX_MS);
    armIdle();

    return stop;
}
