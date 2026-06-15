const test = require("node:test");
const assert = require("node:assert");
const {
  resolveEffort, resolveContextFlags, formatProjectContext,
  clampScore, validateScores, barLevel, safeJsonParse, parseOptimize,
} = require("../lib");

test("resolveEffort maps flags and strips them from argv", () => {
  assert.equal(resolveEffort(["-e", "h", "hello"]).maxAnswered, 10);
  assert.deepEqual(resolveEffort(["-e", "h", "hello"]).rest, ["hello"]);
  assert.equal(resolveEffort(["--effort", "l"]).maxAnswered, 2);
  assert.equal(resolveEffort(["hello"]).maxAnswered, 5);   // default
  assert.equal(resolveEffort(["-e", "zzz"]).maxAnswered, 5); // unknown -> default
});

test("resolveContextFlags extracts --context and --no-context and strips them", () => {
  assert.deepEqual(
    resolveContextFlags(["--context", "notes.md", "hello"]),
    { noContext: false, contextFile: "notes.md", rest: ["hello"] }
  );
  assert.deepEqual(
    resolveContextFlags(["--no-context", "hello"]),
    { noContext: true, contextFile: null, rest: ["hello"] }
  );
  assert.deepEqual(
    resolveContextFlags(["just", "a", "prompt"]),
    { noContext: false, contextFile: null, rest: ["just", "a", "prompt"] }
  );
});

test("formatProjectContext labels, trims, and caps length", () => {
  assert.equal(formatProjectContext("README.md", "  hi  "), 'Project context (from README.md):\n"""hi"""');
  assert.equal(formatProjectContext("README.md", "   "), "");
  assert.equal(formatProjectContext("README.md", null), "");
  const big = formatProjectContext("README.md", "x".repeat(5000), 100);
  assert.ok(big.includes("…(truncated)"));
  assert.ok(big.length < 200);
});

test("clampScore rounds and clamps to 1..10", () => {
  assert.equal(clampScore(0), 1);
  assert.equal(clampScore(99), 10);
  assert.equal(clampScore(7.6), 8);
  assert.equal(clampScore("nope"), null);
});

test("validateScores requires all three numeric dimensions", () => {
  assert.deepEqual(
    validateScores({ clarity: 5, specificity: 8, completeness: 3 }),
    { clarity: 5, specificity: 8, completeness: 3 }
  );
  assert.deepEqual(
    validateScores({ clarity: 50, specificity: -2, completeness: 3 }),
    { clarity: 10, specificity: 1, completeness: 3 }
  );
  assert.equal(validateScores({ clarity: 5 }), null);
  assert.equal(validateScores(null), null);
});

test("barLevel never throws on bad input", () => {
  assert.equal(barLevel(5), 5);
  assert.equal(barLevel(NaN), 1);
  assert.equal(barLevel(undefined), 1);
  assert.equal(barLevel(11), 10);
});

test("safeJsonParse handles fences and surrounding prose", () => {
  assert.deepEqual(safeJsonParse('{"a":1}'), { a: 1 });
  assert.deepEqual(safeJsonParse('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(safeJsonParse('here you go: {"a":1} thanks'), { a: 1 });
  assert.equal(safeJsonParse("not json"), null);
  assert.equal(safeJsonParse(undefined), null);
});

test("parseOptimize reads the structured JSON form", () => {
  const r = parseOptimize('{"optimizedPrompt":"Do X","tips":["be specific","add context"]}');
  assert.equal(r.optimizedPrompt, "Do X");
  assert.deepEqual(r.tips, ["be specific", "add context"]);
});

test("parseOptimize falls back to the legacy text form", () => {
  const text = "OPTIMIZED PROMPT:\nWrite a poem about the sea.\n\nFEEDBACK/CHANGES:\n- added a topic\n- set the tone";
  const r = parseOptimize(text);
  assert.equal(r.optimizedPrompt, "Write a poem about the sea.");
  assert.deepEqual(r.tips, ["added a topic", "set the tone"]);
});

test("parseOptimize falls back to raw text when unstructured", () => {
  const r = parseOptimize("just some prompt text");
  assert.equal(r.optimizedPrompt, "just some prompt text");
  assert.deepEqual(r.tips, []);
});
