import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const watcherListeners = vi.hoisted(() => ({
    change: [] as Array<() => void | Promise<void>>,
    create: [] as Array<() => void | Promise<void>>,
}));

vi.mock('vscode', async () => {
    const base = await import('../test/vscodeMock');
    return {
        ...base,
        workspace: {
            ...base.workspace,
            createFileSystemWatcher: () => ({
                onDidChange: (cb: () => void) => { watcherListeners.change.push(cb); return { dispose() {} }; },
                onDidCreate: (cb: () => void) => { watcherListeners.create.push(cb); return { dispose() {} }; },
                dispose: () => {},
            }),
        },
    };
});

import * as vscode from 'vscode';
import { config } from '../test/vscodeMock';
import { normalizeRemoteUrl, parseOriginUrl } from './projectId';
import { toShared, fromShared } from './pathMapping';
import { FileStorageManager, mergeTrees } from './FileStorageManager';
import type { TraceTree } from '../types';

describe('normalizeRemoteUrl', () => {
    it('maps ssh, https and scp forms of one repo to the same id', () => {
        const ids = [
            'git@GitHub.com:me/project1.git',
            'https://github.com/me/project1',
            'https://user@github.com/me/project1.git/',
            'ssh://git@github.com/me/project1.git',
        ].map(normalizeRemoteUrl);
        expect(new Set(ids)).toEqual(new Set(['github.com/me/project1']));
    });

    it('keeps an explicit port', () => {
        expect(normalizeRemoteUrl('https://host:8443/a/b.git')).toBe('host:8443/a/b');
    });
});

describe('parseOriginUrl', () => {
    it('reads only the origin remote', () => {
        const cfg = [
            '[core]', '\turl = nope',
            '[remote "upstream"]', '\turl = git@github.com:up/p.git',
            '[remote "origin"]', '\tfetch = +refs/heads/*:refs/remotes/origin/*', '\turl = git@github.com:me/p.git',
        ].join('\n');
        expect(parseOriginUrl(cfg)).toBe('git@github.com:me/p.git');
    });

    it('returns undefined without an origin', () => {
        expect(parseOriginUrl('[remote "upstream"]\n\turl = x')).toBeUndefined();
    });
});

describe('toShared / fromShared', () => {
    const trees: TraceTree[] = [{
        id: 't', name: 'n', createdAt: 0, updatedAt: 0,
        traces: [
            { id: 'a', filePath: '/issue1/src/a.ts', rangeOffset: [0, 1], content: '', lang: 'ts', note: '', timestamp: 0,
              children: [{ id: 'b', filePath: '/issue1/lib/b.ts', rangeOffset: [0, 1], content: '', lang: 'ts', note: '', timestamp: 0 }] },
            { id: 'c', filePath: '/elsewhere/c.ts', rangeOffset: [0, 1], content: '', lang: 'ts', note: '', timestamp: 0 },
            { id: 'd', filePath: '', rangeOffset: [0, 0], content: '', lang: 'ts', note: '', timestamp: 0 },
        ],
    }];

    it('stores in-workspace paths relative, others unchanged', () => {
        const shared = toShared(trees, '/issue1');
        expect(shared[0].traces.map(t => t.filePath)).toEqual(['src/a.ts', '/elsewhere/c.ts', '']);
        expect(shared[0].traces[0].children![0].filePath).toBe('lib/b.ts');
        expect(trees[0].traces[0].filePath).toBe('/issue1/src/a.ts'); // input untouched
    });

    it('resolves relative paths against another checkout', () => {
        const moved = fromShared(toShared(trees, '/issue1'), '/issue2');
        // fromShared yields native paths (backslashes on Windows) to match vscode's fsPath.
        expect(moved[0].traces.map(t => t.filePath)).toEqual([path.join('/issue2', 'src/a.ts'), '/elsewhere/c.ts', '']);
        expect(moved[0].traces[0].children![0].filePath).toBe(path.join('/issue2', 'lib/b.ts'));
    });
});

