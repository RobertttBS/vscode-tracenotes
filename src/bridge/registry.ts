// Shared by the extension host and the standalone CLI (dist/cli.js) — must not import `vscode`.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const HOME_DIR = path.join(os.homedir(), '.tracenotes');
export const RUN_DIR = path.join(HOME_DIR, 'run');
export const BIN_DIR = path.join(HOME_DIR, 'bin');

/** Keep only safe filename/shell identifier characters in an editor host name. */
export function sanitizeHost(host?: string): string | undefined {
    const clean = host?.replace(/[^a-zA-Z0-9._-]/g, '');
    return clean || undefined;
}

/** Launcher path; `host` gives the per-editor one that only talks to that editor's windows. */
export function shimPath(host?: string): string {
    const safe = sanitizeHost(host);
    return path.join(BIN_DIR, `tracenotes${safe ? `-${safe}` : ''}${process.platform === 'win32' ? '.cmd' : ''}`);
}
export const SHIM_PATH = shimPath();

/** One VS Code window's IPC endpoint, written to `RUN_DIR/<pid>.json`. */
export interface WindowEntry {
    pid: number;
    socket: string;
    token: string;
    folders: string[];
    /** Editor that owns the window: `code`, `cursor`, … (from `vscode.env.uriScheme`). */
    host?: string;
    /** Project ID of the window's first folder (see docs/specs/shared-project-traces.md). */
    project?: string;
}

/** `ref` names project `id`: the whole ID, or its last path segment(s), case-insensitive. */
export function projectMatches(id: string, ref: string): boolean {
    const [a, b] = [id.toLowerCase(), ref.toLowerCase()];
    return a === b || a.endsWith('/' + b);
}

export function entryFile(pid: number, dir = RUN_DIR): string {
    return path.join(dir, `${pid}.json`);
}

export function readEntries(dir = RUN_DIR): WindowEntry[] {
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { return []; }
    const entries: WindowEntry[] = [];
    for (const name of names) {
        if (!name.endsWith('.json')) { continue; }
        try { entries.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))); } catch { /* half-written or foreign file */ }
    }
    return entries;
}

/** Remove an entry and its Unix socket file (named pipes vanish on their own). */
export function removeEntry(entry: WindowEntry, dir = RUN_DIR): void {
    try { fs.rmSync(entryFile(entry.pid, dir), { force: true }); } catch { /* best-effort cleanup */ }
    if (process.platform !== 'win32') {
        try { fs.rmSync(entry.socket, { force: true }); } catch { /* foreign /tmp file or unreadable */ }
        // socketPathForPid's mkdtemp fallback dir; rmdir only succeeds once it's empty.
        const parent = path.dirname(entry.socket);
        if (path.dirname(parent) === '/tmp' && path.basename(parent).startsWith('tn-') && parent !== `/tmp/tn-${process.getuid?.() ?? 'u'}`) {
            try { fs.rmdirSync(parent); } catch { /* not empty or not ours */ }
        }
    }
}

export function isAlive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Drop entries left behind by windows that died without deactivating (crash, force quit). */
export function sweepStale(dir = RUN_DIR): void {
    for (const e of readEntries(dir)) {
        if (!isAlive(e.pid)) { removeEntry(e, dir); }
    }
}

// ponytail: case-sensitive path compare; normalise case if case-insensitive FS mismatches show up.
function isInside(child: string, parent: string): boolean {
    const rel = path.relative(parent, child);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The window whose workspace folder contains `cwd`; the deepest folder wins. `host` limits it to one editor. */
export function pickEntry(entries: WindowEntry[], cwd: string, host?: string): WindowEntry | undefined {
    let best: WindowEntry | undefined;
    let bestLen = -1;
    for (const e of entries) {
        if (host && e.host !== host) { continue; }
        for (const f of e.folders) {
            if (f.length > bestLen && isInside(cwd, f)) {
                best = e;
                bestLen = f.length;
            }
        }
    }
    return best;
}

function isOwnedSecureDir(dir: string): boolean {
    const uid = process.getuid?.();
    try {
        const st = fs.lstatSync(dir);
        return !st.isSymbolicLink() && st.isDirectory() && (uid === undefined || st.uid === uid) && (st.mode & 0o777) === 0o700;
    } catch {
        return false;
    }
}

function ensureOwnedDir(dir: string): boolean {
    const uid = process.getuid?.();
    try {
        const st = fs.lstatSync(dir);
        if (st.isSymbolicLink() || !st.isDirectory()) { return false; }
        if (uid !== undefined && st.uid !== uid) { return false; }
        if ((st.mode & 0o777) !== 0o700) { fs.chmodSync(dir, 0o700); }
        return true;
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') { return false; }
        try {
            fs.mkdirSync(dir, { mode: 0o700 });
            const st = fs.lstatSync(dir);
            if (st.isSymbolicLink() || !st.isDirectory() || (uid !== undefined && st.uid !== uid)) { return false; }
            fs.chmodSync(dir, 0o700);
            return true;
        } catch {
            return false;
        }
    }
}

/**
 * Socket path for a window PID. On POSIX, `sun_path` is capped at 104 bytes (macOS)
 * / 108 bytes (Linux); if `RUN_DIR/<pid>.sock` is >= 100 bytes, fall back to a short
 * `0o700` user-owned directory so `server.listen()` never fails with ENAMETOOLONG.
 */
export function socketPathForPid(pid: number, runDir = RUN_DIR): string {
    const defaultSock = path.join(runDir, `${pid}.sock`);
    if (process.platform === 'win32' || Buffer.byteLength(defaultSock, 'utf8') < 100) {
        return defaultSock;
    }
    const tag = crypto.createHash('sha1').update(runDir).digest('hex').slice(0, 4);
    const shortName = `${pid}-${tag}.sock`;
    const xdg = process.env.XDG_RUNTIME_DIR;
    if (xdg && isOwnedSecureDir(xdg)) {
        const xdgSock = path.join(xdg, `tn-${shortName}`);
        if (Buffer.byteLength(xdgSock, 'utf8') < 100) { return xdgSock; }
    }
    const uid = process.getuid?.() ?? 'u';
    const fallbackDir = path.join('/tmp', `tn-${uid}`);
    if (ensureOwnedDir(fallbackDir)) {
        const tmpSock = path.join(fallbackDir, shortName);
        if (Buffer.byteLength(tmpSock, 'utf8') < 100) { return tmpSock; }
    }
    let uniqueDir: string | undefined;
    try {
        uniqueDir = fs.mkdtempSync('/tmp/tn-');
        fs.chmodSync(uniqueDir, 0o700);
        const uniqueSock = path.join(uniqueDir, shortName);
        if (Buffer.byteLength(uniqueSock, 'utf8') < 100) { return uniqueSock; }
    } catch { /* fall through */ }
    if (uniqueDir) { try { fs.rmdirSync(uniqueDir); } catch { /* best-effort */ } }
    return path.join('/tmp', `tn-${uid}-${shortName}`);
}

/** Write via exclusive unpredictable temp file + explicit mode + atomic rename. */
export function writeAtomic(file: string, data: string, mode: number): void {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
        fs.writeFileSync(tmp, data, { flag: 'wx', mode });
        if (process.platform !== 'win32') { fs.chmodSync(tmp, mode); }
        fs.renameSync(tmp, file);
    } catch (err) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ }
        throw err;
    }
}
