import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

// --- MOCK VSCODE ---
// Minimal surface needed to construct TraceManager and run generateMarkdown /
// parseMarkdown without a real VS Code host.
vi.mock('vscode', () => {
    const join = (...parts: string[]) => parts.join('/').replace(/\/+/g, '/');
    const Uri = {
        file: (p: string) => ({ fsPath: p, toString: () => p }),
        joinPath: (base: any, ...segs: string[]) => Uri.file(join(base.fsPath, ...segs)),
        parse: (p: string) => Uri.file(p),
    };
    return {
        Uri,
        workspace: {
            workspaceFolders: [{ uri: Uri.file('/workspace') }],
            asRelativePath: (p: string) => String(p).replace('/workspace/', ''),
            getConfiguration: () => ({ get: () => 'utf8' }),
            onDidCloseTextDocument: () => ({ dispose() {} }),
            onDidChangeTextDocument: () => ({ dispose() {} }),
            createFileSystemWatcher: () => ({ onDidChange() {}, onDidCreate() {}, dispose() {} }),
            textDocuments: [],
            findFiles: async () => [],
            fs: {
                readFile: async () => new Uint8Array(),
                createDirectory: async () => {},
                writeFile: async () => {},
            },
        },
        window: {
            createOutputChannel: () => ({ appendLine() {}, info() {}, warn() {}, error() {}, show() {} }),
            showErrorMessage: () => {},
        },
        RelativePattern: class { constructor(public base: any, public pattern: string) {} },
        FileType: { File: 1, Directory: 2 },
        EventEmitter: class { event = () => ({ dispose() {} }); fire() {}; dispose() {} },
        Range: class { constructor(public start: any, public end: any) {} },
        Position: class { constructor(public line: number, public character: number) {} },
        CancellationTokenSource: class { token = { isCancellationRequested: false }; cancel() {} dispose() {} },
    };
});

import { generateMarkdown } from './exporter';
import { TraceManager } from './traceManager';
import { NOTE_BLOCK_START, NOTE_BLOCK_END, HIGHLIGHT_TO_TAG, MAX_DEPTH, type HighlightColor, type TracePoint } from './types';

function makeTrace(partial: Partial<TracePoint>): TracePoint {
    return {
        id: Math.random().toString(36).slice(2),
        filePath: '',
        rangeOffset: [0, 0],
        content: '',
        lang: 'plaintext',
        note: '',
        timestamp: 0,
        ...partial,
    };
}

// parseMarkdown is private and otherwise runs each parsed trace through
// validateAndRecover (which touches the workspace). Stub recovery to a
// pass-through so the test exercises only the serialize/parse round-trip.
async function parse(md: string): Promise<TracePoint[]> {
    const ctx = {
        subscriptions: [],
        globalStorageUri: { fsPath: '/tmp' },
        workspaceState: { get: () => ({}), update: async () => {} },
        globalState: { get: () => ({}), update: async () => {} },
    } as any;
    const manager = new TraceManager(ctx);
    (manager as any).validateAndRecover = async (t: TracePoint) => t;
    return (manager as any).parseMarkdown(md);
}

