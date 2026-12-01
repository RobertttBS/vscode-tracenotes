import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('vscode', async () => {
    const base = await import('../test/vscodeMock');
    return {
        ...base,
        env: { uriScheme: 'vscode' },
        commands: { registerCommand: () => ({ dispose() {} }) },
        workspace: new Proxy(base.workspace, {
            get(target, prop, receiver) {
                if (prop === 'onDidChangeWorkspaceFolders') {
                    return () => ({ dispose() {} });
                }
                return Reflect.get(target, prop, receiver);
            },
        }),
    };
});

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { Uri, workspace, config, makeDoc } from '../test/vscodeMock';
import { TraceManager } from '../traceManager';
import { HIGHLIGHT_TO_TAG, type TracePoint } from '../types';
import { handle, syncAgentSkills } from './server';

const CODE = 'const a = 1;\nfunction target() { return 42; }\nconst z = 2;\n';
const SNIPPET = 'function target() { return 42; }';

let tmp: string;
let root: string;
let m: TraceManager;
/** Files openTextDocument can see (mirrored on disk, which validation stats); others throw like a deleted file. */
let files: Record<string, string>;

beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tracenotes-bridge-'));
    root = path.join(tmp, 'ws');
    fs.mkdirSync(root);
    config.projectId = 'test-project';
    workspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws' }];
    files = {};
    (workspace as any).openTextDocument = async (arg: string | Uri) => {
        const p = typeof arg === 'string' ? arg : arg.fsPath; // the importer passes a Uri
        if (!(p in files)) { throw new Error(`ENOENT ${p}`); }
        return makeDoc(p, files[p]);
    };
    const state = new Map<string, unknown>();
    m = new TraceManager({
        subscriptions: [],
        globalStorageUri: Uri.file(path.join(tmp, 'global')),
        storageUri: Uri.file(path.join(tmp, 'storage')),
        workspaceState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => { state.set(k, v); } },
    } as any);
    await m.ensureReady();
});

afterEach(() => {
    m.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
});

let seq = 0;
function card(name: string, extra: Partial<TracePoint> = {}): TracePoint {
    return { id: `${name}-${++seq}`, filePath: '', rangeOffset: [0, 0], lineRange: [0, 0], content: '', lang: 'plaintext', note: name, timestamp: 0, ...extra };
}

/** A trace on SNIPPET in `file` (written with `text`). */
function codeCard(name: string, file: string, text = CODE): TracePoint {
    files[file] = text;
    fs.writeFileSync(file, text);
    const start = CODE.indexOf(SNIPPET);
    return card(name, { filePath: file, rangeOffset: [start, start + SNIPPET.length], lineRange: [1, 1], content: SNIPPET, lang: 'typescript' });
}

const run = (op: string, args: Record<string, string | undefined> = {}) => handle(m, op, args) as Promise<any>;
const activeName = () => m.getActiveTreeData()?.name;

