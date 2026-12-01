import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('vscode', () => import('./test/vscodeMock'));

import * as path from 'path';
import { Uri, workspace, config } from './test/vscodeMock';
import { StoryboardProvider } from './webviewProvider';
import type { TraceManager } from './traceManager';
import type { ExtensionToWebviewMessage, WebviewToExtensionMessage } from './types';

function createDeferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function createMockWebviewView() {
    let receiveHandler: ((msg: WebviewToExtensionMessage) => unknown) | undefined;
    let disposeHandler: (() => void) | undefined;
    const postedMessages: ExtensionToWebviewMessage[] = [];

    const webview = {
        options: {} as any,
        html: '',
        cspSource: 'vscode-webview://test-csp-source',
        asWebviewUri: vi.fn((uri: Uri) => Uri.parse(`vscode-webview-resource://${uri.fsPath}`)),
        postMessage: vi.fn(async (msg: ExtensionToWebviewMessage) => {
            postedMessages.push(msg);
            return true;
        }),
        onDidReceiveMessage: vi.fn((listener: (msg: WebviewToExtensionMessage) => unknown) => {
            receiveHandler = listener;
            return { dispose: vi.fn() };
        }),
    };

    const webviewView = {
        webview,
        onDidDispose: vi.fn((listener: () => void) => {
            disposeHandler = listener;
            return { dispose: vi.fn() };
        }),
    };

    return {
        webviewView: webviewView as any,
        webview,
        postedMessages,
        emitMessage: async (msg: WebviewToExtensionMessage) => {
            if (!receiveHandler) throw new Error('onDidReceiveMessage handler not registered');
            return await receiveHandler(msg);
        },
        dispose: () => {
            disposeHandler?.();
        },
    };
}

function createMockTraceManager(ensureReadyImpl?: () => Promise<void>) {
    const syncPayload = {
        treeId: 'tree-1',
        treeName: 'Main',
        traces: [],
        activeGroupId: null,
        activeDepth: 0,
        breadcrumb: '',
        treeList: [{ id: 'tree-1', name: 'Main', active: true }],
    };

    return {
        ensureReady: vi.fn(ensureReadyImpl ?? (async () => {})),
        getWorkspaceSyncPayload: vi.fn(() => syncPayload),
        syncPayload,
    };
}

