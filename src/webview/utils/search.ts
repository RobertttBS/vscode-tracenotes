export type SearchNode =
    | { type: 'term'; value: string }
    | { type: 'phrase'; value: string }
    | { type: 'and'; children: SearchNode[] }
    | { type: 'or'; children: SearchNode[] }
    | { type: 'not'; child: SearchNode };

// ─── Tokenizer ────────────────────────────────────────────────────────────────

type Token =
    | { type: 'TERM'; value: string }
    | { type: 'PHRASE'; value: string }
    | { type: 'AND' }
    | { type: 'OR' }
    | { type: 'NOT' }
    | { type: 'NEG' }   // `-` shorthand for NOT, at token boundary
    | { type: 'LPAREN' }
    | { type: 'RPAREN' };

function tokenize(input: string): Token[] {
    const tokens: Token[] = [];
    let i = 0;
    const n = input.length;

    while (i < n) {
        const ch = input[i];

        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { i++; continue; }

        if (ch === '"') {
            i++;
            const start = i;
            while (i < n && input[i] !== '"') i++;
            const value = input.slice(start, i);
            if (i < n) i++;
            if (value !== '') tokens.push({ type: 'PHRASE', value });
            continue;
        }

        if (ch === '(') { tokens.push({ type: 'LPAREN' }); i++; continue; }
        if (ch === ')') { tokens.push({ type: 'RPAREN' }); i++; continue; }

        // `-` at token boundary (preceded by whitespace/start/paren) = NOT shorthand,
        // but only when the very next char is non-whitespace. `foo-bar` is handled by
        // the bare-term scan below since `f` enters that branch first.
        if (ch === '-') {
            const next = i + 1 < n ? input[i + 1] : '';
            if (next && next !== ' ' && next !== '\t' && next !== '\n' && next !== '\r') {
                tokens.push({ type: 'NEG' });
                i++;
                continue;
            }
        }

        // bare term: anything that isn't whitespace / " / ( / )
        const start = i;
        while (i < n) {
            const c = input[i];
            if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '"' || c === '(' || c === ')') break;
            i++;
        }
        const value = input.slice(start, i);
        if (value === 'AND') tokens.push({ type: 'AND' });
        else if (value === 'OR') tokens.push({ type: 'OR' });
        else if (value === 'NOT') tokens.push({ type: 'NOT' });
        else if (value !== '') tokens.push({ type: 'TERM', value });
    }

    return tokens;
}

type LeafNode = Extract<SearchNode, { type: 'term' | 'phrase' }>;

// Pre-computed lowercased leaf strings keyed by AST node identity so `SearchNode`
// keeps its plain `{ type, value }` shape while `matchTrace` avoids per-trace `.toLowerCase()`.
const lowerLeafCache = new WeakMap<LeafNode, string>();

// ─── Parser ───────────────────────────────────────────────────────────────────

const MAX_PAREN_DEPTH = 64;

class Parser {
    private tokens: Token[];
    private pos = 0;
    private parenDepth = 0;

    constructor(tokens: Token[]) { this.tokens = tokens; }

    private peek(): Token | undefined { return this.tokens[this.pos]; }
    private consume(): Token | undefined { return this.tokens[this.pos++]; }

    private skipStrayRParens(): void {
        while (this.parenDepth === 0 && this.peek()?.type === 'RPAREN') {
            this.consume();
        }
    }

    private canStartUnary(tok: Token | undefined): boolean {
        if (!tok) return false;
        return tok.type === 'TERM' || tok.type === 'PHRASE' || tok.type === 'LPAREN'
            || tok.type === 'NOT' || tok.type === 'NEG';
    }

    parseExpr(): SearchNode | null { return this.parseOr(); }

    private parseOr(): SearchNode | null {
        let left = this.parseAnd();
        while (this.peek()?.type === 'OR') {
            this.consume();
            const right = this.parseAnd();
            if (right === null) break;
            if (left === null) { left = right; continue; }
            left = { type: 'or', children: [left, right] };
        }
        return left;
    }

    private parseAnd(): SearchNode | null {
        let left = this.parseUnary();
        while (true) {
            this.skipStrayRParens();
            const next = this.peek();
            if (next?.type === 'AND') {
                this.consume();
                const right = this.parseUnary();
                if (right === null) break;
                if (left === null) { left = right; continue; }
                left = { type: 'and', children: [left, right] };
            } else if (this.canStartUnary(next)) {
                const right = this.parseUnary();
                if (right === null) break;
                if (left === null) { left = right; continue; }
                left = { type: 'and', children: [left, right] };
            } else {
                break;
            }
        }
        return left;
    }