describe('bridge handle()', () => {
    it('switches to the tree holding a trace id, from any active tree', async () => {
        const a = card('a');
        m.add(a);
        m.createTree('Other');
        await run('note', { id: a.id, text: 'renamed' });
        expect(activeName()).toBe('Default Trace');
        expect(m.findTraceById(a.id)!.note).toBe('renamed');
    });

    it('add rejects an anchor that is not in --tree, and changes nothing', async () => {
        const a = card('a');
        m.add(a);
        m.createTree('Other');
        await expect(run('add', { tree: 'Other', parent: a.id, markdown: '## x' })).rejects.toThrow(/not in tree "Other"/);
        expect(activeName()).toBe('Other'); // a rejected add doesn't switch trees either
        expect(m.getTreesReadonly().find(t => t.name === 'Default Trace')!.traces[0].children ?? []).toEqual([]);
        expect(m.getTreesReadonly().find(t => t.name === 'Other')!.traces).toEqual([]);
    });

    it('add puts traces under --parent, or beside --after', async () => {
        const a = card('a');
        m.add(a);
        await run('add', { parent: a.id, markdown: '## child' });
        await run('add', { after: a.id, markdown: '## sibling' });
        expect(m.getAll().map(t => t.note)).toEqual(['a', 'sibling']);
        expect(m.findTraceById(a.id)!.children!.map(t => t.note)).toEqual(['child']);
        await expect(run('add', { parent: a.id, after: a.id, markdown: '## x' })).rejects.toThrow(/only one of/);
    });

    it('rm checks every id first: one unknown id removes nothing', async () => {
        const [a, b] = [card('a'), card('b')];
        m.add(a);
        m.add(b);
        await expect(run('rm', { id: `${a.id} nope` })).rejects.toThrow(/No trace with id nope/);
        expect(m.getAll()).toHaveLength(2);
    });

    it('rm skips a child already removed with its parent, across trees', async () => {
        const parent = card('p');
        m.add(parent);
        m.enterGroup(parent.id);
        const child = card('c');
        m.add(child);
        m.exitGroup();
        m.createTree('Other');
        const other = card('o');
        m.add(other);
        const res = await run('rm', { id: `${parent.id} ${child.id} ${other.id}` });
        expect(res.removed).toEqual([parent.id, other.id]);
        expect(m.getTreesReadonly().every(t => t.traces.length === 0)).toBe(true);
    });

    it('refresh checks every id first: a trace without code leaves the others untouched', async () => {
        const file = path.join(root, 'a.ts');
        const t = codeCard('t', file);
        const n = card('n');
        m.add(t);
        m.add(n);
        const before = { content: t.content, rangeOffset: [...t.rangeOffset], lineRange: [...t.lineRange!] };
        await expect(run('refresh', { id: `${t.id} ${n.id}`, lines: undefined })).rejects.toThrow(/has no code/);
        await expect(run('refresh', { id: t.id, lines: '1:99' })).rejects.toThrow(/outside/);
        expect(m.findTraceById(t.id)).toMatchObject(before); // validation may set orphaned: false

        const res = await run('refresh', { id: t.id, lines: '1:1' });
        expect(m.findTraceById(t.id)).toMatchObject({ content: 'const a = 1;', lineRange: [0, 0], rangeOffset: [0, 12] });
        expect(res.refreshed[0].at).toBe(`${file}:1-1`);
    });

    it('check warns about code that drifted, orphaned traces and unreadable files', async () => {
        const drifted = codeCard('drifted', path.join(root, 'a.ts'), CODE.replace('42', '43'));
        const orphan = codeCard('orphan', path.join(root, 'b.ts'), 'nothing like it\n');
        const gone = codeCard('gone', path.join(root, 'gone.ts'));
        delete files[gone.filePath];
        fs.rmSync(gone.filePath);
        const fine = codeCard('fine', path.join(root, 'c.ts'));
        [drifted, orphan, gone, fine].forEach(t => m.add(t));

        const { warnings } = await run('check');
        const about = (t: TracePoint) => warnings.filter((w: string) => w.startsWith(t.id));
        expect(about(drifted)).toEqual([expect.stringMatching(/code differs from the file/)]);
        expect(about(orphan)).toEqual([expect.stringMatching(/orphaned/)]);
        expect(about(gone)).toHaveLength(1);
        expect(about(fine)).toEqual([]);
    });

    it('add replies with the first line of code read, the tag and the workspace root', async () => {
        const file = path.join(root, 'a.ts');
        files[file] = CODE;
        fs.writeFileSync(file, CODE);
        const res = await run('add', { markdown: '## %%Important%% 0. step\n```ts 2:2:a.ts\n```' });
        expect(res.workspace).toEqual([root]);
        expect(res.added[0]).toMatchObject({ title: 'step', tag: 'Important', code: SNIPPET });
    });

    it('add --dry-run parses and reads code but adds nothing', async () => {
        const file = path.join(root, 'a.ts');
        files[file] = CODE;
        fs.writeFileSync(file, CODE);
        const res = await run('add', { dryRun: 'true', markdown: '## step\n```ts 1:1:a.ts\n```' });
        expect(res.wouldAdd[0]).toMatchObject({ title: 'step', code: 'const a = 1;' });
        expect(m.getAll()).toEqual([]);
    });

    it('add --dry-run rejects what a real add would, without switching trees', async () => {
        const a = card('a');
        m.add(a);
        m.createTree('Other');
        const dry = (args: Record<string, string>) => run('add', { dryRun: 'true', markdown: '## x', ...args });
        await expect(dry({ parent: a.id, after: a.id })).rejects.toThrow(/only one of/);
        await expect(dry({ parent: 'nope' })).rejects.toThrow(/No trace with id nope/);
        await expect(dry({ tree: 'Other', parent: a.id })).rejects.toThrow(/not in tree "Other"/);
        const deep = Array.from({ length: 10 }, (_, i) => `${'#'.repeat(i + 2)} d${i}`).join('\n');
        await expect(dry({ parent: a.id, markdown: deep })).rejects.toThrow(/maximum nesting depth/);
        await dry({ parent: a.id });
        expect(activeName()).toBe('Other');
    });

    it('title replaces only the first line; note and title drop a leading number', async () => {
        const a = card('a', { note: 'old\nbody one\nbody two' });
        m.add(a);
        await run('title', { id: a.id, text: '4. new' });
        expect(m.findTraceById(a.id)!.note).toBe('new\nbody one\nbody two');
        await run('note', { id: a.id, text: '0. whole\nnote' });
        expect(m.findTraceById(a.id)!.note).toBe('whole\nnote');
        await run('note', { id: a.id, text: '1.\nSecond line' }); // never pulls line 2 up into the title
        expect(m.findTraceById(a.id)!.note).toBe('\nSecond line');
        await expect(run('title', { id: a.id, text: '   ' })).rejects.toThrow(/Missing title/);
        await expect(run('title', { id: a.id, text: '3. ' })).rejects.toThrow(/Missing title/);
        expect(m.findTraceById(a.id)!.note).toBe('\nSecond line');
    });

    it('show --id returns one trace with its children', async () => {
        await run('create', { name: 'T', markdown: '## %%Tip%% one\n### two\n## three' });
        const one = m.getAll()[0];
        const res = await run('show', { id: one.id });
        expect(res).toMatchObject({ id: one.id, note: 'one', tag: 'Tip', children: [{ note: 'two' }] });
        m.createTree('Other');
        await run('show', { id: one.id }); // read-only: the user's active tree stays put
        expect(activeName()).toBe('Other');
        await expect(run('show', { id: one.id, tree: 'Other' })).rejects.toThrow(/not in tree "Other"/);
    });

    it('move reorders, reparents and rejects moving into a descendant', async () => {
        await run('create', { name: 'T', markdown: '## a\n### a1\n## b\n## c' });
        const [a, b, c] = m.getAll();
        const a1 = a.children![0];
        await run('move', { id: c.id, before: a.id });
        expect(m.getAll().map(t => t.note)).toEqual(['c', 'a', 'b']);
        await run('move', { id: b.id, parent: a.id });
        expect(m.findTraceById(a.id)!.children!.map(t => t.note)).toEqual(['a1', 'b']);
        await run('move', { id: a1.id, root: 'true' });
        expect(m.getAll().map(t => t.note)).toEqual(['c', 'a', 'a1']);
        await expect(run('move', { id: a.id, parent: b.id })).rejects.toThrow(/descendant/);
        await expect(run('move', { id: a.id })).rejects.toThrow(/exactly one/);
        expect(m.getParentGroupId(b.id)).toBe(a.id);
    });

    it('find searches titles, notes and code across trees without switching trees', async () => {
        const file = path.join(root, 'a.ts');
        await run('create', { name: 'One', markdown: '## Login entry\nchecks the PASSWORD hash\n### child' });
        const login = m.getAll()[0];
        m.createTree('Two');
        const t = codeCard('target fn', file);
        m.add(t);
        m.switchTree(m.getTreeList().find(x => x.name === 'One')!.id);

        const byNote = await run('find', { text: 'password' });
        expect(byNote.matches).toEqual([expect.objectContaining({ id: login.id, tree: 'One', title: 'Login entry', match: 'note: checks the PASSWORD hash' })]);
        expect(byNote.matches[0].children).toBeUndefined();
        const child = await run('find', { text: 'child' });
        expect(child.matches[0]).toMatchObject({ parent: login.id, match: 'note: child' });
        const byCode = await run('find', { text: 'return 42' });
        expect(byCode.matches).toEqual([expect.objectContaining({ id: t.id, tree: 'Two', match: `code: ${SNIPPET}` })]);
        expect((await run('find', { text: 'login', tree: 'Two' })).count).toBe(0);
        expect(activeName()).toBe('One');
        await expect(run('find', {})).rejects.toThrow(/Give search text/);
    });

    it('find --file matches the file, and with lines only overlapping traces', async () => {
        const file = path.join(root, 'a.ts');
        const t = codeCard('target fn', file); // line 2 (1-based)
        m.add(t);
        m.add(card('note only'));
        const ids = async (f: string, text?: string) => (await run('find', { file: f, text })).matches.map((x: any) => x.id);
        expect(await ids('a.ts')).toEqual([t.id]);
        expect(await ids(file)).toEqual([t.id]);
        expect(await ids('a.ts:2')).toEqual([t.id]);
        expect(await ids('a.ts:1-3')).toEqual([t.id]);
        expect(await ids('a.ts:3-9')).toEqual([]);
        expect(await ids('a.ts:1')).toEqual([]);
        expect(await ids('b.ts')).toEqual([]);
        expect(await ids('a.ts', 'target')).toEqual([t.id]);
        expect(await ids('a.ts', 'nope')).toEqual([]);
        await expect(run('find', { file: 'a.ts:5-2' })).rejects.toThrow(/Bad line range/);
    });

    it('find matches all words in any order, by tag, and under a folder', async () => {
        fs.mkdirSync(path.join(root, 'src', 'auth'), { recursive: true });
        const inDir = codeCard('auth check', path.join(root, 'src', 'auth', 'x.ts'));
        const outside = codeCard('other', path.join(root, 'srcx.ts')); // shares the "src" prefix, not the folder
        await run('create', { name: 'T', markdown: '## %%Todo%% verify hash\nthe password is checked\n## %%Tip%% hash only' });
        [inDir, outside].forEach(t => m.add(t));
        const titles = async (args: Record<string, string>) => (await run('find', args)).matches.map((x: any) => x.title);

        expect(await titles({ text: 'password hash' })).toEqual(['verify hash']); // words split across lines
        expect((await run('find', { text: 'checked password' })).matches[0].match).toBe('note: the password is checked');
        expect(await titles({ text: 'password nope' })).toEqual([]);
        expect(await titles({ tag: 'todo' })).toEqual(['verify hash']);
        expect(await titles({ tag: 'Tip', text: 'hash' })).toEqual(['hash only']);
        await expect(run('find', { tag: 'Urgent' })).rejects.toThrow(/Unknown tag "Urgent". Tags: .*Todo/);
        expect(await titles({ file: 'src' })).toEqual(['auth check']);
        expect(await titles({ file: 'src/auth/' })).toEqual(['auth check']);
        await expect(run('find', { file: 'src:3' })).rejects.toThrow(/is a folder/);
    });

    it('find speaks the panel search syntax: phrases, OR, NOT and -word', async () => {
        await run('create', { name: 'T', markdown: '## bcrypt login\nhash the password\n## argon2 login\n## legacy md5 login' });
        const titles = async (text: string) => (await run('find', { text })).matches.map((x: any) => x.title);
        expect(await titles('"hash the"')).toEqual(['bcrypt login']);
        expect(await titles('"the hash"')).toEqual([]);
        expect(await titles('bcrypt OR argon2')).toEqual(['bcrypt login', 'argon2 login']);
        expect(await titles('login -legacy')).toEqual(['bcrypt login', 'argon2 login']);
        expect(await titles('login NOT (bcrypt OR argon2)')).toEqual(['legacy md5 login']);
        await expect(run('find', { text: '-login' })).rejects.toThrow(/nothing to look for/);
    });

    it('tag sets and clears the colour tag of several traces, and rejects an unknown tag or id', async () => {
        const a = card('a'), b = card('b');
        m.add(a); m.add(b);
        await run('tag', { tag: 'todo', id: `${a.id} ${b.id}` });
        expect([a.highlight, b.highlight].map(h => h && HIGHLIGHT_TO_TAG[h])).toEqual(['Todo', 'Todo']);
        await run('tag', { tag: 'none', id: a.id });
        expect(a.highlight).toBeNull();
        await expect(run('tag', { tag: 'Nope', id: a.id })).rejects.toThrow(/Unknown tag/);
        await expect(run('tag', { tag: 'Tip', id: `${b.id} missing` })).rejects.toThrow(/No trace with id missing/);
        expect(HIGHLIGHT_TO_TAG[b.highlight!]).toBe('Todo');
        expect(a.note).toBe('a');
    });

    it('undo puts back what rm removed, children included, newest first', async () => {
        const a = card('a', { children: [card('kid')] }), b = card('b');
        m.add(a); m.add(b);
        await run('rm', { id: `${a.id} ${b.id}` });
        expect((await run('undo')).restored.id).toBe(b.id);
        expect((await run('undo')).restored.children[0].title).toBe('kid');
        expect(m.getTreesReadonly()[0].traces.map(t => t.id)).toEqual([a.id, b.id]);
        await expect(run('undo')).rejects.toThrow(/Nothing to undo/);
    });

    it('refresh --all re-reads only traces that differ, and still lists the orphaned', async () => {
        const same = codeCard('same', path.join(root, 'same.ts'));
        const drifted = codeCard('drifted', path.join(root, 'drift.ts'), CODE.replace('42', '43'));
        const gone = codeCard('gone', path.join(root, 'gone.ts'), 'nothing alike here\n');
        [same, drifted, gone].forEach(t => m.add(t));
        const r = await run('refresh', { all: 'true' });
        expect(r.refreshed.map((t: any) => t.id)).toEqual([drifted.id]);
        expect(m.findTraceById(drifted.id)!.content).toContain('43');
        expect(r.warnings).toHaveLength(1);
        expect(r.warnings[0]).toContain(gone.id);
        await expect(run('refresh', { all: 'true', id: same.id })).rejects.toThrow(/--all takes no/);
    });

    it('check, refresh --all, and refresh <id> bypass the 30s cross-file miss cache to immediately relocate moved traces', async () => {
        const origFindFiles = workspace.findFiles;
        (workspace as any).findFiles = async () => Object.keys(files).map(p => Uri.file(p));
        const makeCodeCard = (name: string, file: string, fnName: string) => {
            const snippet = `function ${fnName}() { return 42; }`;
            const body = `const a = 1;\n${snippet}\nconst z = 2;\n`;
            files[file] = body;
            fs.writeFileSync(file, body);
            const start = body.indexOf(snippet);
            return {
                body,
                trace: card(name, { filePath: file, rangeOffset: [start, start + snippet.length], lineRange: [1, 1], content: snippet, lang: 'typescript' }),
            };
        };
        try {
            // 1) check: initial miss records crossFileMisses, then moving code to another file and re-running check relocates it
            const srcA = path.join(root, 'check-a.ts');
            const dstA = path.join(root, 'check-b.ts');
            const { body: bodyA, trace: tCheck } = makeCodeCard('moved-check', srcA, 'movedForCheck');
            m.add(tCheck);

            files[srcA] = 'const unrelated = 0;\n';
            fs.writeFileSync(srcA, files[srcA]);
            const firstCheck = await run('check');
            expect(m.findTraceById(tCheck.id)!.orphaned).toBe(true);
            expect(firstCheck.warnings).toEqual([expect.stringMatching(/orphaned/)]);

            files[dstA] = bodyA;
            fs.writeFileSync(dstA, bodyA);
            const secondCheck = await run('check');
            expect(secondCheck.warnings).toEqual([]);
            expect(m.findTraceById(tCheck.id)).toMatchObject({ filePath: dstA, orphaned: false, lineRange: [1, 1] });

            // 2) refresh --all: bypasses crossFileMisses after a recent check miss
            const srcB = path.join(root, 'refresh-all-a.ts');
            const dstB = path.join(root, 'refresh-all-b.ts');
            const { body: bodyB, trace: tRefreshAll } = makeCodeCard('moved-refresh-all', srcB, 'movedForRefreshAll');
            m.add(tRefreshAll);

            files[srcB] = 'const stillNothing = 0;\n';
            fs.writeFileSync(srcB, files[srcB]);
            await run('check');
            expect(m.findTraceById(tRefreshAll.id)!.orphaned).toBe(true);

            files[dstB] = bodyB;
            fs.writeFileSync(dstB, bodyB);
            const refreshAllRes = await run('refresh', { all: 'true' });
            expect(refreshAllRes.warnings).toBeUndefined();
            expect(m.findTraceById(tRefreshAll.id)).toMatchObject({ filePath: dstB, orphaned: false, lineRange: [1, 1] });

            // 3) refresh <id>: bypasses crossFileMisses after a recent check miss
            const srcC = path.join(root, 'refresh-id-a.ts');
            const dstC = path.join(root, 'refresh-id-b.ts');
            const { body: bodyC, trace: tRefreshId } = makeCodeCard('moved-refresh-id', srcC, 'movedForRefreshId');
            m.add(tRefreshId);

            files[srcC] = 'const goneFromHere = 0;\n';
            fs.writeFileSync(srcC, files[srcC]);
            await run('check');
            expect(m.findTraceById(tRefreshId.id)!.orphaned).toBe(true);

            files[dstC] = bodyC;
            fs.writeFileSync(dstC, bodyC);
            const refreshIdRes = await run('refresh', { id: tRefreshId.id });
            expect(refreshIdRes.refreshed).toHaveLength(1);
            expect(m.findTraceById(tRefreshId.id)).toMatchObject({ filePath: dstC, orphaned: false, lineRange: [1, 1] });
        } finally {
            (workspace as any).findFiles = origFindFiles;
        }
    });

    it('move takes a trace and its children to another tree, keeping ids', async () => {
        const a = card('a', { children: [card('kid')] }), keep = card('keep');
        m.add(a); m.add(keep);
        m.createTree('Other');
        const x = card('x'), y = card('y');
        m.add(x); m.add(y);
        const other = m.getActiveTreeData()!.id;

        expect(await run('move', { id: a.id, before: y.id })).toMatchObject({ moved: a.id, tree: 'Other', parent: null });
        const trees = m.getTreesReadonly();
        expect(trees.find(t => t.id === other)!.traces.map(t => t.id)).toEqual([x.id, a.id, y.id]);
        expect(trees.find(t => t.id !== other)!.traces.map(t => t.id)).toEqual([keep.id]);
        expect(m.findTraceById(a.id)!.children![0].note).toBe('kid');

        await run('move', { id: a.id, tree: 'Default Trace' });
        expect(m.getTreesReadonly().find(t => t.id !== other)!.traces.map(t => t.id)).toEqual([keep.id, a.id]);
        await run('move', { id: x.id, parent: a.id });
        expect(m.findTraceById(a.id)!.children!.map(t => t.note)).toEqual(['kid', 'x']);
        await expect(run('move', { id: y.id, tree: 'Nope' })).rejects.toThrow(/No trace tree/);
        await expect(run('move', { id: y.id, tree: 'Other', root: 'true' })).rejects.toThrow(/exactly one/);
    });

    it('move to another tree refuses to exceed the depth limit and changes nothing', async () => {
        let deep = card('leaf');
        for (let i = 0; i < 4; i++) { deep = card(`d${i}`, { children: [deep] }); }
        m.add(deep);
        m.createTree('Other');
        let chain = card('bottom');
        const bottom = chain;
        for (let i = 0; i < 6; i++) { chain = card(`c${i}`, { children: [chain] }); }
        m.add(chain);
        await expect(run('move', { id: deep.id, parent: bottom.id })).rejects.toThrow(/maximum nesting depth/);
        expect(m.getTreesReadonly().map(t => t.traces.length)).toEqual([1, 1]);
        expect(activeName()).toBe('Other'); // a rejected move doesn't switch trees either
    });

    it('export writes Markdown that create takes back', async () => {
        const a = codeCard('entry', path.join(root, 'a.ts'));
        a.highlight = 'red';
        a.children = [card('why')];
        m.add(a);
        const { markdown } = await run('export');
        await run('create', { name: 'Copy', markdown });
        const copy = m.getTreesReadonly().find(t => t.name === 'Copy')!.traces;
        expect(copy.map(t => [t.note, t.highlight, t.content, t.children?.[0].note])).toEqual([['entry', 'red', SNIPPET, 'why']]);
        expect((await run('export', { id: a.children[0].id })).markdown).toContain('## 1. why');
        expect(activeName()).toBe('Copy');
        await expect(run('export', { id: a.id, tree: 'Copy' })).rejects.toThrow(/not in tree "Copy"/);
        expect((await run('export', { id: a.id, tree: 'Default Trace' })).markdown).toContain('entry');
    });

    /** Another project's shared directory on disk, as its own window would have saved it. */
    function storeProject(id: string, folder: string, trees: object[]): void {
        const dir = path.join(tmp, 'global', 'projects', createHash('sha1').update(id).digest('hex').slice(0, 16));
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ id, folders: [folder] }));
        fs.writeFileSync(path.join(dir, 'tracenotes.data.json'), JSON.stringify(trees));
    }
    const otherTree = () => ({ id: 'tree-o', name: 'Auth flow', createdAt: 0, updatedAt: 0, traces: [
        card('login entry', { filePath: 'src/auth.ts', lineRange: [4, 9], content: 'verifyPassword(user)', highlight: 'red', children: [card('hash check')] }),
    ] });

    it('projects lists every stored project; --project reads one that is not open, read-only', async () => {
        m.add(card('mine'));
        await m.flush();
        storeProject('github.com/acme/other', '/work/other', [otherTree()]);

        expect(await run('projects')).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: 'test-project', trees: 1, open: true, current: true }),
            { id: 'github.com/acme/other', folders: ['/work/other'], trees: 1, open: false, current: undefined },
        ]));

        const shown = await run('show', { project: 'other' }); // last part of the id; the lone tree is the default
        expect(shown.storedProject).toBe('github.com/acme/other');
        expect(shown.result).toMatchObject({ name: 'Auth flow', workspace: ['/work/other'] });
        expect(shown.result.traces[0]).toMatchObject({ note: 'login entry', file: 'src/auth.ts', lines: '5-10', tag: 'Important' });
        expect((await run('list', { project: 'github.com/acme/other' })).result).toEqual([{ id: 'tree-o', name: 'Auth flow', active: false }]);
        expect((await run('find', { project: 'other', file: 'src/auth.ts:6' })).result.count).toBe(1);
        // --file against a stored project: the root, a folder that is not on this disk, an absolute path.
        for (const file of ['.', 'src/', '/work/other/src/auth.ts', '/work/other']) {
            expect((await run('find', { project: 'other', file })).result.count, file).toBe(1);
        }
        expect((await run('find', { project: 'other', file: '/work/elsewhere/src/auth.ts' })).result.count).toBe(0);
        expect((await run('export', { project: 'other' })).result.markdown).toContain('%%Important%% login entry');

        const id = shown.result.traces[0].id;
        await expect(run('note', { project: 'other', id, text: 'x' })).rejects.toThrow(/not open in this window.*\/work\/other/);
        await expect(run('show', { project: 'nope' })).rejects.toThrow(/No project "nope"\. Projects: .*github\.com\/acme\/other/);
        // Nothing of the other project leaked into this window's trees.
        expect(m.getTreesReadonly().map(t => t.name)).toEqual(['Default Trace']);
        expect(activeName()).toBe('Default Trace');
    });

    it('a stored project falls back to its backup file', async () => {
        storeProject('github.com/acme/other', '/work/other', [otherTree()]);
        const dir = path.join(tmp, 'global', 'projects', createHash('sha1').update('github.com/acme/other').digest('hex').slice(0, 16));
        fs.renameSync(path.join(dir, 'tracenotes.data.json'), path.join(dir, 'tracenotes.backup.json'));
        fs.writeFileSync(path.join(dir, 'tracenotes.data.json'), '{ truncated');
        expect((await run('show', { project: 'other' })).result.name).toBe('Auth flow');
    });

    it('--project naming this window\'s own project works in full', async () => {
        const a = card('a');
        m.add(a);
        expect(await run('note', { project: 'test-project', id: a.id, text: 'edited' })).toMatchObject({ title: 'edited' });
        expect((await run('show', { project: 'test-project' })).storedProject).toBeUndefined();
    });

    it('find --all-projects searches this project and the stored ones, naming each', async () => {
        m.add(card('login button'));
        await m.flush();
        storeProject('github.com/acme/other', '/work/other', [otherTree()]);
        const r = await run('find', { text: 'login', allProjects: 'true' });
        expect(r.count).toBe(2);
        expect(r.matches.map((x: any) => [x.project, x.title]).sort()).toEqual([['github.com/acme/other', 'login entry'], ['test-project', 'login button']]);
        await expect(run('find', { text: 'login', allProjects: 'true', tree: 'x' })).rejects.toThrow(/--all-projects takes no/);
    });

    it('create, rename and delete-tree address trees by name', async () => {
        const created = await run('create', { name: 'Flow', markdown: '## step one\n### step two' });
        expect(created.traces[0]).toMatchObject({ title: 'step one', children: [{ title: 'step two' }] });
        expect(activeName()).toBe('Flow');
        await run('rename', { tree: 'Flow', name: 'Login flow' });
        expect(m.getTreeList().map(t => t.name)).toContain('Login flow');
        await run('delete-tree', { tree: 'Login flow' });
        expect(m.getTreeList().map(t => t.name)).not.toContain('Login flow');
        await expect(run('delete-tree', { tree: 'Login flow' })).rejects.toThrow(/No trace tree/);
        await expect(run('bogus')).rejects.toThrow(/Unknown command/);
    });
});

