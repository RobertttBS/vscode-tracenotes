import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('vscode', () => import('./test/vscodeMock'));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Uri, Position, workspace, config, makeDoc, CancellationTokenSource } from './test/vscodeMock';
import { TraceManager } from './traceManager';
import { resolveProjectId } from './storage/projectId';
import { MAX_DEPTH, type TracePoint } from './types';

// ── Fixtures ─────────────────────────────────────────────────────

let tmp: string;
let managers: TraceManager[] = [];

/** One "folder" of the project: its own workspace root and per-folder storage. */
function makeContext(folder = 'ws') {
    const state = new Map<string, unknown>();
    return {
        subscriptions: [],
        globalStorageUri: Uri.file(path.join(tmp, 'global')),
        storageUri: Uri.file(path.join(tmp, `${folder}-storage`)),
        workspaceState: {
            get: (k: string) => state.get(k),
            update: async (k: string, v: unknown) => { state.set(k, v); },
        },
    } as any;
}

function openFolder(folder = 'ws') {
    const root = path.join(tmp, folder);
    fs.mkdirSync(root, { recursive: true });
    workspace.workspaceFolders = [{ uri: Uri.file(root), name: folder }];
    return root;
}

async function makeManager(ctx = makeContext()): Promise<TraceManager> {
    const m = new TraceManager(ctx);
    managers.push(m);
    await m.ensureReady();
    return m;
}

let seq = 0;
/** A file-less note card: validation never touches it, so tests stay deterministic. */
function note(name: string, extra: Partial<TracePoint> = {}): TracePoint {
    return {
        id: `${name}-${++seq}`, filePath: '', rangeOffset: [0, 0], lineRange: [0, 0],
        content: '', lang: 'plaintext', note: name, timestamp: 0, ...extra,
    };
}

const names = (list: TracePoint[]) => list.map(t => t.note);

/** traceIdMap / parentIdMap / traceIndex must mirror the active tree exactly after every mutation. */
function expectIndexConsistent(m: TraceManager) {
    const idMap: Map<string, TracePoint> = (m as any).traceIdMap;
    const parentMap: Map<string, string | null> = (m as any).parentIdMap;
    const fileIndex: Map<string, Set<TracePoint>> = (m as any).traceIndex;
    const expected = new Map<string, string | null>();
    const expectedFiles = new Map<string, Set<TracePoint>>();
    const walk = (list: TracePoint[], parent: string | null) => list.forEach(t => {
        expected.set(t.id, parent);
        expect(idMap.get(t.id)).toBe(t);
        const key = (m as any).fileIndexKey(t.filePath);
        if (!expectedFiles.has(key)) { expectedFiles.set(key, new Set()); }
        expectedFiles.get(key)!.add(t);
        walk(t.children ?? [], t.id);
    });
    walk(m.getAll(), null);
    expect(new Map(parentMap)).toEqual(expected);
    expect(new Set(idMap.keys())).toEqual(new Set(expected.keys()));
    expect(new Set(fileIndex.keys())).toEqual(new Set(expectedFiles.keys()));
    for (const [key, set] of expectedFiles) {
        expect([...fileIndex.get(key)!].every(t => set.has(t)) && fileIndex.get(key)!.size === set.size).toBe(true);
    }
}

beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tracenotes-test-'));
    config.projectId = 'test-project';
    openFolder();
});

afterEach(() => {
    managers.forEach(m => m.dispose());
    managers = [];
    workspace.textDocuments = [];
    fs.rmSync(tmp, { recursive: true, force: true });
});

// ── CRUD ─────────────────────────────────────────────────────────

describe('TraceManager CRUD', () => {
    it('adds, edits and reorders cards at the root', async () => {
        const m = await makeManager();
        const [a, b, c] = [note('a'), note('b'), note('c')];
        [a, b, c].forEach(t => m.add(t));
        expect(names(m.getAll())).toEqual(['a', 'b', 'c']);

        m.updateNote(b.id, 'b2');
        m.updateHighlight(b.id, 'red');
        expect(m.findTraceById(b.id)).toMatchObject({ note: 'b2', highlight: 'red' });

        m.reorder([c.id, a.id, b.id]);
        expect(names(m.getAll())).toEqual(['c', 'a', 'b2']);
        expectIndexConsistent(m);
    });

    it('moveTrace moves a subtree beside a sibling or under a parent, keeping indexes', async () => {
        const m = await makeManager();
        const [a, b, c, child] = [note('a'), note('b'), note('c'), note('child')];
        [a, b, c].forEach(t => m.add(t));
        m.moveTrace(c.id, { beside: a.id, after: false });
        expect(names(m.getAll())).toEqual(['c', 'a', 'b']);
        m.enterGroup(b.id);
        m.add(child);
        m.exitGroup();
        m.moveTrace(b.id, { parentId: a.id });
        expect(names(m.findTraceById(a.id)!.children!)).toEqual(['b']);
        expect(m.getParentGroupId(child.id)).toBe(b.id);
        expect(() => m.moveTrace(a.id, { parentId: child.id })).toThrow(/descendant/);
        m.moveTrace(child.id, { parentId: null });
        expect(names(m.getAll())).toEqual(['c', 'a', 'child']);
        expectIndexConsistent(m);
    });

    it('moveTrace pulls the group cursor back when it lands where enterGroup would refuse', async () => {
        const m = await makeManager();
        const chain = Array.from({ length: MAX_DEPTH - 1 }, (_, i) => note(`n${i}`)); // depths 0 … MAX_DEPTH-2
        chain.forEach((t, i) => { m.add(t); if (i < chain.length - 1) { m.enterGroup(t.id); } });
        m.jumpToGroup(null);
        const leaf = note('leaf');
        m.add(leaf);
        expect(m.enterGroup(leaf.id)).toBe(true);
        m.moveTrace(leaf.id, { parentId: chain[chain.length - 1].id }); // leaf now at MAX_DEPTH-1
        expect(m.getActiveGroupId()).toBe(chain[chain.length - 1].id);
        expectIndexConsistent(m);
    });

    it('addEmptyTrace adds a blank card and reports it via focusId', async () => {
        const m = await makeManager();
        const events: unknown[] = [];
        m.onDidChangeTraces(e => events.push(e));
        const id = m.addEmptyTrace();
        expect(m.findTraceById(id)).toMatchObject({ filePath: '', content: '', note: '' });
        expect(events).toContainEqual({ focusId: id });
        expectIndexConsistent(m);
    });

    it('remove drops the card with its subtree; undoRemove restores it in place', async () => {
        const m = await makeManager();
        const [a, b, c, child] = [note('a'), note('b'), note('c'), note('child')];
        [a, b, c].forEach(t => m.add(t));
        m.enterGroup(b.id);
        m.add(child);
        m.jumpToGroup(null);

        m.remove(b.id);
        expect(names(m.getAll())).toEqual(['a', 'c']);
        expect(m.findTraceById(child.id)).toBeUndefined();
        expectIndexConsistent(m);

        expect(m.undoRemove()).toBe(b.id);
        expect(names(m.getAll())).toEqual(['a', 'b', 'c']);
        expect(m.findTraceById(child.id)).toBeDefined();
        expectIndexConsistent(m);
        expect(m.undoRemove()).toBeNull();
    });

    it('removing the group you are inside returns the cursor to the root', async () => {
        const m = await makeManager();
        const g = note('g');
        m.add(g);
        m.enterGroup(g.id);
        m.remove(g.id);
        expect(m.getActiveGroupId()).toBeNull();
        expectIndexConsistent(m);
    });

    it('clear empties the active tree and every index', async () => {
        const m = await makeManager();
        const file = path.join(workspace.workspaceFolders![0].uri.fsPath, 'a.ts');
        const [g, child] = [note('g'), note('child', { filePath: file })];
        m.add(g);
        m.enterGroup(g.id);
        m.add(child);

        m.clear();
        expect(m.getAll()).toEqual([]);
        expect(m.getActiveGroupId()).toBeNull();
        expect(m.findTraceById(g.id)).toBeUndefined();
        expect(m.findTraceById(child.id)).toBeUndefined();
        expect(m.getTracesForFile(file)).toEqual([]);
        expectIndexConsistent(m);
    });

    it('undoRemove falls back to the tree root when the original parent is gone', async () => {
        const m = await makeManager();
        const [g, child] = [note('g'), note('child')];
        m.add(g);
        m.enterGroup(g.id);
        m.add(child);
        m.remove(child.id);
        m.clear(); // g is gone and has no undo entry of its own

        m.add(note('other'));
        expect(m.undoRemove()).toBe(child.id);
        expect(names(m.getAll())).toEqual(['other', 'child']);
        expect(m.getActiveGroupId()).toBeNull();
        expectIndexConsistent(m);
    });

    it('undoRemove switches back to the tree the card was removed from', async () => {
        const m = await makeManager();
        const first = m.getActiveTreeData()!.id;
        const a = note('a');
        m.add(a);
        m.remove(a.id);
        m.createTree('Second');

        expect(m.undoRemove()).toBe(a.id);
        expect(m.getActiveTreeData()!.id).toBe(first);
        expect(names(m.getAll())).toEqual(['a']);
        expectIndexConsistent(m);
    });

    it('undoRemove skips entries whose tree was deleted', async () => {
        const m = await makeManager();
        const first = m.getActiveTreeData()!.id;
        const a = note('a');
        m.add(a);
        m.remove(a.id);
        m.createTree('Second');
        m.deleteTree(first);

        expect(m.undoRemove()).toBeNull();
        expect(m.getActiveTreeData()!.name).toBe('Second');
        expect(m.getAll()).toEqual([]);
    });
});