    private parseUnary(): SearchNode | null {
        let negCount = 0;
        while (true) {
            if (this.parenDepth === 0 && this.peek()?.type === 'RPAREN') {
                this.consume();
                continue;
            }
            const tok = this.peek();
            if (tok?.type === 'NOT' || tok?.type === 'NEG') {
                this.consume();
                negCount++;
            } else if (this.parenDepth >= MAX_PAREN_DEPTH && tok?.type === 'LPAREN') {
                this.consume();
            } else {
                break;
            }
        }
        const child = this.parsePrimary();
        if (child === null) return null;
        const wraps = negCount === 0 ? 0 : negCount % 2 === 1 ? 1 : 2;
        let node: SearchNode = child;
        for (let i = 0; i < wraps; i++) {
            node = { type: 'not', child: node };
        }
        return node;
    }

    private parsePrimary(): SearchNode | null {
        this.skipStrayRParens();
        while (this.parenDepth >= MAX_PAREN_DEPTH && this.peek()?.type === 'LPAREN') {
            this.consume();
        }
        const tok = this.peek();
        if (!tok) return null;

        if (tok.type === 'NOT' || tok.type === 'NEG') {
            return this.parseUnary();
        }
        if (tok.type === 'TERM') {
            this.consume();
            const node: LeafNode = { type: 'term', value: tok.value };
            lowerLeafCache.set(node, tok.value.toLowerCase());
            return node;
        }
        if (tok.type === 'PHRASE') {
            this.consume();
            const node: LeafNode = { type: 'phrase', value: tok.value };
            lowerLeafCache.set(node, tok.value.toLowerCase());
            return node;
        }
        if (tok.type === 'LPAREN') {
            this.consume();
            this.parenDepth++;
            const inner = this.parseExpr();
            if (this.peek()?.type === 'RPAREN') this.consume();
            this.parenDepth--;
            return inner;
        }
        return null;
    }
}

function hasPositiveLeaf(root: SearchNode): boolean {
    const stack: SearchNode[] = [root];
    while (stack.length > 0) {
        const node = stack.pop()!;
        switch (node.type) {
            case 'term':
            case 'phrase':
                return true;
            case 'and':
            case 'or':
                for (let i = node.children.length - 1; i >= 0; i--) {
                    stack.push(node.children[i]);
                }
                break;
            case 'not':
                break;
        }
    }
    return false;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Parse a raw query string into an AST. Never throws. Returns null for empty/only-negative queries. */
export function parseQuery(raw: string): SearchNode | null {
    const tokens = tokenize(raw);
    if (tokens.length === 0) return null;
    const node = new Parser(tokens).parseExpr();
    if (node === null || !hasPositiveLeaf(node)) return null;
    return node;
}

/** Evaluate the AST against a trace's combined searchable text. */
export function matchTrace(root: SearchNode, searchText: string): boolean {
    const lower = searchText.toLowerCase();
    const frames: Array<{ node: SearchNode; nextIdx: number }> = [];
    let current: SearchNode | null = root;
    let result = false;

    while (true) {
        if (current !== null) {
            switch (current.type) {
                case 'term':
                case 'phrase':
                    result = lower.includes(lowerLeafCache.get(current) ?? current.value.toLowerCase());
                    current = null;
                    break;
                case 'not':
                    frames.push({ node: current, nextIdx: 0 });
                    current = current.child;
                    break;
                case 'and':
                    if (current.children.length === 0) {
                        result = true;
                        current = null;
                    } else {
                        frames.push({ node: current, nextIdx: 1 });
                        current = current.children[0];
                    }
                    break;
                case 'or':
                    if (current.children.length === 0) {
                        result = false;
                        current = null;
                    } else {
                        frames.push({ node: current, nextIdx: 1 });
                        current = current.children[0];
                    }
                    break;
            }
            continue;
        }

        if (frames.length === 0) return result;
        const top = frames[frames.length - 1];
        switch (top.node.type) {
            case 'not':
                result = !result;
                frames.pop();
                break;
            case 'and':
                if (!result || top.nextIdx >= top.node.children.length) {
                    frames.pop();
                } else {
                    current = top.node.children[top.nextIdx++];
                }
                break;
            case 'or':
                if (result || top.nextIdx >= top.node.children.length) {
                    frames.pop();
                } else {
                    current = top.node.children[top.nextIdx++];
                }
                break;
        }
    }
}

/** Flatten positive leaves (term + phrase values) for the highlighter, deduplicated case-insensitively. */
export function collectHighlightTargets(root: SearchNode): string[] {
    const seen = new Set<string>();
    const targets: string[] = [];
    const stack: SearchNode[] = [root];
    while (stack.length > 0) {
        const n = stack.pop()!;
        switch (n.type) {
            case 'term':
            case 'phrase': {
                const key = lowerLeafCache.get(n) ?? n.value.toLowerCase();
                if (!seen.has(key)) {
                    seen.add(key);
                    targets.push(n.value);
                }
                break;
            }
            case 'and':
            case 'or':
                for (let i = n.children.length - 1; i >= 0; i--) {
                    stack.push(n.children[i]);
                }
                break;
            case 'not':
                break;
        }
    }
    return targets;
}
