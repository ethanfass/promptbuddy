const test = require("node:test");
const assert = require("node:assert");
const {
  resolveEffort, resolveContextFlags, formatProjectContext,
  clampScore, validateScores, barLevel, safeJsonParse, parseOptimize,
  parseAnswer, buildAnswer, joinOptions, listNumbers,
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

test("parseAnswer handles the control keys and a plain pick", () => {
  assert.deepEqual(parseAnswer("f", 4), { kind: "finish" });
  assert.deepEqual(parseAnswer(" R ", 4), { kind: "reject" });
  assert.deepEqual(parseAnswer("", 4), { kind: "empty" });
  assert.deepEqual(parseAnswer("2", 4), { kind: "option", index: 2, note: "" });
  assert.deepEqual(parseAnswer("2.", 4), { kind: "option", index: 2, note: "" });
});

test("parseAnswer keeps a note typed on the same line as the pick", () => {
  assert.deepEqual(
    parseAnswer("2 but with some inspo from 3", 4),
    { kind: "option", index: 2, note: "but with some inspo from 3" }
  );
  assert.deepEqual(
    parseAnswer("2 - secret of mana, dragon quest 3", 4),
    { kind: "option", index: 2, note: "secret of mana, dragon quest 3" }
  );
});

test("parseAnswer treats the last option as free text, inline or on the next line", () => {
  assert.deepEqual(parseAnswer("5", 4), { kind: "askFreeform" });
  assert.deepEqual(parseAnswer("5 a mix of 8-bit and 16-bit", 4), { kind: "freeform", text: "a mix of 8-bit and 16-bit" });
  assert.deepEqual(parseAnswer("pre-3d zelda", 4), { kind: "freeform", text: "pre-3d zelda" });
});

test("parseAnswer takes several numbers as several picks, not just the first", () => {
  assert.deepEqual(parseAnswer("2-3-4", 4), { kind: "options", numbers: [2, 3, 4] });
  assert.deepEqual(parseAnswer("2, 3", 4), { kind: "options", numbers: [2, 3] });
  assert.deepEqual(parseAnswer("1 and 4", 4), { kind: "options", numbers: [1, 4] });
});

test("parseAnswer flags a number that isn't on the menu", () => {
  assert.deepEqual(parseAnswer("9", 4), { kind: "unclear", numbers: [9] });
});

test("parseAnswer doesn't mistake a number inside their own words for a pick", () => {
  assert.deepEqual(parseAnswer("1990s pixel art", 4), { kind: "freeform", text: "1990s pixel art" });
  assert.deepEqual(parseAnswer("2x scale please", 4), { kind: "freeform", text: "2x scale please" });
  assert.deepEqual(parseAnswer("8 bit era", 4), { kind: "freeform", text: "8 bit era" });
});

test("buildAnswer folds the note in and spells out any option numbers it mentions", () => {
  const options = ["Triforce crests", "Font and border styles", "Sound effects"];
  assert.equal(buildAnswer(options, 2, ""), "Font and border styles");
  assert.equal(
    buildAnswer(options, 2, "with some inspo from 3"),
    'Font and border styles — plus, in their words: "with some inspo from 3" (3 = "Sound effects")'
  );
  // its own index and out-of-range numbers aren't glossed
  assert.equal(
    buildAnswer(options, 2, "like 2 but from the 90s"),
    'Font and border styles — plus, in their words: "like 2 but from the 90s"'
  );
});

test("joinOptions and listNumbers render a confirmed multi-pick", () => {
  const options = ["a", "b", "c", "d"];
  assert.equal(joinOptions(options, [2, 3, 4]), "b; c; d");
  assert.equal(joinOptions(options, [2, 2, 9]), "b");
  assert.equal(joinOptions(options, [7]), "");
  assert.equal(listNumbers([2, 3, 4]), "2, 3 and 4");
  assert.equal(listNumbers([2, 3]), "2 and 3");
  assert.equal(listNumbers([2]), "2");
});