// ── Groups & nesting ─────────────────────────────────────────────

describe('TraceManager groups', () => {
    it('adds into the entered group and tracks depth / breadcrumb', async () => {
        const m = await makeManager();
        const [a, b, inner] = [note('a'), note('b'), note('inner')];
        m.add(a);
        m.add(b);
        expect(m.enterGroup(b.id)).toBe(true);
        m.add(inner);

        expect(m.getActiveDepth()).toBe(1);
        expect(m.getActiveBreadcrumb()).toBe('2/');
        expect(names(m.getActiveChildren())).toEqual(['inner']);
        expect(m.getParentGroupId(inner.id)).toBe(b.id);

        expect(m.exitGroup()).toBeNull();
        expect(m.getActiveDepth()).toBe(0);
        expectIndexConsistent(m);
    });

    it('moveToChild nests at the top of the target; moveToParent puts it right after its old parent', async () => {
        const m = await makeManager();
        const [a, b, c, x] = [note('a'), note('b'), note('c'), note('x')];
        [a, b, c].forEach(t => m.add(t));
        m.enterGroup(a.id);
        m.add(x);
        m.jumpToGroup(null);

        m.moveToChild(c.id, a.id);
        expect(names(m.findTraceById(a.id)!.children!)).toEqual(['c', 'x']);
        expectIndexConsistent(m);

        m.moveToParent(c.id);
        expect(names(m.getAll())).toEqual(['a', 'c', 'b']);
        expectIndexConsistent(m);
    });

    it('refuses to move a card into its own descendant', async () => {
        const m = await makeManager();
        const [a, b] = [note('a'), note('b')];
        m.add(a);
        m.enterGroup(a.id);
        m.add(b);
        m.jumpToGroup(null);

        m.moveToChild(a.id, b.id);
        expect(m.getParentGroupId(b.id)).toBe(a.id);
        expect(names(m.getAll())).toEqual(['a']);
        expectIndexConsistent(m);
    });

    it(`caps nesting at MAX_DEPTH (${MAX_DEPTH})`, async () => {
        const m = await makeManager();
        const chain: TracePoint[] = [];
        for (let d = 0; d < MAX_DEPTH; d++) {
            const t = note(`d${d}`);
            m.add(t);
            chain.push(t);
            if (d < MAX_DEPTH - 1) { expect(m.enterGroup(t.id)).toBe(true); }
        }
        const deepest = chain[MAX_DEPTH - 1];
        expect(m.getActiveDepth()).toBe(MAX_DEPTH - 1);
        expect(m.enterGroup(deepest.id)).toBe(false);

        m.jumpToGroup(null);
        const loose = note('loose');
        m.add(loose);
        m.moveToChild(loose.id, deepest.id);
        expect(m.getParentGroupId(loose.id)).toBeNull();
        expectIndexConsistent(m);
    });

    it('importTraces nests parsed Markdown under a parent and enforces MAX_DEPTH', async () => {
        const m = await makeManager();
        const parent = note('parent');
        m.add(parent);
        const added = await m.importTraces('## A\n\n### B\n\n## C\n', parent.id);
        expect(names(added)).toEqual(['A', 'C']);
        expect(names(m.findTraceById(parent.id)!.children!)).toEqual(['A', 'C']);
        expect(names(added[0].children!)).toEqual(['B']);
        expectIndexConsistent(m);

        const [anchor, tail] = [added[0], added[1]];
        await m.importTraces('## Before\n', null, { id: anchor.id, after: false });
        await m.importTraces('## After\n', null, { id: anchor.id, after: true });
        expect(names(m.findTraceById(parent.id)!.children!)).toEqual(['Before', 'A', 'After', tail.note]);
        expectIndexConsistent(m);

        const tooDeep = Array.from({ length: MAX_DEPTH + 1 }, (_, d) => `${'#'.repeat(d + 2)} L${d}`).join('\n\n');
        await expect(m.importTraces(tooDeep, null)).rejects.toThrow(/maximum nesting depth/);
    });

    it('importTraces adds nothing when the user switched trees while it parsed', async () => {
        const m = await makeManager();
        const first = m.getActiveTreeData()!.id;
        m.createTree('Second');
        const second = m.getActiveTreeData()!.id;
        m.switchTree(first);

        const pending = m.importTraces('## x\n', null);
        m.switchTree(second); // parseMarkdown is still awaiting
        await expect(pending).rejects.toThrow(/active trace tree changed/);
        expect(m.getAll()).toEqual([]);
        m.switchTree(first);
        expect(m.getAll()).toEqual([]);
        expectIndexConsistent(m);
    });
});

