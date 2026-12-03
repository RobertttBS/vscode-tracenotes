// Standalone CLI bundled to dist/cli.js and run via the ~/.tracenotes/bin shim.
// Talks to the VS Code window that has the cwd open (see src/bridge/). No `vscode` import.
import * as fs from 'fs';
import * as net from 'net';
import { parseArgs } from 'util';
import { GUIDE } from './bridge/guide';
import { WindowEntry, isAlive, pickEntry, projectMatches, readEntries, removeEntry } from './bridge/registry';
import { asciiSafe, decodeText } from './bridge/text';

const HELP = `tracenotes — create and edit TraceNotes trace trees in the VS Code window
that has the current folder open.

${GUIDE}`;

/** Markdown from --input <path> or stdin. Reading the file here skips the shell's re-encoding. */
function readInput(input: string | undefined): string {
    if (!input && process.stdin.isTTY) { throw new Error('Pipe the Markdown in on stdin or pass --input <file>, e.g. `tracenotes create --name X --input tree.md`.'); }
    return decodeText(fs.readFileSync(input ?? 0)).replace(/\r\n/g, '\n');
}

/** Windows shells decode piped output with the console code page, so keep it ASCII there. */
function emit(stream: NodeJS.WriteStream, text: string): void {
    stream.write(process.platform === 'win32' && !stream.isTTY ? asciiSafe(text) : text);
}

export const MAX_RES_BYTES = 32 * 1024 * 1024;
const READ_ONLY_OPS = new Set(['list', 'show', 'find', 'export', 'projects']);

interface RequestError extends Error {
    preConnect?: boolean;
    hasData?: boolean;
}

export function request(entry: WindowEntry, op: string, args: Record<string, string | undefined>): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const conn = net.connect(entry.socket);
        let buf = '';
        let bufBytes = 0;
        let settled = false;
        let connected = false;
        let hasData = false;

        const tagErr = (e: unknown): RequestError => {
            const err: RequestError = e instanceof Error ? e : new Error(String(e));
            err.preConnect = !connected;
            err.hasData = hasData;
            return err;
        };
        const succeed = (val: unknown) => {
            if (!settled) { settled = true; resolve(val); }
        };
        const fail = (err: unknown) => {
            if (!settled) { settled = true; reject(err); }
        };

        conn.setEncoding('utf8');
        conn.setTimeout(60_000, () => {
            const err = tagErr(new Error('Timed out waiting for VS Code.'));
            fail(err);
            conn.destroy(err);
        });
        conn.on('connect', () => {
            connected = true;
            conn.write(JSON.stringify({ token: entry.token, op, args }) + '\n');
        });
        conn.on('data', (d: string | Buffer) => {
            if (settled) { return; }
            hasData = true;
            const text = typeof d === 'string' ? d : d.toString('utf8');
            bufBytes += Buffer.byteLength(text, 'utf8');
            if (bufBytes > MAX_RES_BYTES) {
                fail(tagErr(new Error('Response from VS Code exceeded size limit.')));
                conn.destroy();
                return;
            }
            buf += text;
        });
        conn.on('error', e => fail(tagErr(e)));
        conn.on('end', () => {
            if (settled) { return; }
            try {
                const res = JSON.parse(buf);
                res.ok ? succeed(res.result) : fail(new Error(res.error));
            } catch {
                fail(tagErr(new Error('VS Code closed the connection before replying; the change may not have been applied. Check with `tracenotes show`.')));
            }
        });
        conn.on('close', () => {
            if (!settled) {
                fail(tagErr(new Error('VS Code closed the connection before replying; the change may not have been applied. Check with `tracenotes show`.')));
            }
        });
    });
}

/**
 * Send to the window that has cwd open, discarding entries of windows that are gone.
 * `anyWindow` (cross-project commands): the window of args.project if one is open,
 * else the cwd's, else any — every window can read every stored project.
 */
