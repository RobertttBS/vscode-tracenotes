import { describe, it, expect } from 'vitest';
import { parseQuery, matchTrace, collectHighlightTargets, SearchNode } from './search';

// helpers
const term = (v: string): SearchNode => ({ type: 'term', value: v });
const phrase = (v: string): SearchNode => ({ type: 'phrase', value: v });
const and_ = (...c: SearchNode[]): SearchNode => ({ type: 'and', children: c });
const or_ = (...c: SearchNode[]): SearchNode => ({ type: 'or', children: c });
const not_ = (c: SearchNode): SearchNode => ({ type: 'not', child: c });

// ─── parseQuery ───────────────────────────────────────────────────────────────

describe('parseQuery – parsing', () => {
    it('single bare term', () => {
        expect(parseQuery('aaa')).toEqual(term('aaa'));
    });

    it('implicit AND between two terms', () => {
        expect(parseQuery('aaa bbb')).toEqual(and_(term('aaa'), term('bbb')));
    });

    it('explicit OR', () => {
        expect(parseQuery('aaa OR bbb')).toEqual(or_(term('aaa'), term('bbb')));
    });

    it('explicit AND', () => {
        expect(parseQuery('aaa AND bbb')).toEqual(and_(term('aaa'), term('bbb')));
    });

    it('AND then OR – left-associative precedence: (aaa AND bbb) OR ccc', () => {
        expect(parseQuery('aaa AND bbb OR ccc')).toEqual(or_(and_(term('aaa'), term('bbb')), term('ccc')));
    });

    it('OR then implicit AND – right: aaa OR (bbb AND ccc)', () => {
        expect(parseQuery('aaa OR bbb ccc')).toEqual(or_(term('aaa'), and_(term('bbb'), term('ccc'))));
    });

    it('grouped OR with explicit AND', () => {
        expect(parseQuery('(aaa OR bbb) AND ccc')).toEqual(and_(or_(term('aaa'), term('bbb')), term('ccc')));
    });

    it('quoted phrase', () => {
        expect(parseQuery('"aaa bbb"')).toEqual(phrase('aaa bbb'));
    });

    it('term, phrase, term with implicit AND', () => {
        expect(parseQuery('aaa "bbb ccc" ddd')).toEqual(
            and_(and_(term('aaa'), phrase('bbb ccc')), term('ddd'))
        );
    });

    it('- shorthand NOT', () => {
        expect(parseQuery('-aaa')).toEqual(null); // only-negative root → null
    });

    it('NOT keyword', () => {
        expect(parseQuery('NOT aaa')).toEqual(null); // only-negative root → null
    });

    it('term AND NOT term', () => {
        expect(parseQuery('aaa -bbb')).toEqual(and_(term('aaa'), not_(term('bbb'))));
    });

    it('- before quoted phrase', () => {
        expect(parseQuery('baz -"foo bar"')).toEqual(and_(term('baz'), not_(phrase('foo bar'))));
    });

    it('foo-bar is a single term', () => {
        expect(parseQuery('foo-bar')).toEqual(term('foo-bar'));
    });

    it('lowercase and/or/not are literal terms', () => {
        const result = parseQuery('salt and pepper');
        // and_ is nested binary: AND(AND(salt, and), pepper)
        expect(result).toEqual(and_(and_(term('salt'), term('and')), term('pepper')));
    });

    it('unclosed quote treated as phrase to end of input', () => {
        expect(parseQuery('"aaa')).toEqual(phrase('aaa'));
    });

    it('empty string → null', () => {
        expect(parseQuery('')).toBeNull();
    });

    it('whitespace-only → null', () => {
        expect(parseQuery('   ')).toBeNull();
    });

    it('standalone AND → null', () => {
        expect(parseQuery('AND')).toBeNull();
    });

    it('standalone OR → null', () => {
        expect(parseQuery('OR')).toBeNull();
    });

    it('only-negative NOT aaa → null', () => {
        expect(parseQuery('NOT aaa')).toBeNull();
    });

    it('trailing AND dropped', () => {
        expect(parseQuery('aaa AND')).toEqual(term('aaa'));
    });

    it('consecutive operators collapsed: aaa AND OR bbb → OR(aaa, bbb)', () => {
        expect(parseQuery('aaa AND OR bbb')).toEqual(or_(term('aaa'), term('bbb')));
    });

    it('unbalanced ( inferred closed at end of input', () => {
        expect(parseQuery('(aaa')).toEqual(term('aaa'));
    });

    it('unbalanced ) extra paren dropped', () => {
        expect(parseQuery('aaa)')).toEqual(term('aaa'));
    });

    it('NOT with phrase', () => {
        expect(parseQuery('xyz NOT "foo bar"')).toEqual(and_(term('xyz'), not_(phrase('foo bar'))));
    });
});

