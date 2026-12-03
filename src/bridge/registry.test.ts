import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WindowEntry, entryFile, pickEntry, readEntries, removeEntry, sweepStale, projectMatches, writeAtomic, shimPath, socketPathForPid, BIN_DIR } from './registry';

const entry = (pid: number, ...folders: string[]): WindowEntry => ({ pid, socket: `/s/${pid}`, token: 't', folders });

describe('pickEntry', () => {
    const a = entry(1, '/work/app');
    const b = entry(2, '/work/app/packages/core');
    const c = entry(3, '/work/app-2');

    it('picks the window whose folder contains cwd, deepest folder winning', () => {
        expect(pickEntry([a, b, c], '/work/app/src')).toBe(a);
        expect(pickEntry([a, b, c], '/work/app/packages/core/lib')).toBe(b);
        expect(pickEntry([a, b, c], '/work/app')).toBe(a);
    });

    it('does not match a sibling folder sharing a name prefix', () => {
        expect(pickEntry([a], '/work/app-2/src')).toBeUndefined();
        expect(pickEntry([a, c], '/work/app-2/src')).toBe(c);
    });

    it('with a host, only that editor\'s windows count', () => {
        const code = { ...entry(10, '/work/app'), host: 'code' };
        const cursor = { ...entry(11, '/work/app'), host: 'cursor' };
        expect(pickEntry([code, cursor], '/work/app/src', 'cursor')).toBe(cursor);
        expect(pickEntry([code, cursor], '/work/app/src', 'code')).toBe(code);
        expect(pickEntry([code], '/work/app/src', 'cursor')).toBeUndefined();
    });

    it('returns undefined when no window has cwd open', () => {
        expect(pickEntry([a, b], '/elsewhere')).toBeUndefined();
    });
});

describe('projectMatches', () => {
    it('accepts the whole id or its last segments, not a partial segment', () => {
        expect(projectMatches('github.com/Acme/api', 'github.com/acme/api')).toBe(true);
        expect(projectMatches('github.com/acme/api', 'API')).toBe(true);
        expect(projectMatches('github.com/acme/api', 'acme/api')).toBe(true);
        expect(projectMatches('github.com/acme/my-api', 'api')).toBe(false);
    });
});

