import * as assert from 'assert';
import { it, vi } from 'vitest';
import * as path from 'path';

// --- MOCK VSCODE ---
// Hoisted so the vi.mock factory below can return it before TraceManager loads.
const mockVscode: any = vi.hoisted(() => ({
    Uri: {
        file: (pathStr: string) => ({ fsPath: pathStr, toString: () => pathStr }),
        joinPath: (base: any, ...segments: string[]) => ({ fsPath: path.join(base.fsPath, ...segments), toString: () => path.join(base.fsPath, ...segments) }),
        parse: (pathStr: string) => mockVscode.Uri.file(pathStr)
    },
    workspace: {
        workspaceFolders: [{ uri: { fsPath: '/workspace' } }],
        findFiles: async (pattern: string) => {
            if (pattern.includes('.c')) {
                return [
                    mockVscode.Uri.file('/workspace/src/short.c'),
                    mockVscode.Uri.file('/workspace/src/reset.c'),
                ];
            }
            if (pattern.includes('.ts')) {
                return [
                    mockVscode.Uri.file('/workspace/src/otherFile.ts'),
                    mockVscode.Uri.file('/workspace/src/wrong.ts'),
                    mockVscode.Uri.file('/workspace/src/right.ts'),
                    mockVscode.Uri.file('/workspace/src/file.ts'),
                ];
            }
            return [];
        },
        fs: {
            readFile: async (uri: any) => {
                if (uri.fsPath.endsWith('short.c')) {
                    return Buffer.from("void init() { return; }");
                }
                if (uri.fsPath.endsWith('reset.c')) {
                    return Buffer.from("void chkBgdClnBlkProc() { /* reset handler */ }");
                }
                if (uri.fsPath.endsWith('wrong.ts')) {
                    return Buffer.from("// Matches multiCandidate in a comment but not code\nvoid wrong() {}");
                }
                if (uri.fsPath.endsWith('right.ts')) {
                    return Buffer.from("void multiCandidate() { success(); }");
                }
                if (uri.fsPath.endsWith('otherFile.ts')) {
                    const content = `
// Some other file
function testFunc() {
    console.log("hello");
}
function calculatetotal() { return 0; }
`;
                    return Buffer.from(content);
                }
                if (uri.fsPath.endsWith('file.ts')) {
                    // This mock needs to be dynamic for some tests, but we'll provide a default
                    // that matches the "targetFunction" test case.
                    return Buffer.from(" ".repeat(20000) + "function targetFunction() { return 42; }");
                }
                return new Uint8Array();
            },
            createDirectory: async () => {},
            writeFile: async () => {}
        },
        getConfiguration: () => ({ get: () => 'utf8' }),
        textDocuments: [],
        onDidCloseTextDocument: () => ({ dispose: () => {} }),
        onDidChangeTextDocument: () => ({ dispose: () => {} })
    },
    Range: class Range { constructor(public start: any, public end: any) {} },
    Position: class Position { constructor(public line: number, public character: number) {} },
    EventEmitter: class EventEmitter { fire() {} event = () => {}; dispose() {} },
    window: {
        createOutputChannel: () => ({ 
            appendLine: () => {},
            warn: () => {},
            error: () => {},
            info: () => {},
            dispose: () => {},
        }),
        showErrorMessage: () => {}
    },
    CancellationTokenSource: class { token = { isCancellationRequested: false }; cancel() { this.token.isCancellationRequested = true; }; dispose() {} }
}));

vi.mock('vscode', () => mockVscode);

// --- IMPORT TRACEMANAGER ---
import { TraceManager, AMBIGUOUS_DUPLICATE } from './traceManager';

// Mock ITraceDocument
class MockDocument {
    constructor(private text: string) {}
    getText(range?: any) {
        if (!range) return this.text;
        const start = this.offsetAt(range.start);
        const end = this.offsetAt(range.end);
        return this.text.substring(start, end);
    }
    positionAt(offset: number) {
        let line = 0;
        let char = 0;
        for (let i = 0; i < offset; i++) {
            if (this.text[i] === '\n') {
                line++;
                char = 0;
            } else {
                char++;
            }
        }
        return new mockVscode.Position(line, char);
    }
    offsetAt(position: any) {
        const lines = this.text.split('\n');
        let offset = 0;
        for (let i = 0; i < position.line; i++) {
            offset += lines[i].length + 1; // +1 for \n
        }
        return offset + position.character;
    }
    get lineCount() {
        return this.text.split('\n').length;
    }
    lineAt(line: number) {
        const lines = this.text.split('\n');
        const text = lines[line] || '';
        return { 
            text, 
            range: { end: new mockVscode.Position(line, text.length) } 
        };
    }
}