// ── Trees ────────────────────────────────────────────────────────

describe('TraceManager trees', () => {
    it('createTree / switchTree keep each tree\'s cards separate', async () => {
        const m = await makeManager();
        const first = m.getActiveTreeData()!.id;
        m.add(note('in-first'));

        m.createTree('Second');
        expect(m.getActiveTreeData()!.name).toBe('Second');
        expect(m.getAll()).toEqual([]);
        m.add(note('in-second'));

        m.switchTree(first);
        expect(names(m.getAll())).toEqual(['in-first']);
        expect(m.getTreeList().map(t => t.name)).toEqual(['Default Trace', 'Second']);
        expectIndexConsistent(m);
    });

    it('deleting the last tree resets it to an empty default instead of removing it', async () => {
        const m = await makeManager();
        m.add(note('a'));
        m.deleteTree(m.getActiveTreeData()!.id);
        expect(m.getTreeList()).toHaveLength(1);
        expect(m.getActiveTreeData()!.name).toBe('Default Trace');
        expect(m.getAll()).toEqual([]);
        expectIndexConsistent(m);
    });

    it('importAllTrees gives a colliding tree a fresh id instead of overwriting', async () => {
        const m = await makeManager();
        const original = m.getActiveTreeData()!;
        m.add(note('mine'));
        const incoming = { id: original.id, name: 'Incoming', createdAt: 0, updatedAt: 0, traces: [note('theirs')] };

        await m.importAllTrees([incoming]);
        const list = m.getTreeList();
        expect(list).toHaveLength(2);
        expect(list[1].id).not.toBe(original.id);
        expect(m.getActiveTreeData()!.id).toBe(list[1].id);
        expect(names(m.getAll())).toEqual(['theirs']);
        m.switchTree(original.id);
        expect(names(m.getAll())).toEqual(['mine']);
        expectIndexConsistent(m);
    });

    it('importAllTrees gives imported traces fresh ids, so re-importing an export never duplicates them', async () => {
        const m = await makeManager();
        const g = note('g');
        m.add(g);
        m.enterGroup(g.id);
        m.add(note('kid'));

        await m.importAllTrees(m.getAllTrees()); // export → import into the same window
        const ids = m.getAllTrees().flatMap(t => m.getAllFlat(t.traces).map(x => x.id));
        expect(ids).toHaveLength(4);
        expect(new Set(ids).size).toBe(4);
        expect(names(m.getAll())).toEqual(['g']);
        expect(names(m.getAll()[0].children!)).toEqual(['kid']);
        expectIndexConsistent(m);
    });

    it('deleting the active tree activates its left neighbour', async () => {
        const m = await makeManager();
        const first = m.getActiveTreeData()!.id;
        m.createTree('Second');
        m.deleteTree(m.getActiveTreeData()!.id);
        expect(m.getActiveTreeData()!.id).toBe(first);
        expectIndexConsistent(m);
    });

    it('moveTraceToTree takes a subtree out of the active tree and resets a group cursor that left with it', async () => {
        const m = await makeManager();
        const first = m.getActiveTreeData()!.id;
        m.createTree('Second');
        const second = m.getActiveTreeData()!.id;
        const [g, kid, keep] = [note('g'), note('kid'), note('keep')];
        m.add(keep);
        m.add(g);
        m.enterGroup(g.id);
        m.add(kid);

        m.moveTraceToTree(g.id, first);
        expect(m.getActiveGroupId()).toBeNull();
        expect(names(m.getAll())).toEqual(['keep']);
        expectIndexConsistent(m);

        m.switchTree(first);
        expect(names(m.getAll())).toEqual(['g']);
        expect(names(m.findTraceById(g.id)!.children!)).toEqual(['kid']);
        expectIndexConsistent(m);
        expect(() => m.moveTraceToTree(keep.id, second)).toThrow(/not found in the active tree/);
    });
});

// ── Edits & anchoring ────────────────────────────────────────────