describe('sweepStale', () => {
    it('removes entries of dead processes and keeps live ones', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tn-run-'));
        const live = entry(process.pid, '/x');
        const dead = entry(2 ** 22 + 12345, '/y'); // above macOS/Linux default pid_max
        for (const e of [live, dead]) { fs.writeFileSync(entryFile(e.pid, dir), JSON.stringify(e)); }
        fs.writeFileSync(path.join(dir, 'junk.json'), '{');

        sweepStale(dir);

        expect(readEntries(dir).map(e => e.pid)).toEqual([process.pid]);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('also removes the dead entry socket file and ignores missing directories', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tn-run-'));
        try {
            const sock = path.join(dir, 'dead.sock');
            const dead: WindowEntry = { pid: 2 ** 22 + 54321, socket: sock, token: 't', folders: ['/y'] };
            fs.writeFileSync(entryFile(dead.pid, dir), JSON.stringify(dead));
            fs.writeFileSync(sock, '');

            sweepStale(dir);

            expect(fs.existsSync(entryFile(dead.pid, dir))).toBe(false);
            if (process.platform !== 'win32') {
                expect(fs.existsSync(sock)).toBe(false);
            }
            expect(() => sweepStale(path.join(dir, 'missing-subdir'))).not.toThrow();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('pickEntry (host & multi-folder)', () => {
    it('prefers host even when another host has a deeper matching folder, and supports multi-folder entries', () => {
        const codeDeep = { ...entry(10, '/work/app/packages/core'), host: 'code' };
        const cursorMulti = { ...entry(11, '/other', '/work/app'), host: 'cursor' };
        const emptyFolders = { ...entry(12), host: 'cursor' };

        expect(pickEntry([codeDeep, cursorMulti, emptyFolders], '/work/app/packages/core/src', 'cursor')).toBe(cursorMulti);
        expect(pickEntry([codeDeep, cursorMulti, emptyFolders], '/work/app/packages/core/src')).toBe(codeDeep);
        expect(pickEntry([emptyFolders], '/work/app')).toBeUndefined();
    });
});

describe('writeAtomic & removeEntry', () => {
    it('writes valid JSON without leaving .tmp files and overwrites cleanly', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tn-atomic-'));
        try {
            const target = path.join(dir, 'entry.json');
            const first = JSON.stringify({ pid: 1, ok: true });
            writeAtomic(target, first, 0o600);
            expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ pid: 1, ok: true });
            expect(fs.readdirSync(dir)).toEqual(['entry.json']);
            if (process.platform !== 'win32') {
                expect(fs.statSync(target).mode & 0o777).toBe(0o600);
            }

            const second = JSON.stringify({ pid: 2, ok: true });
            writeAtomic(target, second, 0o600);
            expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ pid: 2, ok: true });
            expect(fs.readdirSync(dir)).toEqual(['entry.json']);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('removeEntry is idempotent when files do not exist', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tn-rm-'));
        try {
            const missing: WindowEntry = { pid: 999999, socket: path.join(dir, 'nope.sock'), token: 't', folders: [] };
            expect(() => removeEntry(missing, dir)).not.toThrow();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('removeEntry removes the empty /tmp/tn-XXXXXX mkdtemp dir but never the shared /tmp/tn-<uid>', () => {
        if (process.platform === 'win32') { return; }
        const run = fs.mkdtempSync(path.join(os.tmpdir(), 'tn-run-'));
        const unique = fs.mkdtempSync('/tmp/tn-');
        const shared = `/tmp/tn-${process.getuid?.() ?? 'u'}`;
        const madeShared = !fs.existsSync(shared);
        try {
            fs.writeFileSync(path.join(unique, '1-abcd.sock'), '');
            removeEntry({ pid: 1, socket: path.join(unique, '1-abcd.sock'), token: 't', folders: [] }, run);
            expect(fs.existsSync(unique)).toBe(false);

            fs.mkdirSync(shared, { recursive: true, mode: 0o700 });
            removeEntry({ pid: 2, socket: path.join(shared, 'gone-2.sock'), token: 't', folders: [] }, run);
            expect(fs.existsSync(shared)).toBe(true);
        } finally {
            fs.rmSync(run, { recursive: true, force: true });
            fs.rmSync(unique, { recursive: true, force: true });
            if (madeShared) { try { fs.rmdirSync(shared); } catch { /* now in use */ } }
        }
    });

    it('writeAtomic refuses to follow a pre-planted predictable .tmp symlink', () => {
        if (process.platform === 'win32') { return; }
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tn-symlink-tmp-'));
        try {
            const target = path.join(dir, 'entry.json');
            const victim = path.join(dir, 'victim.txt');
            fs.writeFileSync(victim, 'untouched');
            fs.symlinkSync(victim, `${target}.${process.pid}.tmp`);

            writeAtomic(target, '{"safe":true}', 0o600);

            expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');
            expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ safe: true });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('writeAtomic enforces requested POSIX mode regardless of umask and cleans up temp file on error', () => {
        if (process.platform === 'win32') { return; }
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tn-mode-'));
        const prevUmask = process.umask(0o022);
        try {
            const target = path.join(dir, 'perms.json');
            writeAtomic(target, '{"ok":1}', 0o660);
            expect(fs.statSync(target).mode & 0o777).toBe(0o660);

            // Force renameSync failure by making target a non-empty directory.
            const dirTarget = path.join(dir, 'occupied');
            fs.mkdirSync(dirTarget);
            fs.writeFileSync(path.join(dirTarget, 'keep'), '1');
            expect(() => writeAtomic(dirTarget, 'data', 0o600)).toThrow();
            expect(fs.readdirSync(dir).filter(n => n.endsWith('.tmp'))).toEqual([]);
        } finally {
            process.umask(prevUmask);
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('socketPathForPid & shimPath sanitization', () => {
    it('returns default <runDir>/<pid>.sock when under 100 bytes, and short 0700 fallback when too long', () => {
        if (process.platform === 'win32') { return; }
        const shortRun = '/tmp/tn-short';
        expect(socketPathForPid(12345, shortRun)).toBe(path.join(shortRun, '12345.sock'));

        const longRun = path.join('/tmp', 'a'.repeat(110), '.tracenotes', 'run');
        const prevXdg = process.env.XDG_RUNTIME_DIR;
        delete process.env.XDG_RUNTIME_DIR;
        let sock = '';
        try {
            sock = socketPathForPid(12345, longRun);
            expect(Buffer.byteLength(sock, 'utf8')).toBeLessThan(100);
            expect(sock.endsWith('.sock')).toBe(true);
            const dirStat = fs.statSync(path.dirname(sock));
            expect(dirStat.mode & 0o777).toBe(0o700);
        } finally {
            if (prevXdg === undefined) { delete process.env.XDG_RUNTIME_DIR; } else { process.env.XDG_RUNTIME_DIR = prevXdg; }
            if (sock && fs.existsSync(sock)) { fs.rmSync(sock, { force: true }); }
        }
    });

    it('uses XDG_RUNTIME_DIR when it is 0700 owned by current user, and rejects loose-permission XDG_RUNTIME_DIR', () => {
        if (process.platform === 'win32') { return; }
        const xdg = fs.mkdtempSync('/tmp/tn-xdg-');
        const prevXdg = process.env.XDG_RUNTIME_DIR;
        const longRun = path.join('/tmp', 'b'.repeat(110), '.tracenotes', 'run');
        try {
            fs.chmodSync(xdg, 0o700);
            process.env.XDG_RUNTIME_DIR = xdg;
            const sock = socketPathForPid(22222, longRun);
            expect(sock.startsWith(xdg)).toBe(true);
            expect(Buffer.byteLength(sock, 'utf8')).toBeLessThan(100);

            fs.chmodSync(xdg, 0o755);
            const fallback = socketPathForPid(22222, longRun);
            expect(fallback.startsWith(xdg)).toBe(false);
            expect(Buffer.byteLength(fallback, 'utf8')).toBeLessThan(100);
        } finally {
            if (prevXdg === undefined) { delete process.env.XDG_RUNTIME_DIR; } else { process.env.XDG_RUNTIME_DIR = prevXdg; }
            fs.rmSync(xdg, { recursive: true, force: true });
        }
    });

    it('sanitizes unsafe host values in shimPath()', () => {
        const traversal = shimPath('../../evil');
        expect(path.dirname(traversal)).toBe(BIN_DIR);
        expect(path.basename(traversal)).not.toContain('/');
        expect(path.basename(traversal)).not.toContain('\\');

        const shell = shimPath('cursor; rm -rf /');
        expect(path.dirname(shell)).toBe(BIN_DIR);
        expect(path.basename(shell)).toBe(`tracenotes-cursorrm-rf${process.platform === 'win32' ? '.cmd' : ''}`);
    });
});