describe('syncAgentSkills()', () => {
    it('writes skills only for agents whose config dir exists, and refreshes stale ones', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tn-home-'));
        try {
            fs.mkdirSync(path.join(home, '.claude'));
            fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
            const skill = (dir: string) => path.join(home, dir, 'skills', 'tracenotes', 'SKILL.md');

            syncAgentSkills('/ext', home);
            const fresh = fs.readFileSync(skill('.claude'), 'utf8');
            expect(fresh).toContain('name: tracenotes');
            expect(fs.readFileSync(skill(path.join('.gemini', 'config')), 'utf8')).toBe(fresh);
            expect(fs.existsSync(path.join(home, '.codex'))).toBe(false);
            expect(fs.existsSync(path.join(home, '.cursor'))).toBe(false);

            fs.writeFileSync(skill('.claude'), 'old version');
            syncAgentSkills('/ext', home);
            expect(fs.readFileSync(skill('.claude'), 'utf8')).toBe(fresh);
        } finally {
            fs.rmSync(home, { recursive: true, force: true });
        }
    });

    it('skips agents whose config path is a regular file instead of a directory (no ENOTDIR)', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tn-home-file-'));
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            fs.writeFileSync(path.join(home, '.claude'), 'not a directory');
            fs.mkdirSync(path.join(home, '.codex'));

            syncAgentSkills('/ext', home);

            expect(errSpy).not.toHaveBeenCalled();
            expect(fs.readFileSync(path.join(home, '.claude'), 'utf8')).toBe('not a directory');
            expect(fs.readFileSync(path.join(home, '.codex', 'skills', 'tracenotes', 'SKILL.md'), 'utf8')).toContain('name: tracenotes');
        } finally {
            errSpy.mockRestore();
            fs.rmSync(home, { recursive: true, force: true });
        }
    });

    it('refuses to overwrite symlinked SKILL.md, skills/tracenotes, or skills directories', () => {
        if (process.platform === 'win32') { return; }
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tn-home-sym-'));
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const victim = path.join(home, 'victim.txt');
            fs.writeFileSync(victim, 'secret-dotfile');

            // Case 1: SKILL.md is a symlink
            const claudeSkillDir = path.join(home, '.claude', 'skills', 'tracenotes');
            fs.mkdirSync(claudeSkillDir, { recursive: true });
            fs.symlinkSync(victim, path.join(claudeSkillDir, 'SKILL.md'));

            // Case 2: skills/tracenotes is a symlink to a dir
            const realDir = path.join(home, 'real-skill-dir');
            fs.mkdirSync(realDir);
            fs.writeFileSync(path.join(realDir, 'SKILL.md'), 'linked-dir-skill');
            fs.mkdirSync(path.join(home, '.codex', 'skills'), { recursive: true });
            fs.symlinkSync(realDir, path.join(home, '.codex', 'skills', 'tracenotes'));

            // Case 3: skills itself is a symlink
            const realSkillsParent = path.join(home, 'real-skills-parent');
            fs.mkdirSync(path.join(realSkillsParent, 'tracenotes'), { recursive: true });
            fs.writeFileSync(path.join(realSkillsParent, 'tracenotes', 'SKILL.md'), 'linked-skills-parent');
            fs.mkdirSync(path.join(home, '.cursor'));
            fs.symlinkSync(realSkillsParent, path.join(home, '.cursor', 'skills'));

            syncAgentSkills('/ext', home);

            expect(fs.readFileSync(victim, 'utf8')).toBe('secret-dotfile');
            expect(fs.readFileSync(path.join(realDir, 'SKILL.md'), 'utf8')).toBe('linked-dir-skill');
            expect(fs.readFileSync(path.join(realSkillsParent, 'tracenotes', 'SKILL.md'), 'utf8')).toBe('linked-skills-parent');
        } finally {
            warnSpy.mockRestore();
            fs.rmSync(home, { recursive: true, force: true });
        }
    });

    it('writes SKILL.md atomically across concurrent syncAgentSkills calls without leaving .tmp files', async () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tn-home-race-'));
        try {
            fs.mkdirSync(path.join(home, '.claude'));
            await Promise.all(Array.from({ length: 8 }, () => Promise.resolve().then(() => syncAgentSkills('/ext', home))));
            const skillDir = path.join(home, '.claude', 'skills', 'tracenotes');
            expect(fs.readdirSync(skillDir)).toEqual(['SKILL.md']);
            expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toContain('name: tracenotes');
        } finally {
            fs.rmSync(home, { recursive: true, force: true });
        }
    });
});

