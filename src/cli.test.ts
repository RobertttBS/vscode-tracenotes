import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawn } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { GUIDE } from './bridge/guide';

function startMockBridge(
    runDir: string,
    opts: {
        pid?: number;
        folders: string[];
        host?: string;
        project?: string;
        token?: string;
        handler: (req: { token?: string; op?: string; args?: Record<string, string | undefined> }, sock: net.Socket) => void;
    },
): Promise<{ server: net.Server; socket: string; entryFile: string; received: any[] }> {
    fs.mkdirSync(runDir, { recursive: true });
    const pid = opts.pid ?? process.pid;
    const socket = path.join(path.dirname(runDir), `${pid}-${Math.random().toString(16).slice(2, 6)}.sock`);
    const token = opts.token ?? 'test-token';
    const entryFile = path.join(runDir, `${pid}.json`);
    const received: any[] = [];
    const server = net.createServer(sock => {
        let buf = '';
        sock.setEncoding('utf8');
        sock.on('error', () => {});
        sock.on('data', d => {
            buf += d;
            const nl = buf.indexOf('\n');
            if (nl < 0) { return; }
            const req = JSON.parse(buf.slice(0, nl));
            received.push(req);
            opts.handler(req, sock);
        });
    });
    return new Promise((resolve, reject) => {
        server.on('error', reject);
        server.listen(socket, () => {
            fs.writeFileSync(entryFile, JSON.stringify({
                pid,
                socket,
                token,
                folders: opts.folders,
                host: opts.host,
                project: opts.project,
            }));
            resolve({ server, socket, entryFile, received });
        });
    });
}