// ─── matchTrace ───────────────────────────────────────────────────────────────

describe('matchTrace – matching', () => {
    const noteOnly = 'hello world\n';
    const contentOnly = '\nfoo bar baz';
    const both = 'hello world\nfoo bar baz';

    it('term in note only → matches', () => {
        const ast = parseQuery('hello')!;
        expect(matchTrace(ast, noteOnly)).toBe(true);
    });

    it('term in content only → matches', () => {
        const ast = parseQuery('foo')!;
        expect(matchTrace(ast, contentOnly)).toBe(true);
    });

    it('term in neither → no match', () => {
        const ast = parseQuery('missing')!;
        expect(matchTrace(ast, both)).toBe(false);
    });

    it('AND with one side in note, other in content → matches', () => {
        const ast = parseQuery('hello AND foo')!;
        expect(matchTrace(ast, both)).toBe(true);
    });

    it('phrase spanning note↔content boundary → does NOT match', () => {
        // "world\nfoo" - the \n in the joined text breaks the phrase
        const ast = parseQuery('"world foo"')!;
        // joined text is "hello world\nfoo bar baz" — "world foo" has a newline in between
        expect(matchTrace(ast, both)).toBe(false);
    });

    it('NOT correctly excludes', () => {
        const ast = parseQuery('hello AND NOT foo')!;
        expect(matchTrace(ast, both)).toBe(false);         // has foo
        expect(matchTrace(ast, noteOnly)).toBe(true);      // no foo
    });

    it('case-insensitive content match', () => {
        const ast = parseQuery('HELLO')!;
        expect(matchTrace(ast, 'hello world\n')).toBe(true);
    });

    it('lowercase operator treated as literal term', () => {
        // "and" is a literal term search, not a boolean operator
        const ast = parseQuery('and')!;
        expect(matchTrace(ast, 'salt and pepper\n')).toBe(true);
        expect(matchTrace(ast, 'salt pepper\n')).toBe(false);
    });

    it('OR matches when either side present', () => {
        const ast = parseQuery('alpha OR beta')!;
        expect(matchTrace(ast, 'alpha\n')).toBe(true);
        expect(matchTrace(ast, 'beta\n')).toBe(true);
        expect(matchTrace(ast, 'gamma\n')).toBe(false);
    });
});

// ─── collectHighlightTargets ─────────────────────────────────────────────────

describe('collectHighlightTargets', () => {
    it('term', () => {
        expect(collectHighlightTargets(term('aaa'))).toEqual(['aaa']);
    });

    it('phrase', () => {
        expect(collectHighlightTargets(phrase('foo bar'))).toEqual(['foo bar']);
    });

    it('NOT leaf is excluded', () => {
        expect(collectHighlightTargets(not_(term('aaa')))).toEqual([]);
    });

    it('AND collects from all positive children', () => {
        const ast = parseQuery('aaa AND bbb')!;
        expect(collectHighlightTargets(ast).sort()).toEqual(['aaa', 'bbb']);
    });

    it('AND with NOT – excluded term not collected', () => {
        const ast = parseQuery('aaa AND NOT bbb')!;
        expect(collectHighlightTargets(ast)).toEqual(['aaa']);
    });

    it('OR collects from all children', () => {
        const ast = parseQuery('aaa OR bbb')!;
        expect(collectHighlightTargets(ast).sort()).toEqual(['aaa', 'bbb']);
    });

    it('mixed query with phrase', () => {
        const ast = parseQuery('aaa "bbb ccc" -ddd')!;
        expect(collectHighlightTargets(ast).sort()).toEqual(['aaa', 'bbb ccc']);
    });

    it('collects from deeply nested expression and excludes negated groups', () => {
        const ast = parseQuery('((aaa AND (bbb OR "ccc ddd")) AND NOT (eee OR fff))')!;
        expect(collectHighlightTargets(ast)).toEqual(['aaa', 'bbb', 'ccc ddd']);
    });

    it('excludes all leaves inside -(a OR b) and NOT (a AND b)', () => {
        expect(collectHighlightTargets(parseQuery('keep -(drop1 OR drop2)')!)).toEqual(['keep']);
        expect(collectHighlightTargets(parseQuery('keep NOT (drop1 AND drop2)')!)).toEqual(['keep']);
    });

    it('preserves original term and phrase casing', () => {
        const ast = parseQuery('CamelCase AND "Mixed Phrase"')!;
        expect(collectHighlightTargets(ast)).toEqual(['CamelCase', 'Mixed Phrase']);
    });
});