describe('mergeTrees', () => {
    const tree = (id: string, note: string, offset = 0): TraceTree => ({
        id, name: id, createdAt: 0, updatedAt: offset,
        traces: [{ id: `${id}-t`, filePath: '/r/a.ts', rangeOffset: [offset, offset + 1], content: 'x', lang: 'ts', note, timestamp: 0 }],
    });

    it('appends new trees and skips ones that differ only in positions', () => {
        const merged = mergeTrees([tree('a', 'n')], [tree('a', 'n', 50), tree('b', 'n')], 'issue2');
        expect(merged.map(t => t.id)).toEqual(['a', 'b']);
    });

    it('keeps both copies of a clashing tree, with fresh ids', () => {
        const merged = mergeTrees([tree('default', 'one')], [tree('default', 'two')], 'issue2');
        expect(merged).toHaveLength(2);
        expect(merged[1].name).toBe('default (issue2)');
        expect(merged[1].id).not.toBe('default');
        expect(merged[1].traces[0].id).not.toBe('default-t');
        expect(merged[1].traces[0].note).toBe('two');
    });

    it('drops an empty clashing tree and ignores createdAt', () => {
        const empty = { ...tree('default', 'x'), traces: [] };
        const later = { ...tree('a', 'n'), createdAt: 99 };
        expect(mergeTrees([tree('default', 'one'), tree('a', 'n')], [empty, later], 'issue2')).toHaveLength(2);
    });
});