export async function send(op: string, args: Record<string, string | undefined>, anyWindow = false): Promise<unknown> {
    // Set by the per-editor launcher (tracenotes-cursor, tracenotes-code, …).
    const host = process.env.TRACENOTES_HOST || undefined;
    // The generic launcher belongs to whichever editor started last, so it names none.
    const editor = host ? ({ code: 'VS Code', cursor: 'Cursor', antigravity: 'Antigravity' } as Record<string, string>)[host] ?? host : 'editor';
    let entries = readEntries();
    const retried = new Set<WindowEntry>();
    let liveErr: unknown; // last error from a live window dropped after its retry
    for (;;) {
        const mine = entries.filter(e => !host || e.host === host);
        const named = (exact: boolean) => mine.find(e => e.project && args.project && (exact ? e.project === args.project : projectMatches(e.project, args.project)));
        const entry = (anyWindow ? named(true) ?? named(false) : undefined) ?? pickEntry(entries, process.cwd(), host) ?? (anyWindow ? mine[0] : undefined);
        if (!entry && liveErr) { throw liveErr; }
        if (!entry && anyWindow) { throw new Error(`No ${editor} window with TraceNotes is open. Open any project in ${host ? editor : 'VS Code, Cursor or Antigravity'} and retry.`); }
        if (!entry) {
            throw new Error(`No ${editor} window with TraceNotes has ${process.cwd()} open. Open the project in ${host ? editor : 'VS Code, Cursor or Antigravity'} and retry.`);
        }
        try {
            return await request(entry, op, args);
        } catch (e) {
            const err = e as NodeJS.ErrnoException & RequestError;
            const code = err.code;
            // Always clean stale entries on ECONNREFUSED/ENOENT. On ECONNRESET/EPIPE
            // (e.g. Windows named pipe teardown), only retry if the socket never connected
            // or if it is a read-only op with zero response bytes — never retry mutating
            // commands after the request may have been processed.
            const isStaleSocket = code === 'ECONNREFUSED' || code === 'ENOENT';
            const isSafeReset = (code === 'ECONNRESET' || code === 'EPIPE') && !err.hasData && (err.preConnect || READ_ONLY_OPS.has(op));
            if (!isStaleSocket && !isSafeReset) { throw e; }
            // A reset from a live window is transient: retry it once, never unregister it
            // (removeEntry would also delete the socket file it is still listening on).
            if (isStaleSocket || !isAlive(entry.pid)) {
                removeEntry(entry);
            } else if (!retried.has(entry)) {
                retried.add(entry);
                continue;
            } else {
                liveErr = e;
            }
            entries = entries.filter(x => x !== entry);
        }
    }
}

interface Outlined { note?: string; id?: string; name?: string; file?: string; lines?: string; tag?: string; orphaned?: boolean; workspace?: string[]; children?: Outlined[]; traces?: Outlined[] }

/** `show --outline`: one indented line per trace — id, [tag], title, location. */
export function outline(tree: Outlined): string {
    // `show --id` returns a single trace (no `traces`, no tree name).
    const lines = tree.traces ? [`${tree.name}  (${tree.id})${tree.workspace ? `  workspace: ${tree.workspace.join(', ')}` : ''}`] : [];
    const walk = (list: Outlined[] = [], depth: number) => list.forEach(t => {
        const where = t.file ? `  ${t.file}:${t.lines}${t.orphaned ? ' (orphaned)' : ''}` : '';
        const tag = t.tag ? `[${t.tag}] ` : '';
        lines.push(`${'  '.repeat(depth)}${t.id}  ${tag}${(t.note ?? '').split('\n')[0]}${where}`);
        walk(t.children, depth + 1);
    });
    if (tree.traces) { walk(tree.traces, 1); } else { walk([tree], 0); }
    return lines.join('\n') + '\n';
}

interface Found { count: number; truncated?: string; note?: string; matches: { id: string; project?: string; tree: string; title: string; tag?: string; at?: string; match?: string }[] }