// ─── Safety-Net Edge Cases ────────────────────────────────────────────────────

describe('parseQuery – complex nesting, negations, and empty quotes', () => {
    it('deeply nested parentheses around a single term', () => {
        expect(parseQuery('((((aaa))))')).toEqual(term('aaa'));
    });

    it('deeply nested mixed boolean operators', () => {
        expect(parseQuery('((aaa OR bbb) AND (ccc OR (ddd -eee)))')).toEqual(
            and_(
                or_(term('aaa'), term('bbb')),
                or_(term('ccc'), and_(term('ddd'), not_(term('eee')))),
            ),
        );
    });

    it('negated OR group: -(a OR b) alone returns null, combined matches outside group', () => {
        expect(parseQuery('-(a OR b)')).toBeNull();

        const ast = parseQuery('x -(a OR b)')!;
        expect(ast).toEqual(and_(term('x'), not_(or_(term('a'), term('b')))));
        expect(matchTrace(ast, 'x\n')).toBe(true);
        expect(matchTrace(ast, 'x c\n')).toBe(true);
        expect(matchTrace(ast, 'x a\n')).toBe(false);
        expect(matchTrace(ast, 'x b\n')).toBe(false);
        expect(matchTrace(ast, 'a\n')).toBe(false);
    });

    it('negated AND group: NOT (a AND b) alone returns null, combined requires not both', () => {
        expect(parseQuery('NOT (a AND b)')).toBeNull();

        const ast = parseQuery('x NOT (a AND b)')!;
        expect(ast).toEqual(and_(term('x'), not_(and_(term('a'), term('b')))));
        expect(matchTrace(ast, 'x\n')).toBe(true);
        expect(matchTrace(ast, 'x a\n')).toBe(true);
        expect(matchTrace(ast, 'x b\n')).toBe(true);
        expect(matchTrace(ast, 'x a b\n')).toBe(false);
    });

    it('empty quotes "" and NOT "" return null, ignored alongside positive terms', () => {
        expect(parseQuery('""')).toBeNull();
        expect(parseQuery('NOT ""')).toBeNull();
        expect(parseQuery('-""')).toBeNull();
        expect(parseQuery('aaa "" bbb')).toEqual(and_(term('aaa'), term('bbb')));
        expect(parseQuery('aaa NOT ""')).toEqual(term('aaa'));
        expect(parseQuery('aaa AND ""')).toEqual(term('aaa'));
    });
});

describe('matchTrace – file-less cards and special characters', () => {
    /** Mirrors FloatCanvas/TreeList searchable text construction for a TracePoint. */
    const cardSearchText = (card: { filePath: string; note: string; content: string }) =>
        (card.note ?? '') + '\n' + (card.content ?? '');

    it('file-less card with empty note and content never matches positive queries', () => {
        const emptyCard = cardSearchText({ filePath: '', note: '', content: '' });
        expect(emptyCard).toBe('\n');
        expect(matchTrace(parseQuery('foo')!, emptyCard)).toBe(false);
        expect(matchTrace(parseQuery('foo OR bar')!, emptyCard)).toBe(false);
        expect(matchTrace(parseQuery('"foo bar"')!, emptyCard)).toBe(false);
    });

    it('file-less card with note only matches against note and respects NOT', () => {
        const noteCard = cardSearchText({ filePath: '', note: 'Auth flow check', content: '' });
        expect(matchTrace(parseQuery('auth AND flow')!, noteCard)).toBe(true);
        expect(matchTrace(parseQuery('auth AND NOT token')!, noteCard)).toBe(true);
        expect(matchTrace(parseQuery('auth AND NOT flow')!, noteCard)).toBe(false);
        expect(matchTrace(parseQuery('"flow check"')!, noteCard)).toBe(true);
    });

    it('treats regex metacharacters and Unicode text as literal substrings', () => {
        const text = cardSearchText({
            filePath: '',
            note: '筆記: arr[0]+b (ok)',
            content: 'err.code = $1',
        });
        expect(matchTrace(parseQuery('筆記')!, text)).toBe(true);
        expect(matchTrace(parseQuery('arr[0]+b')!, text)).toBe(true);
        expect(matchTrace(parseQuery('"(ok)"')!, text)).toBe(true);
        expect(matchTrace(parseQuery('$1')!, text)).toBe(true);
    });
});