describe('TraceManager anchoring', () => {
    const CODE = 'const a = 1;\nfunction target() { return 42; }\nconst z = 2;\n';
    const SNIPPET = 'function target() { return 42; }';

    async function managerWithTrace(file: string) {
        const m = await makeManager();
        const start = CODE.indexOf(SNIPPET);
        const t = note('t', { filePath: file, rangeOffset: [start, start + SNIPPET.length], lineRange: [1, 1], content: SNIPPET });
        m.add(t);
        return { m, t, start };
    }

    it('shifts offsets and lines when text is inserted above the trace', async () => {
        const file = path.join(workspace.workspaceFolders![0].uri.fsPath, 'a.ts');
        const { m, t, start } = await managerWithTrace(file);
        const inserted = '// header\n';
        m.handleTextDocumentChange({
            document: makeDoc(file, inserted + CODE, 2),
            contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: inserted }],
        } as any);
        expect(t.rangeOffset).toEqual([start + inserted.length, start + inserted.length + SNIPPET.length]);
        expect(t.lineRange).toEqual([2, 2]);
    });

    it('leaves the trace alone when text changes below it', async () => {
        const file = path.join(workspace.workspaceFolders![0].uri.fsPath, 'a.ts');
        const { m, t, start } = await managerWithTrace(file);
        m.handleTextDocumentChange({
            document: makeDoc(file, CODE + 'extra\n', 2),
            contentChanges: [{ rangeOffset: CODE.length, rangeLength: 0, text: 'extra\n' }],
        } as any);
        expect(t.rangeOffset).toEqual([start, start + SNIPPET.length]);
    });

    it('applies several changes in one event: grows a trace edited inside, shifts the one after', async () => {
        const file = path.join(workspace.workspaceFolders![0].uri.fsPath, 'a.ts');
        const { m, t, start } = await managerWithTrace(file);
        const first = note('first', { filePath: file, rangeOffset: [0, 12], lineRange: [0, 0], content: 'const a = 1;' });
        m.add(first);
        // Offsets are against the pre-edit text, as VS Code reports them.
        const zAt = CODE.indexOf('const z');
        const after = 'const abc = 1;\nY' + SNIPPET + '\n// x\nconst z = 2;\n';
        m.handleTextDocumentChange({
            document: makeDoc(file, after, 2),
            contentChanges: [
                { rangeOffset: 6, rangeLength: 1, text: 'abc' },  // inside `first`: +2
                { rangeOffset: zAt, rangeLength: 0, text: '// x\n' }, // below both
                { rangeOffset: start, rangeLength: 0, text: 'Y' },  // right at t's start: +1
            ],
        } as any);
        expect(first.rangeOffset).toEqual([0, 14]);
        expect(after.slice(...first.rangeOffset)).toBe('const abc = 1;');
        expect(t.rangeOffset).toEqual([start + 3, start + 3 + SNIPPET.length]);
        expect(after.slice(...t.rangeOffset)).toBe(SNIPPET);
        expect(t.lineRange).toEqual([1, 1]);
    });

    it('re-anchors a trace whose code moved, and orphans one whose code is gone', async () => {
        const file = path.join(workspace.workspaceFolders![0].uri.fsPath, 'a.ts');
        const { m, t } = await managerWithTrace(file);

        const moved = '\n\n\n// lots of new lines\n' + CODE;
        await m.validateDocumentNow(makeDoc(file, moved, 2));
        expect(t.orphaned).toBeFalsy();
        expect(moved.slice(t.rangeOffset[0], t.rangeOffset[1])).toBe(SNIPPET);
        expect(t.lineRange).toEqual([5, 5]);

        await m.validateDocumentNow(makeDoc(file, 'nothing to see here\n', 3));
        expect(t.orphaned).toBe(true);
    });

    it('a delete crossing the trace start leaves offsets for validation; validation orphans it (too little left to fuzzy-match)', async () => {
        const file = path.join(workspace.workspaceFolders![0].uri.fsPath, 'a.ts');
        const { m, t, start } = await managerWithTrace(file);
        const cut = start + 'function'.length; // deletes `const a = 1;\nfunction`
        const after = CODE.slice(cut);
        m.handleTextDocumentChange({
            document: makeDoc(file, after, 2),
            contentChanges: [{ rangeOffset: 0, rangeLength: cut, text: '' }],
        } as any);
        expect(t.rangeOffset).toEqual([start, start + SNIPPET.length]); // not shifted or shrunk blindly
        fs.writeFileSync(file, after);
        await m.validateDocumentNow(makeDoc(file, after, 2));
        expect(t.orphaned).toBe(true);
    });

    it('a delete swallowing the whole trace orphans it on validation', async () => {
        const file = path.join(workspace.workspaceFolders![0].uri.fsPath, 'a.ts');
        const { m, t, start } = await managerWithTrace(file);
        const after = CODE.slice(0, start - 1) + CODE.slice(start + SNIPPET.length + 1);
        m.handleTextDocumentChange({
            document: makeDoc(file, after, 2),
            contentChanges: [{ rangeOffset: start - 1, rangeLength: SNIPPET.length + 2, text: '' }],
        } as any);
        fs.writeFileSync(file, after);
        await m.validateDocumentNow(makeDoc(file, after, 2));
        expect(t.orphaned).toBe(true);
    });

    it('recovers a trace whose old range now lies past EOF instead of orphaning it', async () => {
        const file = path.join(workspace.workspaceFolders![0].uri.fsPath, 'a.ts');
        const { m, t } = await managerWithTrace(file);
        const shrunk = SNIPPET + '\n'; // lines above deleted outside a live edit stream
        await m.validateDocumentNow(makeDoc(file, shrunk, 2));
        expect(t.orphaned).toBeFalsy();
        expect(t.rangeOffset).toEqual([0, SNIPPET.length]);
        expect(t.lineRange).toEqual([0, 0]);
    });

    it('validateActiveTreeBackground keeps traceIndex in sync after cross-file recovery', async () => {
        const root = workspace.workspaceFolders![0].uri.fsPath;
        const [a, b] = [path.join(root, 'a.ts'), path.join(root, 'b.ts')];
        fs.writeFileSync(a, 'nothing here anymore\n');
        fs.writeFileSync(b, '// moved\n' + SNIPPET + '\n');
        const { m, t } = await managerWithTrace(a);
        const findFiles = workspace.findFiles;
        workspace.findFiles = (async () => [Uri.file(b)]) as typeof findFiles;
        try {
            await m.validateActiveTreeBackground();
        } finally {
            workspace.findFiles = findFiles;
        }
        expect(t).toMatchObject({ filePath: b, orphaned: false, lineRange: [1, 1] });
        expect(m.getTracesForFile(a)).toEqual([]);
        expect(m.getTracesForFile(b)).toEqual([t]);
        expectIndexConsistent(m);
    });

    it('a trace removed during cross-file recovery does not come back into traceIndex', async () => {
        const root = workspace.workspaceFolders![0].uri.fsPath;
        const [a, b] = [path.join(root, 'a.ts'), path.join(root, 'b.ts')];
        fs.writeFileSync(a, 'nothing here anymore\n');
        fs.writeFileSync(b, '// moved\n' + SNIPPET + '\n');
        const { m, t } = await managerWithTrace(a);
        const findFiles = workspace.findFiles;
        // The user deletes the card while the workspace search is in flight.
        workspace.findFiles = (async () => { m.remove(t.id); return [Uri.file(b)]; }) as typeof findFiles;
        try {
            await m.validateDocumentNow(makeDoc(a, 'nothing here anymore\n', 2));
        } finally {
            workspace.findFiles = findFiles;
        }
        expect(m.getTracesForFile(b)).toEqual([]);
        expectIndexConsistent(m);
    });

    it.each([
        ['validateDocumentNow', (m: TraceManager, a: string) => m.validateDocumentNow(makeDoc(a, 'nothing here anymore\n', 2))],
        ['validateActiveTreeBackground', (m: TraceManager) => m.validateActiveTreeBackground(true)],
    ])('%s does not overwrite a trace the user relocated during cross-file recovery', async (_name, run) => {
        const root = workspace.workspaceFolders![0].uri.fsPath;
        const [a, b, c] = [path.join(root, 'a.ts'), path.join(root, 'b.ts'), path.join(root, 'c.ts')];
        fs.writeFileSync(a, 'nothing here anymore\n');
        fs.writeFileSync(b, '// moved\n' + SNIPPET + '\n');
        const { m, t } = await managerWithTrace(a);
        const findFiles = workspace.findFiles;
        workspace.findFiles = (async () => {
            m.relocateTrace(t.id, makeDoc(c, 'let moved = true;\n'), { start: new Position(0, 0), end: new Position(0, 17) } as any);
            return [Uri.file(b)];
        }) as typeof findFiles;
        try {
            await run(m, a);
        } finally {
            workspace.findFiles = findFiles;
        }
        expect(t).toMatchObject({ filePath: c, content: 'let moved = true;', rangeOffset: [0, 17] });
        expect(m.getTracesForFile(c)).toEqual([t]);
        expectIndexConsistent(m);
    });

    it('getTracesForFile follows relocateTrace to the new file', async () => {
        const root = workspace.workspaceFolders![0].uri.fsPath;
        const [a, b] = [path.join(root, 'a.ts'), path.join(root, 'b.ts')];
        const { m, t } = await managerWithTrace(a);
        const doc = makeDoc(b, 'let moved = true;\n');
        m.relocateTrace(t.id, doc, { start: new Position(0, 0), end: new Position(0, 17) } as any);
        expect(m.getTracesForFile(a)).toEqual([]);
        expect(m.getTracesForFile(b)).toEqual([t]);
        expect(t).toMatchObject({ filePath: b, content: 'let moved = true;', rangeOffset: [0, 17] });
        expectIndexConsistent(m);

        // A file-less note card leaves the shared note bucket when it gets code attached.
        const n = note('n');
        m.add(n);
        m.relocateTrace(n.id, doc, { start: new Position(0, 0), end: new Position(0, 3) } as any);
        expect(m.getTracesForFile(b)).toEqual([t, n]);
        expectIndexConsistent(m);
    });

    it('resumes validation via debounce timer when a pure right-shift edit interrupts tab-switch validateDocumentNow', async () => {
        vi.useFakeTimers();
        const file = path.join(workspace.workspaceFolders![0].uri.fsPath, 'tabSwitchEdit.ts');
        // External drift: trace originally at [0, SNIPPET.length] now lives after a header
        const driftedText = '// external header\n' + CODE;
        fs.writeFileSync(file, driftedText);
        const m = await makeManager();
        const t = note('drifted', {
            filePath: file,
            rangeOffset: [0, SNIPPET.length],
            lineRange: [0, 0],
            content: SNIPPET,
        });
        m.add(t);

        const docV1 = makeDoc(file, driftedText, 1);
        const docV2 = makeDoc(file, '\n' + driftedText, 2);
        workspace.textDocuments = [docV1];

        const origRecover = (m as any).recoverTracePoints.bind(m);
        let hooked = false;
        (m as any).recoverTracePoints = async (...args: any[]) => {
            if (!hooked) {
                hooked = true;
                // User types a newline at offset 0 (above all traces) while tab-switch validation is running
                workspace.textDocuments = [docV2];
                m.handleTextDocumentChange({
                    document: docV2,
                    contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: '\n' }],
                } as any);
            }
            return origRecover(...args);
        };

        try {
            await m.validateDocumentNow(docV1);
            expect((m as any).validationDebounceTimer).toBeDefined();

            await vi.advanceTimersByTimeAsync(550);
            const expectedStart = ('\n' + driftedText).indexOf(SNIPPET);
            expect(t.orphaned).toBeFalsy();
            expect(t.rangeOffset).toEqual([expectedStart, expectedStart + SNIPPET.length]);
            expectIndexConsistent(m);
        } finally {
            m.dispose();
            workspace.textDocuments = [];
            vi.useRealTimers();
        }
    });

    it('processValidationQueue: a stale doc is not rerun in the same pass and the rest of the queue still runs', async () => {
        vi.useFakeTimers();
        const m = await makeManager();
        const dir = workspace.workspaceFolders![0].uri.fsPath;
        const a = makeDoc(path.join(dir, 'qa.ts'), CODE, 1);
        const b = makeDoc(path.join(dir, 'qb.ts'), CODE, 1);
        workspace.textDocuments = [a, b];
        const calls: string[] = [];
        (m as any).validateDocumentTraces = async (doc: any) => {
            calls.push(doc.uri.toString());
            return { changed: false, stale: doc === a && calls.length === 1 };
        };
        const pending: Map<string, any> = (m as any).pendingValidationDocs;
        pending.set(a.uri.toString(), { uri: a.uri, version: 1 });
        pending.set(b.uri.toString(), { uri: b.uri, version: 1 });
        try {
            await (m as any).processValidationQueue(new CancellationTokenSource().token);
            expect(calls).toEqual([a.uri.toString(), b.uri.toString()]);
            expect([...pending.keys()]).toEqual([a.uri.toString()]);
            expect((m as any).validationDebounceTimer).toBeDefined();
        } finally {
            m.dispose();
            vi.useRealTimers();
        }
    });

    it('cancels validateActiveTreeBackground on file edit so slow search cannot overwrite post-edit positions', async () => {
        const file = path.join(workspace.workspaceFolders![0].uri.fsPath, 'bgEdit.ts');
        const initial = '// drifted\n' + CODE;
        fs.writeFileSync(file, initial);
        const m = await makeManager();
        const t = note('bg', {
            filePath: file,
            rangeOffset: [0, SNIPPET.length],
            lineRange: [0, 0],
            content: SNIPPET,
        });
        m.add(t);

        const preEditStart = initial.indexOf(SNIPPET);
        const editedPrefix = '// user typed several lines\n// line 2\n';
        const postEdit = editedPrefix + initial;
        const postEditStart = postEdit.indexOf(SNIPPET);

        const origRecover = (m as any).recoverTracePoints.bind(m);
        (m as any).recoverTracePoints = async () => {
            // While slow background search is running, user edits the file at offset 0:
            // first anchor t at preEditStart then shift by editedPrefix via handleTextDocumentChange
            t.rangeOffset = [preEditStart, preEditStart + SNIPPET.length];
            t.lineRange = [2, 2];
            m.handleTextDocumentChange({
                document: makeDoc(file, postEdit, 2),
                contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: editedPrefix }],
            } as any);
            // Slow search resolves with stale pre-edit offset!
            return { offset: [preEditStart, preEditStart + SNIPPET.length] as [number, number], uri: Uri.file(file) };
        };

        try {
            await m.validateActiveTreeBackground(true);
            // Must keep the post-edit shifted offset, NOT the stale pre-edit recovery offset
            expect(t.rangeOffset).toEqual([postEditStart, postEditStart + SNIPPET.length]);
            expectIndexConsistent(m);
        } finally {
            (m as any).recoverTracePoints = origRecover;
            m.dispose();
        }
    });

    it('does not abort validateActiveTreeBackground for edits to untraced files or save-only events', async () => {
        const dir = workspace.workspaceFolders![0].uri.fsPath;
        const fileA = path.join(dir, 'bgKeepA.ts');
        const fileB = path.join(dir, 'bgKeepB.ts');
        const drifted = '// drifted\n' + CODE;
        fs.writeFileSync(fileA, drifted);
        fs.writeFileSync(fileB, drifted);
        const m = await makeManager();
        const opts = { rangeOffset: [0, SNIPPET.length] as [number, number], lineRange: [0, 0] as [number, number], content: SNIPPET };
        const a = note('a', { filePath: fileA, ...opts });
        const b = note('b', { filePath: fileB, ...opts });
        m.add(a);
        m.add(b);

        const origRecover = (m as any).recoverTracePoints.bind(m);
        let calls = 0;
        (m as any).recoverTracePoints = async (...args: any[]) => {
            if (calls++ === 0) {
                // Typing in a file with no traces, and a save (no contentChanges) of a traced file.
                m.handleTextDocumentChange({
                    document: makeDoc(path.join(dir, 'untraced.md'), 'x', 2),
                    contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: 'x' }],
                } as any);
                m.handleTextDocumentChange({ document: makeDoc(fileA, drifted, 1), contentChanges: [] } as any);
            }
            return origRecover(...args);
        };

        try {
            await m.validateActiveTreeBackground(true);
            expect(calls).toBe(2);
            expect(a.orphaned).toBeFalsy();
            expect(b.orphaned).toBeFalsy();
            expect(b.rangeOffset).toEqual([drifted.indexOf(SNIPPET), drifted.indexOf(SNIPPET) + SNIPPET.length]);
        } finally {
            (m as any).recoverTracePoints = origRecover;
            m.dispose();
        }
    });
});