function sendNdjson(socketPath: string, chunks: string[]): Promise<any> {
    return new Promise((resolve, reject) => {
        const sock = net.connect(socketPath);
        let out = '';
        sock.setEncoding('utf8');
        sock.on('error', reject);
        sock.on('data', d => { out += d; });
        sock.on('end', () => {
            try {
                resolve(JSON.parse(out.trim()));
            } catch (err) {
                reject(err);
            }
        });
        sock.on('connect', () => {
            let i = 0;
            const writeNext = () => {
                if (i < chunks.length) {
                    sock.write(chunks[i++], () => setTimeout(writeNext, 5));
                }
            };
            writeNext();
        });
    });
}

describe('startBridge() / serve() socket IPC', () => {
    let shortHome: string;
    let prevHome: string | undefined;
    let bridgeTm: TraceManager | undefined;
    let subscriptions: { dispose(): void }[] = [];
    let runDir: string;
    let entryPath: string;
    let sockPath: string;
    let token: string;

    beforeEach(async () => {
        // Keep temp HOME short to stay well under the POSIX 104-byte sun_path limit.
        shortHome = fs.mkdtempSync('/tmp/tn-srv-');
        prevHome = process.env.HOME;
        process.env.HOME = shortHome;
        subscriptions = [];

        vi.resetModules();
        const serverMod = await import('./server');
        const regMod = await import('./registry');
        const tmMod = await import('../traceManager');
        const vscodeMod = await import('../test/vscodeMock');

        runDir = regMod.RUN_DIR;
        expect(runDir.startsWith(shortHome)).toBe(true);

        const wsDir = path.join(shortHome, 'ws');
        fs.mkdirSync(wsDir, { recursive: true });
        vscodeMod.config.projectId = 'ipc-test-project';
        vscodeMod.workspace.workspaceFolders = [{ uri: vscodeMod.Uri.file(wsDir), name: 'ws' }];

        const state = new Map<string, unknown>();
        bridgeTm = new tmMod.TraceManager({
            subscriptions: [],
            globalStorageUri: vscodeMod.Uri.file(path.join(shortHome, 'global')),
            storageUri: vscodeMod.Uri.file(path.join(shortHome, 'storage')),
            workspaceState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => { state.set(k, v); } },
        } as any);
        await bridgeTm.ensureReady();

        const ctx = {
            extensionPath: path.join(shortHome, 'ext'),
            subscriptions,
        } as any;
        serverMod.startBridge(ctx, bridgeTm);

        entryPath = regMod.entryFile(process.pid, runDir);
        const deadline = Date.now() + 3000;
        let parsed: { socket: string; token: string } | undefined;
        while (Date.now() < deadline) {
            try {
                parsed = JSON.parse(fs.readFileSync(entryPath, 'utf8'));
                break;
            } catch {
                await new Promise(r => setTimeout(r, 10));
            }
        }
        expect(parsed).toBeDefined();
        sockPath = parsed!.socket;
        token = parsed!.token;
    });

    afterEach(() => {
        for (const d of subscriptions) { d.dispose(); }
        bridgeTm?.dispose();
        bridgeTm = undefined;
        if (prevHome === undefined) { delete process.env.HOME; } else { process.env.HOME = prevHome; }
        fs.rmSync(shortHome, { recursive: true, force: true });
    });

    it('authenticates valid token and returns { ok: true, result }', async () => {
        const res = await sendNdjson(sockPath, [JSON.stringify({ token, op: 'list', args: {} }) + '\n']);
        expect(res).toEqual({
            ok: true,
            result: [{ id: expect.any(String), name: 'Default Trace', active: true }],
        });
    });

    it('rejects wrong token with Bad token.', async () => {
        const res = await sendNdjson(sockPath, [JSON.stringify({ token: 'wrong-token', op: 'list', args: {} }) + '\n']);
        expect(res).toEqual({ ok: false, error: 'Bad token.' });
    });

    it('rejects invalid JSON with Malformed request.', async () => {
        const res = await sendNdjson(sockPath, ['{not-valid-json\n']);
        expect(res).toEqual({ ok: false, error: 'Malformed request.' });
    });

    it('handles chunked NDJSON split across multiple socket.write calls', async () => {
        const line = JSON.stringify({ token, op: 'list', args: {} }) + '\n';
        const c1 = line.slice(0, 10);
        const c2 = line.slice(10, 25);
        const c3 = line.slice(25);
        const res = await sendNdjson(sockPath, [c1, c2, c3]);
        expect(res).toEqual({
            ok: true,
            result: [{ id: expect.any(String), name: 'Default Trace', active: true }],
        });
    });

    it('dispose() removes <pid>.json and <pid>.sock', async () => {
        expect(fs.existsSync(entryPath)).toBe(true);
        if (process.platform !== 'win32') {
            expect(fs.existsSync(sockPath)).toBe(true);
        }

        for (const d of subscriptions) { d.dispose(); }
        subscriptions = [];

        expect(fs.existsSync(entryPath)).toBe(false);
        if (process.platform !== 'win32') {
            expect(fs.existsSync(sockPath)).toBe(false);
        }
    });

    it('rejects oversized requests exceeding MAX_REQ_BYTES with Request too large. and destroys socket', async () => {
        const res = await new Promise<any>((resolve, reject) => {
            const sock = net.connect(sockPath);
            let out = '';
            sock.setEncoding('utf8');
            sock.on('error', () => { /* server destroyed socket after sending error */ });
            sock.on('data', d => { out += d; });
            sock.on('close', () => {
                try { resolve(JSON.parse(out.trim())); } catch (e) { reject(new Error(`Unexpected close output: ${out}`)); }
            });
            sock.on('connect', () => {
                // Send > 16 MiB without newline.
                const chunk = 'a'.repeat(1024 * 1024);
                let sent = 0;
                const writeMore = () => {
                    while (sent < 17 && !sock.destroyed) {
                        sent++;
                        if (!sock.write(chunk)) {
                            sock.once('drain', writeMore);
                            return;
                        }
                    }
                };
                writeMore();
            });
        });
        expect(res).toEqual({ ok: false, error: 'Request too large.' });
    });

    it('dispose() destroys active zombie sockets immediately', async () => {
        const zombie = net.connect(sockPath);
        await new Promise<void>(resolve => zombie.on('connect', () => resolve()));
        zombie.write('{"partial":'); // never sends newline

        const closed = new Promise<void>(resolve => zombie.on('close', () => resolve()));
        for (const d of subscriptions) { d.dispose(); }
        subscriptions = [];

        await expect(Promise.race([
            closed.then(() => 'closed'),
            new Promise<string>(r => setTimeout(() => r('timeout'), 500)),
        ])).resolves.toBe('closed');
    });

    it('enforces 0o700 on RUN_DIR and 0o600 on socket file on POSIX', async () => {
        if (process.platform === 'win32') { return; }
        expect(fs.statSync(runDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(sockPath).mode & 0o777).toBe(0o600);
    });
});