describe('parseQuery – stray closing parentheses & highlight deduplication', () => {
    it('skips leading stray ) without truncating query', () => {
        expect(parseQuery(') aaa')).toEqual(term('aaa'));
        expect(parseQuery(')) aaa bbb')).toEqual(and_(term('aaa'), term('bbb')));
    });

    it('skips mid-query stray ) instead of aborting parseAnd/parseOr', () => {
        expect(parseQuery('aaa ) bbb')).toEqual(and_(term('aaa'), term('bbb')));
        expect(parseQuery('aaa ) AND bbb')).toEqual(and_(term('aaa'), term('bbb')));
        expect(parseQuery('aaa ) OR bbb')).toEqual(or_(term('aaa'), term('bbb')));
        expect(parseQuery('aaa OR ) bbb')).toEqual(or_(term('aaa'), term('bbb')));
    });

    it('closes balanced group and skips extra stray ) before trailing terms', () => {
        expect(parseQuery('(aaa )) bbb')).toEqual(and_(term('aaa'), term('bbb')));
        expect(parseQuery('(aaa OR bbb) ) ccc')).toEqual(and_(or_(term('aaa'), term('bbb')), term('ccc')));
    });

    it('returns null when query contains only stray parentheses', () => {
        expect(parseQuery(')')).toBeNull();
        expect(parseQuery('()')).toBeNull();
        expect(parseQuery(') )')).toBeNull();
    });

    it('deduplicates repeated highlight targets while preserving first-seen casing', () => {
        expect(collectHighlightTargets(parseQuery('foo OR foo')!)).toEqual(['foo']);
        expect(collectHighlightTargets(parseQuery('Foo AND foo OR "Bar Baz" AND "bar baz"')!)).toEqual([
            'Foo',
            'Bar Baz',
        ]);
    });
});

describe('parseQuery – parenthesis depth limit', () => {
    it('does not throw on 5000 balanced nested parentheses and still matches needle', () => {
        const query = '('.repeat(5000) + 'needle' + ')'.repeat(5000);
        const ast = parseQuery(query);
        expect(ast).toEqual(term('needle'));
        expect(matchTrace(ast!, 'haystack needle haystack\n')).toBe(true);
        expect(matchTrace(ast!, 'haystack only\n')).toBe(false);
    });

    it('does not throw on 5000 unclosed leading parentheses and still matches needle', () => {
        const query = '('.repeat(5000) + 'needle';
        const ast = parseQuery(query);
        expect(ast).toEqual(term('needle'));
        expect(matchTrace(ast!, 'needle\n')).toBe(true);
        expect(matchTrace(ast!, 'other\n')).toBe(false);
    });

    it('preserves grouping up to MAX_PAREN_DEPTH and handles trailing terms after deep parens', () => {
        const query = '('.repeat(5000) + 'needle' + ')'.repeat(5000) + ' AND tail';
        const ast = parseQuery(query);
        expect(ast).toEqual(and_(term('needle'), term('tail')));
        expect(matchTrace(ast!, 'needle tail\n')).toBe(true);
        expect(matchTrace(ast!, 'needle\n')).toBe(false);
    });

    it('returns null without throwing on 5000 empty parens and preserves boolean ops past depth cap', () => {
        expect(parseQuery('('.repeat(5000) + ')'.repeat(5000))).toBeNull();

        const ast = parseQuery('('.repeat(5000) + 'needle AND NOT excluded' + ')'.repeat(5000));
        expect(ast).toEqual(and_(term('needle'), not_(term('excluded'))));
        expect(matchTrace(ast!, 'needle\n')).toBe(true);
        expect(matchTrace(ast!, 'needle excluded\n')).toBe(false);
    });
});