describe('cli.ts request() hardening', () => {
    it('rejects cleanly when socket emits close without end or error', async () => {
        vi.resetModules();
        const fakeSock = new EventEmitter() as any;
        fakeSock.setEncoding = () => {};
        fakeSock.setTimeout = () => {};
        fakeSock.write = () => {};
        fakeSock.destroy = () => {};

        vi.doMock('net', () => ({
            connect: () => fakeSock,
        }));
        const cli = await import('./cli');
        try {
            const p = cli.request({ pid: 1, socket: '/tmp/fake.sock', token: 't', folders: [] }, 'list', {});
            fakeSock.emit('connect');
            fakeSock.emit('close', false);

            await expect(Promise.race([
                p.then(() => 'resolved', (e: Error) => `rejected:${e.message}`),
                new Promise<string>(r => setTimeout(() => r('hung'), 300)),
            ])).resolves.toMatch(/^rejected:VS Code closed the connection/);
        } finally {
            vi.doUnmock('net');
        }
    });

    it('rejects when response exceeds MAX_RES_BYTES', async () => {
        vi.resetModules();
        const fakeSock = new EventEmitter() as any;
        let destroyed = false;
        fakeSock.setEncoding = () => {};
        fakeSock.setTimeout = () => {};
        fakeSock.write = () => {};
        fakeSock.destroy = () => { destroyed = true; };

        vi.doMock('net', () => ({
            connect: () => fakeSock,
        }));
        const cli = await import('./cli');
        try {
            const p = cli.request({ pid: 1, socket: '/tmp/fake.sock', token: 't', folders: [] }, 'show', {});
            fakeSock.emit('connect');
            const bigChunk = 'x'.repeat(Math.ceil((cli.MAX_RES_BYTES + 1024) / 4));
            for (let i = 0; i < 4; i++) {
                fakeSock.emit('data', bigChunk);
            }
            await expect(p).rejects.toThrow(/size limit|too large/i);
            expect(destroyed).toBe(true);
        } finally {
            vi.doUnmock('net');
        }
    });

    it('handles chunked JSON responses over a real socket', async () => {
        vi.resetModules();
        const dir = fs.mkdtempSync('/tmp/tn-cli-req-');
        const sock = path.join(dir, 's.sock');
        const srv = net.createServer(conn => {
            conn.on('data', () => {
                const payload = JSON.stringify({ ok: true, result: { hello: 'world' } }) + '\n';
                conn.write(payload.slice(0, 12));
                setTimeout(() => conn.end(payload.slice(12)), 10);
            });
        });
        await new Promise<void>(r => srv.listen(sock, r));
        try {
            const cli = await import('./cli');
            const res = await cli.request({ pid: 1, socket: sock, token: 'tok', folders: [] }, 'list', {});
            expect(res).toEqual({ hello: 'world' });
        } finally {
            srv.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('cli.ts send() window matching & stale retry safety', () => {
    let home: string;
    let runDir: string;
    let prevHome: string | undefined;
    let prevHost: string | undefined;
    let prevCwd: string;

    beforeEach(() => {
        home = fs.realpathSync(fs.mkdtempSync('/tmp/tn-cli-send-'));
        runDir = path.join(home, '.tracenotes', 'run');
        fs.mkdirSync(runDir, { recursive: true });
        prevHome = process.env.HOME;
        prevHost = process.env.TRACENOTES_HOST;
        prevCwd = process.cwd();
        process.env.HOME = home;
        delete process.env.TRACENOTES_HOST;
    });

    afterEach(() => {
        process.chdir(prevCwd);
        if (prevHome === undefined) { delete process.env.HOME; } else { process.env.HOME = prevHome; }
        if (prevHost === undefined) { delete process.env.TRACENOTES_HOST; } else { process.env.TRACENOTES_HOST = prevHost; }
        fs.rmSync(home, { recursive: true, force: true });
    });

    it('removes stale ECONNREFUSED/ENOENT entries and retries the next matching window', async () => {
        vi.resetModules();
        const ws = path.join(home, 'app');
        fs.mkdirSync(ws, { recursive: true });
        process.chdir(ws);

        // Stale entry with deeper folder so pickEntry picks it first.
        const staleSub = path.join(ws, 'sub');
        fs.mkdirSync(staleSub, { recursive: true });
        process.chdir(staleSub);
        const staleFile = path.join(runDir, '999991.json');
        fs.writeFileSync(staleFile, JSON.stringify({
            pid: 999991,
            socket: path.join(home, 'missing.sock'),
            token: 'bad',
            folders: [staleSub],
        }));

        const live = await startMockBridge(runDir, {
            pid: 999992,
            folders: [ws],
            handler: (_req, sock) => sock.end(JSON.stringify({ ok: true, result: [{ id: '1', name: 'Live', active: true }] }) + '\n'),
        });

        try {
            const cli = await import('./cli');
            const res = await cli.send('list', {});
            expect(res).toEqual([{ id: '1', name: 'Live', active: true }]);
            expect(fs.existsSync(staleFile)).toBe(false);
        } finally {
            live.server.close();
        }
    });

    it('retries pre-connect ECONNRESET/EPIPE and cleans stale entry, but NEVER retries post-connect mutating ops', async () => {
        vi.resetModules();
        const ws = path.join(home, 'app');
        fs.mkdirSync(ws, { recursive: true });
        process.chdir(ws);

        const e1 = path.join(runDir, '11111.json');
        const e2 = path.join(runDir, '22222.json');
        fs.writeFileSync(e1, JSON.stringify({ pid: 11111, socket: path.join(home, 's1.sock'), token: 't1', folders: [ws, path.join(ws, 'deep')] }));
        fs.writeFileSync(e2, JSON.stringify({ pid: 22222, socket: path.join(home, 's2.sock'), token: 't2', folders: [ws] }));

        // Case 1: pre-connect ECONNRESET -> should clean e1 and retry e2
        let attempts = 0;
        vi.doMock('net', () => ({
            connect: (sockPath: string) => {
                attempts++;
                const s = new EventEmitter() as any;
                s.setEncoding = () => {};
                s.setTimeout = () => {};
                s.write = () => {};
                s.destroy = () => {};
                queueMicrotask(() => {
                    if (sockPath.endsWith('s1.sock')) {
                        const err = Object.assign(new Error('reset'), { code: 'ECONNRESET' });
                        s.emit('error', err);
                    } else {
                        s.emit('connect');
                        s.emit('data', JSON.stringify({ ok: true, result: 'ok-from-2' }) + '\n');
                        s.emit('end');
                    }
                });
                return s;
            },
        }));

        try {
            const cli = await import('./cli');
            const res = await cli.send('create', { name: 'T', markdown: '## x' });
            expect(res).toBe('ok-from-2');
            expect(attempts).toBe(2);
            expect(fs.existsSync(e1)).toBe(false);
        } finally {
            vi.doUnmock('net');
        }

        // Case 2: post-connect ECONNRESET on mutating op (`create`) -> MUST NOT retry
        vi.resetModules();
        fs.writeFileSync(e1, JSON.stringify({ pid: 11111, socket: path.join(home, 's1.sock'), token: 't1', folders: [ws, path.join(ws, 'deep')] }));
        let mutAttempts = 0;
        vi.doMock('net', () => ({
            connect: () => {
                mutAttempts++;
                const s = new EventEmitter() as any;
                s.setEncoding = () => {};
                s.setTimeout = () => {};
                s.write = () => {};
                s.destroy = () => {};
                queueMicrotask(() => {
                    s.emit('connect');
                    const err = Object.assign(new Error('reset after write'), { code: 'ECONNRESET' });
                    s.emit('error', err);
                });
                return s;
            },
        }));
        try {
            const cli = await import('./cli');
            await expect(cli.send('create', { name: 'T', markdown: '## x' })).rejects.toThrow(/reset after write/);
            expect(mutAttempts).toBe(1);
            expect(fs.existsSync(e1)).toBe(true);
        } finally {
            vi.doUnmock('net');
        }
    });

    it('retries a live window once on a safe reset and never unregisters it', async () => {
        vi.resetModules();
        const ws = path.join(home, 'app');
        fs.mkdirSync(ws, { recursive: true });
        process.chdir(ws);

        // process.pid is alive, so this entry belongs to a running window.
        const live = path.join(runDir, `${process.pid}.json`);
        fs.writeFileSync(live, JSON.stringify({ pid: process.pid, socket: path.join(home, 'live.sock'), token: 't', folders: [ws] }));

        let attempts = 0;
        vi.doMock('net', () => ({
            connect: () => {
                const n = ++attempts;
                const s = new EventEmitter() as any;
                s.setEncoding = () => {};
                s.setTimeout = () => {};
                s.write = () => {};
                s.destroy = () => {};
                queueMicrotask(() => {
                    if (n === 1) {
                        s.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
                    } else {
                        s.emit('connect');
                        s.emit('data', JSON.stringify({ ok: true, result: 'ok-after-retry' }) + '\n');
                        s.emit('end');
                    }
                });
                return s;
            },
        }));

        try {
            const cli = await import('./cli');
            await expect(cli.send('list', {})).resolves.toBe('ok-after-retry');
            expect(attempts).toBe(2);
            expect(fs.existsSync(live)).toBe(true);
        } finally {
            vi.doUnmock('net');
        }
    });

    it('surfaces the real reset error when the only live window resets twice', async () => {
        vi.resetModules();
        const ws = path.join(home, 'app');
        fs.mkdirSync(ws, { recursive: true });
        process.chdir(ws);
        fs.writeFileSync(path.join(runDir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, socket: path.join(home, 'live.sock'), token: 't', folders: [ws] }));

        vi.doMock('net', () => ({
            connect: () => {
                const s = new EventEmitter() as any;
                s.setEncoding = () => {};
                s.setTimeout = () => {};
                s.write = () => {};
                s.destroy = () => {};
                queueMicrotask(() => s.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' })));
                return s;
            },
        }));

        try {
            const cli = await import('./cli');
            const err: any = await cli.send('list', {}).catch(e => e);
            expect(err.code).toBe('ECONNRESET');
            expect(String(err.message)).not.toMatch(/window.*is open/i);
        } finally {
            vi.doUnmock('net');
        }
    });

    it('filters windows by TRACENOTES_HOST and supports anyWindow for --project / projects', async () => {
        vi.resetModules();
        const ws = path.join(home, 'proj');
        fs.mkdirSync(ws, { recursive: true });
        process.chdir(ws);

        const codeSrv = await startMockBridge(runDir, {
            pid: 88001,
            folders: [ws],
            host: 'code',
            project: 'acme/alpha',
            handler: (_req, sock) => sock.end(JSON.stringify({ ok: true, result: { from: 'code' } }) + '\n'),
        });
        const cursorSrv = await startMockBridge(runDir, {
            pid: 88002,
            folders: [ws],
            host: 'cursor',
            project: 'acme/beta',
            handler: (_req, sock) => sock.end(JSON.stringify({ ok: true, result: { from: 'cursor' } }) + '\n'),
        });

        try {
            process.env.TRACENOTES_HOST = 'cursor';
            const cli = await import('./cli');
            expect(await cli.send('list', {})).toEqual({ from: 'cursor' });

            // Different cwd, anyWindow=true with --project matching code window
            process.chdir(home);
            delete process.env.TRACENOTES_HOST;
            expect(await cli.send('show', { project: 'alpha' }, true)).toEqual({ from: 'code' });
        } finally {
            codeSrv.server.close();
            cursorSrv.server.close();
        }
    });
});

describe('cli.ts main(), outline(), findOutline(), and dist/cli.js E2E', () => {
    let home: string;
    let runDir: string;
    let prevHome: string | undefined;
    let prevCwd: string;

    beforeEach(() => {
        home = fs.realpathSync(fs.mkdtempSync('/tmp/tn-cli-main-'));
        runDir = path.join(home, '.tracenotes', 'run');
        fs.mkdirSync(runDir, { recursive: true });
        prevHome = process.env.HOME;
        prevCwd = process.cwd();
        process.env.HOME = home;
    });

    afterEach(() => {
        process.chdir(prevCwd);
        if (prevHome === undefined) { delete process.env.HOME; } else { process.env.HOME = prevHome; }
        fs.rmSync(home, { recursive: true, force: true });
    });

    it('outline() and findOutline() format trees, single traces, tags, orphaned markers, and search notes', async () => {
        vi.resetModules();
        const cli = await import('./cli');

        const treeOut = cli.outline({
            id: 'tree-1',
            name: 'Auth Flow',
            workspace: ['/work/app'],
            traces: [{
                id: 't1',
                note: 'Entry point\nmore details',
                file: 'src/auth.ts',
                lines: '10-20',
                tag: 'Important',
                children: [{ id: 't2', note: 'Orphaned child', file: 'src/old.ts', lines: '1-2', orphaned: true }],
            }],
        });
        expect(treeOut).toBe(
            'Auth Flow  (tree-1)  workspace: /work/app\n' +
            '  t1  [Important] Entry point  src/auth.ts:10-20\n' +
            '    t2  Orphaned child  src/old.ts:1-2 (orphaned)\n',
        );

        const singleOut = cli.outline({ id: 't1', note: 'Single' });
        expect(singleOut).toBe('t1  Single\n');

        const foundOut = cli.findOutline({
            count: 0,
            matches: [],
            truncated: 'Showing the first 50',
            note: 'Locations may be stale.',
        });
        expect(foundOut).toBe('No matches.\nShowing the first 50\nLocations may be stale.\n');

        const foundHit = cli.findOutline({
            count: 1,
            matches: [{ id: 't1', project: 'acme/app', tree: 'Auth', title: 'Login', tag: 'Todo', at: 'a.ts:1-2', match: 'note: hash' }],
        });
        expect(foundHit).toBe('t1  [Todo] Login  a.ts:1-2  (acme/app / Auth)  — note: hash\n');
    });

    it('main() outputs JSON, --quiet counts, --outline, raw export Markdown, --project stored warning, and validates args', async () => {
        vi.resetModules();
        const ws = path.join(home, 'ws');
        fs.mkdirSync(ws, { recursive: true });
        process.chdir(ws);

        const mdFile = path.join(ws, 'input.md');
        fs.writeFileSync(mdFile, '## step one\n### step two\n');

        const srv = await startMockBridge(runDir, {
            folders: [ws],
            handler: (req, sock) => {
                if (req.op === 'list') {
                    sock.end(JSON.stringify({ ok: true, result: [{ id: 't1', name: 'Default', active: true }] }) + '\n');
                } else if (req.op === 'create') {
                    sock.end(JSON.stringify({
                        ok: true,
                        result: {
                            id: 'tree-2',
                            name: req.args?.name,
                            traces: [{ id: 'a', title: 'step one', children: [{ id: 'b', title: 'step two' }] }],
                        },
                    }) + '\n');
                } else if (req.op === 'export') {
                    sock.end(JSON.stringify({ ok: true, result: { markdown: '## 1. exported\n' } }) + '\n');
                } else if (req.op === 'show' && req.args?.project) {
                    sock.end(JSON.stringify({
                        ok: true,
                        result: { storedProject: 'acme/other', result: { id: 'o1', name: 'Other', traces: [] } },
                    }) + '\n');
                } else {
                    sock.end(JSON.stringify({ ok: false, error: 'Mock error' }) + '\n');
                }
            },
        });

        const cli = await import('./cli');
        let out = '';
        let err = '';
        const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c: any) => { out += String(c); return true; });
        const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((c: any) => { err += String(c); return true; });

        try {
            // help
            await cli.main(['--help']);
            expect(out).toContain(GUIDE);

            // JSON output for list
            out = '';
            await cli.main(['list']);
            expect(JSON.parse(out)).toEqual([{ id: 't1', name: 'Default', active: true }]);

            // create --quiet
            out = '';
            await cli.main(['create', '--name', 'Flow', '--input', mdFile, '--quiet']);
            expect(JSON.parse(out)).toEqual({ id: 'tree-2', name: 'Flow', count: 2 });

            // export raw Markdown
            out = '';
            await cli.main(['export']);
            expect(out).toBe('## 1. exported\n');

            // --project storedProject warning + unwrap
            out = ''; err = '';
            await cli.main(['show', '--project', 'other', '--outline']);
            expect(err).toContain('project "acme/other" is not open in a window');
            expect(out).toBe('Other  (o1)\n');

            // create missing --name
            await expect(cli.main(['create', '--input', mdFile])).rejects.toThrow(/create needs --name/);

            // server { ok: false, error }
            await expect(cli.main(['bogus'])).rejects.toThrow(/Mock error/);
        } finally {
            outSpy.mockRestore();
            errSpy.mockRestore();
            srv.server.close();
        }
    });

    it('main() maps all CLI flags and commands accurately', async () => {
        vi.resetModules();
        const ws = path.join(home, 'ws-flags');
        fs.mkdirSync(ws, { recursive: true });
        process.chdir(ws);

        const mdFile = path.join(ws, 'add.md');
        fs.writeFileSync(mdFile, '## item\n');

        const seen: { op: string; args: Record<string, string | undefined> }[] = [];
        const srv = await startMockBridge(runDir, {
            folders: [ws],
            handler: (req, sock) => {
                seen.push({ op: req.op!, args: req.args! });
                if (req.op === 'find') {
                    sock.end(JSON.stringify({ ok: true, result: { count: 1, matches: [{ id: '1', tree: 'T', title: 'Hit' }] } }) + '\n');
                } else if (req.op === 'add') {
                    sock.end(JSON.stringify({ ok: true, result: req.args?.dryRun ? { dryRun: true, wouldAdd: [] } : { added: [{ id: '1' }] } }) + '\n');
                } else {
                    sock.end(JSON.stringify({ ok: true, result: { ok: true } }) + '\n');
                }
            },
        });

        const cli = await import('./cli');
        let out = '';
        const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c: any) => { out += String(c); return true; });
        const prevIsTTY = process.stdin.isTTY;
        try {
            await cli.main(['find', 'hello', 'world', '--file', 'a.ts:1-5', '--tag', 'Todo', '--outline']);
            expect(out).toBe('1  Hit  (T)\n');
            await cli.main(['add', '--parent', 'p1', '--input', mdFile, '--dry-run']);
            await cli.main(['add', '--after', 's1', '--input', mdFile, '--quiet']);
            expect(JSON.parse(out.split('\n').filter(Boolean).slice(-3).join('\n'))).toEqual({ count: 1 });
            await cli.main(['note', 'id1', 'line', 'one']);
            await cli.main(['title', 'id1', 'new', 'title']);
            await cli.main(['tag', 'Tip', 'id1', 'id2']);
            await cli.main(['move', 'id1', '--root']);
            await cli.main(['rm', 'id1', 'id2']);
            await cli.main(['undo']);
            await cli.main(['check', '--tree', 'T']);
            await cli.main(['refresh', 'id1', '--lines', '1:2']);
            await cli.main(['rename', '--tree', 'T', 'New', 'Name']);
            await cli.main(['delete-tree', '--tree', 'T']);
            await cli.main(['color', 'set', 'cardBorder', '#ff0000', '--scope', 'workspace', '--theme', 'Dark+']);
            await cli.main(['projects']);

            expect(seen).toEqual([
                { op: 'find', args: expect.objectContaining({ text: 'hello world', file: 'a.ts:1-5', tag: 'Todo' }) },
                { op: 'add', args: expect.objectContaining({ parent: 'p1', dryRun: 'true', markdown: '## item\n' }) },
                { op: 'add', args: expect.objectContaining({ after: 's1', markdown: '## item\n' }) },
                { op: 'note', args: expect.objectContaining({ id: 'id1', text: 'line one' }) },
                { op: 'title', args: expect.objectContaining({ id: 'id1', text: 'new title' }) },
                { op: 'tag', args: expect.objectContaining({ tag: 'Tip', id: 'id1 id2' }) },
                { op: 'move', args: expect.objectContaining({ id: 'id1', root: 'true' }) },
                { op: 'rm', args: expect.objectContaining({ id: 'id1 id2' }) },
                { op: 'undo', args: expect.any(Object) },
                { op: 'check', args: expect.objectContaining({ tree: 'T' }) },
                { op: 'refresh', args: expect.objectContaining({ id: 'id1', lines: '1:2' }) },
                { op: 'rename', args: expect.objectContaining({ tree: 'T', name: 'New Name' }) },
                { op: 'delete-tree', args: expect.objectContaining({ tree: 'T' }) },
                { op: 'color', args: expect.objectContaining({ action: 'set', text: 'cardBorder #ff0000', scope: 'workspace', theme: 'Dark+' }) },
                { op: 'projects', args: expect.any(Object) },
            ]);

            Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
            await expect(cli.main(['create', '--name', 'X'])).rejects.toThrow(/Pipe the Markdown/);
        } finally {
            Object.defineProperty(process.stdin, 'isTTY', { value: prevIsTTY, configurable: true });
            outSpy.mockRestore();
            srv.server.close();
        }
    });

    it('dist/cli.js E2E: --help, JSON list, and non-zero exit on bridge error', async () => {
        const distCli = path.resolve(__dirname, '../dist/cli.js');
        if (!fs.existsSync(distCli)) { throw new Error(`Missing ${distCli}`); }

        const helpOut = execFileSync(process.execPath, [distCli, '--help'], {
            encoding: 'utf8',
            env: { ...process.env, HOME: home },
        });
        expect(helpOut).toContain('tracenotes — create and edit TraceNotes trace trees');
        expect(helpOut).toContain('Commands (run from inside the project folder; output is JSON)');

        const ws = path.join(home, 'ws');
        fs.mkdirSync(ws, { recursive: true });
        const srv = await startMockBridge(runDir, {
            folders: [ws],
            handler: (req, sock) => {
                if (req.op === 'list') {
                    sock.end(JSON.stringify({ ok: true, result: [{ id: 'x', name: 'E2E', active: true }] }) + '\n');
                } else {
                    sock.end(JSON.stringify({ ok: false, error: 'boom-e2e' }) + '\n');
                }
            },
        });

        try {
            const listRes = await new Promise<{ code: number | null; stdout: string; stderr: string }>(resolve => {
                const child = spawn(process.execPath, [distCli, 'list'], { cwd: ws, env: { ...process.env, HOME: home } });
                let stdout = '';
                let stderr = '';
                child.stdout.on('data', d => { stdout += d; });
                child.stderr.on('data', d => { stderr += d; });
                child.on('close', code => resolve({ code, stdout, stderr }));
            });
            expect(listRes.code).toBe(0);
            expect(JSON.parse(listRes.stdout)).toEqual([{ id: 'x', name: 'E2E', active: true }]);

            const errRes = await new Promise<{ code: number | null; stdout: string; stderr: string }>(resolve => {
                const child = spawn(process.execPath, [distCli, 'unknown'], { cwd: ws, env: { ...process.env, HOME: home } });
                let stdout = '';
                let stderr = '';
                child.stdout.on('data', d => { stdout += d; });
                child.stderr.on('data', d => { stderr += d; });
                child.on('close', code => resolve({ code, stdout, stderr }));
            });
            expect(errRes.code).toBe(1);
            expect(errRes.stderr).toContain('tracenotes: boom-e2e');
        } finally {
            srv.server.close();
        }
    });
});