describe('StoryboardProvider', () => {
    const extensionUri = Uri.file('/ext/tracenotes');
    const dummyContext = {} as any;
    const dummyToken = {} as any;

    beforeEach(() => {
        delete config.cardWidth;
        delete config.columnGap;
    });

    afterEach(() => {
        delete config.cardWidth;
        delete config.columnGap;
        vi.restoreAllMocks();
    });

    describe('resolveWebviewView security & resource roots', () => {
        it('enables scripts and restricts localResourceRoots strictly to dist/', () => {
            const tm = createMockTraceManager();
            const provider = new StoryboardProvider(extensionUri as any, tm as unknown as TraceManager, vi.fn());
            const mock = createMockWebviewView();

            provider.resolveWebviewView(mock.webviewView, dummyContext, dummyToken);

            expect(mock.webview.options.enableScripts).toBe(true);
            expect(mock.webview.options.localResourceRoots).toHaveLength(1);
            expect(mock.webview.options.localResourceRoots[0].fsPath).toBe(
                path.join(extensionUri.fsPath, 'dist'),
            );
        });

        it('renders HTML with strict CSP (default-src none, nonce script-src) and matching script nonce', () => {
            const tm = createMockTraceManager();
            const provider = new StoryboardProvider(extensionUri as any, tm as unknown as TraceManager, vi.fn());
            const mock = createMockWebviewView();

            provider.resolveWebviewView(mock.webviewView, dummyContext, dummyToken);

            const html = mock.webview.html;
            expect(html).toContain('http-equiv="Content-Security-Policy"');
            expect(html).toContain("default-src 'none';");
            expect(html).toContain(`style-src ${mock.webview.cspSource} 'unsafe-inline';`);

            const cspNonceMatch = html.match(/script-src 'nonce-([A-Za-z0-9_-]+)'/);
            const scriptTagMatch = html.match(/<script nonce="([A-Za-z0-9_-]+)" src="([^"]+)"/);

            expect(cspNonceMatch).not.toBeNull();
            expect(scriptTagMatch).not.toBeNull();
            // 24 random bytes encoded as base64url = 32 chars
            expect(cspNonceMatch![1]).toHaveLength(32);
            expect(scriptTagMatch![1]).toBe(cspNonceMatch![1]);
            expect(scriptTagMatch![2]).toContain(path.join('dist', 'webview.js'));
            expect(html).toContain(path.join('dist', 'webview.css'));
        });

        it('generates distinct cryptographic nonces across renders', () => {
            const tm = createMockTraceManager();
            const provider = new StoryboardProvider(extensionUri as any, tm as unknown as TraceManager, vi.fn());

            const nonces = new Set<string>();
            for (let i = 0; i < 5; i++) {
                const mock = createMockWebviewView();
                provider.resolveWebviewView(mock.webviewView, dummyContext, dummyToken);
                const match = mock.webview.html.match(/script-src 'nonce-([A-Za-z0-9_-]+)'/);
                expect(match).not.toBeNull();
                nonces.add(match![1]);
            }

            expect(nonces.size).toBe(5);
        });
    });

    describe('ensureReady() message gate', () => {
        it('blocks ready and command messages until traceManager.ensureReady() resolves', async () => {
            const deferred = createDeferred<void>();
            const tm = createMockTraceManager(() => deferred.promise);
            const onMessage = vi.fn();
            const provider = new StoryboardProvider(extensionUri as any, tm as unknown as TraceManager, onMessage);
            const mock = createMockWebviewView();

            provider.resolveWebviewView(mock.webviewView, dummyContext, dummyToken);

            const readyPending = mock.emitMessage({ command: 'ready' });
            const cmdPending = mock.emitMessage({ command: 'addEmptyTrace' });

            // Flush microtasks while ensureReady() is still pending
            await Promise.resolve();
            await Promise.resolve();

            expect(tm.ensureReady).toHaveBeenCalledTimes(2);
            expect(tm.getWorkspaceSyncPayload).not.toHaveBeenCalled();
            expect(mock.postedMessages).toEqual([]);
            expect(onMessage).not.toHaveBeenCalled();

            // Resolve initialization and allow gated handlers to run
            deferred.resolve();
            await Promise.all([readyPending, cmdPending]);

            expect(tm.getWorkspaceSyncPayload).toHaveBeenCalledTimes(1);
            expect(mock.postedMessages).toEqual([
                { type: 'syncWorkspace', payload: tm.syncPayload },
                { type: 'minimapLayout', cardWidth: 380, columnGap: 60 },
            ]);
            expect(onMessage).toHaveBeenCalledTimes(1);
            expect(onMessage).toHaveBeenCalledWith({ command: 'addEmptyTrace' });
        });

        it('does not forward ready to onMessage', async () => {
            const tm = createMockTraceManager();
            const onMessage = vi.fn();
            const provider = new StoryboardProvider(extensionUri as any, tm as unknown as TraceManager, onMessage);
            const mock = createMockWebviewView();

            provider.resolveWebviewView(mock.webviewView, dummyContext, dummyToken);
            await mock.emitMessage({ command: 'ready' });

            expect(onMessage).not.toHaveBeenCalled();
            expect(mock.postedMessages).toHaveLength(2);
        });
    });

    describe('view lifecycle & postMessage', () => {
        it('ignores postMessage before resolve and after dispose', () => {
            const tm = createMockTraceManager();
            const provider = new StoryboardProvider(extensionUri as any, tm as unknown as TraceManager, vi.fn());

            // Before resolve: safe no-op
            expect(() => provider.postMessage({ type: 'focusCard', id: null })).not.toThrow();

            const mock = createMockWebviewView();
            provider.resolveWebviewView(mock.webviewView, dummyContext, dummyToken);
            provider.postMessage({ type: 'focusCard', id: 'c1' });
            expect(mock.postedMessages).toEqual([{ type: 'focusCard', id: 'c1' }]);

            mock.dispose();
            expect(provider._view).toBeUndefined();
            provider.postMessage({ type: 'focusCard', id: 'c2' });
            expect(mock.postedMessages).toEqual([{ type: 'focusCard', id: 'c1' }]);
        });

        it('disposes onDidReceiveMessage and onDidDispose subscriptions on view disposal', () => {
            const tm = createMockTraceManager();
            const provider = new StoryboardProvider(extensionUri as any, tm as unknown as TraceManager, vi.fn());
            const mock = createMockWebviewView();

            provider.resolveWebviewView(mock.webviewView, dummyContext, dummyToken);

            const msgDisposable = mock.webview.onDidReceiveMessage.mock.results[0].value;
            const disposeDisposable = mock.webviewView.onDidDispose.mock.results[0].value;

            expect(msgDisposable.dispose).not.toHaveBeenCalled();
            expect(disposeDisposable.dispose).not.toHaveBeenCalled();

            mock.dispose();

            expect(msgDisposable.dispose).toHaveBeenCalledTimes(1);
            expect(disposeDisposable.dispose).toHaveBeenCalledTimes(1);
        });
    });

    describe('postMinimapLayout()', () => {
        it('uses defaults (380, 60) when settings are unset or non-finite', () => {
            const tm = createMockTraceManager();
            const provider = new StoryboardProvider(extensionUri as any, tm as unknown as TraceManager, vi.fn());
            const mock = createMockWebviewView();
            provider.resolveWebviewView(mock.webviewView, dummyContext, dummyToken);

            const getConfigSpy = vi.spyOn(workspace, 'getConfiguration');

            provider.postMinimapLayout();
            expect(getConfigSpy).toHaveBeenCalledWith('tracenotes.minimap');
            expect(mock.postedMessages.at(-1)).toEqual({
                type: 'minimapLayout',
                cardWidth: 380,
                columnGap: 60,
            });

            config.cardWidth = Number.NaN;
            config.columnGap = Number.POSITIVE_INFINITY;
            provider.postMinimapLayout();
            expect(mock.postedMessages.at(-1)).toEqual({
                type: 'minimapLayout',
                cardWidth: 380,
                columnGap: 60,
            });

            config.cardWidth = '500';
            config.columnGap = null;
            provider.postMinimapLayout();
            expect(mock.postedMessages.at(-1)).toEqual({
                type: 'minimapLayout',
                cardWidth: 380,
                columnGap: 60,
            });
        });

        it('clamps cardWidth to [200, 1000] and columnGap to [56, 400]', () => {
            const tm = createMockTraceManager();
            const provider = new StoryboardProvider(extensionUri as any, tm as unknown as TraceManager, vi.fn());
            const mock = createMockWebviewView();
            provider.resolveWebviewView(mock.webviewView, dummyContext, dummyToken);

            // Below minimums
            config.cardWidth = 50;
            config.columnGap = 10;
            provider.postMinimapLayout();
            expect(mock.postedMessages.at(-1)).toEqual({
                type: 'minimapLayout',
                cardWidth: 200,
                columnGap: 56,
            });

            // Above maximums
            config.cardWidth = 2500;
            config.columnGap = 999;
            provider.postMinimapLayout();
            expect(mock.postedMessages.at(-1)).toEqual({
                type: 'minimapLayout',
                cardWidth: 1000,
                columnGap: 400,
            });

            // Exact boundaries
            config.cardWidth = 200;
            config.columnGap = 56;
            provider.postMinimapLayout();
            expect(mock.postedMessages.at(-1)).toEqual({
                type: 'minimapLayout',
                cardWidth: 200,
                columnGap: 56,
            });

            config.cardWidth = 1000;
            config.columnGap = 400;
            provider.postMinimapLayout();
            expect(mock.postedMessages.at(-1)).toEqual({
                type: 'minimapLayout',
                cardWidth: 1000,
                columnGap: 400,
            });

            // Valid mid-range values
            config.cardWidth = 520;
            config.columnGap = 128;
            provider.postMinimapLayout();
            expect(mock.postedMessages.at(-1)).toEqual({
                type: 'minimapLayout',
                cardWidth: 520,
                columnGap: 128,
            });
        });
    });
});