describe('serve() idle timeout & startBridge() hardening edge cases', () => {
    it('reaps idle/zombie socket connections awaiting newline and clears timeout once handle() begins', async () => {
        vi.resetModules();
        const serverMod = await import('./server');
        const dir = fs.mkdtempSync('/tmp/tn-idle-');
        const sockFile = path.join(dir, 'idle.sock');
        const slowTm = {
            ensureReady: async () => { await new Promise(r => setTimeout(r, 120)); },
            getTreeList: () => [{ id: 't1', name: 'Slow', active: true }],
        } as any;
        const srv = net.createServer(conn => serverMod.serve(conn, 'tok', slowTm, { idleTimeoutMs: 60, maxPreNewlineMs: 120 }));
        await new Promise<void>(resolve => srv.listen(sockFile, resolve));
        try {
            // 1) Stalled pre-newline client is reaped at idleTimeoutMs.
            const idleClient = net.connect(sockFile);
            await new Promise<void>(resolve => idleClient.on('connect', resolve));
            idleClient.write('{"partial":');
            const idleClosed = new Promise<void>(resolve => idleClient.on('close', () => resolve()));
            await expect(Promise.race([
                idleClosed.then(() => 'closed'),
                new Promise<string>(r => setTimeout(() => r('timeout'), 1000)),
            ])).resolves.toBe('closed');

            // 2) Slow-loris trickle without newline is reaped at maxPreNewlineMs.
            const trickleClient = net.connect(sockFile);
            trickleClient.on('error', () => { /* server closing mid-write → EPIPE is expected */ });
            await new Promise<void>(resolve => trickleClient.on('connect', resolve));
            const trickleClosed = new Promise<void>(resolve => trickleClient.on('close', () => resolve()));
            const iv = setInterval(() => { if (!trickleClient.destroyed) { trickleClient.write(' '); } }, 20);
            await expect(Promise.race([
                trickleClosed.then(() => 'closed'),
                new Promise<string>(r => setTimeout(() => r('timeout'), 1000)),
            ])).resolves.toBe('closed');
            clearInterval(iv);

            // 3) Once newline arrives, idleTimeoutMs is cleared so slow handle() succeeds.
            const res = await sendNdjson(sockFile, [JSON.stringify({ token: 'tok', op: 'list', args: {} }) + '\n']);
            expect(res).toEqual({ ok: true, result: [{ id: 't1', name: 'Slow', active: true }] });
        } finally {
            srv.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('supports long HOME (>100 bytes) via fallback socket path, tightens loose RUN_DIR, and sanitizes shim host', async () => {
        if (process.platform === 'win32') { return; }
        const base = fs.mkdtempSync('/tmp/tn-long-');
        const longHome = path.join(base, 'x'.repeat(100));
        const preRunDir = path.join(longHome, '.tracenotes', 'run');
        fs.mkdirSync(preRunDir, { recursive: true, mode: 0o755 });
        fs.chmodSync(preRunDir, 0o755);

        const prevHome = process.env.HOME;
        process.env.HOME = longHome;
        const subs: { dispose(): void }[] = [];
        let tm: TraceManager | undefined;
        try {
            vi.resetModules();
            const baseMock = await import('../test/vscodeMock');
            vi.doMock('vscode', () => ({
                ...baseMock,
                env: { uriScheme: "cursor'; echo pwned #" },
                commands: { registerCommand: () => ({ dispose() {} }) },
                workspace: new Proxy(baseMock.workspace, {
                    get(target, prop, receiver) {
                        if (prop === 'onDidChangeWorkspaceFolders') { return () => ({ dispose() {} }); }
                        return Reflect.get(target, prop, receiver);
                    },
                }),
            }));
            const regMod = await import('./registry');
            const serverMod = await import('./server');
            const tmMod = await import('../traceManager');

            const wsDir = path.join(base, 'ws');
            fs.mkdirSync(wsDir, { recursive: true });
            baseMock.config.projectId = 'long-home-proj';
            baseMock.workspace.workspaceFolders = [{ uri: baseMock.Uri.file(wsDir), name: 'ws' }];

            const state = new Map<string, unknown>();
            tm = new tmMod.TraceManager({
                subscriptions: [],
                globalStorageUri: baseMock.Uri.file(path.join(base, 'global')),
                storageUri: baseMock.Uri.file(path.join(base, 'storage')),
                workspaceState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => { state.set(k, v); } },
            } as any);
            await tm.ensureReady();

            serverMod.startBridge({ extensionPath: path.join(base, 'ext'), subscriptions: subs } as any, tm);

            const entryFile = regMod.entryFile(process.pid, regMod.RUN_DIR);
            const deadline = Date.now() + 3000;
            let entry: any;
            while (Date.now() < deadline) {
                try { entry = JSON.parse(fs.readFileSync(entryFile, 'utf8')); break; } catch { await new Promise(r => setTimeout(r, 10)); }
            }
            expect(entry).toBeDefined();
            expect(Buffer.byteLength(entry.socket, 'utf8')).toBeLessThan(100);
            expect(fs.statSync(regMod.RUN_DIR).mode & 0o777).toBe(0o700);

            const res = await sendNdjson(entry.socket, [JSON.stringify({ token: entry.token, op: 'list', args: {} }) + '\n']);
            expect(res.ok).toBe(true);

            // Check POSIX shim quotes TRACENOTES_HOST and sanitizes host.
            const shims = fs.readdirSync(regMod.BIN_DIR);
            expect(shims.every(s => !s.includes(';') && !s.includes(' '))).toBe(true);
            const hostShim = shims.find(s => s.startsWith('tracenotes-'));
            expect(hostShim).toBeDefined();
            const shimBody = fs.readFileSync(path.join(regMod.BIN_DIR, hostShim!), 'utf8');
            expect(shimBody).toMatch(/TRACENOTES_HOST='[a-zA-Z0-9._-]+'/);
            expect(shimBody).not.toContain('echo pwned');

            for (const d of subs) { d.dispose(); }
            expect(fs.existsSync(entry.socket)).toBe(false);
        } finally {
            vi.doUnmock('vscode');
            for (const d of subs) { try { d.dispose(); } catch {} }
            tm?.dispose();
            if (prevHome === undefined) { delete process.env.HOME; } else { process.env.HOME = prevHome; }
            fs.rmSync(base, { recursive: true, force: true });
        }
    });

    it('does not publish <pid>.json via register() before server.listen() finishes', async () => {
        const shortHome = fs.mkdtempSync('/tmp/tn-prelisten-');
        const prevHome = process.env.HOME;
        process.env.HOME = shortHome;
        const subs: { dispose(): void }[] = [];
        let tm: TraceManager | undefined;
        let triggerFolderChange: (() => void) | undefined;
        let releaseListen: (() => void) | undefined;

        try {
            vi.resetModules();
            const baseMock = await import('../test/vscodeMock');
            vi.doMock('vscode', () => ({
                ...baseMock,
                env: { uriScheme: 'vscode' },
                commands: { registerCommand: () => ({ dispose() {} }) },
                workspace: new Proxy(baseMock.workspace, {
                    get(target, prop, receiver) {
                        if (prop === 'onDidChangeWorkspaceFolders') {
                            return (fn: () => void) => { triggerFolderChange = fn; return { dispose() {} }; };
                        }
                        return Reflect.get(target, prop, receiver);
                    },
                }),
            }));
            const netActual = await vi.importActual<typeof import('net')>('net');
            vi.doMock('net', () => ({
                ...netActual,
                createServer: (...args: any[]) => {
                    const srv = (netActual.createServer as any)(...args);
                    const origListen = srv.listen.bind(srv);
                    srv.listen = (sock: string, cb?: () => void) => {
                        return origListen(sock, () => {
                            releaseListen = cb;
                        });
                    };
                    return srv;
                },
            }));

            const regMod = await import('./registry');
            const serverMod = await import('./server');
            const tmMod = await import('../traceManager');

            const wsDir = path.join(shortHome, 'ws');
            fs.mkdirSync(wsDir, { recursive: true });
            baseMock.config.projectId = 'prelisten-proj';
            baseMock.workspace.workspaceFolders = [{ uri: baseMock.Uri.file(wsDir), name: 'ws' }];

            const state = new Map<string, unknown>();
            tm = new tmMod.TraceManager({
                subscriptions: [],
                globalStorageUri: baseMock.Uri.file(path.join(shortHome, 'global')),
                storageUri: baseMock.Uri.file(path.join(shortHome, 'storage')),
                workspaceState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => { state.set(k, v); } },
            } as any);
            await tm.ensureReady();

            serverMod.startBridge({ extensionPath: path.join(shortHome, 'ext'), subscriptions: subs } as any, tm);

            // Wait for underlying OS listen to bind, while holding back the callback.
            const deadline = Date.now() + 2000;
            while (!releaseListen && Date.now() < deadline) { await new Promise(r => setTimeout(r, 10)); }
            expect(releaseListen).toBeDefined();

            // Fire workspace folder change before listen callback completes.
            triggerFolderChange?.();
            await new Promise(r => setTimeout(r, 20));
            const entryPath = regMod.entryFile(process.pid, regMod.RUN_DIR);
            expect(fs.existsSync(entryPath)).toBe(false);

            // Now complete listen callback; entry must be published.
            releaseListen!();
            expect(fs.existsSync(entryPath)).toBe(true);
        } finally {
            vi.doUnmock('net');
            vi.doUnmock('vscode');
            for (const d of subs) { try { d.dispose(); } catch {} }
            tm?.dispose();
            if (prevHome === undefined) { delete process.env.HOME; } else { process.env.HOME = prevHome; }
            fs.rmSync(shortHome, { recursive: true, force: true });
        }
    });

    it('startBridge catches EACCES/EPERM when deleting an unremovable socket so extension startup does not throw', async () => {
        if (process.platform === 'win32' || process.getuid?.() === 0) { return; }
        const lockedParent = fs.mkdtempSync(path.join(tmp, 'locked-sock-'));
        const lockedSock = path.join(lockedParent, 'foreign.sock');
        fs.writeFileSync(lockedSock, '');
        fs.chmodSync(lockedParent, 0o500);

        const shortHome = fs.mkdtempSync('/tmp/tn-eperm-');
        const prevHome = process.env.HOME;
        process.env.HOME = shortHome;
        const subs: { dispose(): void }[] = [];
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        let tm: TraceManager | undefined;
        try {
            vi.resetModules();
            const baseMock = await import('../test/vscodeMock');
            vi.doMock('vscode', () => ({
                ...baseMock,
                env: { uriScheme: 'vscode' },
                commands: { registerCommand: () => ({ dispose() {} }) },
                workspace: new Proxy(baseMock.workspace, {
                    get(target, prop, receiver) {
                        if (prop === 'onDidChangeWorkspaceFolders') { return () => ({ dispose() {} }); }
                        return Reflect.get(target, prop, receiver);
                    },
                }),
            }));
            const regActual = await vi.importActual<typeof import('./registry')>('./registry');
            vi.doMock('./registry', () => ({
                ...regActual,
                socketPathForPid: () => lockedSock,
            }));
            const serverMod = await import('./server');
            const tmMod = await import('../traceManager');

            const state = new Map<string, unknown>();
            tm = new tmMod.TraceManager({
                subscriptions: [],
                globalStorageUri: baseMock.Uri.file(path.join(shortHome, 'global')),
                storageUri: baseMock.Uri.file(path.join(shortHome, 'storage')),
                workspaceState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => { state.set(k, v); } },
            } as any);
            await tm.ensureReady();

            expect(() => serverMod.startBridge({ extensionPath: path.join(shortHome, 'ext'), subscriptions: subs } as any, tm!)).not.toThrow();
            expect(errSpy).toHaveBeenCalled();
        } finally {
            fs.chmodSync(lockedParent, 0o700);
            vi.doUnmock('./registry');
            vi.doUnmock('vscode');
            errSpy.mockRestore();
            for (const d of subs) { try { d.dispose(); } catch {} }
            tm?.dispose();
            if (prevHome === undefined) { delete process.env.HOME; } else { process.env.HOME = prevHome; }
            fs.rmSync(shortHome, { recursive: true, force: true });
        }
    });
});