describe('FileStorageManager cross-checkout sync & watch', () => {
    let tmp: string;

    function makeStorageContext(folderName: string) {
        return {
            subscriptions: [],
            globalStorageUri: vscode.Uri.file(path.join(tmp, 'global')),
            storageUri: vscode.Uri.file(path.join(tmp, `${folderName}-storage`)),
        } as any;
    }

    function setActiveFolder(folderName: string): string {
        const root = path.join(tmp, folderName);
        fs.mkdirSync(root, { recursive: true });
        (vscode.workspace as any).workspaceFolders = [{ uri: vscode.Uri.file(root), name: folderName }];
        return root;
    }

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tracenotes-shared-storage-'));
        config.projectId = 'shared-multi-proj';
        watcherListeners.change = [];
        watcherListeners.create = [];
    });

    afterEach(() => {
        (vscode.workspace as any).workspaceFolders = undefined;
        delete config.projectId;
        watcherListeners.change = [];
        watcherListeners.create = [];
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('round-trips multi-tree shared data with independent per-checkout positions', async () => {
        const rootA = setActiveFolder('checkout-a');
        const storageA = new FileStorageManager(makeStorageContext('checkout-a'));

        const treesA: TraceTree[] = [
            {
                id: 'tree-1',
                name: 'Auth Flow',
                createdAt: 1,
                updatedAt: 1,
                traces: [
                    {
                        id: 't1',
                        filePath: path.join(rootA, 'src', 'auth.ts'),
                        rangeOffset: [10, 25],
                        lineRange: [1, 2],
                        content: 'login()',
                        lang: 'typescript',
                        note: 'login entry',
                        timestamp: 1,
                        children: [
                            {
                                id: 't1-child',
                                filePath: path.join(rootA, 'src', 'token.ts'),
                                rangeOffset: [30, 45],
                                lineRange: [3, 4],
                                content: 'sign()',
                                lang: 'typescript',
                                note: 'sign token',
                                timestamp: 2,
                            },
                        ],
                    },
                ],
            },
            {
                id: 'tree-2',
                name: 'Notes',
                createdAt: 2,
                updatedAt: 2,
                traces: [
                    {
                        id: 't2',
                        filePath: '',
                        rangeOffset: [0, 0],
                        lineRange: [0, 0],
                        content: '',
                        lang: 'plaintext',
                        note: 'file-less card',
                        timestamp: 3,
                    },
                ],
            },
        ];

        expect(await storageA.save(treesA)).toBe(true);

        const rootB = setActiveFolder('checkout-b');
        const storageB = new FileStorageManager(makeStorageContext('checkout-b'));
        const loadedB = await storageB.load();
        expect(loadedB).toHaveLength(2);
        expect(loadedB![0].traces[0].filePath).toBe(path.join(rootB, 'src', 'auth.ts'));
        expect(loadedB![0].traces[0].children![0].filePath).toBe(path.join(rootB, 'src', 'token.ts'));
        expect(loadedB![1].traces[0].filePath).toBe('');

        // Checkout B re-anchors its own offsets and saves only positions.
        loadedB![0].traces[0].rangeOffset = [110, 125];
        loadedB![0].traces[0].lineRange = [11, 12];
        loadedB![0].traces[0].children![0].rangeOffset = [130, 145];
        loadedB![0].traces[0].children![0].orphaned = true;

        const projectsRoot = path.join(tmp, 'global', 'projects');
        const [projHash] = fs.readdirSync(projectsRoot);
        const sharedFile = path.join(projectsRoot, projHash, 'tracenotes.data.json');
        const sharedBefore = fs.readFileSync(sharedFile, 'utf8');

        expect(await storageB.savePositions(loadedB!)).toBe(true);
        expect(fs.readFileSync(sharedFile, 'utf8')).toBe(sharedBefore);

        // Reloading each checkout preserves its own positions overlay.
        setActiveFolder('checkout-a');
        const reloadedA = await storageA.load();
        expect(reloadedA![0].traces[0].rangeOffset).toEqual([10, 25]);
        expect(reloadedA![0].traces[0].children![0].orphaned).toBeUndefined();

        setActiveFolder('checkout-b');
        const reloadedB = await storageB.load();
        expect(reloadedB![0].traces[0].rangeOffset).toEqual([110, 125]);
        expect(reloadedB![0].traces[0].lineRange).toEqual([11, 12]);
        expect(reloadedB![0].traces[0].children![0].rangeOffset).toEqual([130, 145]);
        expect(reloadedB![0].traces[0].children![0].orphaned).toBe(true);
    });

    it('watch() ignores self-writes (lastSharedJson) and fires callback on external modification', async () => {
        const rootA = setActiveFolder('win-a');
        const storageA = new FileStorageManager(makeStorageContext('win-a'));
        const trees: TraceTree[] = [{
            id: 'default',
            name: 'Default',
            createdAt: 0,
            updatedAt: 0,
            traces: [{
                id: 'a1',
                filePath: path.join(rootA, 'a.ts'),
                rangeOffset: [0, 5],
                content: 'x = 1',
                lang: 'typescript',
                note: 'initial',
                timestamp: 0,
            }],
        }];

        await storageA.save(trees);

        let externalCalls = 0;
        const watcher = await storageA.watch(() => { externalCalls++; });
        expect(watcher).toBeDefined();
        expect(watcherListeners.change.length).toBeGreaterThan(0);

        // Self-write event: disk content equals storageA.lastSharedJson → ignored.
        await watcherListeners.change[0]();
        expect(externalCalls).toBe(0);

        // External window writes updated tree to shared file.
        const rootB = setActiveFolder('win-b');
        const storageB = new FileStorageManager(makeStorageContext('win-b'));
        const updatedTrees: TraceTree[] = [{
            id: 'default',
            name: 'Default',
            createdAt: 0,
            updatedAt: 10,
            traces: [{
                id: 'a1',
                filePath: path.join(rootB, 'a.ts'),
                rangeOffset: [0, 5],
                content: 'x = 1',
                lang: 'typescript',
                note: 'edited externally',
                timestamp: 10,
            }],
        }];
        await storageB.save(updatedTrees);

        // Switch active folder back to win-a and trigger watcher on change and create.
        setActiveFolder('win-a');
        await watcherListeners.change[0]();
        expect(externalCalls).toBe(1);

        await watcherListeners.create[0]();
        expect(externalCalls).toBe(2);
    });

    it('does not update lastSharedJson when atomicWrite fails', async () => {
        const rootA = setActiveFolder('fail-win');
        const storage = new FileStorageManager(makeStorageContext('fail-win'));
        const trees1: TraceTree[] = [{ id: 't1', name: 'One', createdAt: 0, updatedAt: 0, traces: [] }];
        expect(await storage.save(trees1)).toBe(true);
        const savedGood = (storage as any).lastSharedJson;

        const origRename = vscode.workspace.fs.rename;
        (vscode.workspace.fs as any).rename = async () => { throw new Error('disk full'); };
        try {
            const trees2: TraceTree[] = [{ id: 't2', name: 'Two', createdAt: 1, updatedAt: 1, traces: [{ id: 'x', filePath: path.join(rootA, 'x.ts'), rangeOffset: [0, 1], content: 'x', lang: 'ts', note: '', timestamp: 0 }] }];
            expect(await storage.save(trees2)).toBe(false);
            expect((storage as any).lastSharedJson).toBe(savedGood);
        } finally {
            (vscode.workspace.fs as any).rename = origRename;
        }
    });

    it('falls back to tracenotes.positions.backup.json when tracenotes.positions.json is corrupt', async () => {
        const rootA = setActiveFolder('pos-bak');
        const storage = new FileStorageManager(makeStorageContext('pos-bak'));
        const trace = {
            id: 'p1', filePath: path.join(rootA, 'a.ts'), rangeOffset: [10, 20] as [number, number],
            lineRange: [1, 1] as [number, number], content: 'code', lang: 'ts', note: '', timestamp: 0,
        };
        const trees: TraceTree[] = [{ id: 't1', name: 'T', createdAt: 0, updatedAt: 0, traces: [trace] }];
        await storage.save(trees);

        // Save updated positions twice so [10, 20] rotates into tracenotes.positions.backup.json
        trace.rangeOffset = [50, 60];
        trace.lineRange = [5, 5];
        await storage.savePositions(trees);
        trace.rangeOffset = [90, 100];
        trace.lineRange = [9, 9];
        await storage.savePositions(trees);

        const posFile = path.join(tmp, 'pos-bak-storage', 'tracenotes.positions.json');
        fs.writeFileSync(posFile, '{corrupt json');

        const loaded = await storage.load();
        expect(loaded![0].traces[0].rangeOffset).toEqual([50, 60]);
        expect(loaded![0].traces[0].lineRange).toEqual([5, 5]);
    });

    it('retries transient EBUSY/EPERM errors in readText during load', async () => {
        setActiveFolder('ebusy-win');
        const storage = new FileStorageManager(makeStorageContext('ebusy-win'));
        const trees: TraceTree[] = [{ id: 't1', name: 'RetryTree', createdAt: 0, updatedAt: 0, traces: [] }];
        await storage.save(trees);

        const origReadFile = vscode.workspace.fs.readFile;
        let attempts = 0;
        (vscode.workspace.fs as any).readFile = async (u: vscode.Uri) => {
            if (u.fsPath.endsWith('tracenotes.data.json') && attempts++ === 0) {
                const err = new Error('busy') as NodeJS.ErrnoException;
                err.code = 'EBUSY';
                throw err;
            }
            return origReadFile(u);
        };
        try {
            const loaded = await storage.load();
            expect(loaded).not.toBeNull();
            expect(loaded![0].name).toBe('RetryTree');
            expect(attempts).toBeGreaterThanOrEqual(2);
        } finally {
            (vscode.workspace.fs as any).readFile = origReadFile;
        }
    });

    it('retries VS Code FileSystemError busy codes (NoPermissions) in readText', async () => {
        setActiveFolder('fserr-win');
        const storage = new FileStorageManager(makeStorageContext('fserr-win'));
        await storage.save([{ id: 't1', name: 'FsErrTree', createdAt: 0, updatedAt: 0, traces: [] }]);

        const origReadFile = vscode.workspace.fs.readFile;
        let attempts = 0;
        (vscode.workspace.fs as any).readFile = async (u: vscode.Uri) => {
            if (u.fsPath.endsWith('tracenotes.data.json') && attempts++ === 0) {
                throw Object.assign(new Error('locked'), { code: 'NoPermissions' });
            }
            return origReadFile(u);
        };
        try {
            const loaded = await storage.load();
            expect(loaded![0].name).toBe('FsErrTree');
            expect(attempts).toBeGreaterThanOrEqual(2);
        } finally {
            (vscode.workspace.fs as any).readFile = origReadFile;
        }
    });

    it('watch() ignores its own save even when the change event fires before save() returns', async () => {
        setActiveFolder('early-evt');
        const storage = new FileStorageManager(makeStorageContext('early-evt'));
        await storage.save([{ id: 't1', name: 'V1', createdAt: 0, updatedAt: 0, traces: [] }]);
        let externalCalls = 0;
        await storage.watch(() => { externalCalls++; });

        const origRename = vscode.workspace.fs.rename;
        (vscode.workspace.fs as any).rename = async (from: vscode.Uri, to: vscode.Uri, opts: any) => {
            await origRename(from, to, opts);
            if (to.fsPath.endsWith('tracenotes.data.json')) { await watcherListeners.change[0](); }
        };
        try {
            expect(await storage.save([{ id: 't1', name: 'V2', createdAt: 0, updatedAt: 0, traces: [] }])).toBe(true);
            expect(externalCalls).toBe(0);
        } finally {
            (vscode.workspace.fs as any).rename = origRename;
        }
    });

    it('breaks a stale lock only after re-checking it under tracenotes.lock.break', async () => {
        setActiveFolder('break-win');
        const storage = new FileStorageManager(makeStorageContext('break-win'));
        await storage.getProject();
        const projectsRoot = path.join(tmp, 'global', 'projects');
        const [projHash] = fs.readdirSync(projectsRoot);
        const lockPath = path.join(projectsRoot, projHash, 'tracenotes.lock');
        const fresh = JSON.stringify({ pid: process.pid, ts: Date.now(), nonce: 'other-window' });

        // We saw a stale lock, but another window broke it and took a fresh one before our unlink.
        fs.writeFileSync(lockPath, fresh);
        vi.spyOn(storage as any, 'lockState').mockResolvedValueOnce('stale');
        await (storage as any).tryClearStaleLock(lockPath);
        expect(fs.readFileSync(lockPath, 'utf8')).toBe(fresh);
        expect(fs.existsSync(`${lockPath}.break`)).toBe(false);

        // Another breaker holds .break: leave the stale lock to it.
        fs.writeFileSync(lockPath, JSON.stringify({ pid: 9999999, ts: Date.now(), nonce: 'stale' }));
        fs.writeFileSync(`${lockPath}.break`, '');
        expect(await (storage as any).tryClearStaleLock(lockPath)).toBe(false);
        expect(fs.existsSync(lockPath)).toBe(true);
    });

    it('does not delete a lock it cannot prove is its own on release', async () => {
        setActiveFolder('rel-win');
        const storage = new FileStorageManager(makeStorageContext('rel-win'));
        await storage.getProject();
        const projectsRoot = path.join(tmp, 'global', 'projects');
        const [projHash] = fs.readdirSync(projectsRoot);
        const lockPath = path.join(projectsRoot, projHash, 'tracenotes.lock');

        // Another window has just created its lock (wx) but not written it yet: empty file.
        const orig = (storage as any).atomicWrite.bind(storage);
        (storage as any).atomicWrite = async (...args: unknown[]) => {
            const r = await orig(...args);
            if (args[1] === 'tracenotes.data.json') { fs.writeFileSync(lockPath, ''); }
            return r;
        };
        expect(await storage.save([{ id: 't1', name: 'X', createdAt: 0, updatedAt: 0, traces: [] }])).toBe(true);
        expect(fs.existsSync(lockPath)).toBe(true);
    });

    it('recovers stale tracenotes.lock (dead PID) and cleans up lockfile after save', async () => {
        setActiveFolder('lock-win');
        const storage = new FileStorageManager(makeStorageContext('lock-win'));
        await storage.getProject();

        const projectsRoot = path.join(tmp, 'global', 'projects');
        const [projHash] = fs.readdirSync(projectsRoot);
        const lockPath = path.join(projectsRoot, projHash, 'tracenotes.lock');
        fs.writeFileSync(lockPath, JSON.stringify({ pid: 9999999, ts: Date.now(), nonce: 'stale' }));

        const trees: TraceTree[] = [{ id: 't1', name: 'AfterStaleLock', createdAt: 0, updatedAt: 0, traces: [] }];
        expect(await storage.save(trees)).toBe(true);
        expect(fs.existsSync(lockPath)).toBe(false);
        const loaded = await storage.load();
        expect(loaded![0].name).toBe('AfterStaleLock');
    });

    it('performs atomic backup rotation without leaving temp files', async () => {
        setActiveFolder('bak-rot');
        const storage = new FileStorageManager(makeStorageContext('bak-rot'));
        await storage.save([{ id: 't1', name: 'V1', createdAt: 0, updatedAt: 0, traces: [] }]);
        await storage.save([{ id: 't1', name: 'V2', createdAt: 0, updatedAt: 0, traces: [] }]);

        const projectsRoot = path.join(tmp, 'global', 'projects');
        const [projHash] = fs.readdirSync(projectsRoot);
        const files = fs.readdirSync(path.join(projectsRoot, projHash));
        expect(files.some(f => f.includes('.temp.'))).toBe(false);
        expect(files).toContain('tracenotes.backup.json');
        expect(files).toContain('project.json');
    });

    it('waits for an active tracenotes.lock held by current process and recovers age-expired locks', async () => {
        setActiveFolder('lock-wait');
        const storage = new FileStorageManager(makeStorageContext('lock-wait'));
        await storage.getProject();

        const projectsRoot = path.join(tmp, 'global', 'projects');
        const [projHash] = fs.readdirSync(projectsRoot);
        const lockPath = path.join(projectsRoot, projHash, 'tracenotes.lock');

        // Active lock held briefly then released
        fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, ts: Date.now(), nonce: 'other-holder' }));
        setTimeout(() => { try { fs.unlinkSync(lockPath); } catch { /* ignore */ } }, 40);

        expect(await storage.save([{ id: 't1', name: 'Waited', createdAt: 0, updatedAt: 0, traces: [] }])).toBe(true);
        expect(fs.existsSync(lockPath)).toBe(false);

        // Age-expired lock (even with alive pid) is cleared immediately
        fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, ts: Date.now() - 20_000, nonce: 'expired' }));
        expect(await storage.save([{ id: 't1', name: 'ExpiredCleared', createdAt: 0, updatedAt: 0, traces: [] }])).toBe(true);
        expect(fs.existsSync(lockPath)).toBe(false);
        storage.dispose();
    });
});