function runTests() {

    const contextMock = {
        subscriptions: [],
        globalStorageUri: mockVscode.Uri.file('/tmp'),
        workspaceState: {
            get: () => ({}),
            update: async () => {}
        },
        globalState: {
            get: () => ({}),
            update: async () => {}
        }
    } as any;

    const manager = new TraceManager(contextMock);
    
    // We bind the private recoverTracePoints to the manager for testing
    const recoverTracePoints = (manager as any).recoverTracePoints.bind(manager);

    // Each case is its own vitest test; they run sequentially in registration order.
    const test = (name: string, fn: () => Promise<void>) => it(name, fn);

    test("Should recover cross file", async () => {
        const doc = new MockDocument(""); // File is empty
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');
        
        // Exact content match but formatted identical to otherFile.ts
        const storedContent = `function testFunc() {
    console.log("hello");
}`;
        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        assert.ok(res !== null, "Should return a result");
        assert.strictEqual(res.uri.fsPath, '/workspace/src/otherFile.ts', "Should recover in otherFile.ts");
    });

    // --- Whitespace and Formatting Merged ---
    test("Whitespace and Formatting Reorganization", async () => {
        const storedContent = "function foo() { return 2; }";
        const cases = [
            { name: "extra spaces/newlines", content: "function   foo(  )  \n\n\n  {\nreturn 2;\n}" },
            { name: "pure indentation (tabs)", content: "function foo() {\n\treturn 2;\n}" },
            { name: "radical formatting (compact)", content: "function foo(){return 2;}" }
        ];

        for (const c of cases) {
            const doc = new MockDocument(c.content);
            const uri = mockVscode.Uri.file('/workspace/src/file.ts');
            const res = await recoverTracePoints(doc, storedContent, 0, uri);
            assert.ok(res !== null, `Failed case: ${c.name}`);
            assert.strictEqual(res!.offset[0], 0, `Offset 0 expected for ${c.name}`);
        }
    });



    test("Should treat '()' and '{}' as significant", async () => {
        // Document is missing brackets entirely
        const doc = new MockDocument("function foo   return 2;");
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');
        
        const storedContent = "function foo() { return 2; }";
        
        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        assert.strictEqual(res, null, "Should NOT recover if brackets/braces are missing");
    });

    test("Should recover when function is pasted elsewhere in the same file (moved down)", async () => {
        const storedContent = `function calculate() {\n    let a = 1;\n    let b = 2;\n    return a + b;\n}`;
        const newDocContent = "\n".repeat(50) + storedContent;
        const doc = new MockDocument(newDocContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');
        
        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        assert.ok(res !== null, "Should return a result");
        assert.strictEqual(res!.uri.fsPath, uri.fsPath, "Should stay in the same file");
        assert.ok(res!.offset[0] > 0, "Start offset should be dynamically adjusted");
    });

    // --- Content Mutation Merged ---
    test("Adversarial Content Mutation", async () => {
        const storedContent = `function calculate() {\n    let a = 1;\n    let b = 2;\n    return a + b;\n}`;
        
        // This test applies multiple mutations at once:
        // 1. Line deleted (let b = 2)
        // 2. Extra line added (console.log)
        // 3. Comment inserted
        // 4. Fuzzy word change (a -> value)
        const mutatedDocContent = `function calculate() {\n    // Some comment\n    let value = 1;\n    console.log("log");\n    return value + b;\n}`;
        const doc = new MockDocument(mutatedDocContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');
        
        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        assert.ok(res !== null, "Should recover after heavy mutation");
        assert.strictEqual(res!.offset[0], 0, "Should still identify at offset 0");
    });



    test("Should recover completely identical code moved up", async () => {
        const storedContent = `function calculate() {\n    let a = 1;\n    let b = 2;\n    return a + b;\n}`;
        const newDocContent = storedContent + "\n".repeat(50) + "// original location";
        const doc = new MockDocument(newDocContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');
        
        // original start was at line 50.
        const res = await recoverTracePoints(doc, storedContent, 1000, uri);
        assert.ok(res !== null, "Should return a result");
        assert.strictEqual(res!.offset[0], 0, "Start offset should dynamically adjust to 0");
    });

    // --- Duplicate Resolution Merged ---
    test("Duplicate Resolution (Best Candidate Selection)", async () => {
        const content = `function duplicate() { return 1; }`;
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');
        
        // 1. Closest block match in same file
        const docContent1 = content + " ".repeat(1000) + content;
        const doc1 = new MockDocument(docContent1);
        const lastKnown1 = docContent1.lastIndexOf("function duplicate") + 5;
        const res1 = await recoverTracePoints(doc1, content, lastKnown1, uri);
        assert.strictEqual(res1!.offset[0], docContent1.lastIndexOf("function duplicate"), "Should pick the closest block");

        // 2. Two duplicates, lastKnown sitting on the first copy (offset 500, distance 0).
        // Within the proximity band, so the nearest copy is trusted — not orphaned.
        const docContent2 = " ".repeat(500) + content + " ".repeat(500) + content;
        const doc2 = new MockDocument(docContent2);
        const res2 = await recoverTracePoints(doc2, content, 500, uri);
        assert.ok(res2 !== null, "duplicate at the preferred offset should recover, not orphan");
    });





    test("Short content should NOT match wrong identifier (int foo vs int test)", async () => {
        const storedContent = `int foo(void) {`;
        const newDocContent = `int test(void) {\n    return 0;\n}`;
        const doc = new MockDocument(newDocContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.c');
        
        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        assert.strictEqual(res, null, "Should NOT recover when a key identifier differs in short content");
    });

    test("Short content SHOULD match when identical", async () => {
        const storedContent = `int foo(void) {`;
        const newDocContent = `// some header\nint foo(void) {\n    return 0;\n}\nint test(void)\n`;
        const doc = new MockDocument(newDocContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.c');
        
        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        assert.ok(res !== null, "Should recover short content when it matches exactly");

        const expectedStart = newDocContent.indexOf(storedContent);
        const expectedEnd = expectedStart + storedContent.length;
        assert.strictEqual(res!.offset[0], expectedStart, "Should match the correct start offset");
        assert.strictEqual(res!.offset[1], expectedEnd, "Should match the correct end offset");
    });

    test("Should not recover completely unrelated code", async () => {
        const storedContent = `function process() { let x = 1; let y = 2; return x + y; }`;
        const newDocContent = `function unrelated() { console.log('hello window'); return true; }`;
        const doc = new MockDocument(newDocContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');
        
        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        assert.strictEqual(res, null, "Should not recover completely unrelated code");
    });



    // --- MERGED TESTS FROM repro_failures.ts ---

    // --- Distance Boundaries Merged ---
    test("Distance Boundary Recovery (Tier 1, 2, 3)", async () => {
        const content = `function targetFunction() { return 42; }`;
        const longContent = `function elastic() {\n    let alpha = 1;\n    let beta = 2;\n    return alpha + beta;\n}`;
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');

        // 1. Tier 1 Boundary (4999 chars away)
        const doc1 = new MockDocument(" ".repeat(4999) + content);
        const res1 = await recoverTracePoints(doc1, content, 0, uri);
        assert.strictEqual(res1!.offset[0], 4999, "Tier 1 exact boundary failed");

        // 2. Tier 2 Elastic Radius (5500 chars away, fuzzy tokens)
        const doc2Content = " ".repeat(5500) + `function elasticFunc() {\n    let val = 1;\n    let beta = 2;\n    return val + beta;\n}`;
        const doc2 = new MockDocument(doc2Content);
        const res2 = await recoverTracePoints(doc2, longContent, 0, uri);
        assert.ok(res2 !== null, "Tier 2 elastic radius failed");
        assert.strictEqual(res2!.offset[0], 5500);

        // 3. Tier 3 Trans-radius (> 10000 chars away)
        const doc3 = new MockDocument(" ".repeat(20000) + content);
        const res3 = await recoverTracePoints(doc3, content, 0, uri);
        assert.strictEqual(res3!.offset[0], 20000, "Tier 3 trans-radius failed");
    });





    test("Should recover cross-file if casing changed (Case-insensitive Tier 3 fix)", async () => {
        const storedContent = `function calculateTotal() {`;
        // otherFile.ts has "function calculatetotal() { return 0; }"
        const doc = new MockDocument(""); // Empty doc to force Tier 3
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');
        
        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        assert.ok(res !== null, "Should recover even if casing changed in workspace search");
        assert.strictEqual(res.uri.fsPath, '/workspace/src/otherFile.ts');
    });



    // --- ADVERSARIAL / EDGE-CASE TESTS ---

    // --- Invalid Input Rejection Merged ---
    test("Invalid Input Rejection", async () => {
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');
        const doc = new MockDocument("function foo() { return 1; }");

        // 1. Empty content
        assert.strictEqual(await recoverTracePoints(doc, "", 0, uri), null);
        // 2. Whitespace only
        assert.strictEqual(await recoverTracePoints(doc, "   \n ", 0, uri), null);
        // 3. Comment only (should not match arbitrary code)
        const res3 = await recoverTracePoints(doc, "// comment", 0, uri);
        if (res3) assert.ok(res3.offset[0] >= 0); // No crash check
        // 4. Single token rejection (too ambiguous)
        const doc4 = new MockDocument("a b c x y z");
        const res4 = await recoverTracePoints(doc4, "x", 0, uri);
        if (res4) assert.ok(doc4.getText().substring(res4.offset[0], res4.offset[1]).includes("x"));
    });









    test("Content with special regex characters should not break Tier 3", async () => {
        // This uses characters that are special in regex: $ . * + ? ( ) [ ] { } | ^ \
        const storedContent = "let pattern = /^foo\\.(bar)+$/;\nlet price = $100.00;\nreturn (a + b) * [c];";
        const doc = new MockDocument(storedContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');
        
        // Tier 1 exact match should succeed since content is identical
        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        assert.ok(res !== null, "Special regex characters should not cause a crash");
        assert.strictEqual(res!.offset[0], 0, "Should find at offset 0");
    });



    test("Negative lastKnownStart should not crash", async () => {
        const storedContent = "function negativeTest() { return -1; }";
        const doc = new MockDocument(storedContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');
        
        // Pass a negative offset — Math.max(0, ...) should clamp it
        const res = await recoverTracePoints(doc, storedContent, -500, uri);
        assert.ok(res !== null, "Negative lastKnownStart should be handled gracefully");
        assert.strictEqual(res!.offset[0], 0, "Should find at offset 0");
    });

    test("Large document with target beyond elastic radius should go to Tier 3 or return null", async () => {
        // 100K chars of padding — well beyond both Tier 1 (5K) and Tier 2 (10K) radii
        const storedContent = "function farAway() {\n    let result = 42;\n    return result;\n}";
        const padding = "x".repeat(100000);
        const newDocContent = padding + storedContent;
        const doc = new MockDocument(newDocContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');
        
        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        // Tier 3 mock may or may not find it depending on findTextInFiles mock behavior
        // Key assertion: no crash
        if (res !== null) {
            assert.ok(res.offset[0] >= 0, "If found, offset must be valid");
            assert.ok(res.offset[1] > res.offset[0], "End must be after start");
        }
    });

    // --- NEW TESTS FOR TIER 3 FIXES ---

    test("Cross-workspace: should find content in a different file of the same extension", async () => {
        // void init() is in short.c; the trace was originally from file.c (now empty)
        const storedContent = "void init()";
        const doc = new MockDocument(""); // empty file — forces cross-workspace search
        const uri = mockVscode.Uri.file('/workspace/src/file.c');

        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        assert.ok(res !== null, "Should find void init() in short.c");
        assert.strictEqual(res!.uri.fsPath, '/workspace/src/short.c');
        assert.strictEqual(res!.offset[0], 0);
    });

    test("Cross-workspace: should skip files where content is only in a comment (multi-candidate)", async () => {
        // wrong.ts has "multiCandidate" inside a // comment only; right.ts has it as code
        const storedContent = "void multiCandidate()";
        const doc = new MockDocument("");
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');

        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        assert.ok(res !== null, "Should find via cross-workspace search");
        assert.strictEqual(res!.uri.fsPath, '/workspace/src/right.ts', "Should skip wrong.ts where match is only in a comment");
    });

    test("Cross-workspace: cross-file exact match for real-world C function (chkBgdClnBlkProc)", async () => {
        // Simulates: function defined in reset.c, trace was stored from rwcmd.c
        const storedContent = "void chkBgdClnBlkProc()";
        const doc = new MockDocument(""); // rwcmd.c no longer has this function
        const uri = mockVscode.Uri.file('/workspace/src/rwcmd.c');

        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        assert.ok(res !== null, "Should find chkBgdClnBlkProc in reset.c");
        assert.strictEqual(res!.uri.fsPath, '/workspace/src/reset.c');
    });

    test("Language Syntax Edge Cases (Python vs C)", async () => {
        const uriTs = mockVscode.Uri.file('/workspace/src/file.py');
        const uriC = mockVscode.Uri.file('/workspace/src/file.c');

        // Python style: significance of indentation (but our tokenizer ignores whitespace)
        const storedPython = "def hello():\n    print('hi')";
        const docPython = new MockDocument("def hello():\n\tprint('hi')"); // tabs instead of spaces
        const resPy = await recoverTracePoints(docPython, storedPython, 0, uriTs);
        assert.ok(resPy !== null, "Python indentation change failed");

        // C style: macro and complex brackets
        const storedC = "#define MAX(a,b) ((a)>(b)?(a):(b))";
        const docC = new MockDocument("#define MAX(x,y) ((x)>(y)?(x):(y))"); // Param rename
        const resC = await recoverTracePoints(docC, storedC, 0, uriC);
        assert.ok(resC !== null, "C macro fuzzy match failed");
    });

    test("Overlapping Matches (Ambiguity Resolution)", async () => {
        const content = "function overlap() { return true; }";
        // Two identical blocks: distance resolution should pick the closer one
        const docContent = "function overlap() { return true; } " + " ".repeat(100) + "function overlap() { return true; }";
        const doc = new MockDocument(docContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');

        // Target distance is closer to the second one (offset approx 35 + 100 = 135)
        const res = await recoverTracePoints(doc, content, 150, uri);
        assert.strictEqual(res!.offset[0], docContent.lastIndexOf("function overlap"), "Should resolve overlapping ambiguity by distance");
    });

    test("Large Content Limits (Stress Test)", async () => {
        // Use a block with many tokens but large overall size
        const largeStored = ("token" + "x".repeat(10) + " ").repeat(500); // 500 tokens, ~6000 chars
        const docContent = "a".repeat(10000) + largeStored + "b".repeat(10000);
        const doc = new MockDocument(docContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');

        const res = await recoverTracePoints(doc, largeStored, 0, uri);
        assert.ok(res !== null, "Large content stress test failed");
        assert.strictEqual(res!.offset[0], 10000);
    });

    test("Incomplete Fragments (Syntactic Resilience)", async () => {
        // Use 20+ tokens to bypass strict 18-token threshold
        const stored = "function resilient() {\n    let a = 1; let b = 2; let c = 3; let d = 4;\n    return a + b + c + d;\n}";
        // Dest file has it truncated or heavily modified
        const brokenDoc = new MockDocument("function resilient() {\n    let a = 1; let b = 2;\n    // Missing c, d and broken return\n    return a + b + 999;\n}");
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');

        const res = await recoverTracePoints(brokenDoc, stored, 0, uri);
        assert.ok(res !== null, "Should recover even when source is syntactically broken with enough tokens");
    });





    // --- REAL-WORLD REGRESSION TESTS (same-file large move beyond old radius) ---

    test("Same-file large move: exact content at 100K offset, lastKnownStart at 0", async () => {
        // Simulates: function moved from end of 3000-line file to near the top (line 133)
        const storedContent = "void bgdClnCacheblkProc() { /* impl */ }";
        const padding = "x".repeat(100000);
        const docContent = storedContent + padding; // content at offset 0, lastKnown was pointing elsewhere
        const doc = new MockDocument(docContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.c');

        const res = await recoverTracePoints(doc, storedContent, 100000, uri);
        assert.ok(res !== null, "Should recover content that moved 100K bytes from lastKnownStart");
        assert.strictEqual(res!.offset[0], 0, "Content is at offset 0");
        assert.strictEqual(res!.uri.fsPath, uri.fsPath, "Same file");
    });

    test("Same-file large move: exact content buried deep (lastKnownStart near start)", async () => {
        const storedContent = "if((mGetGcState==cGcBuildSrc)&&!mChkGcFlag(cBrkBgdGcF))";
        const padding = "/* padding */\n".repeat(5000); // ~70K chars
        const docContent = padding + storedContent;
        const doc = new MockDocument(docContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.c');

        // lastKnownStart points to end of file (stale from before content was moved up)
        const res = await recoverTracePoints(doc, storedContent, docContent.length, uri);
        assert.ok(res !== null, "Should recover C macro condition after large move");
        assert.strictEqual(res!.offset[0], padding.length, "Should find content at correct offset");
    });

    // --- DIGIT TOLERANCE TESTS ---

    test("Digit change same offset: contentMatches survives digit-only edit (1 → 0)", async () => {
        // Tracepoint on "#define _EN_EXAMPLE (1)", file updated to "(0)"
        // contentMatches must return true so no recovery is triggered and trace isn't orphaned.
        const storedContent = "#define _EN_EXAMPLE (1)";
        const fileContent = "#define _EN_EXAMPLE (0)";
        const doc = new MockDocument(fileContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.c');

        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        assert.ok(res !== null, "Trace should survive a digit-only change");
        assert.strictEqual(res!.offset[0], 0, "Should find at offset 0");
    });

    test("Digit change + offset shift: findNormalized recovers arr[123] → arr[1] at new position", async () => {
        // Stored content uses arr[123], file has arr[1] at a shifted offset
        const storedContent = "arr[123]";
        const padding = "// some preamble\n".repeat(5); // shifts offset
        const fileContent = padding + "arr[1]";
        const doc = new MockDocument(fileContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.c');

        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        assert.ok(res !== null, "Should recover arr[123] matched against arr[1] at a new offset");
        assert.strictEqual(res!.offset[0], padding.length, "Should find at the shifted offset");
        assert.strictEqual(res!.offset[1], padding.length + "arr[1]".length, "End offset should span arr[1]");
    });

    test("Regression: non-digit difference still fails (arr[1] vs foo[1])", async () => {
        // Digit normalization must not create false positives between structurally different lines
        const storedContent = "arr[1]";
        const fileContent = "foo[1]";
        const doc = new MockDocument(fileContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.c');

        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        assert.strictEqual(res, null, "Should NOT recover when a key identifier differs");
    });

    test("Same-file: whitespace-normalized match (stored with extra spaces, file has single spaces)", async () => {
        const storedContent = "void bgdClnCacheblkProc()    // BYTE uCaller)";
        const fileContent = "void bgdClnCacheblkProc() // BYTE uCaller)"; // fewer spaces before comment
        const doc = new MockDocument(fileContent);
        const uri = mockVscode.Uri.file('/workspace/src/file.c');

        const res = await recoverTracePoints(doc, storedContent, 0, uri);
        assert.ok(res !== null, "Should recover via whitespace-normalized match");
        assert.strictEqual(res!.offset[0], 0);
    });

    // ===== OPTIMIZATION VALIDATION TESTS =====

    // --- getAllTrees: structuredClone isolation ---

    test("getAllTrees: array-level mutation does not affect internal trees (structuredClone)", async () => {
        const saved = (manager as any).trees;
        (manager as any).trees = [
            { id: 'tree-1', name: 'TreeOne', createdAt: 0, updatedAt: 0, traces: [] },
        ];

        const result = manager.getAllTrees();
        assert.strictEqual(result.length, 1, "getAllTrees should return 1 tree");

        result.push({ id: 'injected', name: 'Injected', createdAt: 0, updatedAt: 0, traces: [] });
        assert.strictEqual((manager as any).trees.length, 1, "Push to returned array must not grow internal trees");

        (manager as any).trees = saved;
    });

    test("getAllTrees: deep property mutation does not affect internal state (structuredClone)", async () => {
        const saved = (manager as any).trees;
        (manager as any).trees = [
            {
                id: 'tree-2', name: 'DeepTree', createdAt: 0, updatedAt: 0,
                traces: [{ id: 't1', note: 'original', filePath: '', rangeOffset: [0, 1], content: '', lang: 'ts', timestamp: 0 }],
            },
        ];

        const result = manager.getAllTrees();
        result[0].name = 'Mutated';
        (result[0].traces as any)[0].note = 'changed';

        assert.strictEqual((manager as any).trees[0].name, 'DeepTree', "Mutating returned name must not affect internal name");
        assert.strictEqual((manager as any).trees[0].traces[0].note, 'original', "Mutating returned trace note must not affect internal note");

        (manager as any).trees = saved;
    });

    // --- Anchor-word pre-filter: cross-workspace Tier 3 ---

    test("Pre-filter: file without matching anchor words is excluded, returns null", async () => {
        // 5 non-forbidden identifiers → required = ceil(5 * 0.4) = 2
        // The only candidate file contains none of them → pre-filter must reject it
        const storedContent = "handleRequest(requestId, sessionToken, clientData, responseBuffer)";
        const origFindFiles = mockVscode.workspace.findFiles;
        const origReadFile = mockVscode.workspace.fs.readFile;

        mockVscode.workspace.findFiles = async () => [
            mockVscode.Uri.file('/workspace/src/unrelated.ts'),
        ];
        mockVscode.workspace.fs.readFile = async () =>
            Buffer.from("function hello() { console.log('world'); }");

        try {
            const doc = new MockDocument("");
            const uri = mockVscode.Uri.file('/workspace/src/file.ts');
            const res = await recoverTracePoints(doc, storedContent, 0, uri);
            assert.strictEqual(res, null, "Pre-filter must exclude file whose text contains none of the anchor words");
        } finally {
            mockVscode.workspace.findFiles = origFindFiles;
            mockVscode.workspace.fs.readFile = origReadFile;
        }
    });

    test("Pre-filter: file with exactly 'required' matching anchors passes the threshold", async () => {
        // 5 anchors → required = 2. File contains exactly 2 of the 5 → must pass filter and be found.
        const storedContent = "handleRequest(requestId, sessionToken, clientData, responseBuffer)";
        const origFindFiles = mockVscode.workspace.findFiles;
        const origReadFile = mockVscode.workspace.fs.readFile;

        mockVscode.workspace.findFiles = async () => [
            mockVscode.Uri.file('/workspace/src/boundary.ts'),
        ];
        // File contains exactly 2 anchor words (handleRequest + requestId) — at the 40% threshold
        mockVscode.workspace.fs.readFile = async () =>
            Buffer.from("handleRequest(requestId, sessionToken, clientData, responseBuffer)");

        try {
            const doc = new MockDocument("");
            const uri = mockVscode.Uri.file('/workspace/src/file.ts');
            const res = await recoverTracePoints(doc, storedContent, 0, uri);
            assert.ok(res !== null, "File with enough anchor matches must pass the pre-filter and be returned");
            assert.strictEqual(res!.uri.fsPath, '/workspace/src/boundary.ts');
        } finally {
            mockVscode.workspace.findFiles = origFindFiles;
            mockVscode.workspace.fs.readFile = origReadFile;
        }
    });

    test("Pre-filter: short-circuit skips excluded file and finds correct file", async () => {
        // File A comes first but lacks anchors → pre-filter rejects it
        // File B has the content → must still be found (short-circuit must not skip File B)
        const storedContent = "handleRequest(requestId, sessionToken, clientData, responseBuffer)";
        const origFindFiles = mockVscode.workspace.findFiles;
        const origReadFile = mockVscode.workspace.fs.readFile;

        mockVscode.workspace.findFiles = async () => [
            mockVscode.Uri.file('/workspace/src/rejected.ts'),
            mockVscode.Uri.file('/workspace/src/target.ts'),
        ];
        mockVscode.workspace.fs.readFile = async (uri: any) => {
            if (uri.fsPath.endsWith('rejected.ts')) {
                return Buffer.from("function hello() { return world; }"); // no anchor words
            }
            return Buffer.from("handleRequest(requestId, sessionToken, clientData, responseBuffer)");
        };

        try {
            const doc = new MockDocument("");
            const uri = mockVscode.Uri.file('/workspace/src/file.ts');
            const res = await recoverTracePoints(doc, storedContent, 0, uri);
            assert.ok(res !== null, "Should find target file after skipping rejected file");
            assert.strictEqual(res!.uri.fsPath, '/workspace/src/target.ts', "Must reach target.ts after pre-filter skips rejected.ts");
        } finally {
            mockVscode.workspace.findFiles = origFindFiles;
            mockVscode.workspace.fs.readFile = origReadFile;
        }
    });

    test("Pre-filter: case-insensitive matching — anchor words from mixed-case content match all-lowercase file", async () => {
        // Anchor extracted from stored: "calculateTotal" → lowercased → "calculatetotal"
        // File has: "calculatetotal" (all lowercase) — regex /calculatetotal/i must match it
        // (This validates the /i flag preserves the case-insensitive behaviour of the old text.toLowerCase() approach)
        const storedContent = "function calculateTotal() { return finalValue; }";
        const origFindFiles = mockVscode.workspace.findFiles;
        const origReadFile = mockVscode.workspace.fs.readFile;

        mockVscode.workspace.findFiles = async () => [
            mockVscode.Uri.file('/workspace/src/lower.ts'),
        ];
        mockVscode.workspace.fs.readFile = async () =>
            Buffer.from("function calculatetotal() { return finalvalue; }");

        try {
            const doc = new MockDocument("");
            const uri = mockVscode.Uri.file('/workspace/src/file.ts');
            const res = await recoverTracePoints(doc, storedContent, 0, uri);
            assert.ok(res !== null, "/i flag must allow lowercase-pattern to match mixed-case file content");
        } finally {
            mockVscode.workspace.findFiles = origFindFiles;
            mockVscode.workspace.fs.readFile = origReadFile;
        }
    });

    // ===== VALIDATION QUEUE / ON-DEMAND VALIDATION TESTS =====
    // These exercise the branch logic added for on-demand validation: the
    // budget-trip resume path, the livelock fix (must terminate), the
    // validateDocumentNow dedupe map, and orphan marking.

    // Stub persist so these tests don't arm the 2s debounce timer / hit disk.
    (manager as any).persist = () => {};

    // A 5-line doc: each "lineN" is 5 chars + '\n'.
    //   line0: 0..5   line1: 6..11   line2: 12..17   line3: 18..23   line4: 24..29
    const LINES_TEXT = "line0\nline1\nline2\nline3\nline4";

    function makeDoc(text: string, p: string): any {
        const doc: any = new MockDocument(text);
        doc.uri = mockVscode.Uri.file(p);
        doc.version = 1;
        return doc;
    }

    function makeTrace(over: any): any {
        return {
            id: 'id', filePath: '/workspace/src/lines.ts', rangeOffset: [0, 0],
            lineRange: [0, 0], content: '', note: '', lang: 'ts', timestamp: 0,
            ...over,
        };
    }

    test("validateDocumentNow: budget-trip resume visits every trace and terminates", async () => {
        const p = '/workspace/src/lines.ts';
        const doc = makeDoc(LINES_TEXT, p);
        const uriStr = doc.uri.toString();

        // Three traces whose content matches the doc but whose lineRange is stale.
        // A correct pass must rewrite all three lineRanges to their true lines.
        const traces = [
            makeTrace({ id: 't0', content: 'line0', rangeOffset: [0, 5], lineRange: [9, 9] }),
            makeTrace({ id: 't1', content: 'line2', rangeOffset: [12, 17], lineRange: [9, 9] }),
            makeTrace({ id: 't2', content: 'line4', rangeOffset: [24, 29], lineRange: [9, 9] }),
        ];
        (manager as any).traceIndex.set(uriStr, new Set(traces));

        // Force a budget trip after each single trace: step Date.now by 10ms per
        // call against a 15ms budget. Each slice gets a fresh startTime, so exactly
        // one trace is processed per slice → resume must advance across all three.
        const realNow = Date.now;
        let clock = 0;
        Date.now = () => (clock += 10);
        try {
            await manager.validateDocumentNow(doc);
        } finally {
            Date.now = realNow;
            (manager as any).traceIndex.delete(uriStr);
        }

        assert.deepStrictEqual(traces[0].lineRange, [0, 0], "t0 lineRange should be corrected");
        assert.deepStrictEqual(traces[1].lineRange, [2, 2], "t1 (resumed slice) lineRange should be corrected");
        assert.deepStrictEqual(traces[2].lineRange, [4, 4], "t2 (final slice) lineRange should be corrected");
    });

    test("validateDocumentNow: coalesces concurrent calls onto one in-flight pass", async () => {
        const p = '/workspace/src/dedupe.ts';
        const doc = makeDoc(LINES_TEXT, p);
        const uriStr = doc.uri.toString();
        const trace = makeTrace({ id: 'd0', content: 'line2', rangeOffset: [12, 17], lineRange: [9, 9] });
        (manager as any).traceIndex.set(uriStr, new Set([trace]));

        try {
            const p1 = manager.validateDocumentNow(doc);
            const p2 = manager.validateDocumentNow(doc);
            assert.strictEqual(p1, p2, "Overlapping calls must return the same in-flight promise");
            await Promise.all([p1, p2]);
            assert.deepStrictEqual(trace.lineRange, [2, 2], "lineRange should be corrected once");
            // Map must be drained after completion so a later call runs fresh.
            assert.strictEqual((manager as any).inFlightValidations.has(uriStr), false, "in-flight entry should be cleared");
        } finally {
            (manager as any).traceIndex.delete(uriStr);
        }
    });

    test("validateDocumentNow: no-op (resolves) when document has no indexed traces", async () => {
        const doc = makeDoc(LINES_TEXT, '/workspace/src/untracked.ts');
        await manager.validateDocumentNow(doc); // must not throw
    });

    test("validateDocumentNow: marks trace orphaned when offsets fall outside the document and its content is gone", async () => {
        const p = '/workspace/src/orphan.md'; // .md → cross-file search mock returns [] (no false recovery)
        const doc = makeDoc(LINES_TEXT, p);
        const uriStr = doc.uri.toString();
        // Content still in the file would be recovered (see traceManager.test.ts); this one is not.
        const trace = makeTrace({ id: 'o0', content: 'removedLine', rangeOffset: [0, 999999], orphaned: false });
        (manager as any).traceIndex.set(uriStr, new Set([trace]));

        try {
            await manager.validateDocumentNow(doc);
            assert.strictEqual(trace.orphaned, true, "Out-of-bounds offsets should mark the trace orphaned");
        } finally {
            (manager as any).traceIndex.delete(uriStr);
        }
    });

    test("validateDocumentNow: cross-file recovery re-buckets the trace into the new file's traceIndex", async () => {
        // file.ts is now empty, but its trace's content still lives verbatim in
        // otherFile.ts (cross-workspace mock). Recovery must relocate the trace AND
        // move it between traceIndex buckets — otherwise getTracesForFile / decorations
        // / future validation on the new file silently miss it (the moveTraceInFileIndex fix).
        const p = '/workspace/src/file.ts';
        const doc = makeDoc('', p); // empty → contentMatches fails → recovery fires
        const oldUriStr = doc.uri.toString();
        const otherPath = '/workspace/src/otherFile.ts';
        const otherUriStr = mockVscode.Uri.file(otherPath).toString();

        const trace = makeTrace({
            id: 'xfile',
            filePath: p,
            content: 'function testFunc() {\n    console.log("hello");\n}',
            rangeOffset: [0, 0],
        });
        (manager as any).traceIndex.set(oldUriStr, new Set([trace]));

        try {
            await manager.validateDocumentNow(doc);

            assert.strictEqual(trace.filePath, otherPath, "trace.filePath should point at the file it was recovered in");
            assert.ok(
                manager.getTracesForFile(otherPath).includes(trace),
                "relocated trace must be bucketed under the new file's URI",
            );
            assert.strictEqual(
                (manager as any).traceIndex.has(oldUriStr), false,
                "old (now empty) bucket should be dropped once its last trace moves out",
            );
        } finally {
            (manager as any).traceIndex.delete(oldUriStr);
            (manager as any).traceIndex.delete(otherUriStr);
        }
    });

    // ===== findNormalized OFFSET ROUND-TRIP (issue #6 guard) =====
    // findNormalized maps a position found in whitespace/digit/zero-width-
    // normalized space back to an offset in the ORIGINAL text via a hand-written
    // forward char scan (isWSCode / isZeroWidthCode / isDigitCode). That scan is
    // the inverse of the normalizeFullText() regex chain. If a future edit changes
    // one side (a new whitespace rule, a different digit fold, another zero-width
    // char) without keeping the other in sync, the recovered offset silently
    // slides and a highlight lands on the wrong span — no error, just wrong.
    // These tests pin the invariant so a desync fails loudly in CI:
    //   normalize( fullText.slice(start, end) ) === normalize( cleanContent )
    // and, for unique matches, [start, end] is exactly the original span.

    const findNormalized = (manager as any).findNormalized.bind(manager) as
        (fullText: string, cleanContent: string, preferredOffset: number) => [number, number] | null;
    const normalizeFullText = (manager as any).normalizeFullText.bind(manager) as
        (s: string) => string;

    test("findNormalized: exact span recovery across whitespace / digit / zero-width variation", async () => {
        // prefix + target + suffix, all boundary chars non-ws/digit/zero-width so
        // the target occurs once and maps to an unambiguous original span.
        const cases = [
            { prefix: "AAA ",  target: "foo   bar",        clean: "foo bar" },  // collapsed whitespace run
            { prefix: "xx ",   target: "arr[12345]",       clean: "arr[1]" },   // digit run → '#'
            { prefix: "pre ",  target: "foo​bar",     clean: "foobar" },   // stripped zero-width
            { prefix: "head ", target: "a\t b1234c ​z", clean: "a b9c z" },// tab+space+digit+zw combined
        ];
        for (const { prefix, target, clean } of cases) {
            const full = prefix + target + " tail";
            const start = prefix.length;
            const end = prefix.length + target.length;
            const res = findNormalized(full, clean, start);
            assert.ok(res !== null, `findNormalized returned null for clean="${clean}"`);
            assert.deepStrictEqual(
                res, [start, end],
                `span mismatch for clean="${clean}" (recovered "${full.slice(res![0], res![1])}")`,
            );
            // Belt-and-suspenders: the slice re-normalizes to the same thing the
            // search content does — the property that survives even ambiguous matches.
            assert.strictEqual(
                normalizeFullText(full.slice(res![0], res![1])),
                normalizeFullText(clean),
            );
        }
    });

    test("findNormalized + contentMatches: boundary zero-width chars don't desync or churn", async () => {
        const contentMatches = (manager as any).contentMatches.bind(manager) as
            (docContent: string, storedContent: string) => boolean;
        const ZWSP = String.fromCharCode(0x200B); // not matched by \s, survives .trim()

        // (a) A leading zero-width char on the SEARCH content still recovers, and the
        //     round-trip holds (the zero-width char normalizes away on both sides).
        {
            const full = "AAA foo bar tail";
            const clean = ZWSP + "foo bar";
            const res = findNormalized(full, clean, 4);
            assert.ok(res !== null, "leading-zero-width clean should still match");
            assert.strictEqual(
                normalizeFullText(full.slice(res![0], res![1])),
                normalizeFullText(clean),
            );
        }

        // (b) A leading zero-width char in the DOCUMENT, preceded by a non-run char so
        //     the skip path (not run absorption) handles it: origStart must land on the
        //     first retained char, not the zero-width char.
        {
            const full = "ab" + ZWSP + "(a b) tail";
            const clean = "(a b)";
            const res = findNormalized(full, clean, 0);
            assert.ok(res !== null);
            assert.strictEqual(full[res![0]], "(", "span must start on '(', not the leading zero-width char");
            assert.strictEqual(
                normalizeFullText(full.slice(res![0], res![1])),
                normalizeFullText(clean),
            );
        }

        // (c) contentMatches must be zero-width agnostic. Otherwise a non-\s boundary
        //     zero-width char present on only one side makes getText(rangeOffset)
        //     disagree with the stored content forever, re-triggering recovery each
        //     pass (the search/normalize path strips zero-width chars; this gate must too).
        assert.strictEqual(contentMatches("foo bar", ZWSP + "foo bar" + ZWSP), true, "boundary zero-width on one side must still match");
        assert.strictEqual(contentMatches("foo" + ZWSP + "bar", "foobar"), true, "internal zero-width must be ignored");
        assert.strictEqual(contentMatches("foo bar", "foo baz"), false, "genuinely different content must not match");
    });

    test("findNormalized: randomized round-trip invariant over generated strings", async () => {
        // Seeded LCG so any failure is reproducible, not flaky.
        let seed = 0x9e3779b1;
        const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };
        const rint = (n: number) => Math.floor(rnd() * n);

        const ZW = ['​', '‌', '‍', '⁠', '﻿'];
        const CLEAN = 'abcXYZ(){}[];_';
        const isClean = (ch: string) => {
            const c = ch.charCodeAt(0);
            return !(c === 32 || (c >= 9 && c <= 13)) && !(c >= 48 && c <= 57)
                && !(c === 0x200B || c === 0x200C || c === 0x200D || c === 0x2060 || c === 0xFEFF);
        };
        const randText = () => {
            let s = '';
            const atoms = rint(40) + 5;
            for (let i = 0; i < atoms; i++) {
                switch (rint(6)) {
                    case 0: case 1: s += CLEAN[rint(CLEAN.length)]; break;
                    case 2: s += ' '.repeat(rint(3) + 1); break;
                    case 3: s += '\t\n'[rint(2)]; break;
                    case 4: s += String(rint(100000)); break;   // digit run
                    default: s += ZW[rint(ZW.length)];          // zero-width
                }
            }
            return s;
        };

        let checked = 0;
        for (let iter = 0; iter < 2000; iter++) {
            const full = randText();
            // Pick a span bounded on both ends by clean chars, so normalize(clean)
            // is guaranteed to appear in normalize(full).
            const cleanIdx: number[] = [];
            for (let i = 0; i < full.length; i++) { if (isClean(full[i])) cleanIdx.push(i); }
            if (cleanIdx.length < 1) continue;
            const a = cleanIdx[rint(cleanIdx.length)];
            const b = cleanIdx[rint(cleanIdx.length)];
            const s = Math.min(a, b);
            const e = Math.max(a, b) + 1; // last char is clean → exclusive end
            const clean = full.slice(s, e);
            const res = findNormalized(full, clean, s);
            assert.ok(res !== null, `iter ${iter}: null for clean=${JSON.stringify(clean)} in ${JSON.stringify(full)}`);
            assert.strictEqual(
                normalizeFullText(full.slice(res![0], res![1])),
                normalizeFullText(clean),
                `iter ${iter}: round-trip mismatch; clean=${JSON.stringify(clean)} full=${JSON.stringify(full)} res=${JSON.stringify(res)}`,
            );
            checked++;
        }
        assert.ok(checked > 100, `expected many generated spans, only checked ${checked}`);
    });

    // --- Tier-A duplicate disambiguation (#3: fail safe, not fail wrong) ---
    // When recovery fires and the stored content still appears verbatim >1× with no
    // clear winner, Tier A must orphan rather than silently anchor to the wrong copy.
    // A single match, a copy ~where the trace was, or a clearly-nearest copy still
    // recovers — only genuine ties orphan.
    const findClosestExact = (manager as any).findClosestExact.bind(manager) as
        (fullText: string, cleanContent: string, preferredOffset: number, detectAmbiguity?: boolean) => any;
    const content = "function duplicate() { return 1; }"; // 34 chars, occurs verbatim

    test("findClosestExact: single match and clear winners recover; genuine ties orphan", async () => {
        // Single occurrence → always trusted, even with detection on.
        {
            const full = "xx " + content + " yy";
            assert.deepStrictEqual(
                findClosestExact(full, content, 0, true), [3, 3 + content.length],
                "single match must recover",
            );
        }
        // Nearest copy sits ~where the trace was (within EXACT_PROXIMITY_CHARS) → trust it.
        {
            const full = content + " ".repeat(1000) + content;
            const second = full.lastIndexOf(content);
            assert.deepStrictEqual(
                findClosestExact(full, content, second + 5, true), [second, second + content.length],
                "block-shifted-but-close copy must recover",
            );
        }
        // Nearest copy much closer than the runner-up (beyond the ratio) → trust it.
        {
            const full = " ".repeat(300) + content + " ".repeat(5000) + content;
            assert.deepStrictEqual(
                findClosestExact(full, content, 0, true), [300, 300 + content.length],
                "clearly-nearest copy must recover",
            );
        }
        // Two comparably-distant copies, preferred offset in the deleted middle → orphan.
        {
            const full = " ".repeat(1000) + content + " ".repeat(1000) + content;
            const preferred = 1000 + content.length + 500;
            assert.strictEqual(
                findClosestExact(full, content, preferred, true), AMBIGUOUS_DUPLICATE,
                "comparably-distant duplicates must be ambiguous",
            );
            // Detection off → preserves the legacy silent pick: the copy closest to
            // preferred (the second one, dist 500 vs the first's 534).
            const second = full.lastIndexOf(content);
            assert.deepStrictEqual(
                findClosestExact(full, content, preferred, false), [second, second + content.length],
                "with detection off, must return the offset-closest copy",
            );
        }
    });

    test("recoverTracePoints: ambiguous same-file duplicates orphan instead of mis-anchoring", async () => {
        const full = " ".repeat(1000) + content + " ".repeat(1000) + content;
        const doc = new MockDocument(full);
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');
        const preferred = 1000 + content.length + 500; // in the deleted gap, between the copies
        const res = await recoverTracePoints(doc, content, preferred, uri);
        assert.strictEqual(res, null, "ambiguous duplicates must orphan (null), not jump to a copy");
    });

    // --- Tier B/C ambiguity guard (extends the Tier A orphan-over-guess rule) ---
    // The AMBIGUOUS_DUPLICATE guard used to live ONLY in Tier A (exact match): the
    // moment recovery fell through to Tier B (normalized) or Tier C (anchor + Sellers
    // fuzzy), the same "two comparably-good candidates, no clear winner" situation was
    // resolved by silently picking the proximity-first one — a confident WRONG anchor
    // with no orphaned signal. The guard now spans all three tiers, so a fuzzy tie
    // orphans exactly like the exact tie. This test locks in that symmetry.
    test("Tier B orphans an ambiguous normalized-duplicate tie, matching the Tier A guard", async () => {
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');

        // Trace was stored on a line containing the literal id `12345`; the file now
        // holds TWO copies where that id reads `99999` / `67890`. Stored content
        // matches neither copy verbatim (Tier A misses), but digit runs normalize to
        // `#`, so both copies match the stored content identically under Tier B
        // normalization — the same "two comparably-good candidates" tie as Tier A.
        const stored = 'const handle = registerCallback(12345, onReady);';
        const copyA = 'const handle = registerCallback(99999, onReady);';
        const copyB = 'const handle = registerCallback(67890, onReady);';

        // 1000-char gaps, preferred offset in the deleted middle → both copies are
        // comparably distant, beyond EXACT_PROXIMITY_CHARS, within the ratio → no
        // proximity winner → orphan.
        const GAP = ' '.repeat(1000);
        const docContent = GAP + copyA + GAP + copyB + GAP;
        const doc = new MockDocument(docContent);
        const firstCopy = docContent.indexOf(copyA);
        const secondCopy = docContent.indexOf(copyB);
        const preferred = Math.floor((firstCopy + secondCopy) / 2);

        const res = await recoverTracePoints(doc, stored, preferred, uri);
        assert.strictEqual(res, null, "Tier B should orphan an ambiguous normalized-duplicate tie, not pick a copy");
    });

    test("Tier C orphans an ambiguous fuzzy-duplicate tie, matching the Tier A guard", async () => {
        const uri = mockVscode.Uri.file('/workspace/src/file.ts');

        // Trace was stored on `computeMetrics`; the user later renamed it to
        // `computeMetricsV2` in TWO copy-pasted places. Stored content now matches
        // neither copy exactly (Tier A misses) nor under whitespace/digit
        // normalization (Tier B misses), but is within fuzzy edit distance of BOTH
        // (one renamed token over ~26) — so Tier C matches each copy equally well.
        const stored = [
            'function computeMetrics() {',
            '    let accumulator = initialize();',
            '    accumulator = transform(accumulator);',
            '    return finalize(accumulator);',
            '}',
        ].join('\n');
        const drifted = stored.replace('computeMetrics', 'computeMetricsV2');

        const GAP = ' '.repeat(2000);
        const docContent = GAP + drifted + GAP + drifted + GAP;
        const doc = new MockDocument(docContent);

        const firstCopy = docContent.indexOf(drifted);
        const secondCopy = docContent.lastIndexOf(drifted);
        // Preferred offset exactly between the two copies → genuinely no winner.
        const preferred = Math.floor((firstCopy + secondCopy) / 2);

        const res = await recoverTracePoints(doc, stored, preferred, uri);

        // FIXED behavior: two equally-good fuzzy candidates with no proximity winner
        // now orphan (AMBIGUOUS_DUPLICATE → null) instead of silently anchoring onto a
        // copy. (firstCopy/secondCopy referenced here so the layout assumptions stay
        // documented even though we no longer inspect a recovered offset.)
        void firstCopy; void secondCopy;
        assert.strictEqual(res, null, "Tier C should orphan an ambiguous fuzzy-duplicate tie, not pick a copy");

        // The SAME ambiguous tie as an EXACT duplicate is orphaned by the Tier A guard.
        // Same risk, same outcome now: the asymmetry is gone.
        const exactContent = GAP + stored + GAP + stored + GAP;
        const exactDoc = new MockDocument(exactContent);
        const exactFirst = exactContent.indexOf(stored);
        const exactSecond = exactContent.lastIndexOf(stored);
        const exactPreferred = Math.floor((exactFirst + exactSecond) / 2);
        const exactRes = await recoverTracePoints(exactDoc, stored, exactPreferred, uri);
        assert.strictEqual(exactRes, null, "exact-duplicate tie should also orphan via Tier A");
    });

    // ===== R1 SAFETY-NET: END-TO-END 4-STAGE PIPELINE & EDIT TRACKING =====

    test("validateDocumentNow: Stage 0 in-place exact match updates stale lineRange without calling recoverTracePoints", async () => {
        const p = '/workspace/src/stage0.ts';
        const prefix = '// line 0\n// line 1\n';
        const snippet = 'function stageZero() { return 100; }';
        const doc = makeDoc(prefix + snippet + '\n// tail', p);
        const uriStr = doc.uri.toString();
        const start = prefix.length;
        const trace = makeTrace({
            id: 's0',
            filePath: p,
            content: snippet,
            rangeOffset: [start, start + snippet.length],
            lineRange: [99, 99],
            orphaned: true,
        });
        (manager as any).traceIndex.set(uriStr, new Set([trace]));

        const recoverSpy = vi.spyOn(manager as any, 'recoverTracePoints');
        try {
            await manager.validateDocumentNow(doc);
            assert.strictEqual(recoverSpy.mock.calls.length, 0, "Stage 0 in-place match must not invoke recoverTracePoints");
            assert.strictEqual(trace.orphaned, false, "Stage 0 match should clear orphaned flag");
            assert.deepStrictEqual(trace.rangeOffset, [start, start + snippet.length]);
            assert.deepStrictEqual(trace.lineRange, [2, 2]);
        } finally {
            recoverSpy.mockRestore();
            (manager as any).traceIndex.delete(uriStr);
        }
    });

    test("validateDocumentNow: Tier A proximity exact recovers shifted verbatim code without cross-file search", async () => {
        const p = '/workspace/src/tierA.ts';
        const snippet = 'function tierAExact() { return 200; }';
        const shifted = '// header\n'.repeat(30) + snippet + '\n// footer';
        const doc = makeDoc(shifted, p);
        const uriStr = doc.uri.toString();
        const expectedStart = shifted.indexOf(snippet);
        const trace = makeTrace({
            id: 'tA',
            filePath: p,
            content: snippet,
            rangeOffset: [0, snippet.length],
            lineRange: [0, 0],
        });
        (manager as any).traceIndex.set(uriStr, new Set([trace]));

        const crossFileSpy = vi.spyOn(manager as any, 'searchAcrossWorkspace');
        try {
            await manager.validateDocumentNow(doc);
            assert.strictEqual(crossFileSpy.mock.calls.length, 0, "Tier A same-file hit must not trigger Level 2 cross-file search");
            assert.ok(!trace.orphaned);
            assert.deepStrictEqual(trace.rangeOffset, [expectedStart, expectedStart + snippet.length]);
            assert.deepStrictEqual(trace.lineRange, [30, 30]);
        } finally {
            crossFileSpy.mockRestore();
            (manager as any).traceIndex.delete(uriStr);
        }
    });

    test("validateDocumentNow: Tier B normalized match recovers across whitespace, digit, and zero-width edits", async () => {
        const p = '/workspace/src/tierB.ts';
        const stored = 'const   item = table[12345];';
        const actual = 'const item = table[9\u200B];';
        const shifted = '// pad line\n'.repeat(15) + actual + '\n// end';
        const doc = makeDoc(shifted, p);
        const uriStr = doc.uri.toString();
        const expectedStart = shifted.indexOf(actual);
        const trace = makeTrace({
            id: 'tB',
            filePath: p,
            content: stored,
            rangeOffset: [0, stored.length],
            lineRange: [0, 0],
        });
        (manager as any).traceIndex.set(uriStr, new Set([trace]));

        const crossFileSpy = vi.spyOn(manager as any, 'searchAcrossWorkspace');
        try {
            await manager.validateDocumentNow(doc);
            assert.strictEqual(crossFileSpy.mock.calls.length, 0, "Tier B same-file hit must not trigger Level 2 cross-file search");
            assert.ok(!trace.orphaned);
            assert.deepStrictEqual(trace.rangeOffset, [expectedStart, expectedStart + actual.length]);
            assert.deepStrictEqual(trace.lineRange, [15, 15]);
        } finally {
            crossFileSpy.mockRestore();
            (manager as any).traceIndex.delete(uriStr);
        }
    });

    test("validateDocumentNow: Tier C fuzzy anchor-then-Sellers recovers heavily mutated block in same file", async () => {
        const p = '/workspace/src/tierC.ts';
        const stored = [
            'function computePipelineScore(records) {',
            '    let totalScore = 0;',
            '    for (const entry of records) {',
            '        totalScore += entry.weight * entry.factor;',
            '    }',
            '    return totalScore;',
            '}',
        ].join('\n');
        const mutated = [
            'function computePipelineScore(records) {',
            '    // adjusted calculation',
            '    let sumScore = 0;',
            '    for (const entry of records) {',
            '        sumScore += entry.weight * entry.factor;',
            '    }',
            '    return sumScore;',
            '}',
        ].join('\n');
        const shifted = '// filler\n'.repeat(25) + mutated + '\n// tail';
        const doc = makeDoc(shifted, p);
        const uriStr = doc.uri.toString();
        const expectedStart = shifted.indexOf('function computePipelineScore');
        const trace = makeTrace({
            id: 'tC',
            filePath: p,
            content: stored,
            rangeOffset: [0, stored.length],
            lineRange: [0, 6],
        });
        (manager as any).traceIndex.set(uriStr, new Set([trace]));

        const crossFileSpy = vi.spyOn(manager as any, 'searchAcrossWorkspace');
        try {
            await manager.validateDocumentNow(doc);
            assert.strictEqual(crossFileSpy.mock.calls.length, 0, "Tier C same-file hit must not trigger Level 2 cross-file search");
            assert.ok(!trace.orphaned);
            assert.strictEqual(trace.rangeOffset[0], expectedStart);
            assert.ok(trace.rangeOffset[1] > expectedStart);
            assert.deepStrictEqual(trace.lineRange, [25, 32]);
        } finally {
            crossFileSpy.mockRestore();
            (manager as any).traceIndex.delete(uriStr);
        }
    });

    test("validateDocumentNow: Level 2 cross-file search relocates trace when same-file tiers miss", async () => {
        const oldPath = '/workspace/src/file.ts';
        const otherPath = '/workspace/src/otherFile.ts';
        const otherContent = `\n// Some other file\nfunction testFunc() {\n    console.log("hello");\n}\nfunction calculatetotal() { return 0; }\n`;
        const doc = makeDoc('// original function removed\nconst unrelated = 1;\n', oldPath);
        const oldUriStr = doc.uri.toString();
        const otherUriStr = mockVscode.Uri.file(otherPath).toString();
        const stored = 'function testFunc() {\n    console.log("hello");\n}';
        const expectedStart = otherContent.indexOf(stored);
        const trace = makeTrace({
            id: 'lvl2',
            filePath: oldPath,
            content: stored,
            rangeOffset: [0, stored.length],
            lineRange: [0, 2],
        });
        (manager as any).traceIndex.set(oldUriStr, new Set([trace]));
        const origOpen = mockVscode.workspace.openTextDocument;
        mockVscode.workspace.openTextDocument = async (uri: any) => {
            if (uri.fsPath === otherPath) { return makeDoc(otherContent, otherPath); }
            throw new Error('not found');
        };

        try {
            await manager.validateDocumentNow(doc);
            assert.ok(!trace.orphaned);
            assert.strictEqual(trace.filePath, otherPath);
            assert.deepStrictEqual(trace.rangeOffset, [expectedStart, expectedStart + stored.length]);
            assert.strictEqual((manager as any).traceIndex.has(oldUriStr), false);
            assert.ok(manager.getTracesForFile(otherPath).includes(trace));
            assert.deepStrictEqual(trace.lineRange, [2, 4]);
        } finally {
            mockVscode.workspace.openTextDocument = origOpen;
            (manager as any).traceIndex.delete(oldUriStr);
            (manager as any).traceIndex.delete(otherUriStr);
        }
    });

    test("handleTextDocumentChange: edits strictly below all traces do not invalidate or shift trace offsets", async () => {
        const p = '/workspace/src/editBelow.ts';
        const initial = 'const first = 1;\nconst second = 2;\n// tail\n';
        const after = initial + 'const addedBelow = 3;\nconst moreBelow = 4;\n';
        const docAfter = makeDoc(after, p);
        docAfter.version = 2;
        const uriStr = docAfter.uri.toString();

        const t1 = makeTrace({
            id: 'eb1',
            filePath: p,
            content: 'const first = 1;',
            rangeOffset: [0, 16],
            lineRange: [0, 0],
            orphaned: false,
        });
        const t2 = makeTrace({
            id: 'eb2',
            filePath: p,
            content: 'const second = 2;',
            rangeOffset: [17, 34],
            lineRange: [1, 1],
            orphaned: false,
        });
        (manager as any).traceIndex.set(uriStr, new Set([t1, t2]));

        try {
            manager.handleTextDocumentChange({
                document: docAfter,
                contentChanges: [
                    { rangeOffset: initial.length, rangeLength: 0, text: 'const addedBelow = 3;\nconst moreBelow = 4;\n' },
                ],
            } as any);

            assert.deepStrictEqual(t1.rangeOffset, [0, 16]);
            assert.deepStrictEqual(t1.lineRange, [0, 0]);
            assert.strictEqual(t1.orphaned, false);
            assert.deepStrictEqual(t2.rangeOffset, [17, 34]);
            assert.deepStrictEqual(t2.lineRange, [1, 1]);
            assert.strictEqual(t2.orphaned, false);
            assert.strictEqual((manager as any).pendingValidationDocs.has(uriStr), false, "Edit strictly below all traces should not queue validation");
        } finally {
            (manager as any).traceIndex.delete(uriStr);
            (manager as any).pendingValidationDocs.delete(uriStr);
        }
    });

    // ===== R2 BUG-EXPOSING TESTS =====

    test("R2: validateDocumentNow budget-trip resume does not skip trace after cross-file relocation", async () => {
        const p = '/workspace/src/file.ts';
        const otherPath = '/workspace/src/otherFile.ts';
        const otherUriStr = mockVscode.Uri.file(otherPath).toString();
        const doc = makeDoc('const keep1 = 1;\nconst keep2 = 2;\n', p);
        const uriStr = doc.uri.toString();

        const movedContent = 'function testFunc() {\n    console.log("hello");\n}';
        const t0 = makeTrace({ id: 'reloc', filePath: p, content: movedContent, rangeOffset: [0, 5], lineRange: [9, 9] });
        const t1 = makeTrace({ id: 'keep1', filePath: p, content: 'const keep1 = 1;', rangeOffset: [0, 16], lineRange: [9, 9] });
        const t2 = makeTrace({ id: 'keep2', filePath: p, content: 'const keep2 = 2;', rangeOffset: [17, 33], lineRange: [9, 9] });
        (manager as any).traceIndex.set(uriStr, new Set([t0, t1, t2]));

        const origOpen = mockVscode.workspace.openTextDocument;
        mockVscode.workspace.openTextDocument = async (uri: any) => {
            if (uri.fsPath === otherPath) {
                return makeDoc('\n// Some other file\nfunction testFunc() {\n    console.log("hello");\n}\nfunction calculatetotal() { return 0; }\n', otherPath);
            }
            throw new Error('not found');
        };

        const realNow = Date.now;
        let clock = 0;
        Date.now = () => (clock += 10);
        try {
            await manager.validateDocumentNow(doc);
        } finally {
            Date.now = realNow;
            mockVscode.workspace.openTextDocument = origOpen;
            (manager as any).traceIndex.delete(uriStr);
            (manager as any).traceIndex.delete(otherUriStr);
        }

        assert.strictEqual(t0.filePath, otherPath, "t0 should relocate cross-file");
        assert.deepStrictEqual(t1.lineRange, [0, 0], "t1 must NOT be skipped when t0 leaves traceIndex before budget trip");
        assert.deepStrictEqual(t2.lineRange, [1, 1], "t2 must also be validated");
    });

    test("R2: handleTextDocumentChange pure right-shift above trace does not queue validation", async () => {
        const p = '/workspace/src/pureShift.ts';
        const snippet = 'function pureShiftTarget() { return 7; }';
        const before = '// top\n' + snippet + '\n';
        const inserted = '// added above\n';
        const after = inserted + before;
        const docAfter = makeDoc(after, p);
        docAfter.version = 2;
        const uriStr = docAfter.uri.toString();
        const start = before.indexOf(snippet);
        const trace = makeTrace({
            id: 'ps1',
            filePath: p,
            content: snippet,
            rangeOffset: [start, start + snippet.length],
            lineRange: [1, 1],
            orphaned: false,
        });
        (manager as any).traceIndex.set(uriStr, new Set([trace]));

        try {
            manager.handleTextDocumentChange({
                document: docAfter,
                contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: inserted }],
            } as any);

            assert.deepStrictEqual(trace.rangeOffset, [start + inserted.length, start + inserted.length + snippet.length]);
            assert.deepStrictEqual(trace.lineRange, [2, 2]);
            assert.strictEqual((manager as any).pendingValidationDocs.has(uriStr), false, "Pure right-shift should not schedule re-anchoring validation");
        } finally {
            (manager as any).traceIndex.delete(uriStr);
            (manager as any).pendingValidationDocs.delete(uriStr);
        }
    });

    test("R2: fuzzy-verified WeakMap cache skips repeated Tier C recovery without mutating trace.content", async () => {
        const p = '/workspace/src/fuzzyCache.ts';
        const stored = [
            'function cacheTargetFlow(items) {',
            '    let accumulator = 0;',
            '    for (const item of items) {',
            '        accumulator += item.amount * item.rate;',
            '    }',
            '    return accumulator;',
            '}',
        ].join('\n');
        const drifted = stored.replace(/accumulator/g, 'totalSum').replace('let totalSum = 0;', '// note\n    let totalSum = 0;');
        const text = '// header\n' + drifted + '\n// footer\n';
        const doc = makeDoc(text, p);
        const uriStr = doc.uri.toString();
        const trace = makeTrace({
            id: 'fc1',
            filePath: p,
            content: stored,
            rangeOffset: [0, stored.length],
            lineRange: [0, 6],
        });
        (manager as any).traceIndex.set(uriStr, new Set([trace]));

        const recoverSpy = vi.spyOn(manager as any, 'recoverTracePoints');
        try {
            await manager.validateDocumentNow(doc);
            assert.strictEqual(recoverSpy.mock.calls.length, 1, "First pass should run Tier C recovery");
            assert.strictEqual(trace.content, stored, "trace.content must never be mutated");
            assert.ok(!trace.orphaned);

            // Second validation pass on new doc version where the live slice at rangeOffset is unchanged
            const doc2 = makeDoc('// extra line above\n' + text, p);
            doc2.version = 2;
            const shift = '// extra line above\n'.length;
            trace.rangeOffset = [trace.rangeOffset[0] + shift, trace.rangeOffset[1] + shift];
            await manager.validateDocumentNow(doc2);
            assert.strictEqual(recoverSpy.mock.calls.length, 1, "Second pass must hit fuzzyVerifiedCache and skip Tier C DP");
        } finally {
            recoverSpy.mockRestore();
            (manager as any).traceIndex.delete(uriStr);
        }
    });

    test("R2: validateDocumentNow discards stale recovery if document.version changed mid-await", async () => {
        const p = '/workspace/src/versionGuard.ts';
        const doc = makeDoc('// empty\n', p);
        doc.version = 1;
        const uriStr = doc.uri.toString();
        const trace = makeTrace({
            id: 'vg1',
            filePath: p,
            content: 'function willDrift() { return 1; }',
            rangeOffset: [0, 9],
            lineRange: [0, 0],
            orphaned: false,
        });
        (manager as any).traceIndex.set(uriStr, new Set([trace]));

        const origRecover = (manager as any).recoverTracePoints;
        (manager as any).recoverTracePoints = async () => {
            // Simulate document edited mid-await
            doc.version = 2;
            return { offset: [50, 80], uri: mockVscode.Uri.file(p) };
        };
        try {
            await manager.validateDocumentNow(doc);
            assert.deepStrictEqual(trace.rangeOffset, [0, 9], "Stale recovery offsets must be discarded when document.version changed mid-await");
            assert.strictEqual(trace.orphaned, false, "Stale pass must not mark trace orphaned");
        } finally {
            (manager as any).recoverTracePoints = origRecover;
            (manager as any).traceIndex.delete(uriStr);
            (manager as any).pendingValidationDocs.delete(uriStr);
        }
    });

    test("R2: searchAcrossWorkspace passes exclude glob to findFiles and shares per-pass file cache", async () => {
        const p = '/workspace/src/multiOrphan.ts';
        const doc = makeDoc('// blank\n', p);
        const uriStr = doc.uri.toString();
        const t1 = makeTrace({ id: 'mo1', filePath: p, content: 'alphaUniqueHelper(argOne, argTwo)', rangeOffset: [0, 5] });
        const t2 = makeTrace({ id: 'mo2', filePath: p, content: 'betaUniqueHelper(argThree, argFour)', rangeOffset: [6, 10] });
        (manager as any).traceIndex.set(uriStr, new Set([t1, t2]));

        const origFindFiles = mockVscode.workspace.findFiles;
        const origReadFile = mockVscode.workspace.fs.readFile;
        const excludeArgs: unknown[] = [];
        let candidateReads = 0;

        mockVscode.workspace.findFiles = async (_pattern: string, exclude?: unknown) => {
            excludeArgs.push(exclude);
            return [mockVscode.Uri.file('/workspace/src/candidate.ts')];
        };
        mockVscode.workspace.fs.readFile = async () => {
            candidateReads++;
            return Buffer.from('function unrelated() { return 0; }');
        };

        try {
            await manager.validateDocumentNow(doc);
            assert.ok(excludeArgs.length >= 1);
            assert.strictEqual(excludeArgs[0], '**/{node_modules,.git,dist,build,out}/**');
            assert.strictEqual(candidateReads, 1, "Candidate workspace file should be read once across multiple orphaned traces in one pass");
        } finally {
            mockVscode.workspace.findFiles = origFindFiles;
            mockVscode.workspace.fs.readFile = origReadFile;
            (manager as any).traceIndex.delete(uriStr);
        }
    });

    test("R2: validateActiveTreeBackground respects crossFileMisses cache and cancels on clear()", async () => {
        const p = '/workspace/src/bgCache.ts';
        const origFindFiles = mockVscode.workspace.findFiles;
        const origReadFile = mockVscode.workspace.fs.readFile;
        const origStat = mockVscode.workspace.fs.stat;
        let findCalls = 0;
        mockVscode.workspace.findFiles = async () => {
            findCalls++;
            return [];
        };
        mockVscode.workspace.fs.readFile = async () => Buffer.from('// no match');
        mockVscode.workspace.fs.stat = async () => ({ type: 1 });

        // Seed active tree directly via add()
        const trace = makeTrace({
            id: 'bg-orphan',
            filePath: p,
            content: 'uniqueMissingBackgroundFn(alpha, beta)',
            rangeOffset: [0, 5],
            orphaned: true,
        });
        (manager as any).trees = [{ id: 'default', name: 'Default', createdAt: 0, updatedAt: 0, traces: [trace] }];
        (manager as any).activeTreeId = 'default';
        (manager as any).rebuildTraceIndex();

        try {
            await manager.validateActiveTreeBackground();
            const firstCalls = findCalls;
            assert.strictEqual(firstCalls, 1);
            await manager.validateActiveTreeBackground();
            assert.strictEqual(findCalls, firstCalls, "Second validateActiveTreeBackground must respect crossFileMisses negative cache");

            // Now test cancellation when clear() replaces active tree mid-background pass
            const tClear = makeTrace({
                id: 'bg-cancel',
                filePath: p,
                content: 'anotherMissingFn(gamma, delta)',
                rangeOffset: [0, 5],
                orphaned: false,
            });
            (manager as any).trees = [{ id: 'default', name: 'Default', createdAt: 0, updatedAt: 0, traces: [tClear] }];
            (manager as any).rebuildTraceIndex();
            mockVscode.workspace.findFiles = async (_p: string, _e: unknown, _m: unknown, token: any) => {
                manager.clear();
                assert.strictEqual(token?.isCancellationRequested, true, "clear() must cancel active treeValidationCts");
                return [];
            };
            await manager.validateActiveTreeBackground();
            assert.strictEqual(tClear.orphaned, false, "Cancelled background pass must not mutate stale trace");
        } finally {
            mockVscode.workspace.findFiles = origFindFiles;
            mockVscode.workspace.fs.readFile = origReadFile;
            mockVscode.workspace.fs.stat = origStat;
            (manager as any).trees = [{ id: 'default', name: 'Default', createdAt: 0, updatedAt: 0, traces: [] }];
            (manager as any).rebuildTraceIndex();
        }
    });

    test("R2: handleTextDocumentChange and onDidCloseTextDocument cancel active validateDocumentNow CTS", async () => {
        let closeCb: ((doc: any) => void) | undefined;
        const origOnClose = mockVscode.workspace.onDidCloseTextDocument;
        mockVscode.workspace.onDidCloseTextDocument = (cb: (doc: any) => void) => {
            closeCb = cb;
            return { dispose() {} };
        };
        const localMgr = new TraceManager(contextMock);
        (localMgr as any).persist = () => {};
        (localMgr as any).persistPositions = () => {};
        mockVscode.workspace.onDidCloseTextDocument = origOnClose;

        const p = '/workspace/src/cancelNow.ts';
        const doc = makeDoc('// empty\n', p);
        const uriStr = doc.uri.toString();
        const t = makeTrace({ id: 'cn1', filePath: p, content: 'missingCancelFn(a, b)', rangeOffset: [0, 5], orphaned: false });
        (localMgr as any).traceIndex.set(uriStr, new Set([t]));

        const origRecover = (localMgr as any).recoverTracePoints;
        let capturedToken: any;
        (localMgr as any).recoverTracePoints = async (_d: any, _c: any, _e: any, _u: any, token: any) => {
            capturedToken = token;
            // Save / dirty-flag events (no content changes) must not cancel
            localMgr.handleTextDocumentChange({ document: doc, contentChanges: [] } as any);
            assert.strictEqual(token.isCancellationRequested, false, "a save event must not cancel validateDocumentNow");
            // Edit triggers cancellation
            localMgr.handleTextDocumentChange({ document: doc, contentChanges: [{ rangeOffset: 9, rangeLength: 0, text: 'x' }] } as any);
            return null;
        };
        try {
            await localMgr.validateDocumentNow(doc);
            assert.strictEqual(capturedToken?.isCancellationRequested, true, "handleTextDocumentChange must cancel active validateDocumentNow CTS");

            // Now test close cancelling active validateDocumentNow CTS
            let capturedToken2: any;
            (localMgr as any).recoverTracePoints = async (_d: any, _c: any, _e: any, _u: any, token: any) => {
                capturedToken2 = token;
                closeCb?.(doc);
                return null;
            };
            await localMgr.validateDocumentNow(doc);
            assert.strictEqual(capturedToken2?.isCancellationRequested, true, "onDidCloseTextDocument must cancel active validateDocumentNow CTS");
        } finally {
            (localMgr as any).recoverTracePoints = origRecover;
            localMgr.dispose();
        }
    });

    function expectIndexConsistent(m: TraceManager) {
        const idMap: Map<string, any> = (m as any).traceIdMap;
        const parentMap: Map<string, string | null> = (m as any).parentIdMap;
        const fileIndex: Map<string, Set<any>> = (m as any).traceIndex;
        const expected = new Map<string, string | null>();
        const expectedFiles = new Map<string, Set<any>>();
        const walk = (list: any[], parent: string | null) => list.forEach(t => {
            expected.set(t.id, parent);
            assert.strictEqual(idMap.get(t.id), t);
            const key = (m as any).fileIndexKey(t.filePath);
            if (!expectedFiles.has(key)) { expectedFiles.set(key, new Set()); }
            expectedFiles.get(key)!.add(t);
            walk(t.children ?? [], t.id);
        });
        walk(m.getAll(), null);
        assert.deepStrictEqual(Array.from(parentMap.entries()), Array.from(expected.entries()));
        assert.deepStrictEqual(Array.from(idMap.keys()).sort(), Array.from(expected.keys()).sort());
        assert.deepStrictEqual(Array.from(fileIndex.keys()).sort(), Array.from(expectedFiles.keys()).sort());
        for (const [key, set] of expectedFiles) {
            const actual = fileIndex.get(key)!;
            assert.strictEqual(actual.size, set.size);
            for (const item of actual) {
                assert.ok(set.has(item));
            }
        }
    }

    test("Regression: cross-file recovery must not mutate trace or traceIndex if cancelled/version-changed during getDocAdapter", async () => {
        const localMgr = new TraceManager(contextMock);
        await localMgr.ensureReady();
        (localMgr as any).persist = () => {};
        (localMgr as any).persistPositions = () => {};

        const oldPath = '/workspace/src/file.ts';
        const otherPath = '/workspace/src/otherFile.ts';
        const otherContent = `\n// Some other file\nfunction testFunc() {\n    console.log("hello");\n}\n`;
        const doc = makeDoc('// empty\n', oldPath);
        doc.version = 1;
        const stored = 'function testFunc() {\n    console.log("hello");\n}';
        const trace = makeTrace({
            id: 'xfile-stale',
            filePath: oldPath,
            content: stored,
            rangeOffset: [0, 5],
            lineRange: [0, 0],
            orphaned: false,
        });
        (localMgr as any).trees = [{ id: 'default', name: 'Default', createdAt: 0, updatedAt: 0, traces: [trace] }];
        (localMgr as any).activeTreeId = 'default';
        (localMgr as any).rebuildTraceIndex();

        const origOpen = mockVscode.workspace.openTextDocument;
        mockVscode.workspace.openTextDocument = async (uri: any) => {
            if (uri.fsPath === otherPath) {
                // Simulate document edit occurring while awaiting getDocAdapter(recovered.uri, false)
                doc.version = 2;
                return makeDoc(otherContent, otherPath);
            }
            throw new Error('not found');
        };

        try {
            await localMgr.validateDocumentNow(doc);
            assert.strictEqual(trace.filePath, oldPath, "Stale cross-file recovery must not mutate trace.filePath");
            assert.deepStrictEqual(trace.rangeOffset, [0, 5], "Stale cross-file recovery must not mutate trace.rangeOffset");
            assert.deepStrictEqual(trace.lineRange, [0, 0], "Stale cross-file recovery must not mutate trace.lineRange");
            assert.strictEqual(trace.orphaned, false, "Stale cross-file recovery must not mutate trace.orphaned");
            assert.ok(localMgr.getTracesForFile(oldPath).includes(trace), "Trace must remain indexed under oldPath");
            assert.strictEqual(localMgr.getTracesForFile(otherPath).length, 0, "Trace must not be moved to otherPath index");
            expectIndexConsistent(localMgr);
        } finally {
            mockVscode.workspace.openTextDocument = origOpen;
            (localMgr as any).pendingValidationDocs.delete(doc.uri.toString());
            localMgr.dispose();
        }
    });

    test("Regression: runValidateDocumentNow persists and fires when slice 1 commits changes before version change/cancel during yield", async () => {
        const localMgr = new TraceManager(contextMock);
        await localMgr.ensureReady();
        (localMgr as any).persist = () => {};
        let persistPosCalls = 0;
        let fireCalls = 0;
        (localMgr as any).persistPositions = () => { persistPosCalls++; };
        (localMgr as any)._onDidChangeTraces = { fire: () => { fireCalls++; }, event: () => ({ dispose() {} }), dispose() {} };

        const p = '/workspace/src/budgetYield.ts';
        const doc = makeDoc(LINES_TEXT, p);
        doc.version = 1;
        const t0 = makeTrace({ id: 'by0', filePath: p, content: 'line0', rangeOffset: [0, 5], lineRange: [9, 9] });
        const t1 = makeTrace({ id: 'by1', filePath: p, content: 'line2', rangeOffset: [12, 17], lineRange: [9, 9] });
        (localMgr as any).trees = [{ id: 'default', name: 'Default', createdAt: 0, updatedAt: 0, traces: [t0, t1] }];
        (localMgr as any).activeTreeId = 'default';
        (localMgr as any).rebuildTraceIndex();

        // Force budget trip right after t0 is committed in slice 1, then cancel/bump version
        // during the setTimeout(0) yield between slice 1 and slice 2.
        const realNow = Date.now;
        let clock = 0;
        Date.now = () => (clock += 10);

        const realSetTimeout = globalThis.setTimeout;
        let injected = false;
        (globalThis as any).setTimeout = (fn: any, ms?: number, ...args: any[]) => {
            if (!injected && ms === 0) {
                injected = true;
                return realSetTimeout(() => {
                    doc.version = 2;
                    localMgr.handleTextDocumentChange({ document: doc, contentChanges: [] } as any);
                    fn(...args);
                }, 0);
            }
            return realSetTimeout(fn, ms, ...args);
        };

        try {
            await localMgr.validateDocumentNow(doc);
            assert.deepStrictEqual(t0.lineRange, [0, 0], "Slice 1 should have committed t0.lineRange");
            assert.strictEqual(persistPosCalls, 1, "Committed slice 1 mutations must call persistPositions() even if yield sees version change/cancel");
            assert.strictEqual(fireCalls, 1, "Committed slice 1 mutations must fire _onDidChangeTraces even if yield sees version change/cancel");
            expectIndexConsistent(localMgr);
        } finally {
            Date.now = realNow;
            (globalThis as any).setTimeout = realSetTimeout;
            (localMgr as any).pendingValidationDocs.delete(doc.uri.toString());
            localMgr.dispose();
        }
    });

    test("Regression: runValidateDocumentNow persists and fires when slice 1 commits changes and slice 2 returns stale mid-await", async () => {
        const localMgr = new TraceManager(contextMock);
        await localMgr.ensureReady();
        (localMgr as any).persist = () => {};
        let persistPosCalls = 0;
        let fireCalls = 0;
        (localMgr as any).persistPositions = () => { persistPosCalls++; };
        (localMgr as any)._onDidChangeTraces = { fire: () => { fireCalls++; }, event: () => ({ dispose() {} }), dispose() {} };

        const p = '/workspace/src/budgetStale.ts';
        const doc = makeDoc(LINES_TEXT, p);
        doc.version = 1;
        const t0 = makeTrace({ id: 'bs0', filePath: p, content: 'line0', rangeOffset: [0, 5], lineRange: [9, 9] });
        const t1 = makeTrace({ id: 'bs1', filePath: p, content: 'missingContentThatTriggersRecover', rangeOffset: [6, 11], lineRange: [1, 1], orphaned: false });
        (localMgr as any).trees = [{ id: 'default', name: 'Default', createdAt: 0, updatedAt: 0, traces: [t0, t1] }];
        (localMgr as any).activeTreeId = 'default';
        (localMgr as any).rebuildTraceIndex();

        const origRecover = (localMgr as any).recoverTracePoints;
        (localMgr as any).recoverTracePoints = async () => {
            doc.version = 2; // edit mid-await in slice 2 → result.stale = true → early return
            return null;
        };

        const realNow = Date.now;
        let clock = 0;
        Date.now = () => (clock += 10);

        try {
            await localMgr.validateDocumentNow(doc);
            assert.deepStrictEqual(t0.lineRange, [0, 0], "Slice 1 should have committed t0.lineRange");
            assert.strictEqual(t1.orphaned, false, "Stale slice 2 must not mutate t1.orphaned");
            assert.strictEqual(persistPosCalls, 1, "Committed slice 1 mutations must call persistPositions() even when slice 2 returns stale");
            assert.strictEqual(fireCalls, 1, "Committed slice 1 mutations must fire _onDidChangeTraces even when slice 2 returns stale");
            expectIndexConsistent(localMgr);
        } finally {
            Date.now = realNow;
            (localMgr as any).recoverTracePoints = origRecover;
            (localMgr as any).pendingValidationDocs.delete(doc.uri.toString());
            localMgr.dispose();
        }
    });
}

runTests();