// ── Persistence ──────────────────────────────────────────────────

describe('TraceManager persistence', () => {
    it('round-trips trees, nesting and the tree/group cursor through disk', async () => {
        const ctx = makeContext();
        const m1 = await makeManager(ctx);
        const [a, b] = [note('a'), note('b')];
        m1.add(a);
        m1.enterGroup(a.id);
        m1.add(b);
        m1.createTree('Second');
        m1.add(note('s'));
        m1.switchTree(m1.getTreeList()[0].id);
        // switchTree kicks off validation without awaiting it; settle it so it can't race the save.
        await m1.validateActiveTreeBackground();
        m1.enterGroup(a.id);
        await m1.flush();

        const m2 = await makeManager(ctx); // same folder → simulates a window reload
        expect(m2.getAllTrees()).toEqual(m1.getAllTrees());
        expect(m2.getActiveTreeData()).toEqual(m1.getActiveTreeData());
        expect(m2.getActiveGroupId()).toBe(a.id);
        expectIndexConsistent(m2);
    });

    it('shares trees across folders of one project, with paths relative to each folder', async () => {
        const rootA = workspace.workspaceFolders![0].uri.fsPath;
        const m1 = await makeManager(makeContext('ws'));
        m1.add(note('t', { filePath: path.join(rootA, 'src', 'x.ts') }));
        await m1.flush();

        const rootB = openFolder('other-checkout');
        const m2 = await makeManager(makeContext('other-checkout'));
        expect(m2.getAll()[0].filePath).toBe(path.join(rootB, 'src', 'x.ts'));
    });

    it('falls back to the backup when the main file is corrupt', async () => {
        const ctx = makeContext();
        const m1 = await makeManager(ctx);
        m1.add(note('first'));
        await m1.flush();
        m1.add(note('second'));
        await m1.flush(); // rotates the 'first'-only file into the backup

        const dir = path.join(tmp, 'global', 'projects');
        const [hash] = fs.readdirSync(dir);
        fs.writeFileSync(path.join(dir, hash, 'tracenotes.data.json'), '{ not json');

        const m2 = await makeManager(ctx);
        expect(names(m2.getAll())).toEqual(['first']);
    });

    it('an edit shift rewrites only this folder\'s positions file, not the shared trees file', async () => {
        const file = path.join(workspace.workspaceFolders![0].uri.fsPath, 'a.ts');
        const m = await makeManager();
        const t = note('t', { filePath: file, rangeOffset: [0, 12], lineRange: [0, 0], content: 'const a = 1;' });
        m.add(t);
        await m.flush();
        const dir = path.join(tmp, 'global', 'projects');
        const dataFile = path.join(dir, fs.readdirSync(dir)[0], 'tracenotes.data.json');
        const sharedBefore = fs.readFileSync(dataFile, 'utf8');

        m.handleTextDocumentChange({
            document: makeDoc(file, '\nconst a = 1;\n', 2),
            contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: '\n' }],
        } as any);
        await m.flush();
        expect(fs.readFileSync(dataFile, 'utf8')).toBe(sharedBefore);
        const positions = fs.readFileSync(path.join(tmp, 'ws-storage', 'tracenotes.positions.json'), 'utf8');
        expect(positions).toContain(t.id);
        expect(positions).toMatch(/\[\s*1,\s*13\s*\]/);
    });

    it('flush writes nothing when nothing changed', async () => {
        const m = await makeManager();
        await m.flush();
        expect(fs.existsSync(path.join(tmp, 'global', 'projects'))).toBe(true); // dir is created on load
        const [hash] = fs.readdirSync(path.join(tmp, 'global', 'projects'));
        expect(fs.existsSync(path.join(tmp, 'global', 'projects', hash, 'tracenotes.data.json'))).toBe(false);
    });

    it('migrates a legacy flat array from workspaceState into a default tree, then clears it', async () => {
        const ctx = makeContext();
        await ctx.workspaceState.update('tracenotes.traces', [note('old')]);
        const m = await makeManager(ctx);
        expect(m.getActiveTreeData()!.name).toBe('Default Trace');
        expect(names(m.getAll())).toEqual(['old']);
        expect(ctx.workspaceState.get('tracenotes.traces')).toBeUndefined();
        expectIndexConsistent(m);

        const m2 = await makeManager(ctx); // now read back from the shared file
        expect(names(m2.getAll())).toEqual(['old']);
    });

    it('folds this folder\'s pre-sharing data file into the shared file and renames it .migrated', async () => {
        const legacyDir = path.join(tmp, 'ws-storage');
        fs.mkdirSync(legacyDir, { recursive: true });
        const legacy = [{ id: 'legacy', name: 'Legacy', createdAt: 0, updatedAt: 0, traces: [note('kept')] }];
        fs.writeFileSync(path.join(legacyDir, 'tracenotes.data.json'), JSON.stringify(legacy));

        const m = await makeManager();
        expect(m.getTreeList().map(t => t.name)).toContain('Legacy');
        expect(fs.existsSync(path.join(legacyDir, 'tracenotes.data.json'))).toBe(false);
        expect(fs.existsSync(path.join(legacyDir, 'tracenotes.data.json.migrated'))).toBe(true);

        const m2 = await makeManager(); // migration is one-time; the tree now comes from the shared file
        expect(m2.getTreeList().filter(t => t.name === 'Legacy')).toHaveLength(1);
    });

    async function twoProjects() {
        config.projectId = 'p2';
        const other = await makeManager(makeContext('p2-window'));
        other.add(note('theirs'));
        await other.flush();
        config.projectId = 'test-project';
        const m = await makeManager();
        m.add(note('mine'));
        config.projectId = 'p2';
        return m;
    }
    const allNames = (m: TraceManager) => m.getAllTrees().flatMap(t => names(t.traces));

    it('switchProject without merge loads only the new project\'s traces', async () => {
        const m = await twoProjects();
        await m.switchProject(false);
        expect(allNames(m)).toEqual(['theirs']);
        expectIndexConsistent(m);
    });

    it('switchProject with merge carries this window\'s traces into the new project and saves them', async () => {
        const m = await twoProjects();
        await m.switchProject(true);
        expect(allNames(m).sort()).toEqual(['mine', 'theirs']);
        expectIndexConsistent(m);
        const reloaded = await makeManager(makeContext('p2-window'));
        expect(allNames(reloaded).sort()).toEqual(['mine', 'theirs']);
    });

    it('reloadFromDisk picks up another window\'s save and keeps this window\'s group cursor', async () => {
        const m1 = await makeManager(makeContext('ws'));
        const group = note('group');
        m1.add(group);
        m1.enterGroup(group.id);
        await m1.flush();

        const m2 = await makeManager(makeContext('ws2'));
        m2.add(note('from-other-window'));
        await m2.flush();

        await (m1 as any).reloadFromDisk();
        expect(names(m1.getAllTrees()[0].traces)).toEqual(['group', 'from-other-window']);
        expect(m1.getActiveGroupId()).toBe(group.id);
        expectIndexConsistent(m1);
    });

    it('reloadFromDisk does not drop this window\'s unsaved changes', async () => {
        const m1 = await makeManager(makeContext('ws'));
        const m2 = await makeManager(makeContext('ws2'));
        m2.add(note('theirs'));
        await m2.flush();
        m1.add(note('mine')); // dirty, save still debounced

        await (m1 as any).reloadFromDisk();
        expect(names(m1.getAll())).toEqual(['mine']);
    });

    it('reads the git origin through a worktree\'s .git file and commondir', async () => {
        delete config.projectId;
        const main = path.join(tmp, 'main', '.git');
        const wtGit = path.join(main, 'worktrees', 'wt');
        fs.mkdirSync(wtGit, { recursive: true });
        fs.writeFileSync(path.join(wtGit, 'commondir'), '../..\n');
        fs.writeFileSync(path.join(main, 'config'), '[remote "origin"]\n\turl = git@github.com:me/proj.git\n');
        const root = workspace.workspaceFolders![0].uri.fsPath;
        fs.writeFileSync(path.join(root, '.git'), `gitdir: ${wtGit}\n`);
        expect(await resolveProjectId(Uri.file(root) as any)).toEqual({ id: 'github.com/me/proj', source: 'git origin' });

        // Submodule: the gitdir holds config itself, no commondir.
        const sub = path.join(tmp, 'super', '.git', 'modules', 'sub');
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(path.join(sub, 'config'), '[remote "origin"]\n\turl = https://github.com/me/sub.git\n');
        fs.writeFileSync(path.join(root, '.git'), `gitdir: ${path.relative(root, sub)}\n`);
        expect(await resolveProjectId(Uri.file(root) as any)).toEqual({ id: 'github.com/me/sub', source: 'git origin' });
    });

    it('reloadFromDisk resets activeGroupId cleanly when external window deleted the active group', async () => {
        const m1 = await makeManager(makeContext('ws'));
        const group = note('group');
        const inner = note('inner');
        const survivor = note('survivor');
        m1.add(group);
        m1.enterGroup(group.id);
        m1.add(inner);
        m1.exitGroup();
        m1.add(survivor);
        m1.enterGroup(group.id);
        await m1.flush();

        const m2 = await makeManager(makeContext('ws2'));
        m2.remove(group.id);
        await m2.flush();

        await (m1 as any).reloadFromDisk();
        expect(m1.getActiveGroupId()).toBeNull();
        expect(names(m1.getAll())).toEqual(['survivor']);
        expect(m1.findTraceById(group.id)).toBeUndefined();
        expect(m1.findTraceById(inner.id)).toBeUndefined();
        expectIndexConsistent(m1);
    });

    it('reloadFromDisk keeps per-checkout positions across multiple trees while picking up shared updates', async () => {
        const rootA = workspace.workspaceFolders![0].uri.fsPath;
        const m1 = await makeManager(makeContext('ws'));
        const t1 = note('t1', { filePath: path.join(rootA, 'src', 'a.ts'), rangeOffset: [10, 20], lineRange: [1, 1] });
        m1.add(t1);
        m1.createTree('Second');
        const t2 = note('t2', { filePath: path.join(rootA, 'src', 'b.ts'), rangeOffset: [30, 40], lineRange: [2, 2] });
        m1.add(t2);
        await m1.flush();

        // Simulate checkout 1 shifting t1 via edit (positions-only save)
        m1.switchTree(m1.getTreeList()[0].id);
        m1.handleTextDocumentChange({
            document: makeDoc(path.join(rootA, 'src', 'a.ts'), '// shifted\n'.repeat(2) + 'code', 2),
            contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: '// shifted\n'.repeat(2) }],
        } as any);
        await m1.flush();
        const shiftedOffset = [...t1.rangeOffset];

        // External checkout 2 adds a card to Second tree and saves shared data
        const rootB = openFolder('ws2');
        const m2 = await makeManager(makeContext('ws2'));
        m2.switchTree(m2.getTreeList()[1].id);
        m2.add(note('t3', { filePath: path.join(rootB, 'src', 'c.ts'), rangeOffset: [5, 15], lineRange: [0, 0] }));
        await m2.flush();

        // Checkout 1 reloads from disk
        openFolder('ws');
        await (m1 as any).reloadFromDisk();
        expect(m1.getAllTrees()).toHaveLength(2);
        expect(m1.findTraceById(t1.id)!.rangeOffset).toEqual(shiftedOffset);
        m1.switchTree(m1.getTreeList()[1].id);
        expect(names(m1.getAll())).toEqual(['t2', 't3']);
        expect(m1.getAll()[1].filePath).toBe(path.join(rootA, 'src', 'c.ts'));
        expectIndexConsistent(m1);
    });

    it('importTraceTree creates a new active tree, resets activeGroupId, and maintains index consistency', async () => {
        const m = await makeManager(makeContext('ws'));
        const g = note('existing-group');
        m.add(g);
        m.enterGroup(g.id);
        expect(m.getActiveGroupId()).toBe(g.id);

        const md = [
            '# Trace Export',
            '',
            '## 1. %%Important%% Root One',
            '',
            '### 1. Child One',
            '',
            '## 2. %%Tip%% Root Two',
        ].join('\n');

        await m.importTraceTree(md, 'Imported Tree');
        expect(m.getActiveTreeData()!.name).toBe('Imported Tree');
        expect(m.getActiveGroupId()).toBeNull();
        expect(names(m.getAll())).toEqual(['Root One', 'Root Two']);
        expect(m.getAll()[0].highlight).toBe('red');
        expect(m.getAll()[1].highlight).toBe('green');
        expect(names(m.getAll()[0].children!)).toEqual(['Child One']);
        expectIndexConsistent(m);
    });
});

