import { describe, it, expect, vi } from 'vitest';
import { keepCentered, SETTLE_IDLE_MS, SETTLE_MAX_MS, USER_SCROLL_EVENTS, type KeepCenteredDeps } from './keepCentered';

/** Minimal stand-in for an HTMLElement: a mutable height and a scrollIntoView spy. */
interface FakeEl {
    offsetHeight: number;
    isConnected: boolean;
    scrollIntoView: ReturnType<typeof vi.fn>;
}

function fakeEl(height: number): FakeEl {
    return { offsetHeight: height, isConnected: true, scrollIntoView: vi.fn() };
}

const asEl = (f: FakeEl) => f as unknown as HTMLElement;

function harness() {
    let resizeCb: (() => void) | null = null;
    const observed: Element[] = [];
    const disconnect = vi.fn();
    const listeners = new Map<string, () => void>();
    let now = 0;
    let timers: { at: number; fn: () => void; id: number }[] = [];
    let nextId = 1;

    const deps: KeepCenteredDeps = {
        createResizeObserver: (cb) => {
            resizeCb = cb;
            return { observe: (t) => { observed.push(t); }, disconnect };
        },
        eventTarget: {
            addEventListener: (type, l) => { listeners.set(type, l); },
            removeEventListener: (type, l) => { if (listeners.get(type) === l) { listeners.delete(type); } },
        },
        setTimeout: (fn, ms) => { const id = nextId++; timers.push({ at: now + ms, fn, id }); return id; },
        clearTimeout: (h) => { timers = timers.filter(t => t.id !== h); },
    };

    const advance = (ms: number) => {
        const target = now + ms;
        for (;;) {
            const due = timers.filter(t => t.at <= target).sort((a, b) => a.at - b.at)[0];
            if (!due) { break; }
            now = due.at;
            timers = timers.filter(t => t !== due);
            due.fn();
        }
        now = target;
    };

    return {
        deps,
        observed,
        disconnect,
        listeners,
        advance,
        fireResize: () => resizeCb?.(),
    };
}

describe('keepCentered', () => {
    it('re-centres the target when content above it grows', () => {
        const h = harness();
        const el = fakeEl(150);
        const list = fakeEl(2000);
        keepCentered(asEl(el), asEl(list), 'smooth', h.deps);
        expect(h.observed).toEqual([el, list]);

        list.offsetHeight = 2140; // a placeholder above rendered taller
        h.fireResize();
        expect(el.scrollIntoView).toHaveBeenCalledTimes(1);
        expect(el.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    });

    it('ignores the initial observe() notification when nothing changed', () => {
        const h = harness();
        const el = fakeEl(150);
        const list = fakeEl(2000);
        keepCentered(asEl(el), asEl(list), 'instant', h.deps);
        h.fireResize();
        expect(el.scrollIntoView).not.toHaveBeenCalled();
    });

    it('stops as soon as the user interacts', () => {
        const h = harness();
        const el = fakeEl(150);
        const list = fakeEl(2000);
        keepCentered(asEl(el), asEl(list), 'smooth', h.deps);
        for (const type of USER_SCROLL_EVENTS) { expect(h.listeners.has(type)).toBe(true); }

        h.listeners.get('wheel')!();
        expect(h.disconnect).toHaveBeenCalledTimes(1);
        expect(h.listeners.size).toBe(0);

        list.offsetHeight = 2300;
        h.fireResize();
        expect(el.scrollIntoView).not.toHaveBeenCalled();
    });

    it('stops after the layout has been idle for SETTLE_IDLE_MS, extended by each correction', () => {
        const h = harness();
        const el = fakeEl(150);
        const list = fakeEl(2000);
        keepCentered(asEl(el), asEl(list), 'smooth', h.deps);

        h.advance(SETTLE_IDLE_MS - 100);
        list.offsetHeight = 2100;
        h.fireResize(); // re-arms the idle timer
        h.advance(SETTLE_IDLE_MS - 100);
        expect(h.disconnect).not.toHaveBeenCalled();

        h.advance(200);
        expect(h.disconnect).toHaveBeenCalledTimes(1);
    });

    it('never runs longer than SETTLE_MAX_MS even if the layout keeps changing', () => {
        const h = harness();
        const el = fakeEl(150);
        const list = fakeEl(2000);
        keepCentered(asEl(el), asEl(list), 'smooth', h.deps);

        for (let t = 0; t < SETTLE_MAX_MS; t += SETTLE_IDLE_MS / 2) {
            list.offsetHeight += 10;
            h.fireResize();
            h.advance(SETTLE_IDLE_MS / 2);
        }
        expect(h.disconnect).toHaveBeenCalledTimes(1);
    });

    it('stops when the target leaves the DOM, and the cancel function is idempotent', () => {
        const h = harness();
        const el = fakeEl(150);
        const list = fakeEl(2000);
        const cancel = keepCentered(asEl(el), asEl(list), 'smooth', h.deps);

        el.isConnected = false;
        list.offsetHeight = 2100;
        h.fireResize();
        expect(el.scrollIntoView).not.toHaveBeenCalled();
        expect(h.disconnect).toHaveBeenCalledTimes(1);

        cancel();
        expect(h.disconnect).toHaveBeenCalledTimes(1);
    });
});
