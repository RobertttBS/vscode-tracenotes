import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockHost = vi.hoisted(() => {
    const createdTypes: { options: any; disposed: boolean }[] = [];
    const decorationCalls: { type: any; ranges: any[] }[] = [];
    let activeTextEditor: any = undefined;
    let visibleTextEditors: any[] = [];
    let onDidChangeActiveTextEditorCb: ((e: any) => void) | undefined;
    let onDidChangeVisibleTextEditorsCb: ((e: any[]) => void) | undefined;
    let onDidChangeTextDocumentCb: ((e: any) => void) | undefined;

    return {
        createdTypes,
        decorationCalls,
        get activeTextEditor() { return activeTextEditor; },
        set activeTextEditor(v) { activeTextEditor = v; },
        get visibleTextEditors() { return visibleTextEditors; },
        set visibleTextEditors(v) { visibleTextEditors = v; },
        setActiveCb: (cb: any) => { onDidChangeActiveTextEditorCb = cb; },
        setVisibleCb: (cb: any) => { onDidChangeVisibleTextEditorsCb = cb; },
        setDocChangeCb: (cb: any) => { onDidChangeTextDocumentCb = cb; },
        fireActive: (e: any) => onDidChangeActiveTextEditorCb?.(e),
        fireVisible: (e: any[]) => onDidChangeVisibleTextEditorsCb?.(e),
        fireDocChange: (e: any) => onDidChangeTextDocumentCb?.(e),
    };
});

vi.mock('vscode', async () => {
    const base = await import('./test/vscodeMock');
    return {
        ...base,
        ViewColumn: { One: 1 },
        TextEditorRevealType: { InCenter: 2 },
        MarkdownString: class {
            value: string;
            isTrusted: any;
            constructor(v = '') { this.value = v; }
            appendMarkdown(s: string) { this.value += s; }
        },
        commands: {
            registerCommand: () => ({ dispose() {} }),
            executeCommand: () => {},
        },
        workspace: {
            ...base.workspace,
            onDidChangeConfiguration: () => ({ dispose() {} }),
            onDidChangeTextDocument: (cb: any) => { mockHost.setDocChangeCb(cb); return { dispose() {} }; },
        },
        window: {
            ...base.window,
            get activeTextEditor() { return mockHost.activeTextEditor; },
            get visibleTextEditors() { return mockHost.visibleTextEditors; },
            registerWebviewViewProvider: () => ({ dispose() {} }),
            onDidChangeActiveTextEditor: (cb: any) => { mockHost.setActiveCb(cb); return { dispose() {} }; },
            onDidChangeVisibleTextEditors: (cb: any) => { mockHost.setVisibleCb(cb); return { dispose() {} }; },
            onDidChangeTextEditorSelection: () => ({ dispose() {} }),
            createTextEditorDecorationType: (options: any) => {
                const entry = { options, disposed: false };
                mockHost.createdTypes.push(entry);
                return {
                    key: `dec-${mockHost.createdTypes.length}`,
                    dispose() { entry.disposed = true; },
                };
            },
            showTextDocument: async (doc: any) => ({
                document: doc,
                selection: undefined,
                revealRange: () => {},
                setDecorations: (type: any, ranges: any[]) => {
                    mockHost.decorationCalls.push({ type, ranges });
                },
            }),
        },
    };
});

