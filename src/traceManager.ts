import * as vscode from 'vscode';
import * as path from 'path';
import { TracePoint, TraceTree, MAX_DEPTH, HIGHLIGHT_TO_TAG, HighlightColor, NOTE_BLOCK_START, NOTE_BLOCK_END, unescapeNoteFence, ExtensionToWebviewMessage } from './types';
import { FileStorageManager, mergeTrees, reId } from './storage/FileStorageManager';
import { dedent } from './collector';
import * as fs from 'fs';

// Module-level regex constants — compiled once instead of per call on hot paths.
const RE_ZERO_WIDTH  = /[\u200B\u200C\u200D\u2060\uFEFF]/g;
const RE_WHITESPACE  = /\s+/g;
const RE_DIGIT_RUN   = /\d+/g;
const RE_WHITESPACE1 = /\s/;
// "…" and '…' stop at a line end: a window that starts inside a string (or a
// stray apostrophe) would otherwise flip string/code for everything after it.
const RE_TOKEN = /(\/\*[\s\S]*?\*\/)|(\/\/[^\r\n]*)|("(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`)|([a-zA-Z_$][a-zA-Z0-9_$]*|#\w+|::|->|[*&]|\b\d+\b|[{}()\[\];,.=+\-*/<>!?:|~^%])/g;
const WORKSPACE_SEARCH_EXCLUDE = '**/{node_modules,.git,dist,build,out}/**';

// Char-code classifiers for the hot offset-mapping loops in findNormalized \u2014
// equivalent to /\s/, the zero-width set, and /\d/ but without a regex call per char.
function isWSCode(code: number): boolean {
    if (code === 32 || (code >= 9 && code <= 13)) { return true; }
    if (code < 128) { return false; }
    return RE_WHITESPACE1.test(String.fromCharCode(code));
}
function isZeroWidthCode(code: number): boolean {
    return code === 0x200B || code === 0x200C || code === 0x200D || code === 0x2060 || code === 0xFEFF;
}
function isDigitCode(code: number): boolean {
    return code >= 48 && code <= 57;
}
// normalizeFullText() strips zero-width chars BEFORE folding whitespace/digit
// runs, so a zero-width char embedded in a run merges that run in normalized
// space (e.g. "1​2" → "#"). The back-map run loops must treat zero-width
// chars as transparent run members, or they'd break the run into two tokens and
// drift every offset after it. Used only inside an already-started run.
function isWSOrZeroWidthCode(code: number): boolean {
    return isWSCode(code) || isZeroWidthCode(code);
}
function isDigitOrZeroWidthCode(code: number): boolean {
    return isDigitCode(code) || isZeroWidthCode(code);
}

// Tier A/B/C duplicate disambiguation (same-file recovery only). When recovery fires
// and the stored content still appears verbatim more than once, picking the
// offset-closest copy is a silent guess — the one recovery outcome that hands back
// a confident *wrong* anchor with no orphaned signal instead of honestly degrading
// to "lost". We trust the nearest copy only when one is clearly right: it sits
// ~where the trace was (the block shifted, EXACT_PROXIMITY_CHARS) or is much nearer
// than any other copy (runner-up beyond AMBIGUITY_DISTANCE_RATIO×). Otherwise the
// search returns AMBIGUOUS_DUPLICATE and the caller orphans.
const EXACT_PROXIMITY_CHARS = 256;
const AMBIGUITY_DISTANCE_RATIO = 2;
// Exported only so the standalone test can assert the exact sentinel (more
// diagnostic than a structural check); there is no public-API surface here — the
// extension ships as a single esbuild bundle.
export const AMBIGUOUS_DUPLICATE: unique symbol = Symbol('ambiguous-duplicate');
type SearchResult = [number, number] | typeof AMBIGUOUS_DUPLICATE | null;

export interface ITraceDocument {
    lineCount: number;
    offsetAt(position: vscode.Position): number;
    positionAt(offset: number): vscode.Position;
    lineAt(line: number): { range: { end: vscode.Position } };
    getText(range?: vscode.Range): string;
}

export interface Token {
    text: string;
    offset: number;
    type: 'code' | 'string' | 'comment';
}

interface AnchorCtx {
    allTokens: Token[];
    targetTokens: Token[];
    anchors: string[];
}

export class TraceManager implements vscode.Disposable {
    private static readonly VALIDATION_BUDGET_MS = 15;

    private trees: TraceTree[] = [];
    private activeTreeId: string | null = null;
    private activeGroupId: string | null = null;

    // Fast-path lookup maps
    private traceIndex: Map<string, Set<TracePoint>> = new Map();
    private traceIdMap: Map<string, TracePoint> = new Map();
    private parentIdMap: Map<string, string | null> = new Map();

    // One-entry caches for full-document transforms. Validation loops call
    // findNormalized/anchorThenSellers repeatedly with the same document text,
    // so caching the last input avoids re-allocating full copies per trace.
    private normTextCache: { source: string; normalized: string } | null = null;
    private lowerTextCache: { source: string; lowered: string } | null = null;

    private readonly storageKey = 'tracenotes.traces';
    private readonly activeGroupKey = 'tracenotes.activeGroupId';
    private readonly activeTreeKey = 'tracenotes.activeTreeId';

    // File-based storage manager (atomic writes via vscode.workspace.fs)
    private readonly fileStorage: FileStorageManager;

    // Debounce / Batching
    private validationDebounceTimer: NodeJS.Timeout | undefined;
    private persistenceDebounceTimer: NodeJS.Timeout | undefined;
    private validationCts: vscode.CancellationTokenSource | undefined;
    private treeValidationCts: vscode.CancellationTokenSource | undefined;
    private treeGeneration = 0;
    private disposables: vscode.Disposable[] = [];
    // `remainingTraces` is the snapshot of unvisited traces when a pass exhausts
    // VALIDATION_BUDGET_MS mid-document, so the next slice resumes cleanly even if
    // earlier traces relocated out of traceIndex.
    private pendingValidationDocs: Map<string, { uri: vscode.Uri; version: number; remainingTraces?: TracePoint[] }> = new Map();
    // In-flight on-demand validations, keyed by URI — dedupes overlapping
    // validateDocumentNow calls (e.g. rapid tab switches) so the same document's
    // traces aren't mutated by two concurrent passes.
    private inFlightValidations: Map<string, Promise<void>> = new Map();
    private inFlightValidationCts: Map<string, vscode.CancellationTokenSource> = new Map();
    private activeQueueDocUri: string | undefined;
    // When each orphaned trace last failed a cross-workspace search (see validateDocumentTraces).
    private crossFileMisses = new WeakMap<TracePoint, number>();
    // Cache of fuzzy-verified live slices so subsequent passes skip re-running Tier C DP
    // when the live slice at rangeOffset is unchanged (without mutating trace.content).
    private fuzzyVerifiedCache = new WeakMap<TracePoint, string>();
    private static readonly CROSS_FILE_RETRY_MS = 30_000;

    // Initialization readiness
    private _readyPromise: Promise<void>;

    // Dirty flag: true when in-memory state has not yet been flushed to disk
    private isDirty: boolean = false;
    // Only this folder's positions changed (validation / edit shifts) — see persistPositions
    private positionsDirty: boolean = false;
    private flushQueue: Promise<void> = Promise.resolve();

    // Watches the project's shared trees file; reloads are serialized through reloadChain
    private storageWatcher: vscode.Disposable | undefined;
    private reloadChain: Promise<void> = Promise.resolve();

    // Deleted-card history for webview Ctrl+Z / Cmd+Z (most recent last).
    // In-memory only: undo history does not survive a window reload.
    private static readonly REMOVE_UNDO_LIMIT = 50;
    private removeUndoStack: {
        treeId: string;
        parentId: string | null;
        index: number;
        trace: TracePoint;
    }[] = [];

    private _onDidChangeTraces = new vscode.EventEmitter<{ focusId?: string } | void>();
    public readonly onDidChangeTraces = this._onDidChangeTraces.event;

    constructor(private context: vscode.ExtensionContext) {
        this.fileStorage = new FileStorageManager(context);

        // Initialize async; default state is set synchronously so the manager
        // is usable immediately while file I/O completes in the background.
        this.initializeDefaults();

        // Store the promise so commands can await readiness before mutating data.
        this._readyPromise = this.initialize().catch(err => {
            console.error('TraceNotes: Fatal error during initialization', err);
            vscode.window.showErrorMessage('TraceNotes failed to load your data. Check the Output panel (TraceNotes Storage) for details.');
        });

        // Cleanup validation queue & cancel in-flight on-demand validation when documents close
        this.disposables.push(
            vscode.workspace.onDidCloseTextDocument(doc => {
                const uriStr = doc.uri.toString();
                this.pendingValidationDocs.delete(uriStr);
                const cts = this.inFlightValidationCts.get(uriStr);
                if (cts) {
                    cts.cancel();
                }
            })
        );
    }

    /**
     * Resolves once initialization from disk is complete.
     * Commands that mutate or read persisted data should await this first
     * to prevent the initialization race condition.
     */
    public async ensureReady(): Promise<void> {
        await this._readyPromise;
    }

    private cancelTreeValidation(): void {
        this.treeGeneration++;
        if (this.treeValidationCts) {
            this.treeValidationCts.cancel();
            this.treeValidationCts.dispose();
            this.treeValidationCts = undefined;
        }
    }

    /** * IMPORTANT: Clean up all resources when the extension deactivates 
     * or the manager is destroyed to prevent memory leaks.
     */
    public dispose(): void {
        this._onDidChangeTraces.dispose?.();
        this.storageWatcher?.dispose();
        this.disposables.forEach(d => d.dispose());
        this.disposables = [];
        this.fileStorage.dispose();

        if (this.validationCts) {
            this.validationCts.cancel();
            this.validationCts.dispose();
            this.validationCts = undefined;
        }
        this.cancelTreeValidation();
        for (const cts of this.inFlightValidationCts.values()) {
            cts.cancel();
            cts.dispose();
        }
        this.inFlightValidationCts.clear();
        this.inFlightValidations.clear();

        if (this.validationDebounceTimer) {
            clearTimeout(this.validationDebounceTimer);
            this.validationDebounceTimer = undefined;
        }
        if (this.persistenceDebounceTimer) {
            clearTimeout(this.persistenceDebounceTimer);
            this.persistenceDebounceTimer = undefined;
        }

        this.pendingValidationDocs.clear();
        this.traceIndex.clear();
        this.traceIdMap.clear();
        this.parentIdMap.clear();
        this.normTextCache = null;
        this.lowerTextCache = null;
        this.removeUndoStack = [];
        this.fuzzyVerifiedCache = new WeakMap();
        this.crossFileMisses = new WeakMap();
    }

    // ── Persistence ──────────────────────────────────────────────

    /** Sets up a safe empty default so the manager is usable before file I/O finishes. */
    private initializeDefaults(): void {
        this.cancelTreeValidation();
        this.trees = [{
            id: 'default',
            name: 'Default Trace',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            traces: []
        }];
        this.activeTreeId = this.trees[0].id;
        this.activeGroupId = null;
        this.rebuildTraceIndex();
    }

    /**
     * Async initialization: loads trees from the JSON file on disk.
     * If no file exists yet, migrates from workspaceState (one-time migration).
     * After loading, updates all derived state and fires a change event so the
     * UI re-renders with the restored data.
     */
    private async initialize(): Promise<void> {
        let loaded = await this.fileStorage.load();

        if (loaded === null) {
            // ── One-time migration from workspaceState ──────────────
            const saved = this.context.workspaceState.get<any>(this.storageKey);
            if (saved && Array.isArray(saved)) {
                const isNewFormat = saved.length > 0 && 'traces' in saved[0];
                if (isNewFormat) {
                    loaded = saved as TraceTree[];
                } else {
                    // Legacy flat-array format → wrap in a default tree
                    loaded = [{
                        id: 'default',
                        name: 'Default Trace',
                        createdAt: Date.now(),
                        updatedAt: Date.now(),
                        traces: saved,
                    }];
                }
                // Persist migrated data to file immediately
                await this.fileStorage.save(loaded);
                // Clear old workspaceState entry to free space
                await this.context.workspaceState.update(this.storageKey, undefined);
            }
        }

        if (loaded && loaded.length > 0) {
            this.trees = loaded;
        }
        // else: keep the defaults from initializeDefaults()

        // Restore active tree selection
        const savedTreeId = this.context.workspaceState.get<string | null>(this.activeTreeKey);
        this.activeTreeId = (savedTreeId && this.trees.some(t => t.id === savedTreeId))
            ? savedTreeId
            : this.trees[0].id;

        // Rebuild index before resolving activeGroupId
        this.rebuildTraceIndex();

        const savedGroupId = this.context.workspaceState.get<string | null>(this.activeGroupKey);
        this.activeGroupId = (savedGroupId && this.findTraceById(savedGroupId)) ? savedGroupId : null;

        // Notify UI that restored data is ready
        this._onDidChangeTraces.fire();

        await this.watchSharedFile();
    }

    /** Picks up traces other folders of the same project write to the shared file. */
    private async watchSharedFile(): Promise<void> {
        this.storageWatcher?.dispose();
        this.storageWatcher = await this.fileStorage.watch(() => {
            this.reloadChain = this.reloadChain
                .then(() => this.reloadFromDisk())
                .catch(err => console.error('TraceNotes: Reload from shared file failed', err));
        });
    }

    /** This folder's project ID and where it came from; undefined when no folder is open. */
    public getProject() {
        return this.fileStorage.getProject();
    }

    public listProjects() {
        return this.fileStorage.listProjects();
    }

    /** Another project's stored trees, for reading only; nothing here is indexed or saved. */
    public readProjectTrees(id: string) {
        return this.fileStorage.readProjectTrees(id);
    }

    /**
     * Re-resolves the project after `tracenotes.projectId` changed and loads its
     * traces, optionally merging this window's current traces into it.
     * Call after the setting is updated; works without a window reload.
     */
    public async switchProject(mergeCurrent: boolean): Promise<void> {
        await this.flush();
        const current = this.trees;
        this.storageWatcher?.dispose();
        this.storageWatcher = undefined;
        await this.fileStorage.resetProject();

        let loaded = await this.fileStorage.load() ?? [];
        if (mergeCurrent) {
            loaded = mergeTrees(loaded, current, vscode.workspace.workspaceFolders?.[0]?.name ?? 'merged');
        }
        if (!mergeCurrent) {
            this.removeUndoStack = [];
        }
        if (loaded.length === 0) {
            this.initializeDefaults();
        } else {
            this.applyLoadedTrees(loaded);
        }
        if (mergeCurrent) {
            this.isDirty = true;
            await this.flush();
        }
        this._onDidChangeTraces.fire();
        await this.watchSharedFile();
        await Promise.all(vscode.window.visibleTextEditors.map(e => this.validateDocumentNow(e.document)));
    }

    /** Re-reads the shared file after another window wrote it, keeping this window's cursor. */
    private async reloadFromDisk(retry = true): Promise<void> {
        // ponytail: last writer wins — our pending save will overwrite theirs.
        // Merge by trace id if concurrent edits across windows become common.
        if (this.isDirty) { return; }
        if (this.positionsDirty) { await this.flush(); } // load() overlays the positions file

        const loaded = await this.fileStorage.load();
        if (!loaded || loaded.length === 0 || this.isDirty) { return; }
        // Typing during load() shifted positions the loaded overlay doesn't have yet.
        if (this.positionsDirty) { return retry ? this.reloadFromDisk(false) : undefined; }

        this.applyLoadedTrees(loaded);
        this._onDidChangeTraces.fire();

        // New traces from other folders carry their offsets only as hints; anchor them here.
        await Promise.all(vscode.window.visibleTextEditors.map(e => this.validateDocumentNow(e.document)));
    }

    /** Replaces the trees, keeping this window's tree/group cursor when it still exists. */
    private applyLoadedTrees(loaded: TraceTree[]): void {
        this.cancelTreeValidation();
        this.trees = loaded;
        if (!this.trees.some(t => t.id === this.activeTreeId)) {
            this.activeTreeId = this.trees[0].id;
            this.persistActiveTree();
        }
        this.rebuildTraceIndex();
        if (this.activeGroupId && !this.findTraceById(this.activeGroupId)) {
            this.activeGroupId = null;
            this.persistActiveGroup();
        }
    }

    private persist(): void {
        const active = this.getActiveTree();
        if (active) {
            active.updatedAt = Date.now();
        }

        // Mark in-memory state as unsaved
        this.isDirty = true;
        this.scheduleFlush();
    }

    /**
     * Persists validation / edit-shift results to this folder's positions file
     * only, so checkouts on different branches never rewrite the shared file
     * (docs/specs/shared-project-traces.md R6).
     */
    private persistPositions(): void {
        this.positionsDirty = true;
        this.scheduleFlush();
    }

    private scheduleFlush(): void {
        if (this.persistenceDebounceTimer) {
            clearTimeout(this.persistenceDebounceTimer);
        }

        this.persistenceDebounceTimer = setTimeout(() => {
            this.persistenceDebounceTimer = undefined;
            this.flush().catch(err => {
                console.error('TraceNotes: Background save failed', err);
                vscode.window.showWarningMessage('TraceNotes: Failed to save your data. Check the Output panel for details.');
            });
        }, 2000);
    }

    /**
     * Forces an immediate save, bypassing the debounce timer.
     * Must be called during the extension's `deactivate` lifecycle event
     * to prevent data loss when VS Code closes while a debounced save is pending.
     */
    public flush(): Promise<void> {
        // Cancel any pending debounced save — we're doing it now.
        if (this.persistenceDebounceTimer) {
            clearTimeout(this.persistenceDebounceTimer);
            this.persistenceDebounceTimer = undefined;
        }

        const run = this.flushQueue.then(() => this.drainFlush());
        this.flushQueue = run.catch(() => {});
        return run;
    }

    private async drainFlush(): Promise<void> {
        while (this.isDirty || this.positionsDirty) {
            const full = this.isDirty; // a full save also writes positions
            const hadPositions = this.positionsDirty;
            this.isDirty = false; // Optimistically clear before the async write
            this.positionsDirty = false;
            let ok = false;
            try {
                ok = await (full ? this.fileStorage.save(this.trees) : this.fileStorage.savePositions(this.trees));
            } finally {
                // Revert on failure (thrown or reported) so the next flush retries
                if (!ok) {
                    if (full) { this.isDirty = true; }
                    if (hadPositions) { this.positionsDirty = true; }
                }
            }
            if (!ok) { break; }
        }
    }

    private persistActiveGroup(): void {
        this.context.workspaceState.update(this.activeGroupKey, this.activeGroupId ?? undefined);
    }

    private persistActiveTree(): void {
        this.context.workspaceState.update(this.activeTreeKey, this.activeTreeId ?? undefined);
    }

    // ── Tree helpers ─────────────────────────────────────────────

    private getActiveTree(): TraceTree | undefined {
        return this.trees.find(t => t.id === this.activeTreeId);
    }

    private getActiveRootTraces(): TracePoint[] {
        return this.getActiveTree()?.traces || [];
    }

    public getActiveTreeData(): { id: string; name: string } | undefined {
        const tree = this.getActiveTree();
        return tree ? { id: tree.id, name: tree.name } : undefined;
    }

    public renameActiveTree(name: string): void {
        const tree = this.getActiveTree();
        if (tree) {
            tree.name = name;
            this.persist();
            this._onDidChangeTraces.fire();
        }
    }

    public getTreeList(): { id: string; name: string; active: boolean }[] {
        return this.trees.map(t => ({
            id: t.id,
            name: t.name,
            active: t.id === this.activeTreeId
        }));
    }

    public createTree(name: string): void {
        this.cancelTreeValidation();
        const newTree: TraceTree = {
            id: crypto.randomUUID(),
            name: name || 'Untitled Trace',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            traces: []
        };
        this.trees.push(newTree);
        this.activeTreeId = newTree.id;
        this.activeGroupId = null;

        this.rebuildTraceIndex();
        this.persist();
        this.persistActiveTree();
        this.persistActiveGroup();
        this._onDidChangeTraces.fire();
    }

    public switchTree(id: string): void {
        if (this.trees.some(t => t.id === id)) {
            this.activeTreeId = id;
            this.activeGroupId = null;
            this.persistActiveTree();
            this.persistActiveGroup();
            this.rebuildTraceIndex();
            this._onDidChangeTraces.fire();

            this.validateActiveTreeBackground(false);
        }
    }

    /** Re-anchor every trace of the active tree against the files (also run on tree switch). */
    public async validateActiveTreeBackground(bypassCrossFileCache: boolean = false): Promise<void> {
        if (this.treeValidationCts) {
            this.treeValidationCts.cancel();
            this.treeValidationCts.dispose();
            this.treeValidationCts = undefined;
        }

        const cts = new vscode.CancellationTokenSource();
        this.treeValidationCts = cts;
        const token = cts.token;
        const gen = this.treeGeneration;

        const traces = this.getAllFlat();
        const docAdapterCache = new Map<string, ITraceDocument | undefined>();
        const fileTextCache = new Map<string, string | null>();
        const findFilesCache = new Map<string, vscode.Uri[]>();
        let stateChanged = false;

        try {
            for (const trace of traces) {
                if (token.isCancellationRequested || gen !== this.treeGeneration) {
                    break;
                }

                const originalOffset = trace.rangeOffset ? [...trace.rangeOffset] : null;
                const originalOrphaned = trace.orphaned;
                const originalHighlight = trace.highlight;
                const originalLineRange = trace.lineRange ? [...trace.lineRange] : null;
                const originalFilePath = trace.filePath;

                await this.validateAndRecover(
                    trace,
                    true,
                    token,
                    docAdapterCache,
                    fileTextCache,
                    findFilesCache,
                    bypassCrossFileCache,
                );

                if (token.isCancellationRequested || gen !== this.treeGeneration) {
                    break;
                }
                // Removed or relocated by the user mid-run: not ours to report or re-bucket.
                if (!this.traceIndex.get(this.fileIndexKey(originalFilePath))?.has(trace)) { continue; }

                // Cross-file recovery rewrites filePath; keep traceIndex bucketed by it.
                const filePathChanged = originalFilePath !== trace.filePath;
                if (filePathChanged) {
                    this.moveTraceInFileIndex(trace, this.fileIndexKey(originalFilePath), this.fileIndexKey(trace.filePath));
                }

                const offsetChanged = (!originalOffset && !!trace.rangeOffset) || 
                                      (!!originalOffset && !!trace.rangeOffset && (originalOffset[0] !== trace.rangeOffset[0] || originalOffset[1] !== trace.rangeOffset[1]));
                const orphanedChanged = originalOrphaned !== trace.orphaned;
                const highlightChanged = originalHighlight !== trace.highlight;
                const lineRangeChanged = (!originalLineRange && !!trace.lineRange) || 
                                         (!!originalLineRange && !!trace.lineRange && (originalLineRange[0] !== trace.lineRange[0] || originalLineRange[1] !== trace.lineRange[1]));

                if (offsetChanged || orphanedChanged || highlightChanged || lineRangeChanged || filePathChanged) {
                    stateChanged = true;
                }

                // Yield to event loop to avoid freezing UI
                await new Promise(resolve => setTimeout(resolve, 0));
            }

            if (gen === this.treeGeneration && stateChanged) {
                this.persistPositions();
                this._onDidChangeTraces.fire();
            }
        } finally {
            cts.dispose();
            if (this.treeValidationCts === cts) {
                this.treeValidationCts = undefined;
            }
        }
    }

    public deleteTree(id: string): void {
        const idx = this.trees.findIndex(t => t.id === id);
        if (idx === -1) { return; }

        this.cancelTreeValidation();

        if (this.trees.length <= 1) {
            this.trees[0].name = 'Default Trace';
            this.trees[0].traces = [];
            this.activeTreeId = this.trees[0].id;
            this.activeGroupId = null;
        } else {
            this.trees.splice(idx, 1);
            if (this.activeTreeId === id) {
                const newActive = this.trees[Math.max(0, idx - 1)];
                this.activeTreeId = newActive.id;
                this.activeGroupId = null;
            }
        }

        this.persistActiveTree();
        this.persistActiveGroup();
        this.persist();
        this.rebuildTraceIndex();
        this._onDidChangeTraces.fire();
    }

    public findTraceById(id: string): TracePoint | undefined {
        return this.traceIdMap.get(id);
    }

    private findParentList(id: string): TracePoint[] | undefined {
        const parentId = this.parentIdMap.get(id);
        if (parentId === undefined) { return undefined; }
        if (parentId === null) {
            return this.getActiveRootTraces();
        }
        const parent = this.traceIdMap.get(parentId);
        return parent ? parent.children : undefined;
    }

    private getDepth(id: string): number {
        if (!this.traceIdMap.has(id)) { return -1; }
        let d = 0;
        let curr = id;
        while (true) {
            const parentId = this.parentIdMap.get(curr);
            if (parentId === undefined) { return -1; }
            if (parentId === null) { return d; }
            curr = parentId;
            d++;
        }
    }

    private removeFromTree(id: string): boolean {
        if (!this.traceIdMap.has(id)) { return false; }

        const parentList = this.findParentList(id);
        if (!parentList) { return false; }

        const idx = parentList.findIndex(t => t.id === id);
        if (idx >= 0) {
            parentList.splice(idx, 1);
            return true;
        }
        return false;
    }

    public moveToChild(traceId: string, targetId: string): void {
        const trace = this.findTraceById(traceId);
        if (!trace) return;

        if (this.isDescendant(traceId, targetId)) {
            vscode.window.showErrorMessage("TraceNotes: Cannot move a trace into its own descendant.");
            this._onDidChangeTraces.fire();
            return;
        }

        const targetDepth = this.getDepth(targetId);
        if (targetDepth < 0) return;
        if (targetDepth + 1 + this.height([trace]) > MAX_DEPTH) {
            vscode.window.showErrorMessage("TraceNotes: Maximum trace depth reached.");
            this._onDidChangeTraces.fire();
            return;
        }

        const target = this.findTraceById(targetId);
        if (!target) return;

        this.removeFromTree(traceId);

        if (!target.children) { target.children = []; }
        target.children.unshift(trace); // Insert at the top for better UX
        this.parentIdMap.set(traceId, targetId);

        let group = this.activeGroupId;
        while (group !== null && this.getDepth(group) >= MAX_DEPTH - 1) { group = this.findParentTraceId(group); }
        if (group !== this.activeGroupId) {
            this.activeGroupId = group;
            this.persistActiveGroup();
        }

        this.persist();
        this._onDidChangeTraces.fire();
    }

    public moveToParent(traceId: string): void {
        const trace = this.findTraceById(traceId);
        if (!trace) return;

        const currentParentId = this.findParentTraceId(traceId);
        if (currentParentId === null) {
            this._onDidChangeTraces.fire();
            return; // Already at root
        }

        const grandParentId = this.findParentTraceId(currentParentId);
        
        // 1. Resolve target location FIRST
        let targetArray: TracePoint[] | undefined;
        if (grandParentId === null) {
            const activeTree = this.getActiveTree();
            if (!activeTree) {
                vscode.window.showErrorMessage("TraceNotes: Failed to find active tree.");
                return; // Abort before mutating
            }
            targetArray = activeTree.traces;
        } else {
            const grandParent = this.findTraceById(grandParentId);
            if (!grandParent) return; // Abort
            if (!grandParent.children) grandParent.children = [];
            targetArray = grandParent.children;
        }

        // Find the index of the original parent to place the trace right after it
        const currentParentIndex = targetArray.findIndex(t => t.id === currentParentId);

        // 2. Safely perform the move
        this.removeFromTree(traceId);
        
        if (currentParentIndex >= 0) {
            targetArray.splice(currentParentIndex + 1, 0, trace);
        } else {
            targetArray.push(trace);
        }

        this.parentIdMap.set(traceId, grandParentId);

        this.persist();
        this._onDidChangeTraces.fire();
    }

    public isDescendant(ancestorId: string, descendantId: string): boolean {
        let curr: string | null = descendantId;
        while (curr !== null) {
            if (curr === ancestorId) { return true; }
            curr = this.findParentTraceId(curr);
        }
        return false;
    }

    /** traceIndex bucket for a path; file-less note cards share one bucket. Add/remove/move must agree on it. */
    private fileIndexKey(filePath: string): string {
        return filePath ? vscode.Uri.file(filePath).toString() : 'orphaned://trace';
    }

    private addTraceToIndex(trace: TracePoint, parentId: string | null): void {
        try {
            const uriStr = this.fileIndexKey(trace.filePath);
            
            let set = this.traceIndex.get(uriStr);
            if (!set) {
                set = new Set();
                this.traceIndex.set(uriStr, set);
            }
            set.add(trace);
        } catch (e) {
            console.warn(`Failed to index trace ${trace.id} with path ${trace.filePath}:`, e);
        }
        
        this.traceIdMap.set(trace.id, trace);
        this.parentIdMap.set(trace.id, parentId);

        if (trace.children) {
            for (const child of trace.children) {
                this.addTraceToIndex(child, trace.id);
            }
        }
    }

    private removeTraceFromIndex(id: string): void {
        const trace = this.traceIdMap.get(id);
        if (!trace) return;

        const uriStr = this.fileIndexKey(trace.filePath);
        const set = this.traceIndex.get(uriStr);
        if (set) {
            set.delete(trace);
            if (set.size === 0) {
                this.traceIndex.delete(uriStr);
            }
        }

        this.traceIdMap.delete(id);
        this.parentIdMap.delete(id);

        if (trace.children) {
            for (const child of trace.children) {
                this.removeTraceFromIndex(child.id);
            }
        }
    }

    // ── Public: CRUD ─────────────────────────────────────────────

    public add(trace: TracePoint): void {
        const target = this.getActiveChildren();
        target.push(trace);

        this.addTraceToIndex(trace, this.activeGroupId);

        this.persist();
        this._onDidChangeTraces.fire();
    }

    public remove(id: string): void {
        // Snapshot the card's location before mutating so undoRemove can put it
        // back exactly where it was (same tree, same parent, same position).
        const trace = this.findTraceById(id);
        const parentId = this.parentIdMap.get(id) ?? null;
        const index = this.findParentList(id)?.findIndex(t => t.id === id) ?? -1;

        const removed = this.removeFromTree(id);

        if (removed && trace && this.activeTreeId) {
            this.removeUndoStack.push({ treeId: this.activeTreeId, parentId, index, trace });
            if (this.removeUndoStack.length > TraceManager.REMOVE_UNDO_LIMIT) {
                this.removeUndoStack.shift();
            }
        }

        this.removeTraceFromIndex(id);

        // Must run after removeTraceFromIndex: findTraceById reads traceIdMap, so
        // checking earlier would still see the removed group and never reset.
        if (this.activeGroupId && !this.findTraceById(this.activeGroupId)) {
            this.activeGroupId = null;
            this.persistActiveGroup();
        }

        this.persist();
        this._onDidChangeTraces.fire();
    }

    /**
     * Restores the most recently removed card (webview Ctrl+Z / Cmd+Z).
     * Entries that can no longer be restored — their tree was deleted, or the
     * id already lives in the tree again (e.g. re-imported) — are discarded and
     * the next entry is tried. Returns the restored trace's id, or null when
     * there is nothing left to undo.
     */
    public undoRemove(): string | null {
        while (this.removeUndoStack.length > 0) {
            const entry = this.removeUndoStack.pop()!;
            const tree = this.trees.find(t => t.id === entry.treeId);
            if (!tree || this.getAllFlat(tree.traces).some(t => t.id === entry.trace.id)) { continue; }

            // Resolve the original parent by walking the tree itself — the id maps
            // only cover the active tree. If the parent is gone too (deleted and
            // not yet undone), degrade to restoring at the tree root rather than
            // dropping the card.
            let parentId = entry.parentId;
            let targetList = tree.traces;
            let index = entry.index;
            if (parentId !== null) {
                const parent = this.getAllFlat(tree.traces).find(t => t.id === parentId);
                if (parent) {
                    if (!parent.children) { parent.children = []; }
                    targetList = parent.children;
                } else {
                    // Parent gone (deleted, not yet undone): entry.index was relative
                    // to that parent and is meaningless at root — append instead.
                    parentId = null;
                    index = targetList.length;
                }
            }
            targetList.splice(Math.min(index, targetList.length), 0, entry.trace);

            // Navigate to where the card reappears so the undo is visible.
            if (this.activeTreeId !== entry.treeId) {
                this.activeTreeId = entry.treeId;
                this.persistActiveTree();
                this.rebuildTraceIndex();
            } else {
                this.addTraceToIndex(entry.trace, parentId);
            }
            if (this.activeGroupId !== parentId) {
                this.activeGroupId = parentId;
                this.persistActiveGroup();
            }

            this.persist();
            this._onDidChangeTraces.fire({ focusId: entry.trace.id });
            return entry.trace.id;
        }
        return null;
    }

    public reorder(orderedIds: string[]): void {
        const children = this.getActiveChildren();
        const map = new Map(children.map(t => [t.id, t]));
        const reordered: TracePoint[] = [];
        const seen = new Set<string>();
        for (const id of orderedIds) {
            if (seen.has(id)) { continue; }
            const t = map.get(id);
            if (t) {
                seen.add(id);
                reordered.push(t);
            }
        }
        for (const t of children) {
            if (!seen.has(t.id)) {
                reordered.push(t);
            }
        }
        children.length = 0;
        children.push(...reordered);
        this.persist();
        this._onDidChangeTraces.fire();
    }

    public updateNote(id: string, note: string): void {
        const trace = this.findTraceById(id);
        if (trace) {
            trace.note = note;
            this.persist();
            this._onDidChangeTraces.fire();
        }
    }

    public updateHighlight(id: string, highlight: HighlightColor | null): void {
        const trace = this.findTraceById(id);
        if (trace) {
            trace.highlight = highlight;
            this.persist();
            this._onDidChangeTraces.fire();
        }
    }

    public addEmptyTrace(): string {
        const newTrace: TracePoint = {
            id: crypto.randomUUID(),
            filePath: '',
            rangeOffset: [0, 0],
            lineRange: [0, 0],
            content: '',
            lang: 'plaintext',
            note: '',
            timestamp: Date.now(),
            orphaned: false,
        };

        // Add to the store WITHOUT firing the generic event
        const target = this.getActiveChildren();
        target.push(newTrace);
        this.addTraceToIndex(newTrace, this.activeGroupId);
        this.persist();

        // Fire with the focusId so listeners can scroll to the new card
        this._onDidChangeTraces.fire({ focusId: newTrace.id });
        return newTrace.id;
    }

    public relocateTrace(id: string, document: vscode.TextDocument, selection: vscode.Selection): void {
        const trace = this.findTraceById(id);
        if (!trace) { return; }

        const oldFilePath = trace.filePath;
        const newFilePath = document.uri.fsPath;
        const isDifferentFile = oldFilePath !== newFilePath;

        const cleanContent = dedent(document.getText(selection));

        trace.filePath = newFilePath;
        trace.rangeOffset = [
            document.offsetAt(selection.start),
            document.offsetAt(selection.end)
        ];
        trace.lineRange = [selection.start.line, selection.end.line];
        trace.content = cleanContent;
        trace.lang = document.languageId;
        trace.orphaned = false;
        this.fuzzyVerifiedCache.delete(trace);
        this.crossFileMisses.delete(trace);

        if (isDifferentFile) {
            this.moveTraceInFileIndex(trace, this.fileIndexKey(oldFilePath), this.fileIndexKey(newFilePath));
        }

        this.persist();
        this._onDidChangeTraces.fire();
    }

    /**
     * Move a trace between the per-file `traceIndex` buckets when its `filePath`
     * changes. Both deliberate relocation (`relocateTrace`) and automatic cross-file
     * recovery (`validateDocumentTraces`) must call this — otherwise the trace stays
     * bucketed under its old URI and `getTracesForFile`/decorations/future validation
     * on the new file silently miss it. (Hierarchy is unchanged, so `traceIdMap` and
     * `parentIdMap` keyed by id stay valid.)
     */
    private moveTraceInFileIndex(trace: TracePoint, oldUriStr: string, newUriStr: string): void {
        if (oldUriStr === newUriStr) { return; }
        // Validation awaits before calling this; the trace may have been removed or
        // its tree switched away meanwhile. Re-adding it would leave a ghost in traceIndex.
        const oldIndexList = this.traceIndex.get(oldUriStr);
        if (!oldIndexList?.delete(trace)) { return; }
        if (oldIndexList.size === 0) {
            this.traceIndex.delete(oldUriStr);
        }

        let newIndexList = this.traceIndex.get(newUriStr);
        if (!newIndexList) {
            newIndexList = new Set();
            this.traceIndex.set(newUriStr, newIndexList);
        }
        newIndexList.add(trace);
    }

    public getAll(): TracePoint[] {
        return [...this.getActiveRootTraces()];
    }

    public getAllTrees(): TraceTree[] {
        return structuredClone(this.trees);
    }

    /** Live trees without the clone, for read-only lookups (the AI bridge). Never mutate — use the methods above. */
    public getTreesReadonly(): readonly TraceTree[] {
        return this.trees;
    }

    public async importAllTrees(incoming: TraceTree[]): Promise<void> {
        if (incoming.length === 0) { return; }
        this.cancelTreeValidation();
        const existingIds = new Set(this.trees.map(t => t.id));
        let firstImportedId: string | null = null;
        for (const tree of incoming) {
            const id = existingIds.has(tree.id) ? crypto.randomUUID() : tree.id;
            // Fresh trace ids: re-importing an export must not leave two trees sharing
            // ids, or id lookups (CLI, positions file) hit the wrong copy.
            this.trees.push({ ...tree, id, traces: reId(tree.traces) });
            existingIds.add(id);
            firstImportedId ??= id;
        }
        if (firstImportedId) {
            this.activeTreeId = firstImportedId;
            this.activeGroupId = null;
            this.persistActiveTree();
            this.persistActiveGroup();
        }
        this.rebuildTraceIndex();
        this.isDirty = true;
        await this.flush();
        this._onDidChangeTraces.fire();
    }

    public getWorkspaceSyncPayload(): Extract<ExtensionToWebviewMessage, { type: 'syncWorkspace' }>['payload'] {
        const active = this.getActiveTree();
        const basicPayload = active
            ? { treeId: active.id, treeName: active.name, traces: active.traces }
            : { treeId: '', treeName: 'No Active Trace', traces: [] };

        return {
            ...basicPayload,
            activeGroupId: this.activeGroupId,
            activeDepth: this.getActiveDepth(),
            breadcrumb: this.getActiveBreadcrumb(),
            treeList: this.getTreeList(),
        };
    }

    public getAllFlat(list: TracePoint[] = this.getActiveRootTraces()): TracePoint[] {
        // Depth-first pre-order; recursion is safe since MAX_DEPTH caps the tree.
        return list.flatMap(t => [t, ...this.getAllFlat(t.children ?? [])]);
    }

    public clear(): void {
        this.cancelTreeValidation();
        const activeTree = this.getActiveTree();
        if (activeTree) {
            activeTree.traces = [];
        }
        this.activeGroupId = null;

        this.rebuildTraceIndex();
        this.persist();
        this.persistActiveGroup();
        this._onDidChangeTraces.fire();
    }

    // ── Public: Navigation ───────────────────────────────────────

    public enterGroup(id: string): boolean {
        const depth = this.getDepth(id);
        if (depth < 0 || depth >= MAX_DEPTH - 1) { return false; }
        const trace = this.findTraceById(id);
        if (!trace) { return false; }

        if (!trace.children) { trace.children = []; }
        this.activeGroupId = id;
        this.persistActiveGroup();
        this._onDidChangeTraces.fire();
        return true;
    }

    public exitGroup(): string | null {
        if (this.activeGroupId === null) { return null; }
        const parentId = this.findParentTraceId(this.activeGroupId);
        this.activeGroupId = parentId;
        this.persistActiveGroup();
        this._onDidChangeTraces.fire();
        return this.activeGroupId;
    }

    public jumpToGroup(id: string | null): boolean {
        if (id !== null && !this.findTraceById(id)) { return false; }
        this.activeGroupId = id;
        this.persistActiveGroup();
        this._onDidChangeTraces.fire();
        return true;
    }

    private findParentTraceId(id: string): string | null {
        return this.parentIdMap.get(id) ?? null;
    }

    public getParentGroupId(traceId: string): string | null {
        return this.findParentTraceId(traceId);
    }

    public getActiveGroupId(): string | null {
        return this.activeGroupId;
    }

    public getActiveDepth(): number {
        if (this.activeGroupId === null) { return 0; }
        const depth = this.getDepth(this.activeGroupId);
        return depth >= 0 ? depth + 1 : 0;
    }

    public getActiveBreadcrumb(): string {
        if (this.activeGroupId === null) { return ''; }
        const segments: number[] = [];
        let currentId: string | null = this.activeGroupId;
        while (currentId !== null) {
            const parentList = this.findParentList(currentId);
            if (parentList) {
                const idx = parentList.findIndex(t => t.id === currentId);
                segments.unshift(idx + 1);
            }
            currentId = this.findParentTraceId(currentId);
        }
        return segments.join('/') + '/';
    }

    public getActiveChildren(): TracePoint[] {
        if (this.activeGroupId === null) { return this.getActiveRootTraces(); }
        const group = this.findTraceById(this.activeGroupId);
        if (!group) {
            this.activeGroupId = null;
            this.persistActiveGroup();
            return this.getActiveRootTraces();
        }
        if (!group.children) { group.children = []; }
        return group.children;
    }

    // ── Synchronization ──────────────────────────────────────────

    public handleTextDocumentChange(event: vscode.TextDocumentChangeEvent): void {
        const document = event.document;
        const docUriStr = document.uri.toString();
        const indexKey = this.fileIndexKey(document.uri.fsPath);

        // Fast-path lookup
        if (!this.traceIndex.has(indexKey)) {
            return;
        }

        const tracesInFile = this.traceIndex.get(indexKey);
        if (!tracesInFile || tracesInFile.size === 0) return;

        // Cancel in-flight validation so stale recovery won't overwrite edits. The full-tree
        // pass is only cancelled by a real edit to a traced file: untraced files and
        // save/dirty-flag events (no contentChanges) must not abort the rest of the tree.
        const cancelledTreeValidation = event.contentChanges.length > 0 && !!this.treeValidationCts && !this.treeValidationCts.token.isCancellationRequested;
        if (cancelledTreeValidation) {
            this.treeValidationCts!.cancel();
        }
        const activeNowCts = this.inFlightValidationCts.get(docUriStr);
        const cancelledNowValidation = event.contentChanges.length > 0 && !!activeNowCts && !activeNowCts.token.isCancellationRequested;
        if (cancelledNowValidation) {
            activeNowCts!.cancel();
        }

        // Sort traces by offset once; enables early break and single right-side sweep per change
        const tracesArr = Array.from(tracesInFile);
        this.ensureOffsets(document, tracesArr);
        tracesArr.sort((a, b) => (a.rangeOffset?.[0] ?? 0) - (b.rangeOffset?.[0] ?? 0));

        let needsValidation =
            cancelledNowValidation ||
            cancelledTreeValidation ||
            this.pendingValidationDocs.has(docUriStr) ||
            this.activeQueueDocUri === docUriStr ||
            tracesArr.some(t => t.orphaned);
        const shiftedTraces = new Set<TracePoint>();

        const sortedChanges = [...event.contentChanges].sort(
            (a, b) => b.rangeOffset - a.rangeOffset,
        );

        for (const change of sortedChanges) {
            const changeStart = change.rangeOffset;
            const changeEnd = changeStart + change.rangeLength;
            const delta = change.text.length - change.rangeLength;
            // Binary search for first trace entirely to the right (start >= changeEnd)
            let lo = 0, hi = tracesArr.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (tracesArr[mid].rangeOffset![0] < changeEnd) lo = mid + 1;
                else hi = mid;
            }
            const firstRight = lo;

            // Scan only the [0, firstRight) segment for left/overlap traces
            for (let i = 0; i < firstRight; i++) {
                const [start, end] = tracesArr[i].rangeOffset!;
                if (changeStart >= end) continue; // trace is entirely to the left
                // Change overlaps trace — mark dirty; expand only if change is contained within the trace
                needsValidation = true;
                if (changeStart >= start && changeEnd <= end) {
                    tracesArr[i].rangeOffset = [start, end + delta];
                    shiftedTraces.add(tracesArr[i]);
                }
            }

            // Apply delta to all right-of-change traces in a single pass (pure right-shifts do not alter trace content)
            if (firstRight < tracesArr.length) {
                for (let i = firstRight; i < tracesArr.length; i++) {
                    const [s, e] = tracesArr[i].rangeOffset!;
                    tracesArr[i].rangeOffset = [s + delta, e + delta];
                    shiftedTraces.add(tracesArr[i]);
                }
            }
        }

        // Keep lineRange in sync with rangeOffset immediately so the webview never
        // jumps using a stale line number while waiting for the debounced validation.
        for (const trace of shiftedTraces) {
            const [s, e] = trace.rangeOffset!;
            try {
                const newStartLine = document.positionAt(s).line;
                const newEndLine = document.positionAt(e).line;
                if (!trace.lineRange || trace.lineRange[0] !== newStartLine || trace.lineRange[1] !== newEndLine) {
                    trace.lineRange = [newStartLine, newEndLine];
                }
            } catch {
                // offset out of bounds — leave lineRange as-is, validation pass will mark orphaned
            }
        }

        // The shifted offsets/lineRange are authoritative now, but the debounced
        // validation below short-circuits when content still matches — so persist the
        // shift and notify the webview here, otherwise the new offsets live only in
        // memory (lost on reload) and the sidebar keeps showing stale line numbers.
        if (shiftedTraces.size > 0) {
            this.persistPositions();
            this._onDidChangeTraces.fire();
        }

        if (needsValidation) {
            this.pendingValidationDocs.set(docUriStr, { uri: document.uri, version: document.version });
            this.scheduleValidationTimer();
        }
    }

    private scheduleValidationTimer(): void {
        if (this.validationDebounceTimer) {
            clearTimeout(this.validationDebounceTimer);
        }

        if (this.validationCts) {
            this.validationCts.cancel();
            this.validationCts.dispose();
            this.validationCts = undefined;
        }

        this.validationDebounceTimer = setTimeout(() => {
            this.validationDebounceTimer = undefined;
            this.validationCts = new vscode.CancellationTokenSource();
            this.processValidationQueue(this.validationCts.token);
        }, 500);
    }

    private async processValidationQueue(token: vscode.CancellationToken): Promise<void> {
        if (token.isCancellationRequested) return;

        // End condition: Cleanup Token Source cleanly
        if (this.pendingValidationDocs.size === 0) {
            if (this.validationCts) {
                this.validationCts.dispose();
                this.validationCts = undefined;
            }
            return;
        }

        const startTime = Date.now();
        let stateChanged = false;
        // Re-added after the loop: a key deleted then set mid-iteration is revisited in this same pass.
        const staleDocs: Array<[string, { uri: vscode.Uri; version: number }]> = [];
        const fileTextCache = new Map<string, string | null>();
        const findFilesCache = new Map<string, vscode.Uri[]>();

        // Note: this loop mutates the very Map it iterates. The delete below removes
        // the current entry; the conditional set re-adds it only when the budget
        // tripped mid-document (remainingTraces returned). A budget trip also fails the
        // next top-of-loop budget check, so the re-added entry isn't reprocessed in
        // this pass — it's carried over for the setTimeout(0)-scheduled next pass to
        // resume from remainingTraces.
        for (const [uri, docData] of this.pendingValidationDocs) {
            // break, not return: positions already fixed in this pass still get published.
            if (token.isCancellationRequested) break;

            if (Date.now() - startTime > TraceManager.VALIDATION_BUDGET_MS) {
                if (this.validationDebounceTimer) { clearTimeout(this.validationDebounceTimer); }
                this.validationDebounceTimer = setTimeout(() => {
                    this.validationDebounceTimer = undefined;
                    this.processValidationQueue(token);
                }, 0);
                break;
            }

            this.pendingValidationDocs.delete(uri);

            const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri);
            if (!document || document.version !== docData.version) continue;

            this.activeQueueDocUri = uri;
            let result: { changed: boolean; remainingTraces?: TracePoint[]; stale?: boolean };
            try {
                result = await this.validateDocumentTraces(
                    document,
                    token,
                    startTime,
                    docData.remainingTraces,
                    fileTextCache,
                    findFilesCache,
                );
            } finally {
                if (this.activeQueueDocUri === uri) {
                    this.activeQueueDocUri = undefined;
                }
            }
            if (result.changed) {
                stateChanged = true;
            }
            if (token.isCancellationRequested || result.stale) {
                // Cancelled or edited mid-document: put it back for the latest version,
                // or its remaining traces wait for the next edit or tab switch.
                const entry: [string, { uri: vscode.Uri; version: number }] = [uri, { uri: document.uri, version: document.version }];
                if (token.isCancellationRequested) {
                    if (!this.pendingValidationDocs.has(uri)) { this.pendingValidationDocs.set(...entry); }
                    break;
                }
                // Rescheduling here would cancel `token` and strand the rest of the queue;
                // defer it until this pass ends.
                staleDocs.push(entry);
                continue;
            }
            if (result.remainingTraces?.length) {
                // Budget tripped mid-document — re-enqueue with the remaining trace snapshot.
                // The outer budget check above will reschedule the next slice.
                this.pendingValidationDocs.set(uri, {
                    uri: docData.uri,
                    version: docData.version,
                    remainingTraces: result.remainingTraces,
                });
            }
        }

        if (stateChanged) {
            this.persistPositions();
            this._onDidChangeTraces.fire();
        }

        for (const [uri, data] of staleDocs) {
            if (!this.pendingValidationDocs.has(uri)) { this.pendingValidationDocs.set(uri, data); }
        }
        if (staleDocs.length && !token.isCancellationRequested && !this.validationDebounceTimer) {
            this.scheduleValidationTimer();
        }

        // Final catch-all for clean ending inside the loop if it finishes
        if (this.pendingValidationDocs.size === 0 && this.validationCts && !token.isCancellationRequested) {
            this.validationCts.dispose();
            this.validationCts = undefined;
        }
    }

    /**
     * Re-checks every trace anchored in `document` against its current content/offsets,
     * updating `lineRange`/`orphaned` as needed. Shared by the debounced post-edit
     * validation queue and by on-demand validation (activation, tab switch) — the latter
     * is necessary because edits made outside a live `onDidChangeTextDocument` stream
     * (git checkout, external edits, reload) never enqueue a validation pass otherwise.
     */
    private async validateDocumentTraces(
        document: vscode.TextDocument,
        token: vscode.CancellationToken,
        startTime: number,
        remainingTraces?: TracePoint[],
        fileTextCache: Map<string, string | null> = new Map(),
        findFilesCache: Map<string, vscode.Uri[]> = new Map(),
    ): Promise<{ changed: boolean; remainingTraces?: TracePoint[]; stale?: boolean }> {
        let stateChanged = false;
        const indexKey = this.fileIndexKey(document.uri.fsPath);
        const tracesSet = this.traceIndex.get(indexKey);
        if (!tracesSet) return { changed: false };
        const tracesInFile = remainingTraces ?? Array.from(tracesSet);

        const docLength = document.getText().length;
        for (let i = 0; i < tracesInFile.length; i++) {
            const trace = tracesInFile[i];
            if (remainingTraces && !tracesSet.has(trace)) continue;
            if (token.isCancellationRequested) return { changed: stateChanged };

            if (Date.now() - startTime > TraceManager.VALIDATION_BUDGET_MS) {
                return { changed: stateChanged, remainingTraces: tracesInFile.slice(i) };
            }

            if (!trace.rangeOffset) continue;

            const [startOffset, endOffset] = trace.rangeOffset;

            // File shrank past the stored range (e.g. lines above deleted on a branch
            // switch): skip the in-place check but still try to recover the content.
            const outOfRange = startOffset < 0 || endOffset > docLength;
            let currentContent = '';
            if (!outOfRange) {
                const startPos = document.positionAt(startOffset);
                const endPos = document.positionAt(endOffset);

                const newStartLine = startPos.line;
                const newEndLine = endPos.line;

                if (!trace.lineRange || trace.lineRange[0] !== newStartLine || trace.lineRange[1] !== newEndLine) {
                    trace.lineRange = [newStartLine, newEndLine];
                    stateChanged = true;
                }

                currentContent = document.getText(new vscode.Range(startPos, endPos));
            }

            const fuzzyCached = !outOfRange ? this.fuzzyVerifiedCache.get(trace) : undefined;
            const fuzzyMatches = fuzzyCached !== undefined && currentContent === fuzzyCached;
            const inPlaceMatches = !outOfRange && (this.contentMatches(currentContent, trace.content) || fuzzyMatches);

            if (!inPlaceMatches) {
                this.fuzzyVerifiedCache.delete(trace);
                const versionBefore = document.version;
                const estimate = Math.max(0, Math.min(startOffset, docLength));
                // An orphan re-validates on every edit pause and tab switch; don't read the
                // whole workspace each time for content that was not there a moment ago.
                // ponytail: time-based; a file watcher would retry exactly when files change.
                const missedAt = this.crossFileMisses.get(trace);
                const crossFile = !(trace.orphaned && missedAt !== undefined && Date.now() - missedAt < TraceManager.CROSS_FILE_RETRY_MS);
                const recovered = await this.recoverTracePoints(
                    document,
                    trace.content,
                    estimate,
                    document.uri,
                    token,
                    crossFile,
                    fileTextCache,
                    findFilesCache,
                );
                if (token.isCancellationRequested || document.version !== versionBefore) {
                    return { changed: stateChanged, stale: document.version !== versionBefore };
                }
                // Removed, relocated or tree switched while recovery awaited: the trace is no
                // longer ours to write (it may sit on the undo stack or in another bucket).
                if (!this.traceIndex.get(indexKey)?.has(trace)) { continue; }
                if (!recovered && crossFile) { this.crossFileMisses.set(trace, Date.now()); }

                if (recovered) {
                    const isCrossFile = recovered.uri.fsPath !== document.uri.fsPath;
                    let targetDocAdapter: ITraceDocument | undefined;
                    if (isCrossFile) {
                        const targetDoc = await this.getDocAdapter(recovered.uri, false);
                        if (token.isCancellationRequested || document.version !== versionBefore) {
                            return { changed: stateChanged, stale: document.version !== versionBefore };
                        }
                        if (!this.traceIndex.get(indexKey)?.has(trace)) { continue; }
                        targetDocAdapter = targetDoc.docAdapter;
                    }
                    this.crossFileMisses.delete(trace);
                    trace.rangeOffset = recovered.offset;
                    let verifiedText = '';
                    if (isCrossFile) {
                        trace.filePath = recovered.uri.fsPath;
                        // Keep traceIndex in sync with the relocated file, same as
                        // relocateTrace — otherwise the trace stays bucketed under the
                        // old URI and the target file misses it.
                        this.moveTraceInFileIndex(trace, indexKey, this.fileIndexKey(recovered.uri.fsPath));
                        if (targetDocAdapter) {
                            const rStart = targetDocAdapter.positionAt(recovered.offset[0]);
                            const rEnd = targetDocAdapter.positionAt(recovered.offset[1]);
                            trace.lineRange = [rStart.line, rEnd.line];
                            verifiedText = targetDocAdapter.getText(new vscode.Range(rStart, rEnd));
                        }
                    } else {
                        const rStart = document.positionAt(recovered.offset[0]);
                        const rEnd = document.positionAt(recovered.offset[1]);
                        trace.lineRange = [rStart.line, rEnd.line];
                        verifiedText = document.getText(new vscode.Range(rStart, rEnd));
                    }
                    if (verifiedText && !this.contentMatches(verifiedText, trace.content)) {
                        this.fuzzyVerifiedCache.set(trace, verifiedText);
                    }
                    if (trace.orphaned) {
                        trace.orphaned = false;
                    }
                    stateChanged = true;
                } else {
                    if (!trace.orphaned) {
                        trace.orphaned = true;
                        stateChanged = true;
                    }
                }
            } else if (trace.orphaned) {
                trace.orphaned = false;
                stateChanged = true;
            }
        }

        return { changed: stateChanged };
    }

    /**
     * On-demand validation entry point for callers outside the edit-event pipeline
     * (extension activation, switching to a tab). Without this, a trace whose anchor
     * drifted via a change that never went through `onDidChangeTextDocument` (git
     * checkout, external edit, window reload) would keep a stale lineRange forever,
     * since the debounced queue is only ever populated from live edit events.
     */
    public validateDocumentNow(document: vscode.TextDocument): Promise<void> {
        const indexKey = this.fileIndexKey(document.uri.fsPath);
        if (!this.traceIndex.has(indexKey)) return Promise.resolve();

        const uriStr = document.uri.toString();
        // Coalesce overlapping calls for the same document (rapid tab switches,
        // activation racing a tab switch) onto a single active in-flight pass.
        const existing = this.inFlightValidations.get(uriStr);
        const existingCts = this.inFlightValidationCts.get(uriStr);
        if (existing && (!existingCts || !existingCts.token.isCancellationRequested)) {
            return existing;
        }
        if (existing) {
            return existing.catch(() => {}).then(() => this.validateDocumentNow(document));
        }

        const run = this.runValidateDocumentNow(document, uriStr, indexKey)
            .finally(() => this.inFlightValidations.delete(uriStr));
        this.inFlightValidations.set(uriStr, run);
        return run;
    }

    private async runValidateDocumentNow(document: vscode.TextDocument, uriStr: string, indexKey: string): Promise<void> {
        const tracesSet = this.traceIndex.get(indexKey);
        if (!tracesSet) return;
        const tracesArr = Array.from(tracesSet);
        this.ensureOffsets(document, tracesArr);

        const cts = new vscode.CancellationTokenSource();
        this.inFlightValidationCts.set(uriStr, cts);
        const initialVersion = document.version;
        const fileTextCache = new Map<string, string | null>();
        const findFilesCache = new Map<string, vscode.Uri[]>();

        const reenqueueEdited = () => {
            if ((document as { isClosed?: boolean }).isClosed) return;
            if (!this.pendingValidationDocs.has(uriStr)) {
                this.pendingValidationDocs.set(uriStr, { uri: document.uri, version: document.version });
            }
            if (!this.validationDebounceTimer) {
                this.scheduleValidationTimer();
            }
        };

        let stateChanged = false;
        try {
            let remainingTraces: TracePoint[] | undefined = undefined;
            do {
                // Clear any debounced entry for this doc so the two paths don't both
                // drain it; this pass owns validation and runs against the live doc.
                this.pendingValidationDocs.delete(uriStr);
                const result = await this.validateDocumentTraces(
                    document,
                    cts.token,
                    Date.now(),
                    remainingTraces,
                    fileTextCache,
                    findFilesCache,
                );
                if (result.changed) {
                    stateChanged = true;
                }
                if (result.stale || document.version !== initialVersion || cts.token.isCancellationRequested) {
                    if (result.stale || document.version !== initialVersion) {
                        // Document was edited mid-await: discard partial/stale mutations and re-queue for the new version
                        reenqueueEdited();
                    }
                    return;
                }
                if (!result.remainingTraces || result.remainingTraces.length === 0) break;
                remainingTraces = result.remainingTraces;
                await new Promise<void>(resolve => setTimeout(resolve, 0));
                if (document.version !== initialVersion) {
                    reenqueueEdited();
                    return;
                }
            } while (!cts.token.isCancellationRequested && document.version === initialVersion);
        } finally {
            if (this.inFlightValidationCts.get(uriStr) === cts) {
                this.inFlightValidationCts.delete(uriStr);
            }
            cts.dispose();
            if (stateChanged) {
                this.persistPositions();
                this._onDidChangeTraces.fire();
            }
        }
    }

    private ensureOffsets(document: vscode.TextDocument, traces: TracePoint[]): void {
        for (const t of traces) {
            if (!t.rangeOffset || t.rangeOffset.length !== 2) {
                if (t.lineRange) {
                    try {
                        const startLine = t.lineRange[0];
                        const endLine = t.lineRange[1];
                        if (startLine < document.lineCount) {
                            const startOffset = document.offsetAt(new vscode.Position(startLine, 0));
                            const endOffsetLine = Math.min(endLine, document.lineCount - 1);
                            const endLineText = document.lineAt(endOffsetLine).text;
                            const endOffset = document.offsetAt(new vscode.Position(endOffsetLine, endLineText.length));
                            t.rangeOffset = [startOffset, endOffset];
                        } else {
                            t.rangeOffset = [0, 0];
                            t.orphaned = true;
                        }
                    } catch {
                        t.rangeOffset = [0, 0];
                        t.orphaned = true;
                    }
                } else {
                    t.rangeOffset = [0, 0];
                    t.orphaned = true;
                }
            }
        }
    }

    /**
     * 2-Level Recovery Logic
     * Level 1: Search entire current file (exact → normalized → token fuzzy)
     * Level 2: Cross-workspace search via stable findFiles API
     */
    private async recoverTracePoints(
        document: ITraceDocument,
        storedContent: string,
        lastKnownStart: number,
        originalUri: vscode.Uri,
        token?: vscode.CancellationToken,
        crossFile: boolean = true,
        fileTextCache?: Map<string, string | null>,
        findFilesCache?: Map<string, vscode.Uri[]>,
    ): Promise<{ offset: [number, number], uri: vscode.Uri } | null> {
        const fullText = document.getText();
        const cleanContent = storedContent.trim();
        if (cleanContent.length === 0) return null;

        // Level 1: search the current file with no radius restriction
        const sameFileResult = this.searchInText(fullText, cleanContent, lastKnownStart, undefined, true);
        if (sameFileResult === AMBIGUOUS_DUPLICATE) {
            // Verbatim duplicates with no clear winner in this file — orphan instead of
            // jumping to the wrong copy. We deliberately skip Level 2: the content
            // demonstrably still lives in this file (just ambiguously), so relocating to a
            // unique cross-file hit would be a *different* wrong guess. Orphaning (null) is
            // the honest outcome even in the rarer case where the trace was truly moved to
            // another file while duplicates linger here.
            return null;
        }
        if (sameFileResult) {
            return { offset: sameFileResult, uri: originalUri };
        }

        // Level 2: cross-workspace search
        if (!crossFile) return null;
        return await this.searchAcrossWorkspace(originalUri, cleanContent, token, fileTextCache, findFilesCache);
    }

    /**
     * Searches text for cleanContent using three strategies in order:
     * A) Exact full-text indexOf (fastest, picks match closest to preferredOffset)
     * B) Whitespace-normalized indexOf (handles spacing differences)
     * C) Anchor-then-Sellers: find positions of distinctive tokens, run Sellers' DP per candidate
     */
    private searchInText(
        fullText: string,
        cleanContent: string,
        preferredOffset: number,
        anchorCtx?: AnchorCtx,
        detectAmbiguity: boolean = false
    ): SearchResult {
        // All three tiers honor the same duplicate-disambiguation guard (when
        // detectAmbiguity is set): a tier that finds more than one equally-good
        // candidate with no clear proximity winner returns AMBIGUOUS_DUPLICATE so the
        // caller orphans instead of silently handing back a copy. Tiers B/C are exactly
        // the "content drifted" paths — the cases most likely to spawn near-tie
        // candidates — so the guard matters most there. See AMBIGUOUS_DUPLICATE.
        const exactResult = this.findClosestExact(fullText, cleanContent, preferredOffset, detectAmbiguity);
        if (exactResult === AMBIGUOUS_DUPLICATE) return exactResult;
        if (exactResult) return exactResult;

        // Tier B: whitespace-normalized match
        const normResult = this.findNormalized(fullText, cleanContent, preferredOffset, detectAmbiguity);
        if (normResult === AMBIGUOUS_DUPLICATE) return normResult;
        if (normResult) return normResult;

        // Tier C: anchor-then-Sellers
        return this.anchorThenSellers(fullText, cleanContent, preferredOffset, anchorCtx, detectAmbiguity);
    }

    /**
     * Full-text exact indexOf, returns the match closest to preferredOffset.
     */
    private findClosestExact(
        fullText: string,
        cleanContent: string,
        preferredOffset: number,
        detectAmbiguity: boolean = false
    ): SearchResult {
        let best = -1;
        let bestDist = Infinity;
        let runnerUpDist = Infinity;
        let idx = fullText.indexOf(cleanContent);
        while (idx >= 0) {
            const dist = Math.abs(idx - preferredOffset);
            if (dist < bestDist) { runnerUpDist = bestDist; bestDist = dist; best = idx; }
            else if (dist < runnerUpDist) { runnerUpDist = dist; }
            idx = fullText.indexOf(cleanContent, idx + 1);
        }
        if (best < 0) return null;

        // Refuse to guess between verbatim duplicates with no clear winner. runnerUpDist
        // stays Infinity for a single match (always trusted). Within the proximity band
        // (bestDist <= EXACT_PROXIMITY_CHARS) the nearest copy is always trusted — even an
        // exact distance tie picks the earliest occurrence: a copy that close is ~where the
        // trace was, so a mis-anchor stays within a few lines rather than jumping to an
        // unrelated copy. See AMBIGUOUS_DUPLICATE.
        if (
            detectAmbiguity &&
            runnerUpDist !== Infinity &&
            bestDist > EXACT_PROXIMITY_CHARS &&
            runnerUpDist <= bestDist * AMBIGUITY_DISTANCE_RATIO
        ) {
            return AMBIGUOUS_DUPLICATE;
        }

        return [best, best + cleanContent.length];
    }

    /**
     * Normalizes whitespace in both strings (collapse runs to single space),
     * searches with indexOf, then maps the normalized position back to the
     * original text offset via a forward character scan.
     */
    /** Whitespace/digit normalization of a full document, cached on the last input. */
    private normalizeFullText(fullText: string): string {
        if (this.normTextCache?.source === fullText) { return this.normTextCache.normalized; }
        const normalized = fullText.replace(RE_ZERO_WIDTH, '').replace(RE_WHITESPACE, ' ').replace(RE_DIGIT_RUN, '#');
        this.normTextCache = { source: fullText, normalized };
        return normalized;
    }

    /** Lowercase of a full document, cached on the last input. */
    private lowerFullText(fullText: string): string {
        if (this.lowerTextCache?.source === fullText) { return this.lowerTextCache.lowered; }
        const lowered = fullText.toLowerCase();
        this.lowerTextCache = { source: fullText, lowered };
        return lowered;
    }

    private findNormalized(
        fullText: string,
        cleanContent: string,
        preferredOffset: number,
        detectAmbiguity: boolean = false
    ): SearchResult {
        const normContent = cleanContent.replace(RE_ZERO_WIDTH, '').replace(RE_WHITESPACE, ' ').replace(RE_DIGIT_RUN, '#');
        const normText = this.normalizeFullText(fullText);

        // Maps a normalized-space position back to the original text: walks from a known
        // (origPos, normPos) pair until normPos reaches `target`. Both strings collapse
        // whitespace/digit runs and strip zero-width chars identically.
        const len = fullText.length;
        const walk = (origPos: number, normPos: number, target: number): number => {
            while (normPos < target && origPos < len) {
                const code = fullText.charCodeAt(origPos);
                if (isZeroWidthCode(code)) {
                    // zero-width char: skip in original, no normPos advance (was stripped).
                    // MUST precede the whitespace check: U+FEFF is both zero-width and a
                    // \s match, and normalizeFullText strips zero-width *before* folding
                    // whitespace — so a lone FEFF contributes nothing, not a space.
                    origPos++;
                } else if (isWSCode(code)) {
                    // skip the whole whitespace run in original (zero-width chars merge into it)
                    while (origPos < len && isWSOrZeroWidthCode(fullText.charCodeAt(origPos))) origPos++;
                    normPos++; // one space in normalized
                } else if (isDigitCode(code)) {
                    // consume the entire digit run in original; normalized has a single '#'
                    while (origPos < len && isDigitOrZeroWidthCode(fullText.charCodeAt(origPos))) origPos++;
                    normPos++; // one '#' in normalized
                } else {
                    origPos++;
                    normPos++;
                }
            }
            return origPos;
        };

        // Distances are measured in the original text, like preferredOffset: normalized
        // space shrinks indentation, so a mixed comparison picks a copy further down.
        // Matches come in increasing order, so one forward walk maps them all.
        let bestNormIdx = -1;
        let bestOrig = 0;
        let bestDist = Infinity;
        let runnerUpDist = Infinity;
        let walkedOrig = 0;
        let walkedNorm = 0;
        let idx = normText.indexOf(normContent);
        while (idx >= 0) {
            walkedOrig = walk(walkedOrig, walkedNorm, idx);
            walkedNorm = idx;
            const dist = Math.abs(walkedOrig - preferredOffset);
            if (dist < bestDist) { runnerUpDist = bestDist; bestDist = dist; bestNormIdx = idx; bestOrig = walkedOrig; }
            else if (dist < runnerUpDist) { runnerUpDist = dist; }
            idx = normText.indexOf(normContent, idx + 1);
        }
        if (bestNormIdx < 0) return null;

        // Same orphan-over-guess guard as Tier A (findClosestExact): refuse to pick
        // between equally-plausible normalized duplicates when no copy clearly wins.
        if (
            detectAmbiguity &&
            runnerUpDist !== Infinity &&
            bestDist > EXACT_PROXIMITY_CHARS &&
            runnerUpDist <= bestDist * AMBIGUITY_DISTANCE_RATIO
        ) {
            return AMBIGUOUS_DUPLICATE;
        }

        // The walk can stop on a zero-width char that precedes the first retained char
        // of the match (zero-width chars advance origPos without advancing normPos).
        // Skip them so origStart lands on the first retained char, keeping the span
        // tight and symmetric with the end walk (which likewise stops before any
        // trailing zero-width chars).
        let origStart = bestOrig;
        while (origStart < len && isZeroWidthCode(fullText.charCodeAt(origStart))) origStart++;

        return [origStart, walk(origStart, bestNormIdx, bestNormIdx + normContent.length)];
    }

    /**
     * Level 2: Searches all workspace files with the same extension.
     * Uses the stable vscode.workspace.findFiles API (not the proposed findTextInFiles).
     * Pre-filters by anchor words, then applies the same searchInText strategy per file.
     */
    private async searchAcrossWorkspace(
        originalUri: vscode.Uri,
        cleanContent: string,
        token?: vscode.CancellationToken,
        fileTextCache?: Map<string, string | null>,
        findFilesCache?: Map<string, vscode.Uri[]>,
    ): Promise<{ offset: [number, number], uri: vscode.Uri } | null> {
        const fsPath = originalUri.fsPath;
        const extIndex = fsPath.lastIndexOf('.');
        if (extIndex === -1) return null;

        const ext = fsPath.substring(extIndex);
        const searchPattern = `**/*${ext}`;

        if (cleanContent.length < 5) return null; // too short to cross-file match safely

        const allTokens = this.tokenize(cleanContent);
        const anchorWords = this.extractAnchorWordsFromTokens(allTokens, 5);
        if (anchorWords.length === 0) return null;
        const lowerAnchorWords = anchorWords.map(w => w.toLowerCase());
        const required = Math.max(1, Math.ceil(anchorWords.length * 0.4));
        const anchorRegexes = lowerAnchorWords.map(
            w => new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
        );

        let allFiles = findFilesCache?.get(searchPattern);
        if (!allFiles) {
            allFiles = await vscode.workspace.findFiles(searchPattern, WORKSPACE_SEARCH_EXCLUDE, undefined, token);
            if (!token?.isCancellationRequested) {
                findFilesCache?.set(searchPattern, allFiles);
            }
        }

        // Pre-compute anchors/target tokens once per trace — reused across all candidate files
        const anchorCtx = {
            allTokens,
            anchors: this.extractAnchorWordsFromTokens(allTokens, 3),
            targetTokens: allTokens
                .filter(t => t.type !== 'comment')
                .map(t => ({ ...t, text: t.text.toLowerCase() })),
        };

        // Every file is checked, not just up to the first hit: content that turns up in
        // two files (vendored copy, build output) has no clear home, so it orphans, the
        // same call the same-file tiers make for duplicates.
        let hit: { offset: [number, number], uri: vscode.Uri } | null = null;
        for (const fileUri of allFiles) {
            if (token?.isCancellationRequested) return null;
            // The caller just searched this file's live text; its on-disk copy may be stale.
            if (fileUri.fsPath === fsPath) continue;
            try {
                let text: string | null | undefined = fileTextCache?.get(fileUri.fsPath);
                if (text === undefined) {
                    try {
                        const bytes = await vscode.workspace.fs.readFile(fileUri);
                        text = this.decodeFileContent(fileUri, bytes);
                        fileTextCache?.set(fileUri.fsPath, text);
                    } catch {
                        fileTextCache?.set(fileUri.fsPath, null);
                        continue;
                    }
                }
                if (text === null) continue;

                // Pre-filter: at least 40% of anchor words must be present; short-circuit early,
                // no full lowercase clone — regex /i avoids the allocation.
                let matchCount = 0;
                for (const re of anchorRegexes) {
                    if (re.test(text) && ++matchCount >= required) break;
                }
                if (matchCount < required) continue;

                const found = this.searchInText(text, cleanContent, 0, anchorCtx);
                // Ambiguity detection is off here (preferredOffset 0 is meaningless
                // cross-file), so `found` is never AMBIGUOUS_DUPLICATE — guard narrows the type.
                if (found && found !== AMBIGUOUS_DUPLICATE) {
                    if (hit) return null;
                    hit = { offset: found, uri: fileUri };
                }
            } catch {
                // skip unreadable files silently
            }
        }

        return hit;
    }

    /**
     * Replaces validateAndExpandTokenBounds using Sellers' Algorithm (O(N * T)).
     * Finds the substring in the local area that minimizes the Levenshtein distance
     * to the target tokens.
     */
    private fuzzyValidateBounds(
        fullText: string,
        window: [number, number],
        cleanContent: string,
        precomputedTargetTokens?: { text: string; offset: number; type: string }[],
        capCenter?: number
    ): { bounds: [number, number]; distance: number } | null {
        let searchStart = Math.max(0, window[0]);
        let searchEnd = Math.min(fullText.length, window[1]);

        // Guard: one window's S * T stays within MAX_WINDOW_DP_OPS. A window that must
        // be cut is kept around capCenter (default: its middle).
        // ponytail: content past ~250 dense lines no longer fits and won't fuzzy-match;
        // a banded DP or head/tail matching lifts that if such traces matter.
        const T_est = (precomputedTargetTokens ?? []).length || Math.max(1, Math.floor(cleanContent.length / 6));
        const AVG_CHARS_PER_TOKEN = 4;
        const budgetChars = Math.floor(TraceManager.MAX_WINDOW_DP_OPS / T_est) * AVG_CHARS_PER_TOKEN;
        if (searchEnd - searchStart > budgetChars) {
            const mid = Math.min(searchEnd, Math.max(searchStart, capCenter ?? Math.floor((searchStart + searchEnd) / 2)));
            const half = Math.floor(budgetChars / 2);
            searchStart = Math.max(0, mid - half);
            searchEnd = Math.min(fullText.length, mid + half);
        }

        const localArea = fullText.substring(searchStart, searchEnd);

        const targetTokens = precomputedTargetTokens ?? this.tokenize(cleanContent)
            .filter(t => t.type !== 'comment')
            .map(t => ({ ...t, text: t.text.toLowerCase() }));
        if (targetTokens.length === 0) return { bounds: [searchStart, searchEnd], distance: 0 };

        const searchTokens = this.tokenize(localArea)
            .filter(t => t.type !== 'comment')
            .map(t => ({ ...t, text: t.text.toLowerCase() }));
        if (searchTokens.length === 0) return null;

        const T = targetTokens.length;
        const S = searchTokens.length;
        this.dpOps += S * T;

        // Current column of the DP matrix as two flat arrays (cost + match start
        // index) — avoids allocating an object per cell across the S×T sweep.
        const dpCost = new Int32Array(T + 1);
        const dpStart = new Int32Array(T + 1);
        for (let i = 0; i <= T; i++) {
            dpCost[i] = i;  // Cost of deleting i target tokens
            dpStart[i] = 0; // Will be consumed as previousDiagonal at j=1 → match starts at search[0]
        }

        let bestDistance = Infinity;
        let bestEndIdx = -1;
        let bestStartIdx = -1;

        // O(N * T) Single-pass Dynamic Programming
        for (let j = 1; j <= S; j++) {
            const currentSearchToken = searchTokens[j - 1].text;
            let prevDiagCost = dpCost[0];
            let prevDiagStart = dpStart[0];

            // A match can start at the current search token with 0 cost
            // startIdx is j (not j-1) because this dp[0] will be consumed as previousDiagonal
            // at column j+1, where a diagonal match corresponds to search token j (0-indexed).
            dpCost[0] = 0;
            dpStart[0] = j;

            for (let i = 1; i <= T; i++) {
                const tempCost = dpCost[i];
                const tempStart = dpStart[i];

                if (targetTokens[i - 1].text === currentSearchToken) {
                    // Match: inherit cost and start index from the diagonal
                    dpCost[i] = prevDiagCost;
                    dpStart[i] = prevDiagStart;
                } else {
                    // Mismatch: find the cheapest operation
                    const subCost = prevDiagCost + 1;   // Substitution
                    const insCost = tempCost + 1;       // Insertion
                    const delCost = dpCost[i - 1] + 1;  // Deletion

                    const minCost = Math.min(subCost, insCost, delCost);

                    if (minCost === subCost) dpStart[i] = prevDiagStart;
                    else if (minCost === insCost) dpStart[i] = tempStart;
                    else dpStart[i] = dpStart[i - 1];

                    dpCost[i] = minCost;
                }
                prevDiagCost = tempCost;
                prevDiagStart = tempStart;
            }

            // Check if the current end position provides a better full-target match
            if (dpCost[T] < bestDistance) {
                bestDistance = dpCost[T];
                bestEndIdx = j - 1; // 0-indexed token array
                bestStartIdx = dpStart[T]; // Already 0-indexed
            }
        }

        // Acceptance threshold: strict for short content, lenient for long content
        // Short content (≤10 tokens): 0 tolerance — must be exact (Tier 1 already failed)
        // Medium content (≤18 tokens): allow at most 1 edit
        // Long content: 40% edit distance
        const maxAllowedDistance = T <= 10 ? 0 : T <= 18 ? 1 : Math.max(2, Math.floor(T * 0.4));
        
        if (bestDistance <= maxAllowedDistance && bestStartIdx >= 0 && bestEndIdx >= 0) {
            // Punctuation is over half of all tokens, so two blocks of the same shape
            // pass the distance test with no name in common. Also require 40% of the
            // target's words (what an anchor may be: 3+ chars, not a keyword) in the range.
            const isWord = (t: string) => t.length >= 3 && /^[\w$#"'`]/.test(t) && !TraceManager.ANCHOR_FORBIDDEN.has(t);
            const wanted = new Map<string, number>();
            let wantedCount = 0;
            for (const t of targetTokens) {
                if (isWord(t.text)) { wanted.set(t.text, (wanted.get(t.text) ?? 0) + 1); wantedCount++; }
            }
            let shared = 0;
            for (let k = bestStartIdx; k <= bestEndIdx; k++) {
                const left = wanted.get(searchTokens[k].text);
                if (left) { wanted.set(searchTokens[k].text, left - 1); shared++; }
            }
            if (shared * 5 < wantedCount * 2) { return null; }

            // Map token indices back to absolute text offsets
            const absoluteStart = searchTokens[bestStartIdx].offset + searchStart;
            const endToken = searchTokens[bestEndIdx];
            const absoluteEnd = endToken.offset + endToken.text.length + searchStart;

            return { bounds: [absoluteStart, absoluteEnd], distance: bestDistance };
        }

        return null;
    }

    /**
     * Regex-based Lexer
     * Strips // comments, /* *\/ comments, and string literals.
     * Extracts identifiers, keywords, AND numeric literals.
     */
    private tokenize(text: string): Token[] {
        RE_TOKEN.lastIndex = 0;
        const tokens: Token[] = [];
        let match;
        
        while ((match = RE_TOKEN.exec(text)) !== null) {
            if (match[1] || match[2]) {
                tokens.push({ text: match[0], offset: match.index, type: 'comment' });
            } else if (match[3]) {
                tokens.push({ text: match[0], offset: match.index, type: 'string' });
            } else if (match[4]) {
                tokens.push({ text: match[4], offset: match.index, type: 'code' });
            }
        }
        
        return tokens;
    }

    /**
     * Anchor-Then-Sellers (Tier C)
     *
     * 1. Extract the 3 most distinctive tokens from cleanContent as anchors.
     * 2. Find every whole-word occurrence of each anchor in fullText.
     * 3. For each occurrence, run fuzzyValidateBounds on the window the content would
     *    occupy around it, nearest first, until the DP op budget is spent.
     * 4. Resolve the winner. Without detectAmbiguity (cross-file): return the first
     *    candidate that passes the Sellers' threshold (deduped is proximity-sorted).
     *    With detectAmbiguity (same-file): score every candidate by Sellers edit
     *    distance, return the lowest, and orphan (AMBIGUOUS_DUPLICATE) when an
     *    equally-good runner-up sits at a distinct location with no proximity winner.
     *
     * Falls back to a full-text Sellers' pass when no anchor words are present
     * or none are found in the file.
     */
    private anchorThenSellers(
        fullText: string,
        cleanContent: string,
        preferredOffset: number,
        anchorCtx?: AnchorCtx,
        detectAmbiguity: boolean = false
    ): SearchResult {
        const allTokens = anchorCtx?.allTokens ?? this.tokenize(cleanContent);
        const anchors = anchorCtx?.anchors ?? this.extractAnchorWordsFromTokens(allTokens, 3);
        const targetTokens = anchorCtx?.targetTokens ?? allTokens
            .filter(t => t.type !== 'comment')
            .map(t => ({ ...t, text: t.text.toLowerCase() }));

        // Candidates: whole-word occurrences of an anchor ("ret" must not hit "return").
        // The anchor's place inside the content says where the content would sit around
        // each occurrence, so the window is ~2x the content, wherever the anchor is.
        // cleanContent is dedented, so the file copy is longer by its indent on every
        // line; the anchor's own line tells how much (`dent`).
        // ponytail: one indent for all lines; a block re-indented unevenly only has `slack`.
        const len = cleanContent.length;
        const slack = Math.max(100, len >> 1);
        const indentAt = (s: string, i: number) => {
            const from = s.lastIndexOf('\n', i - 1) + 1;
            let k = from;
            while (s.charCodeAt(k) === 32 || s.charCodeAt(k) === 9) { k++; }
            return k - from;
        };
        const newlinesIn = (s: string, to: number) => { let n = 0; for (let i = s.indexOf('\n'); i >= 0 && i < to; i = s.indexOf('\n', i + 1)) { n++; } return n; };
        const isWordChar = (c: number) => (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || c === 95 || c === 36;
        const candidates: { pos: number; window: [number, number] }[] = [];
        if (anchors.length > 0) {
            const lowerText = this.lowerFullText(fullText);
            const lowerContent = cleanContent.toLowerCase();
            for (const anchor of anchors) {
                const a = anchor.toLowerCase();
                const first = Math.max(0, lowerContent.indexOf(a));
                const last = Math.max(0, lowerContent.lastIndexOf(a));
                const linesBeforeFirst = newlinesIn(lowerContent, first);
                const linesBeforeLast = newlinesIn(lowerContent, last);
                const linesAfterFirst = newlinesIn(lowerContent, len) - linesBeforeFirst;
                const contentIndent = indentAt(lowerContent, first);
                let idx = lowerText.indexOf(a);
                while (idx >= 0) {
                    const end = idx + a.length;
                    if (!(idx > 0 && isWordChar(lowerText.charCodeAt(idx - 1))) && !(end < lowerText.length && isWordChar(lowerText.charCodeAt(end)))) {
                        const dent = Math.max(0, indentAt(lowerText, idx) - contentIndent);
                        // pos = where the content would start, the same thing preferredOffset is.
                        candidates.push({
                            pos: idx - first - dent * linesBeforeFirst,
                            window: [idx - last - dent * linesBeforeLast - slack, idx - first + len + dent * linesAfterFirst + slack],
                        });
                    }
                    idx = lowerText.indexOf(a, idx + 1);
                }
            }
        }

        if (candidates.length === 0) {
            // No anchor hits: one Sellers' pass over the file, or over the part of it
            // around preferredOffset when the file is too big (single window, no tie possible).
            const whole = this.fuzzyValidateBounds(fullText, [0, fullText.length], cleanContent, targetTokens, preferredOffset);
            return whole ? whole.bounds : null;
        }

        // Sort by proximity to preferredOffset so the most-likely hit is tried first
        candidates.sort((a, b) => Math.abs(a.pos - preferredOffset) - Math.abs(b.pos - preferredOffset));

        // Deduplicate: skip a start that an already-queued window covers (it reaches
        // `slack` past its own start), but never one a whole content length away.
        const radius = Math.min(len, slack);
        const deduped: typeof candidates = [];
        for (const c of candidates) {
            if (!deduped.some(d => Math.abs(d.pos - c.pos) < radius)) {
                deduped.push(c);
            }
        }

        // The DP runs on the extension host thread and nothing interrupts it, so the
        // search as a whole gets an op budget. The nearest candidate always runs.
        // ponytail: candidates past the budget are never looked at, so a better or
        // tying copy far from preferredOffset can go unseen; chunk the scan across
        // event-loop turns if that matters.
        this.dpOps = 0;
        const overBudget = (i: number) => i > 0 && this.dpOps >= TraceManager.MAX_SEARCH_DP_OPS;

        // Cross-file / no-ambiguity path keeps the original short-circuit: the first
        // validating window (deduped is proximity-sorted) wins, behavior unchanged.
        if (!detectAmbiguity) {
            for (let i = 0; i < deduped.length && !overBudget(i); i++) {
                const result = this.fuzzyValidateBounds(fullText, deduped[i].window, cleanContent, targetTokens);
                if (result) return result.bounds;
            }
            return null;
        }

        // Same-file recovery: score every candidate by Sellers edit distance instead of
        // stopping at the first hit, then (a) prefer the best-quality match, not merely
        // the proximity-closest, and (b) orphan when two distinct locations match equally
        // well with no clear proximity winner — the Tier A guard, extended to fuzzy ties.
        const matches: { bounds: [number, number]; editDist: number; prox: number }[] = [];
        for (let i = 0; i < deduped.length && !overBudget(i); i++) {
            const result = this.fuzzyValidateBounds(fullText, deduped[i].window, cleanContent, targetTokens);
            if (result) {
                matches.push({ bounds: result.bounds, editDist: result.distance, prox: Math.abs(result.bounds[0] - preferredOffset) });
            }
        }
        if (matches.length === 0) return null;

        // Best = lowest edit distance, ties broken by proximity to preferredOffset.
        matches.sort((a, b) => a.editDist - b.editDist || a.prox - b.prox);
        const best = matches[0];

        // A runner-up is only genuine competition if it matches *as well* (equal edit
        // distance) at a clearly different location. Then apply the Tier A proximity
        // guard: trust the nearest copy only when it sits in the proximity band or is
        // distinctly closer than the runner-up; otherwise orphan rather than guess.
        const runnerUp = matches.find(m =>
            m !== best &&
            m.editDist === best.editDist &&
            Math.abs(m.bounds[0] - best.bounds[0]) >= len
        );
        if (
            runnerUp &&
            best.prox > EXACT_PROXIMITY_CHARS &&
            runnerUp.prox <= best.prox * AMBIGUITY_DISTANCE_RATIO
        ) {
            return AMBIGUOUS_DUPLICATE;
        }

        return best.bounds;
    }

    // Sellers' DP cost caps, in cell updates (roughly 300M/s): one window, and one whole search.
    private static readonly MAX_WINDOW_DP_OPS = 20_000_000;
    private static readonly MAX_SEARCH_DP_OPS = 20_000_000;
    private dpOps = 0;

    private static readonly ANCHOR_FORBIDDEN = new Set(['void', 'int', 'char', 'long', 'float', 'double', 'short', 'signed', 'unsigned', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'default', 'const', 'static', 'extern', 'volatile', 'register', 'typedef', 'struct', 'union', 'enum', 'inline', 'restrict', 'alignas', 'alignof', 'atomic', 'bool', 'complex', 'generic', 'imaginary', 'noreturn', 'static_assert', 'thread_local', 'public', 'private', 'protected', 'class', 'interface', 'namespace', 'using', 'function', 'async', 'await', 'export', 'import', 'from', 'as', 'any', 'any', 'number', 'string', 'boolean', 'symbol', 'undefined', 'null', 'true', 'false', 'let', 'var', 'const', 'new', 'this', 'throw', 'try', 'catch', 'finally', 'super', 'extends', 'implements', 'module', 'package', 'type', 'declare', 'abstract', 'readonly', 'keyof', 'typeof', 'in', 'of', 'instanceof']);

    private extractAnchorWordsFromTokens(tokens: Token[], limit: number): string[] {
        const forbidden = TraceManager.ANCHOR_FORBIDDEN;
        const texts = tokens
            .filter(t => t.type === 'code' && t.text.length >= 3 && !forbidden.has(t.text))
            .map(t => t.text);

        // If code tokens yield no anchors, fall back to identifiers inside comments.
        // This recovers cases like `else { // !trace.rangeOffset` where the comment
        // contains the only distinctive text.
        if (texts.length === 0) {
            for (const token of tokens) {
                if (token.type !== 'comment') continue;
                const words = token.text.match(/[a-zA-Z_$][a-zA-Z0-9_$]*/g) ?? [];
                for (const word of words) {
                    if (word.length >= 3 && !forbidden.has(word)) texts.push(word);
                }
            }
        }

        const unique = Array.from(new Set(texts));
        unique.sort((a, b) => b.length - a.length);
        return unique.slice(0, limit);
    }

    private contentMatches(docContent: string, storedContent: string): boolean {
        // Strip zero-width chars first, mirroring normalizeFullText / the recovery
        // search path. Without this the gate is ZW-sensitive while search is not:
        // a non-\s boundary zero-width char (U+200B/200C/200D/2060 survive .trim())
        // present on only one side makes getText(rangeOffset) disagree with the
        // stored content forever, re-triggering recovery on every pass.
        const n1 = docContent.replace(RE_ZERO_WIDTH, '').replace(RE_WHITESPACE, ' ').replace(RE_DIGIT_RUN, '#').trim();
        const n2 = storedContent.replace(RE_ZERO_WIDTH, '').replace(RE_WHITESPACE, ' ').replace(RE_DIGIT_RUN, '#').trim();
        return n1 === n2;
    }

    private rebuildTraceIndex(): void {
        this.traceIndex.clear();
        this.traceIdMap.clear();
        this.parentIdMap.clear();

        const activeTree = this.getActiveTree();
        if (activeTree) {
            for (const t of activeTree.traces) {
                this.addTraceToIndex(t, null);
            }
        }
    }

    public getTracesForFile(filePath: string): TracePoint[] {
        const set = this.traceIndex.get(this.fileIndexKey(filePath));
        return set ? Array.from(set) : [];
    }

    // ── Import Logic ─────────────────────────────────────────────

    public async importTraceTree(markdown: string, treeName?: string): Promise<void> {
        try {
            const importedTraces = await this.parseMarkdown(markdown);
            if (this.height(importedTraces) > MAX_DEPTH) {
                throw new Error(`Traces would exceed the maximum nesting depth of ${MAX_DEPTH}.`);
            }

            this.cancelTreeValidation();
            const finalTreeName = treeName || `Imported Trace ${new Date().toLocaleString()}`;
            const newTree: TraceTree = {
                id: crypto.randomUUID(),
                name: finalTreeName,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                traces: importedTraces
            };

            this.trees.push(newTree);
            this.activeTreeId = newTree.id;
            this.activeGroupId = null;
            this.rebuildTraceIndex();
            this.persist();
            this.persistActiveTree();
            this.persistActiveGroup();
            this._onDidChangeTraces.fire();
        } catch (error) {
            console.error('Failed to import trace tree:', error);
            throw error;
        }
    }

    /**
     * Parse exported-format Markdown and append its traces to the active tree,
     * under `parentId` (null = tree root). Used by the AI bridge (`src/bridge/`).
     * Rejects if the user switched trees while the Markdown was being parsed.
     */
    public async importTraces(markdown: string, parentId: string | null, beside?: { id: string; after: boolean }): Promise<TracePoint[]> {
        const treeId = this.activeTreeId;
        // Parse first: no awaits after the parent lookup, so the tree can't change under it.
        const traces = await this.parseMarkdown(markdown);
        if (!this.getActiveTree()) { throw new Error('No active trace tree.'); }
        if (this.activeTreeId !== treeId) {
            throw new Error('The active trace tree changed while the Markdown was being read; nothing was added. Run the command again.');
        }
        if (beside) {
            const p = this.parentIdMap.get(beside.id);
            if (p === undefined) { throw new Error(`Trace ${beside.id} not found in the active tree.`); }
            parentId = p;
        }
        const parent = parentId === null ? undefined : this.findTraceById(parentId);
        if (parentId !== null && !parent) { throw new Error(`Trace ${parentId} not found in the active tree.`); }

        const baseDepth = parentId === null ? 0 : this.getDepth(parentId) + 1;
        if (baseDepth + this.height(traces) > MAX_DEPTH) {
            throw new Error(`Traces would exceed the maximum nesting depth of ${MAX_DEPTH}.`);
        }

        const target = parent ? (parent.children ??= []) : this.getActiveRootTraces();
        const index = beside ? target.findIndex(t => t.id === beside.id) + (beside.after ? 1 : 0) : target.length;
        target.splice(index, 0, ...traces);
        this.rebuildTraceIndex();
        this.persist();
        this._onDidChangeTraces.fire();
        return traces;
    }

    /** Parse Markdown as `importTraces` would (reading the files), without changing anything. */
    public async previewTraces(markdown: string): Promise<TracePoint[]> {
        return this.parseMarkdown(markdown);
    }

    /**
     * Move a trace (with its children) within the active tree: to the end of
     * `parentId`'s children (null = tree root), or next to sibling `beside.id`.
     */
    public moveTrace(id: string, dest: { parentId: string | null } | { beside: string; after: boolean }): void {
        const trace = this.findTraceById(id);
        if (!trace) { throw new Error(`Trace ${id} not found in the active tree.`); }
        const parentId = 'beside' in dest ? this.parentIdMap.get(dest.beside) : dest.parentId;
        if (parentId === undefined) { throw new Error(`Trace ${(dest as { beside: string }).beside} not found in the active tree.`); }
        if ('beside' in dest && dest.beside === id) { throw new Error('A trace cannot be moved next to itself.'); }
        if (parentId !== null && !this.traceIdMap.has(parentId)) { throw new Error(`Trace ${parentId} not found in the active tree.`); }
        if (parentId !== null && this.isDescendant(id, parentId)) { throw new Error('Cannot move a trace into itself or its own descendant.'); }
        const baseDepth = parentId === null ? 0 : this.getDepth(parentId) + 1;
        if (baseDepth + this.height([trace]) > MAX_DEPTH) {
            throw new Error(`The move would exceed the maximum nesting depth of ${MAX_DEPTH}.`);
        }

        this.removeFromTree(id);
        const target = parentId === null ? this.getActiveRootTraces() : (this.findTraceById(parentId)!.children ??= []);
        const index = 'beside' in dest ? target.findIndex(t => t.id === dest.beside) + (dest.after ? 1 : 0) : target.length;
        target.splice(index, 0, trace);
        this.rebuildTraceIndex();
        // The group cursor may have moved deeper with the subtree; keep it where
        // enterGroup allows, so new cards can't land past MAX_DEPTH.
        let group = this.activeGroupId;
        while (group !== null && this.getDepth(group) >= MAX_DEPTH - 1) { group = this.findParentTraceId(group); }
        if (group !== this.activeGroupId) {
            this.activeGroupId = group;
            this.persistActiveGroup();
        }
        this.persist();
        this._onDidChangeTraces.fire();
    }

    /** Move a trace (with its children) from the active tree to the end of another tree's root. */
    public moveTraceToTree(id: string, treeId: string): void {
        if (treeId === this.activeTreeId) { return this.moveTrace(id, { parentId: null }); }
        const trace = this.findTraceById(id);
        if (!trace) { throw new Error(`Trace ${id} not found in the active tree.`); }
        const tree = this.trees.find(t => t.id === treeId);
        if (!tree) { throw new Error(`No trace tree ${treeId}.`); }

        this.removeFromTree(id);
        tree.traces.push(trace);
        tree.updatedAt = Date.now();
        this.rebuildTraceIndex();
        if (this.activeGroupId && !this.findTraceById(this.activeGroupId)) {
            this.activeGroupId = null;
            this.persistActiveGroup();
        }
        this.persist();
        this._onDidChangeTraces.fire();
    }

    private height(list: TracePoint[]): number {
        return list.reduce((h, t) => Math.max(h, 1 + this.height(t.children ?? [])), 0);
    }

    private async parseMarkdown(markdown: string): Promise<TracePoint[]> {
        const lines = markdown.split(/\r?\n/);
        const rootTraces: TracePoint[] = [];
        const stack: { trace: TracePoint, depth: number }[] = [];

        /** Reverse map: Markdown tag → highlight colour (derived from the shared HIGHLIGHT_TO_TAG) */
        const TAG_TO_HIGHLIGHT = Object.fromEntries(
            Object.entries(HIGHLIGHT_TO_TAG).map(([colour, tag]) => [tag, colour as TracePoint['highlight']])
        ) as Record<string, TracePoint['highlight']>;

        let currentTrace: (Partial<TracePoint> & { _tempDepth: number }) | null = null;
        let currentContent: string[] = [];
        let capturingContent = false;
        let codeFenceLen = 0;
        // Verbatim capture of a fenced note body (may contain headings, blank
        // lines, `---`); when set, the note replaces the heading-derived title.
        let capturingNote = false;
        let currentNote: string[] = [];
        // Set once a trace's fenced note closes: the fence is authoritative, so
        // any later loose lines (e.g. hand-edits after the fence) aren't appended.
        let noteFinalized = false;
        // Line where the current trace's code block closed; anything but blank
        // lines from there to the next heading would be silently dropped.
        let codeClosedAt = 0;
        // Line of an open plain ``` fence inside a loose note (example code):
        // its lines go into the note verbatim, never read as headings.
        let noteFenceAt = 0;
        let noteFenceLen = 0;
        // The open code block is "?:?": it must carry the code to search for.
        let linesUnknown = false;

        const docAdapterCache = new Map<string, ITraceDocument | undefined>();
        const fileTextCache = new Map<string, string | null>();
        const findFilesCache = new Map<string, vscode.Uri[]>();

        // "<n>." numbering is optional and dropped; an optional %%Tag%% may come before or after it
        const headerRegex = /^(#+)\s+(?:\d+\.(?:\s+|$))?(?:%%([^%]+)%%\s+)?(?:\d+\.(?:\s+|$))?(.*)/;
        // lang may be c++, c#, objective-c, …; dynamic fence length >= 3 backticks
        const codeBlockStartRegex = /^(`{3,})([\w+#.-]*)\s+(\d+|\?):(\d+|\?):(.+)$/;

        const flushCurrentTrace = async () => {
            if (!currentTrace) return;

            // Finalize an unclosed fenced note (no NOTE_BLOCK_END before EOF) so its
            // accumulated body isn't dropped, and reset the flag for the next trace.
            if (capturingNote) {
                currentTrace.note = currentNote.join('\n');
                currentNote = [];
                capturingNote = false;
            }

            if (capturingContent) {
                currentTrace.content = currentContent.join('\n');
                currentContent = [];
                capturingContent = false;
            } else if (currentTrace.content === undefined) {
                // Headings without code blocks get empty content
                currentTrace.content = '';
                currentTrace.lang = 'plaintext';
                currentTrace.filePath = '';
                currentTrace.lineRange = [0, 0];
            }

            const validated = await this.validateAndRecover(
                currentTrace as TracePoint,
                false,
                undefined,
                docAdapterCache,
                fileTextCache,
                findFilesCache,
            );
            if (validated) {
                const trace = validated;
                while (stack.length > 0 && stack[stack.length - 1].depth >= currentTrace._tempDepth) {
                    stack.pop();
                }

                if (stack.length > 0) {
                    const parent = stack[stack.length - 1].trace;
                    if (!parent.children) parent.children = [];
                    parent.children.push(trace);
                } else {
                    rootTraces.push(trace);
                }

                stack.push({ trace, depth: currentTrace._tempDepth });
            }
            currentTrace = null;
        };

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];

            if (capturingContent) {
                const closeMatch = line.match(/^(`{3,})\s*$/);
                if (closeMatch && closeMatch[1].length >= codeFenceLen) {
                    if (linesUnknown && !currentContent.some(l => l.trim())) {
                        throw new Error(`Line ${i + 1}: a "?:?" code block must contain the code to find; paste it in or give line numbers.`);
                    }
                    await flushCurrentTrace();
                    codeClosedAt = i + 1;
                    codeFenceLen = 0;
                } else {
                    currentContent.push(line);
                }
                continue;
            }

            // Inside a fenced note: collect every line verbatim until the closing
            // fence, so headings / blank lines / `---` are preserved exactly.
            if (capturingNote) {
                if (line.trim() === NOTE_BLOCK_END) {
                    capturingNote = false;
                    noteFinalized = true;
                    if (currentTrace) {
                        currentTrace.note = currentNote.join('\n');
                    }
                    currentNote = [];
                } else {
                    currentNote.push(unescapeNoteFence(line));
                }
                continue;
            }
            if (line.trim() === NOTE_BLOCK_START && currentTrace && !capturingContent) {
                capturingNote = true;
                currentNote = [];
                continue;
            }
            const fenceMatch = line.match(/^(`{3,})/);
            if (noteFenceAt || (fenceMatch && currentTrace && !capturingContent && !noteFinalized && !codeClosedAt
                && !codeBlockStartRegex.test(line) && !/^`{3,}\S*\s+\S*:/.test(line))) {
                if (noteFenceAt) {
                    const closeNoteMatch = line.match(/^(`{3,})\s*$/);
                    if (closeNoteMatch && closeNoteMatch[1].length >= noteFenceLen) {
                        noteFenceAt = 0;
                        noteFenceLen = 0;
                    }
                } else if (fenceMatch) {
                    noteFenceAt = i + 1;
                    noteFenceLen = fenceMatch[1].length;
                }
                currentTrace!.note += '\n' + line;
                continue;
            }

            if (line.trim().startsWith('---')) {
                continue;
            }

            if (fenceMatch) {
                const match = line.match(codeBlockStartRegex);
                // An info line that tries for "start:end:path" but doesn't parse would
                // otherwise land in the note as text; fail loudly instead.
                if (!match && /^`{3,}\S*\s+\S*:/.test(line)) {
                    throw new Error(`Line ${i + 1}: bad code block "${line}". Expected "\`\`\`<lang> <startLine>:<endLine>:<path>".`);
                }
                if (match && codeClosedAt) {
                    throw new Error(`Line ${i + 1}: second code block under one heading (the first closed at line ${codeClosedAt}). A trace holds one code block; put the extra code in a child trace (a deeper heading).`);
                }
                if (match && !currentTrace) {
                    throw new Error(`Line ${i + 1}: code block outside a trace. Each trace starts with a "## " heading ("#" is not a trace).`);
                }
                if (match && currentTrace) {
                    capturingContent = true;
                    codeFenceLen = match[1].length;
                    currentTrace.lang = match[2];
                    linesUnknown = match[3] === '?' || match[4] === '?';
                    const startLine = linesUnknown ? 0 : parseInt(match[3]) - 1;
                    const endLine = linesUnknown ? 0 : parseInt(match[4]) - 1;
                    if (startLine < 0 || endLine < startLine) {
                        throw new Error(`Line ${i + 1}: bad line range ${match[3]}:${match[4]}; lines are 1-based and start <= end.`);
                    }
                    const filePath = match[5].trim();
                    if (path.isAbsolute(filePath)) {
                        currentTrace.filePath = filePath;
                    } else {
                        // Multi-root: the folder that has the file, else the first one.
                        const folders = vscode.workspace.workspaceFolders ?? [];
                        const workspaceFolder = folders.find(f => fs.existsSync(path.join(f.uri.fsPath, filePath))) ?? folders[0];
                        if (workspaceFolder) {
                            currentTrace.filePath = vscode.Uri.joinPath(workspaceFolder.uri, filePath).fsPath;
                        } else {
                            currentTrace.filePath = filePath;
                        }
                    }
                    currentTrace.lineRange = [startLine, endLine];
                    continue;
                }
            }

            const headerMatch = line.match(headerRegex);
            if (headerMatch) {
                await flushCurrentTrace();
                noteFinalized = false;
                codeClosedAt = 0;

                const hashes    = headerMatch[1];
                const tag       = headerMatch[2]?.trim() ?? null;   // %%Tag%% content (may be undefined)
                const rawTitle  = headerMatch[3].trim();
                const depth     = hashes.length - 2;
                if (depth < 0) continue;

                let title = rawTitle;
                if (title.endsWith('(Orphaned)')) {
                    title = title.replace('(Orphaned)', '').trim();
                }

                // Restore highlight colour from %%Tag%% if present
                const highlight = (tag && TAG_TO_HIGHLIGHT[tag]) ? TAG_TO_HIGHLIGHT[tag] : null;

                currentTrace = {
                    id: crypto.randomUUID(),
                    note: title,
                    highlight,
                    orphaned: false,
                    children: [],
                    _tempDepth: depth,
                    timestamp: Date.now()
                } as any;
            } else if (codeClosedAt && line.trim().length > 0) {
                throw new Error(`Line ${i + 1}: text after the code block (closed at line ${codeClosedAt}). Put note lines between the heading and its code block.`);
            } else if (currentTrace && !noteFinalized && line.trim().length > 0) {
                if (currentTrace.note && !currentTrace.note.endsWith('\n')) {
                    currentTrace.note += '\n';
                }
                currentTrace.note += line;
            }
        }

        if (noteFenceAt) {
            throw new Error(`Line ${noteFenceAt}: the \`\`\` fence in this note is never closed.`);
        }
        await flushCurrentTrace();
        if (!rootTraces.length) {
            throw new Error('No traces found. Each trace starts with a "## " heading.');
        }
        return rootTraces;
    }


    private decodeFileContent(uri: vscode.Uri, bytes: Uint8Array): string {
        const config = vscode.workspace.getConfiguration('files', uri);
        let encoding = config.get<string>('encoding', 'utf8');
        if (!encoding || encoding === 'utf8bom') {
            encoding = 'utf-8';
        }
        try {
            // TextDecoder supports many encodings like Big5, Shift_JIS, etc.
            return new TextDecoder(encoding).decode(bytes);
        } catch (err) {
            console.warn(`Failed to decode file ${uri.fsPath} with encoding ${encoding}, falling back to UTF-8`, err);
            return new TextDecoder('utf-8').decode(bytes);
        }
    }

    private async getDocAdapter(
        uri: vscode.Uri,
        background: boolean,
        docAdapterCache?: Map<string, ITraceDocument | undefined>,
    ): Promise<{ docAdapter: ITraceDocument | undefined, newlyOpened: boolean }> {
        const cacheKey = this.fileIndexKey(uri.fsPath);
        let docAdapter: ITraceDocument | undefined = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
        let newlyOpened = false;

        if (!docAdapter && docAdapterCache?.has(cacheKey)) {
            return { docAdapter: docAdapterCache.get(cacheKey), newlyOpened: false };
        }
        
        if (!docAdapter) {
            if (!background) {
                try {
                    docAdapter = await vscode.workspace.openTextDocument(uri);
                    newlyOpened = true;
                } catch (e) {
                    return { docAdapter: undefined, newlyOpened };
                }
            } else {
                try {
                    const bytes = await vscode.workspace.fs.readFile(uri);
                    
                    let fullText: string = "";
                    try {
                        fullText = this.decodeFileContent(uri, bytes);
                    } catch (e) {
                        try {
                            docAdapter = await vscode.workspace.openTextDocument(uri);
                            newlyOpened = true;
                        } catch (e) {
                            docAdapterCache?.set(cacheKey, undefined);
                            return { docAdapter: undefined, newlyOpened };
                        }
                    }

                    if (!docAdapter) {
                        const lineOffsets: number[] = [0];
                        for (let i = 0; i < fullText.length; i++) {
                            if (fullText[i] === '\n') {
                                lineOffsets.push(i + 1);
                            }
                        }

                        docAdapter = {
                            lineCount: lineOffsets.length,
                            offsetAt: (pos: vscode.Position) => {
                                const line = Math.max(0, Math.min(pos.line, lineOffsets.length - 1));
                                return lineOffsets[line] + pos.character;
                            },
                            positionAt: (offset: number) => {
                                offset = Math.max(0, Math.min(offset, fullText.length));
                                let low = 0;
                                let high = lineOffsets.length - 1;
                                while(low <= high) {
                                    const mid = Math.floor((low + high) / 2);
                                    if(lineOffsets[mid] <= offset) low = mid + 1;
                                    else high = mid - 1;
                                }
                                const line = Math.max(0, low - 1);
                                return new vscode.Position(line, offset - lineOffsets[line]);
                            },
                            lineAt: (line: number) => {
                                line = Math.max(0, Math.min(line, lineOffsets.length - 1));
                                const start = lineOffsets[line];
                                let end = line + 1 < lineOffsets.length ? lineOffsets[line + 1] - 1 : fullText.length;
                                if (end > start && fullText[end - 1] === '\r') end--;
                                return { range: { end: new vscode.Position(line, end - start) } };
                            },
                            getText: function(range?: vscode.Range) {
                                if (!range) return fullText;
                                const start = this.offsetAt(range.start);
                                const end = this.offsetAt(range.end);
                                return fullText.substring(start, end);
                            }
                        };
                    }
                } catch (e) {
                    docAdapterCache?.set(cacheKey, undefined);
                    return { docAdapter: undefined, newlyOpened };
                }
            }
        }

        if (docAdapter) {
            docAdapterCache?.set(cacheKey, docAdapter);
        }
        return { docAdapter, newlyOpened };
    }

    private async validateAndRecover(
        trace: TracePoint,
        background: boolean = false,
        token?: vscode.CancellationToken,
        docAdapterCache?: Map<string, ITraceDocument | undefined>,
        fileTextCache?: Map<string, string | null>,
        findFilesCache?: Map<string, vscode.Uri[]>,
        bypassCrossFileCache: boolean = false,
    ): Promise<TracePoint | null> {
        try {
            if (!trace.filePath) {
                // It's an empty trace/note, so it inherently doesn't have a file. It is not orphaned.
                trace.orphaned = false;
                return trace;
            }

            const uri = vscode.Uri.file(trace.filePath);
            const cacheKey = this.fileIndexKey(trace.filePath);
            // Background runs await between reads; if the trace was removed, relocated or its
            // tree switched away meanwhile, leave it untouched (it may sit on the undo stack).
            const gone = () => !!token?.isCancellationRequested ||
                (background && !this.traceIndex.get(cacheKey)?.has(trace));
            if (!docAdapterCache?.has(cacheKey)) {
                try {
                    await vscode.workspace.fs.stat(uri);
                } catch {
                    if (gone()) { return trace; }
                    console.warn('Trace validation skipped missing file:', trace.filePath);
                    docAdapterCache?.set(cacheKey, undefined);
                    trace.orphaned = true;
                    if (!trace.rangeOffset) { trace.rangeOffset = [0, 0]; }
                    return trace;
                }
            }
            if (gone()) { return trace; }

            const res = await this.getDocAdapter(uri, background, docAdapterCache);
            if (gone()) { return trace; }
            const docAdapter = res.docAdapter;
            const newlyOpened = res.newlyOpened;
            
            if (!docAdapter) {
                trace.orphaned = true;
                if (!trace.rangeOffset) { trace.rangeOffset = [0, 0]; }
                return trace;
            }

            const versionBefore = (docAdapter as { version?: number }).version;
            const isCancelledOrStale = () =>
                gone() ||
                (background && versionBefore !== undefined && (docAdapter as { version?: number }).version !== versionBefore);

            if (newlyOpened) {
                await new Promise(resolve => setTimeout(resolve, 0));
            }
            if (isCancelledOrStale()) { return trace; }

            if (trace.lineRange) {
                const [startLine, endLine] = trace.lineRange;
                if (startLine < docAdapter.lineCount) {
                    const startPos = new vscode.Position(startLine, 0);
                    const endLineObj = docAdapter.lineAt(Math.min(endLine, docAdapter.lineCount - 1));
                    const endPos = endLineObj.range.end;

                    const text = docAdapter.getText(new vscode.Range(startPos, endPos));
                    // A fence with no body means "these lines, as they are now"
                    // (blank lines alone don't count: the trace goes orphaned below).
                    if (!trace.content.trim() && text.trim()) { trace.content = dedent(text); }

                    if (trace.content.trim() && this.contentMatches(text, trace.content)) {
                        trace.rangeOffset = [docAdapter.offsetAt(startPos), docAdapter.offsetAt(endPos)];
                        trace.lineRange = [startLine, endPos.line]; // endLine may have been past EOF
                        trace.orphaned = false;
                        return trace;
                    }
                }
            }

            // Check fuzzy-verified cache at rangeOffset when lineRange/contentMatches missed
            const fuzzyCached = this.fuzzyVerifiedCache.get(trace);
            if (fuzzyCached && trace.rangeOffset && trace.rangeOffset.length === 2) {
                const docLen = docAdapter.getText().length;
                const [sOff, eOff] = trace.rangeOffset;
                if (sOff >= 0 && eOff <= docLen) {
                    const rStart = docAdapter.positionAt(sOff);
                    const rEnd = docAdapter.positionAt(eOff);
                    const liveSlice = docAdapter.getText(new vscode.Range(rStart, rEnd));
                    if (liveSlice === fuzzyCached) {
                        trace.lineRange = [rStart.line, rEnd.line];
                        trace.orphaned = false;
                        return trace;
                    }
                }
                this.fuzzyVerifiedCache.delete(trace);
            }

            if (!trace.content.trim()) {
                trace.orphaned = true;
                if (!trace.rangeOffset) { trace.rangeOffset = [0, 0]; }
                return trace;
            }

            let estimatedOffset = 0;
            if (trace.lineRange && trace.lineRange[0] < docAdapter.lineCount) {
                estimatedOffset = docAdapter.offsetAt(new vscode.Position(trace.lineRange[0], 0));
            }

            const missedAt = this.crossFileMisses.get(trace);
            const crossFile = bypassCrossFileCache || !(trace.orphaned && missedAt !== undefined && Date.now() - missedAt < TraceManager.CROSS_FILE_RETRY_MS);
            const recoveredResult = await this.recoverTracePoints(
                docAdapter,
                trace.content,
                estimatedOffset,
                uri,
                token,
                crossFile,
                fileTextCache,
                findFilesCache,
            );
            if (isCancelledOrStale()) { return trace; }
            if (!recoveredResult && crossFile) { this.crossFileMisses.set(trace, Date.now()); }

            if (recoveredResult) {
                const { offset: recoveredOffset, uri: newUri } = recoveredResult;
                let targetDocAdapter = docAdapter;
                if (newUri.fsPath !== uri.fsPath) {
                    const res = await this.getDocAdapter(newUri, background, docAdapterCache);
                    if (isCancelledOrStale()) { return trace; }
                    if (res.docAdapter) {
                        targetDocAdapter = res.docAdapter;
                    }
                }

                this.crossFileMisses.delete(trace);
                if (newUri.fsPath !== uri.fsPath) {
                    trace.filePath = newUri.fsPath;
                    console.log(`Trace point migrated to new file: ${newUri.fsPath}`);
                }

                trace.rangeOffset = recoveredOffset;

                const rStart = targetDocAdapter.positionAt(recoveredOffset[0]);
                const rEnd = targetDocAdapter.positionAt(recoveredOffset[1]);
                
                trace.lineRange = [rStart.line, rEnd.line];
                const verifiedText = targetDocAdapter.getText(new vscode.Range(rStart, rEnd));
                if (verifiedText && !this.contentMatches(verifiedText, trace.content)) {
                    this.fuzzyVerifiedCache.set(trace, verifiedText);
                }
                trace.orphaned = false;
                return trace;
            } else {
                trace.orphaned = true;
                if (!trace.rangeOffset) { trace.rangeOffset = [0, 0]; }
                return trace;
            }
        } catch (e) {
            console.warn('Trace import error:', e);
            trace.orphaned = true;
            if (!trace.rangeOffset) { trace.rangeOffset = [0, 0]; }
            return trace;
        }
    }
}