/** `find --outline`: one line per match — id, [tag], title, location, (tree), matching line. */
export function findOutline(r: Found): string {
    const lines = r.matches.map(m => [`${m.id}  ${m.tag ? `[${m.tag}] ` : ''}${m.title}`, m.at, `(${m.project ? `${m.project} / ` : ''}${m.tree})`, m.match && `— ${m.match}`]
        .filter(Boolean).join('  '));
    if (!r.count) { lines.push('No matches.'); }
    if (r.truncated) { lines.push(r.truncated); }
    if (r.note) { lines.push(r.note); }
    return lines.join('\n') + '\n';
}

export async function main(argv: string[]): Promise<void> {
    const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
            name: { type: 'string' }, tree: { type: 'string' }, parent: { type: 'string' },
            after: { type: 'string' }, before: { type: 'string' }, lines: { type: 'string' }, outline: { type: 'boolean' },
            id: { type: 'string' }, file: { type: 'string' }, input: { type: 'string' }, tag: { type: 'string' }, root: { type: 'boolean' }, all: { type: 'boolean' }, project: { type: 'string' }, 'all-projects': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, scope: { type: 'string' }, theme: { type: 'string' }, quiet: { type: 'boolean', short: 'q' }, help: { type: 'boolean', short: 'h' },
        },
    });
    const [cmd, id, ...rest] = positionals;
    if (!cmd || cmd === 'help' || values.help) { process.stdout.write(HELP); return; }

    const args: Record<string, string | undefined> = { name: values.name, tree: values.tree, parent: values.parent, after: values.after, before: values.before, lines: values.lines, id,
        root: values.root ? 'true' : undefined, all: values.all ? 'true' : undefined, project: values.project, allProjects: values['all-projects'] ? 'true' : undefined, dryRun: values['dry-run'] ? 'true' : undefined };
    if (cmd === 'show') { args.id = values.id; }
    if (cmd === 'find') { args.text = [id, ...rest].join(' ') || undefined; args.id = undefined; args.file = values.file; args.tag = values.tag; }
    if (cmd === 'title') { args.text = rest.join(' '); }
    if (cmd === 'rm' || cmd === 'refresh') { args.id = [id, ...rest].join(' ') || undefined; }
    if (cmd === 'tag') { args.tag = id; args.id = rest.join(' ') || undefined; }
    if (cmd === 'export') { args.id = values.id; }
    if (cmd === 'rename') { args.name = [id, ...rest].join(' '); }
    if (cmd === 'color') { Object.assign(args, { action: id, id: undefined, text: rest.join(' '), scope: values.scope, theme: values.theme }); }
    if (cmd === 'create' && !values.name) { throw new Error('create needs --name <name>.'); }
    if (cmd === 'create' || cmd === 'add') { args.markdown = readInput(values.input); }
    if (cmd === 'note') { args.text = rest.length ? rest.join(' ') : readInput(values.input).replace(/\n$/, ''); }

    let result = await send(cmd, args, !!(values.project || values['all-projects'] || cmd === 'projects'));
    const stored = result as { storedProject?: string; result?: unknown } | null;
    if (stored && typeof stored === 'object' && stored.storedProject) {
        emit(process.stderr, `tracenotes: project "${stored.storedProject}" is not open in a window; locations are as last saved and may be stale.\n`);
        result = stored.result;
    }
    if (values.quiet && (cmd === 'create' || cmd === 'add') && !values['dry-run']) {
        // `--quiet`: drop the per-trace list; ids are one `show --outline` away.
        const { traces, added, ...rest } = result as Outlined & { added?: Outlined[] };
        const count = (list: Outlined[] = []): number => list.reduce((n, t) => n + 1 + count(t.children), 0);
        result = { ...rest, count: count(traces ?? added) };
    }
    const out = values.outline && cmd === 'show' ? outline(result as Outlined)
        : values.outline && cmd === 'find' ? findOutline(result as Found)
        : cmd === 'export' ? (result as { markdown: string }).markdown
        : JSON.stringify(result, null, 2) + '\n';
    emit(process.stdout, out);
}

if (require.main === module) {
    main(process.argv.slice(2)).catch(err => {
        emit(process.stderr, `tracenotes: ${err instanceof Error ? err.message : err}\n`);
        process.exit(1);
    });
}