vi.mock('./bridge/server', () => ({
    startBridge: () => {},
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Uri, makeDoc } from './test/vscodeMock';
import { initDecorations, updateDecorations, handleJump, disposeDecorations } from './decorationManager';
import { EditorTracker } from './utils/EditorTracker';
import { activate, deactivate } from './extension';
import type { TracePoint } from './types';

function makeTrace(over: Partial<TracePoint>): TracePoint {
    return {
        id: 't1',
        filePath: '/ws/a.ts',
        rangeOffset: [0, 5],
        lineRange: [0, 0],
        content: 'hello',
        lang: 'typescript',
        note: 'note',
        timestamp: 0,
        ...over,
    };
}

describe('decorationManager & disposables', () => {
    beforeEach(() => {
        mockHost.createdTypes.length = 0;
        mockHost.decorationCalls.length = 0;
        mockHost.activeTextEditor = undefined;
        mockHost.visibleTextEditors = [];
        vi.useFakeTimers();
    });

    afterEach(() => {
        disposeDecorations();
        vi.useRealTimers();
    });

    it('initDecorations creates 11 decoration types and disposeDecorations disposes all and clears flashTimer', async () => {
        const subscriptions: { dispose(): void }[] = [];
        initDecorations({ subscriptions } as any);
        // 1 default + 8 colors + 1 faded + 1 flash = 11
        expect(mockHost.createdTypes).toHaveLength(11);

        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tracenotes-dec-'));
        try {
            const fp = path.join(tmp, 'a.ts');
            const doc = makeDoc(fp, 'line0\nline1\n');
            const vscodeMod = await import('vscode');
            (vscodeMod.workspace as any).openTextDocument = async () => doc;

            await handleJump({ filePath: fp, range: [0, 0] });
            const callsBeforeDispose = mockHost.decorationCalls.length;
            expect(callsBeforeDispose).toBe(1);

            // Dispose via subscriptions (or direct disposeDecorations) BEFORE 500ms flash timer fires
            subscriptions.forEach(s => s.dispose());
            expect(mockHost.createdTypes.every(t => t.disposed)).toBe(true);

            vi.advanceTimersByTime(1000);
            expect(mockHost.decorationCalls.length).toBe(callsBeforeDispose);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('updateDecorations carves active lines out of faded ranges and attaches hover links on overlaps', () => {
        const subscriptions: { dispose(): void }[] = [];
        initDecorations({ subscriptions } as any);

        const text = Array.from({ length: 10 }, (_, i) => `const line${i} = ${i};`).join('\n');
        const doc = makeDoc('/ws/a.ts', text);
        const setCalls = new Map<string, any[]>();
        const editor: any = {
            document: doc,
            setDecorations: (type: any, opts: any[]) => { setCalls.set(type.key, opts); },
        };

        const active = makeTrace({
            id: 'act',
            filePath: '/ws/a.ts',
            rangeOffset: [doc.offsetAt({ line: 3, character: 0 } as any), doc.offsetAt({ line: 5, character: 10 } as any)],
            lineRange: [3, 5],
            highlight: 'blue',
            note: 'active note',
        });
        const faded = makeTrace({
            id: 'fad',
            filePath: '/ws/a.ts',
            rangeOffset: [doc.offsetAt({ line: 1, character: 0 } as any), doc.offsetAt({ line: 7, character: 10 } as any)],
            lineRange: [1, 7],
            note: 'faded note',
        });

        updateDecorations(editor, [active], [active, faded]);

        // Faded decoration type is created 2nd (index 1 → key 'dec-2')
        const fadedOpts = setCalls.get('dec-2')!;
        expect(fadedOpts).toHaveLength(2);
        expect(fadedOpts[0].range.start.line).toBe(1);
        expect(fadedOpts[0].range.end.line).toBe(2);
        expect(fadedOpts[1].range.start.line).toBe(6);
        expect(fadedOpts[1].range.end.line).toBe(7);

        // Blue decoration type should have active trace with jump-to-card hover link from overlapping faded trace
        const allActiveOpts = Array.from(setCalls.entries())
            .filter(([k]) => k !== 'dec-2' && k !== 'dec-3')
            .flatMap(([, opts]) => opts);
        expect(allActiveOpts).toHaveLength(1);
        expect(allActiveOpts[0].hoverMessage.value).toContain('command:tracenotes.jumpToFadedTrace');
        subscriptions.forEach(s => s.dispose());
    });

    it('EditorTracker tracks activeOrLastEditor and clears closed editors on dispose', () => {
        const e1 = { document: makeDoc('/ws/a.ts', 'a') };
        mockHost.activeTextEditor = e1;
        mockHost.visibleTextEditors = [e1];

        const tracker = new EditorTracker();
        expect(tracker.activeOrLastEditor).toBe(e1);

        mockHost.activeTextEditor = undefined;
        expect(tracker.activeOrLastEditor).toBe(e1);

        mockHost.fireVisible([]);
        expect(tracker.activeOrLastEditor).toBeUndefined();
        tracker.dispose();
    });

    it('extension short-circuits decoration refresh on edits strictly outside traces and clears _traceManagerRef on deactivate', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tracenotes-ext-'));
        const subscriptions: { dispose(): void }[] = [];
        try {
            const fp = path.join(tmp, 'file.ts');
            const code = 'const traced = 1;\nconst below = 2;\n';
            const doc = makeDoc(fp, code);
            const setCalls: any[] = [];
            const editor: any = {
                document: doc,
                setDecorations: (type: any, opts: any[]) => { setCalls.push({ type, opts }); },
            };
            mockHost.activeTextEditor = editor;
            mockHost.visibleTextEditors = [editor];

            const state = new Map<string, unknown>();
            const ctx: any = {
                subscriptions,
                extensionUri: Uri.file(tmp),
                globalStorageUri: Uri.file(path.join(tmp, 'global')),
                storageUri: Uri.file(path.join(tmp, 'storage')),
                workspaceState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => { state.set(k, v); } },
            };

            activate(ctx);
            const tm = subscriptions[0] as any;
            await tm.ensureReady();
            tm.add(makeTrace({
                id: 'tr1',
                filePath: fp,
                rangeOffset: [0, 17],
                lineRange: [0, 0],
                content: 'const traced = 1;',
            }));

            vi.advanceTimersByTime(100);
            const countAfterAdd = setCalls.length;

            // Edit strictly below the trace (line 1) -> should NOT schedule decoration refresh
            mockHost.fireDocChange({
                document: doc,
                contentChanges: [{
                    rangeOffset: 18,
                    rangeLength: 0,
                    text: '// comment\n',
                    range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
                }],
            });
            vi.advanceTimersByTime(200);
            expect(setCalls.length).toBe(countAfterAdd);

            // Edit overlapping the trace (line 0) -> MUST schedule decoration refresh
            mockHost.fireDocChange({
                document: doc,
                contentChanges: [{
                    rangeOffset: 6,
                    rangeLength: 1,
                    text: 'X',
                    range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
                }],
            });
            vi.advanceTimersByTime(200);
            expect(setCalls.length).toBeGreaterThan(countAfterAdd);

            const flushSpy = vi.spyOn(tm, 'flush');
            await deactivate();
            expect(flushSpy).toHaveBeenCalledTimes(1);
            // Second deactivate is a no-op because _traceManagerRef was cleared
            await deactivate();
            expect(flushSpy).toHaveBeenCalledTimes(1);
        } finally {
            subscriptions.forEach(s => s.dispose());
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