// ── R2 Index Consistency & Flush Serialization ───────────────────

describe('TraceManager R2 consistency & flush serialization', () => {
    it('createTree resets activeGroupId and persists it', async () => {
        const ctx = makeContext();
        const m = await makeManager(ctx);
        const g = note('g');
        m.add(g);
        m.enterGroup(g.id);
        expect(m.getActiveGroupId()).toBe(g.id);

        m.createTree('Second');
        expect(m.getActiveGroupId()).toBeNull();
        expect(ctx.workspaceState.get('tracenotes.activeGroupId')).toBeUndefined();
        expectIndexConsistent(m);
    });

    it('moveToChild ignores missing targetId and enforces MAX_DEPTH for nested subtrees', async () => {
        const m = await makeManager();
        const a = note('a');
        m.add(a);
        m.moveToChild(a.id, 'missing-target-id');
        expect(m.findTraceById(a.id)).toBeDefined();
        expect(names(m.getAll())).toEqual(['a']);
        expectIndexConsistent(m);

        // Build a 9-level chain (depths 0..8) and a 2-level subtree (height = 2)
        const chain: TracePoint[] = [];
        for (let d = 0; d < MAX_DEPTH - 1; d++) {
            const c = note(`c${d}`);
            m.add(c);
            chain.push(c);
            if (d < MAX_DEPTH - 2) { m.enterGroup(c.id); }
        }
        m.jumpToGroup(null);
        const subRoot = note('subRoot');
        const subLeaf = note('subLeaf');
        m.add(subRoot);
        m.enterGroup(subRoot.id);
        m.add(subLeaf);
        m.jumpToGroup(null);

        // Moving height-2 subtree under depth-8 node would push subLeaf to depth 10 (exceeding MAX_DEPTH=10)
        m.moveToChild(subRoot.id, chain[MAX_DEPTH - 2].id);
        expect(m.getParentGroupId(subRoot.id)).toBeNull();
        expectIndexConsistent(m);
    });

    it('reorder deduplicates ids and preserves omitted active children', async () => {
        const m = await makeManager();
        const [a, b, c] = [note('a'), note('b'), note('c')];
        [a, b, c].forEach(t => m.add(t));

        m.reorder([b.id, b.id]);
        expect(names(m.getAll())).toEqual(['b', 'a', 'c']);
        expectIndexConsistent(m);
    });

    it('relocateTrace uses fileIndexKey consistently for non-file URI schemes', async () => {
        const m = await makeManager();
        const a = note('a', { filePath: '/ws/old.ts' });
        m.add(a);
        const untitledDoc = {
            uri: { scheme: 'untitled', fsPath: 'Untitled-1', toString: () => 'untitled:Untitled-1' },
            languageId: 'plaintext',
            getText: () => 'hello',
            offsetAt: () => 0,
        } as any;
        m.relocateTrace(a.id, untitledDoc, { start: new Position(0, 0), end: new Position(0, 5) } as any);
        expect(m.getTracesForFile('Untitled-1')).toEqual([a]);
        expectIndexConsistent(m);
    });

    it('switchProject(false) clears removeUndoStack so undoRemove does not leak across projects', async () => {
        config.projectId = 'proj-one';
        const m = await makeManager();
        const doomed = note('doomed-in-p1');
        m.add(doomed);
        m.remove(doomed.id);

        config.projectId = 'proj-two';
        await m.switchProject(false);
        expect(m.undoRemove()).toBeNull();
        expect(m.getAll()).toEqual([]);
        expectIndexConsistent(m);
    });

    it('flush serializes concurrent calls and waits for in-flight write plus newly dirtied state', async () => {
        const m = await makeManager();
        m.add(note('first'));

        const storage = (m as any).fileStorage;
        const origSave = storage.save.bind(storage);
        let saveCount = 0;
        let releaseFirstSave!: () => void;
        const firstSaveStarted = new Promise<void>(resolve => {
            storage.save = async (trees: any) => {
                saveCount++;
                if (saveCount === 1) {
                    resolve();
                    await new Promise<void>(r => { releaseFirstSave = r; });
                }
                return origSave(trees);
            };
        });

        const p1 = m.flush();
        await firstSaveStarted;

        // While p1 is mid-write, add another card and call flush() again (simulating deactivate())
        m.add(note('second'));
        let p2Resolved = false;
        const p2 = m.flush().then(() => { p2Resolved = true; });

        await Promise.resolve();
        expect(p2Resolved).toBe(false);

        releaseFirstSave();
        await Promise.all([p1, p2]);
        expect(p2Resolved).toBe(true);

        const reloaded = await makeManager();
        expect(names(reloaded.getAll())).toEqual(['first', 'second']);
    });

    it('dispose cleans up fileStorage logger, close listener, undo stack, and text caches', async () => {
        let closeDisposed = false;
        let loggerDisposed = false;
        const origOnClose = workspace.onDidCloseTextDocument;
        workspace.onDidCloseTextDocument = () => ({ dispose: () => { closeDisposed = true; } });
        const ctx = makeContext();
        const m = new TraceManager(ctx);
        await m.ensureReady();
        workspace.onDidCloseTextDocument = origOnClose;

        (m as any).fileStorage.logger.dispose = () => { loggerDisposed = true; };
        const t = note('temp');
        m.add(t);
        m.remove(t.id);
        (m as any).normalizeFullText('abc   def');
        (m as any).lowerFullText('ABC');

        m.dispose();
        expect(closeDisposed).toBe(true);
        expect(loggerDisposed).toBe(true);
        expect((m as any).normTextCache).toBeNull();
        expect((m as any).lowerTextCache).toBeNull();
        expect((m as any).removeUndoStack).toEqual([]);
        expect(m.undoRemove()).toBeNull();
    });
});