describe('parseQuery – deep consecutive unary negations', () => {
    it('does not throw on 15000 consecutive NOT tokens and returns null for only-negative root', () => {
        const query = 'NOT '.repeat(15000) + 'needle';
        expect(parseQuery(query)).toBeNull();
    });

    it('does not throw on 10000 consecutive NOT tokens in AND clause and preserves even parity', () => {
        const query = 'alpha AND ' + 'NOT '.repeat(10000) + 'needle';
        const ast = parseQuery(query);
        expect(ast).toEqual(and_(term('alpha'), not_(not_(term('needle')))));
        expect(matchTrace(ast!, 'alpha needle\n')).toBe(true);
        expect(matchTrace(ast!, 'alpha\n')).toBe(false);
        expect(collectHighlightTargets(ast!)).toEqual(['alpha']);
    });

    it('does not throw on 15000 consecutive - negation tokens and returns null for only-negative root', () => {
        const query = '-'.repeat(15000) + 'needle';
        expect(parseQuery(query)).toBeNull();
    });

    it('handles odd consecutive NOT and - negation counts accurately', () => {
        const notOdd = parseQuery('alpha AND ' + 'NOT '.repeat(10001) + 'needle');
        expect(notOdd).toEqual(and_(term('alpha'), not_(term('needle'))));
        expect(matchTrace(notOdd!, 'alpha\n')).toBe(true);
        expect(matchTrace(notOdd!, 'alpha needle\n')).toBe(false);

        const dashOdd = parseQuery('alpha AND ' + '-'.repeat(10001) + 'needle');
        expect(dashOdd).toEqual(and_(term('alpha'), not_(term('needle'))));
        expect(matchTrace(dashOdd!, 'alpha\n')).toBe(true);
        expect(matchTrace(dashOdd!, 'alpha needle\n')).toBe(false);
    });

    it('preserves odd parity for 65 interleaved (NOT pairs past MAX_PAREN_DEPTH', () => {
        const query = 'alpha AND ' + '(NOT '.repeat(65) + 'needle' + ')'.repeat(65);
        const ast = parseQuery(query);
        expect(ast).not.toBeNull();
        expect(matchTrace(ast!, 'alpha\n')).toBe(true);
        expect(matchTrace(ast!, 'alpha needle\n')).toBe(false);
        expect(collectHighlightTargets(ast!)).toEqual(['alpha']);
    });

    it('preserves even parity and does not drop operand for 5000 interleaved (NOT pairs', () => {
        const query = 'alpha AND ' + '(NOT '.repeat(5000) + 'needle' + ')'.repeat(5000);
        const ast = parseQuery(query);
        expect(ast).not.toBeNull();
        expect(matchTrace(ast!, 'alpha needle\n')).toBe(true);
        expect(matchTrace(ast!, 'alpha\n')).toBe(false);
        expect(collectHighlightTargets(ast!)).toEqual(['alpha']);

        const withTail = parseQuery(query + ' AND tail')!;
        expect(matchTrace(withTail, 'alpha needle tail\n')).toBe(true);
        expect(matchTrace(withTail, 'alpha needle\n')).toBe(false);
        expect(collectHighlightTargets(withTail)).toEqual(['alpha', 'tail']);
    });
});

describe('parseQuery / matchTrace / collectHighlightTargets – large flat boolean queries', () => {
    it('evaluates 4500 implicit and explicit AND terms without stack overflow', () => {
        const implicitAst = parseQuery('w '.repeat(4500));
        expect(implicitAst).not.toBeNull();
        expect(matchTrace(implicitAst!, 'w\n')).toBe(true);
        expect(matchTrace(implicitAst!, 'xyz\n')).toBe(false);
        expect(collectHighlightTargets(implicitAst!)).toEqual(['w']);

        const explicitAst = parseQuery(Array(4500).fill('t').join(' AND '));
        expect(explicitAst).not.toBeNull();
        expect(matchTrace(explicitAst!, 't\n')).toBe(true);
        expect(matchTrace(explicitAst!, 'xyz\n')).toBe(false);
        expect(collectHighlightTargets(explicitAst!)).toEqual(['t']);
    });

    it('evaluates 4500 explicit OR terms without stack overflow and preserves highlight order', () => {
        const query = Array(4500).fill('t').join(' OR ');
        const ast = parseQuery(query);
        expect(ast).not.toBeNull();
        expect(matchTrace(ast!, 't\n')).toBe(true);
        expect(matchTrace(ast!, 'xyz\n')).toBe(false);
        expect(collectHighlightTargets(ast!)).toEqual(['t']);

        const distinctOr = Array.from({ length: 4500 }, (_, i) => `k${i}`).join(' OR ');
        const distinctAst = parseQuery(distinctOr)!;
        expect(matchTrace(distinctAst, 'k4499\n')).toBe(true);
        expect(matchTrace(distinctAst, 'none\n')).toBe(false);
        const targets = collectHighlightTargets(distinctAst);
        expect(targets).toHaveLength(4500);
        expect(targets[0]).toBe('k0');
        expect(targets[4499]).toBe('k4499');
    });
});