describe('markdown note round-trip (method A)', () => {
    it('preserves note headings, blank lines and rules verbatim', async () => {
        const note = '# Title\n\nfirst paragraph\n\n## Section\n- item one\n- item two\n\n---\n\nclosing line';
        const md = generateMarkdown([makeTrace({ note })]);

        expect(md).toContain(NOTE_BLOCK_START);
        expect(md).toContain(NOTE_BLOCK_END);

        const parsed = await parse(md);
        expect(parsed).toHaveLength(1);
        expect(parsed[0].note).toBe(note);
    });

    it('keeps the trace tree hierarchy across the round-trip', async () => {
        const traces = [
            makeTrace({
                note: 'root note\nsecond line',
                highlight: 'blue',
                children: [
                    makeTrace({ note: 'child A\n\n## heading inside child' }),
                    makeTrace({ note: 'child B', children: [makeTrace({ note: 'grandchild' })] }),
                ],
            }),
        ];
        const parsed = await parse(generateMarkdown(traces));

        expect(parsed).toHaveLength(1);
        expect(parsed[0].note).toBe('root note\nsecond line');
        expect(parsed[0].highlight).toBe('blue');

        const children = parsed[0].children!;
        expect(children).toHaveLength(2);
        expect(children[0].note).toBe('child A\n\n## heading inside child');
        expect(children[1].note).toBe('child B');
        expect(children[1].children![0].note).toBe('grandchild');
    });

    it('still parses legacy un-fenced exports (title + body) for backward compatibility', async () => {
        const legacy = [
            '# Trace Result - 2024-01-01',
            '',
            '## 1. %%Note%% first line',
            '',
            'body line one',
            'body line two',
            '',
        ].join('\n');

        const parsed = await parse(legacy);
        expect(parsed).toHaveLength(1);
        expect(parsed[0].note).toBe('first line\nbody line one\nbody line two');
        expect(parsed[0].highlight).toBe('blue');
    });

    it('round-trips a note body that itself contains a closing fence delimiter', async () => {
        const note = 'before the delimiter\n<!-- /tracenote -->\nafter the delimiter';
        const parsed = await parse(generateMarkdown([makeTrace({ note })]));
        expect(parsed).toHaveLength(1);
        expect(parsed[0].note).toBe(note);
    });

    it('round-trips a note body that itself contains an opening fence delimiter', async () => {
        const note = 'before\n<!-- tracenote -->\nafter';
        const parsed = await parse(generateMarkdown([makeTrace({ note })]));
        expect(parsed).toHaveLength(1);
        expect(parsed[0].note).toBe(note);
    });

    it('keeps the accumulated body when a fenced note is never closed before EOF', async () => {
        const md = ['## 1. Title', '', NOTE_BLOCK_START, 'line one', 'line two'].join('\n');
        const parsed = await parse(md);
        expect(parsed).toHaveLength(1);
        expect(parsed[0].note).toBe('line one\nline two');
    });

    it('ignores stray lines after a closing fence (hand-edited file)', async () => {
        const md = [
            '## 1. Title',
            '',
            NOTE_BLOCK_START,
            'the real note',
            NOTE_BLOCK_END,
            '',
            'stray hand-edited line',
        ].join('\n');
        const parsed = await parse(md);
        expect(parsed).toHaveLength(1);
        expect(parsed[0].note).toBe('the real note');
    });

    it('derives a clean heading title by stripping the leading # from the first note line', async () => {
        const md = generateMarkdown([makeTrace({ note: '# Overview\nbody' })]);
        // The structural heading shows "Overview", not "# Overview".
        expect(md).toContain('## 1. Overview');
        // ...but the note itself round-trips with the leading # intact.
        expect((await parse(md))[0].note).toBe('# Overview\nbody');
    });

    it('accepts headings without "<n>." numbering', async () => {
        const parsed = await parse(['## %%Todo%% Root', 'more', '### Child'].join('\n'));
        expect(parsed).toHaveLength(1);
        expect(parsed[0].note).toBe('Root\nmore');
        expect(parsed[0].highlight).toBe('yellow');
        expect(parsed[0].children?.[0].note).toBe('Child');
    });

    it('accepts non-word code fence languages such as c++', async () => {
        const parsed = await parse(['## 1. T', '```c++ 1:1:src/a.cpp', 'int x;', '```'].join('\n'));
        expect(parsed[0].lang).toBe('c++');
        expect(parsed[0].content).toBe('int x;');
        expect(parsed[0].note).toBe('T');
    });

    it('rejects a second code block or text after the code block instead of dropping it', async () => {
        await expect(parse(['## 1. T', '```ts 1:1:src/a.ts', '```', '', '```ts 5:5:src/a.ts', '```'].join('\n'))).rejects.toThrow(/Line 5: second code block/);
        await expect(parse(['## 1. T', '```ts 1:1:src/a.ts', '```', 'more note'].join('\n'))).rejects.toThrow(/Line 4: text after the code block/);
        await expect(parse(['## 1. T', '```ts 1:1:src/a.ts', '```', '', '---', '### 1. C', 'note'].join('\n'))).resolves.toHaveLength(1);
    });

    it('rejects a malformed code fence info line instead of swallowing it into the note', async () => {
        await expect(parse(['## 1. T', '```ts 12-14:src/a.ts', 'x', '```'].join('\n'))).rejects.toThrow(/Line 2: bad code block/);
    });

    it('still keeps a plain code block inside a loose note', async () => {
        const parsed = await parse(['## 1. T', '```js', 'x()', '```'].join('\n'));
        expect(parsed[0].note).toBe('T\n```js\nx()\n```');
    });

    it('keeps "#" lines and blank lines inside a note code block verbatim', async () => {
        const parsed = await parse(['## 1. T', '```sh', '# comment', '', 'run', '```', '### 1. C'].join('\n'));
        expect(parsed[0].note).toBe('T\n```sh\n# comment\n\nrun\n```');
        expect(parsed[0].children).toHaveLength(1);
        await expect(parse(['## 1. T', '```sh', '# x'].join('\n'))).rejects.toThrow(/Line 2: .*never closed/);
    });

    it('rejects code outside a trace, bad line ranges, empty "?:?" blocks and empty input', async () => {
        await expect(parse(['# 1. T', '```ts 1:1:src/a.ts', '```'].join('\n'))).rejects.toThrow(/Line 2: code block outside a trace/);
        await expect(parse(['## 1. T', '```ts 0:5:src/a.ts', '```'].join('\n'))).rejects.toThrow(/Line 2: bad line range/);
        await expect(parse(['## 1. T', '```ts 30:12:src/a.ts', '```'].join('\n'))).rejects.toThrow(/Line 2: bad line range/);
        await expect(parse(['## 1. T', '```ts ?:?:src/a.ts', '```'].join('\n'))).rejects.toThrow(/Line 3: a "\?:\?" code block/);
        await expect(parse('# Title only')).rejects.toThrow(/No traces found/);
    });
});

describe('markdown lossless round-trip with real validateAndRecover', () => {
    let tmp: string;
    let wsRoot: string;
    let managers: TraceManager[] = [];
    let savedWorkspace: {
        workspaceFolders: any;
        asRelativePath: any;
        openTextDocument: any;
        fs: any;
    };
    let savedShowWarningMessage: any;

    function makeRealDoc(filePath: string, text: string) {
        const lineStarts = [0];
        for (let i = 0; i < text.length; i++) {
            if (text[i] === '\n') { lineStarts.push(i + 1); }
        }
        const positionAt = (offset: number) => {
            let line = 0;
            while (line + 1 < lineStarts.length && lineStarts[line + 1] <= offset) { line++; }
            return new (vscode.Position as any)(line, offset - lineStarts[line]);
        };
        const offsetAt = (p: { line: number; character: number }) => lineStarts[p.line] + p.character;
        return {
            uri: vscode.Uri.file(filePath),
            version: 1,
            languageId: 'typescript',
            lineCount: lineStarts.length,
            getText: (r?: { start: any; end: any }) => r ? text.slice(offsetAt(r.start), offsetAt(r.end)) : text,
            positionAt,
            offsetAt,
            lineAt: (line: number) => {
                const end = (lineStarts[line + 1] ?? text.length + 1) - 1;
                return { text: text.slice(lineStarts[line], end), range: { end: positionAt(end) } };
            },
        } as any;
    }

    async function makeRealManager(): Promise<TraceManager> {
        const state = new Map<string, unknown>();
        const ctx = {
            subscriptions: [],
            globalStorageUri: vscode.Uri.file(path.join(tmp, 'global')),
            storageUri: vscode.Uri.file(path.join(tmp, 'ws-storage')),
            workspaceState: {
                get: (k: string) => state.get(k),
                update: async (k: string, v: unknown) => { state.set(k, v); },
            },
            globalState: { get: () => ({}), update: async () => {} },
        } as any;
        const m = new TraceManager(ctx);
        managers.push(m);
        await m.ensureReady();
        return m;
    }

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tracenotes-md-real-'));
        wsRoot = path.join(tmp, 'ws');
        fs.mkdirSync(wsRoot, { recursive: true });

        const ws = vscode.workspace as any;
        savedWorkspace = {
            workspaceFolders: ws.workspaceFolders,
            asRelativePath: ws.asRelativePath,
            openTextDocument: ws.openTextDocument,
            fs: { ...ws.fs },
        };
        savedShowWarningMessage = (vscode.window as any).showWarningMessage;

        ws.workspaceFolders = [{ uri: vscode.Uri.file(wsRoot), name: 'ws' }];
        ws.asRelativePath = (p: string | { fsPath: string }) => {
            const fp = typeof p === 'string' ? p : p.fsPath;
            return fp ? path.relative(wsRoot, fp) : '';
        };
        ws.openTextDocument = async (uriOrPath: any) => {
            const fp = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.fsPath;
            const text = await fsp.readFile(fp, 'utf8');
            return makeRealDoc(fp, text);
        };
        ws.fs.stat = async (u: any) => {
            const s = await fsp.stat(u.fsPath);
            return { type: s.isDirectory() ? 2 : 1 };
        };
        ws.fs.readFile = async (u: any) => new Uint8Array(await fsp.readFile(u.fsPath));
        ws.fs.writeFile = async (u: any, data: Uint8Array) => fsp.writeFile(u.fsPath, data);
        ws.fs.createDirectory = async (u: any) => { await fsp.mkdir(u.fsPath, { recursive: true }); };
        ws.fs.copy = async (a: any, b: any) => fsp.copyFile(a.fsPath, b.fsPath);
        ws.fs.rename = async (a: any, b: any) => fsp.rename(a.fsPath, b.fsPath);
        ws.fs.delete = async (u: any) => fsp.rm(u.fsPath, { force: true });
        (vscode.window as any).showWarningMessage = () => {};
    });

    afterEach(() => {
        managers.forEach(m => m.dispose());
        managers = [];
        const ws = vscode.workspace as any;
        ws.workspaceFolders = savedWorkspace.workspaceFolders;
        ws.asRelativePath = savedWorkspace.asRelativePath;
        ws.openTextDocument = savedWorkspace.openTextDocument;
        Object.assign(ws.fs, savedWorkspace.fs);
        (vscode.window as any).showWarningMessage = savedShowWarningMessage;
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('round-trips all 8 HighlightColors exhaustively via HIGHLIGHT_TO_TAG', async () => {
        const colors = Object.keys(HIGHLIGHT_TO_TAG) as HighlightColor[];
        expect(colors).toHaveLength(8);

        const traces = colors.map(color => makeTrace({
            note: `Note for ${color}`,
            highlight: color,
        }));
        const md = generateMarkdown(traces);

        const m = await makeRealManager();
        await m.importTraceTree(md, 'All Colors');
        const imported = m.getAll();
        expect(imported).toHaveLength(8);
        colors.forEach((color, idx) => {
            expect(imported[idx].highlight).toBe(color);
            expect(imported[idx].note).toBe(`Note for ${color}`);
            expect(imported[idx].orphaned).toBe(false);
        });
    });

    it(`round-trips a ${MAX_DEPTH}-level deep tree (headings ## through ###########) losslessly`, async () => {
        let leaf: TracePoint = makeTrace({ note: `Level ${MAX_DEPTH - 1}` });
        for (let depth = MAX_DEPTH - 2; depth >= 0; depth--) {
            leaf = makeTrace({
                note: `Level ${depth}`,
                highlight: depth % 2 === 0 ? 'blue' : 'green',
                children: [leaf],
            });
        }

        const md = generateMarkdown([leaf]);
        for (let depth = 0; depth < MAX_DEPTH; depth++) {
            expect(md).toContain(`${'#'.repeat(depth + 2)} 1.`);
        }

        const m = await makeRealManager();
        await m.importTraceTree(md, 'Deep 10');

        let cursor: TracePoint[] = m.getAll();
        for (let depth = 0; depth < MAX_DEPTH; depth++) {
            expect(cursor).toHaveLength(1);
            expect(cursor[0].note).toBe(`Level ${depth}`);
            expect(cursor[0].orphaned).toBe(false);
            cursor = cursor[0].children ?? [];
        }
        expect(cursor).toHaveLength(0);
    });

    it('round-trips real disk file traces, empty note, orphaned trace, and file-less note via importTraceTree', async () => {
        const srcDir = path.join(wsRoot, 'src');
        fs.mkdirSync(srcDir, { recursive: true });
        const realFile = path.join(srcDir, 'example.ts');
        const fileText = [
            "const header = 'init';",
            'export function greet(name: string): string {',
            '    return `Hello, ${name}!`;',
            '}',
            "const footer = 'done';",
        ].join('\n');
        fs.writeFileSync(realFile, fileText, 'utf8');

        const snippet = [
            'export function greet(name: string): string {',
            '    return `Hello, ${name}!`;',
            '}',
        ].join('\n');
        const snippetStart = fileText.indexOf(snippet);
        const snippetEnd = snippetStart + snippet.length;

        const tReal = makeTrace({
            filePath: realFile,
            rangeOffset: [snippetStart, snippetEnd],
            lineRange: [1, 3],
            content: snippet,
            lang: 'typescript',
            note: 'Greeting helper',
            highlight: 'green',
        });

        const headerCode = "const header = 'init';";
        const tEmptyNote = makeTrace({
            filePath: realFile,
            rangeOffset: [0, headerCode.length],
            lineRange: [0, 0],
            content: headerCode,
            lang: 'typescript',
            note: '',
        });

        const missingFile = path.join(srcDir, 'deleted.ts');
        const tOrphaned = makeTrace({
            filePath: missingFile,
            rangeOffset: [0, 21],
            lineRange: [4, 4],
            content: 'function removed() {}',
            lang: 'typescript',
            note: 'Was removed',
            orphaned: true,
        });

        const tFileLess = makeTrace({
            filePath: '',
            rangeOffset: [0, 0],
            lineRange: [0, 0],
            content: '',
            lang: 'plaintext',
            note: 'Architectural note\n\n## Subheading inside note',
        });

        const md = generateMarkdown([tReal, tEmptyNote, tOrphaned, tFileLess]);

        const m = await makeRealManager();
        await m.importTraceTree(md, 'Real Disk Round-Trip');
        const imported = m.getAll();
        expect(imported).toHaveLength(4);

        expect(imported[0]).toMatchObject({
            filePath: realFile,
            lineRange: [1, 3],
            rangeOffset: [snippetStart, snippetEnd],
            content: snippet,
            lang: 'typescript',
            note: 'Greeting helper',
            highlight: 'green',
            orphaned: false,
        });

        expect(imported[1]).toMatchObject({
            filePath: realFile,
            lineRange: [0, 0],
            rangeOffset: [0, headerCode.length],
            content: headerCode,
            lang: 'typescript',
            note: '',
            orphaned: false,
        });

        expect(imported[2]).toMatchObject({
            filePath: missingFile,
            content: 'function removed() {}',
            lang: 'typescript',
            note: 'Was removed',
            orphaned: true,
        });

        expect(imported[3]).toMatchObject({
            filePath: '',
            lineRange: [0, 0],
            content: '',
            lang: 'plaintext',
            note: 'Architectural note\n\n## Subheading inside note',
            orphaned: false,
        });
    });

    it('round-trips code content containing triple and quadruple backtick fences', async () => {
        const content = [
            'const md = [',
            '```ts',
            'const x = 1;',
            '```',
            '````md',
            'nested',
            '````',
            '];',
        ].join('\n');
        const trace = makeTrace({
            filePath: path.join(wsRoot, 'src', 'fences.ts'),
            lineRange: [0, 7],
            content,
            lang: 'typescript',
            note: 'Fence snippet',
        });

        const md = generateMarkdown([trace]);
        expect(md).toContain('`````typescript');
        const parsed = await parse(md);
        expect(parsed).toHaveLength(1);
        expect(parsed[0].content).toBe(content);
        expect(parsed[0].note).toBe('Fence snippet');
    });

    it('preserves filePath and lineRange when trace content is whitespace-only', async () => {
        const filePath = path.join(wsRoot, 'src', 'blank.ts');
        const trace = makeTrace({
            filePath,
            lineRange: [4, 5],
            rangeOffset: [10, 14],
            content: '    ',
            lang: 'typescript',
            note: 'Blank line marker',
        });

        const md = generateMarkdown([trace]);
        const parsed = await parse(md);
        expect(parsed).toHaveLength(1);
        expect(parsed[0].filePath).toBe(filePath);
        expect(parsed[0].lineRange).toEqual([4, 5]);
        expect(parsed[0].lang).toBe('typescript');
        expect(parsed[0].content).toBe('    ');
    });
});
