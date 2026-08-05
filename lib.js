// Pure, dependency-free helpers for promptbuddy.
// Kept free of IO / network so they can be unit-tested with `node --test`.

const EFFORT_MAP = { l: 2, m: 5, h: 10 };

// Parse the -e / --effort flag out of an argv array.
// Returns the question budget and the argv with the flag removed.
function resolveEffort(argv) {
  const rest = argv.slice();
  let effort = "m";
  const i = rest.findIndex((a) => a === "-e" || a === "--effort");
  if (i !== -1 && rest[i + 1]) {
    effort = rest[i + 1].toLowerCase();
    rest.splice(i, 2);
  }
  const maxAnswered = EFFORT_MAP[effort] ?? 5;
  return { effort, maxAnswered, rest };
}

// Parse the --context <file> / --no-context flags out of an argv array.
// Returns the flag values and the argv with the flags removed.
function resolveContextFlags(argv) {
  const rest = argv.slice();
  let noContext = false;
  const ni = rest.indexOf("--no-context");
  if (ni !== -1) { noContext = true; rest.splice(ni, 1); }
  let contextFile = null;
  const ci = rest.findIndex((a) => a === "--context");
  if (ci !== -1 && rest[ci + 1]) { contextFile = rest[ci + 1]; rest.splice(ci, 2); }
  return { noContext, contextFile, rest };
}

// Wrap raw project-context text into a labeled, length-capped block for the model.
// Returns "" for empty/blank input so callers can treat "no context" uniformly.
function formatProjectContext(source, text, maxChars = 2000) {
  if (typeof text !== "string") return "";
  let t = text.trim();
  if (!t) return "";
  if (t.length > maxChars) t = t.slice(0, maxChars).trimEnd() + "\n…(truncated)";
  return `Project context (from ${source}):\n"""${t}"""`;
}

// Round to an int and clamp to 1..10, or null if not a finite number.
function clampScore(n) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return null;
  return Math.max(1, Math.min(10, v));
}

// Validate a parsed score object. Returns a clean {clarity,specificity,completeness}
// or null if any dimension is missing / non-numeric.
function validateScores(obj) {
  if (!obj || typeof obj !== "object") return null;
  const out = {};
  for (const key of ["clarity", "specificity", "completeness"]) {
    const v = clampScore(obj[key]);
    if (v === null) return null;
    out[key] = v;
  }
  return out;
}

// Bar height for a score — defensive so the renderer never gets NaN/undefined
// (which would make "█".repeat() throw a RangeError).
function barLevel(score) {
  const v = Math.round(Number(score));
  if (!Number.isFinite(v)) return 1;
  return Math.max(1, Math.min(10, v));
}

// Forgiving JSON parse: strips ```json fences and surrounding prose before parsing.
// Returns the parsed value or null (never throws).
function safeJsonParse(text) {
  if (typeof text !== "string") return null;
  let t = text.trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  try { return JSON.parse(t); } catch (_) {}
  const obj = t.match(/\{[\s\S]*\}/);
  if (obj) { try { return JSON.parse(obj[0]); } catch (_) {} }
  return null;
}

// Read the optimizer output. Prefers the structured JSON form, but falls back to
// the older "OPTIMIZED PROMPT: / FEEDBACK/CHANGES:" text form, then to raw text.
function parseOptimize(text) {
  const j = safeJsonParse(text);
  if (j && typeof j.optimizedPrompt === "string" && j.optimizedPrompt.trim()) {
    const tips = Array.isArray(j.tips)
      ? j.tips.filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim())
      : [];
    return { optimizedPrompt: j.optimizedPrompt.trim(), tips };
  }
  const str = typeof text === "string" ? text : "";
  const promptMatch = str.match(/OPTIMIZED PROMPT:\s*([\s\S]*?)(?=FEEDBACK\/CHANGES:|$)/i);
  const changesMatch = str.match(/FEEDBACK\/CHANGES:\s*([\s\S]*?)$/i);
  const optimizedPrompt = promptMatch ? promptMatch[1].trim() : str.trim();
  const tips = changesMatch
    ? changesMatch[1].split("\n").map((l) => l.replace(/^[-*•]\s*/, "").trim()).filter(Boolean)
    : [];
  return { optimizedPrompt, tips };
}

// ── Answering a question ─────────────────────────────────────────────────────
// The prompt takes more than a bare number. "2 but more like 3" picks option 2
// and keeps the aside; "2-3-4" picks all three. Only input with no workable
// reading at all (a number that isn't on the menu, nothing typed) comes back as
// unclear for the caller to check.

// Words that only ever glue numbers together — "2 and 3" is still just numbers,
// while "2 with a bit of 3" is a pick plus a note.
const CONNECTORS = new Set(["and", "or", "to", "then", "plus", "also"]);

// Parse what the user typed at a question prompt.
//   {kind:"empty"} | {kind:"finish"} | {kind:"reject"}
//   {kind:"option", index, note}   note is "" for a plain pick
//   {kind:"options", numbers}      several picks at once
//   {kind:"freeform", text}        their own words
//   {kind:"askFreeform"}           bare "Something else..." — prompt on the next line
//   {kind:"unclear", numbers}      numbers that aren't on the menu — worth a check
function parseAnswer(raw, optionCount) {
  const trimmed = String(raw == null ? "" : raw).trim();
  if (!trimmed) return { kind: "empty" };

  const lower = trimmed.toLowerCase();
  if (lower === "f") return { kind: "finish" };
  if (lower === "r") return { kind: "reject" };

  // Nothing but numbers and glue: "2-3-4", "2, 3", "1 and 4" — they want all of them.
  const tokens = lower.split(/[\s,/&+-]+/).filter(Boolean);
  const numbers = tokens.filter((t) => /^\d+$/.test(t)).map(Number);
  const onlyNumbers = tokens.every((t) => /^\d+$/.test(t) || CONNECTORS.has(t));
  if (onlyNumbers && numbers.length > 1) return { kind: "options", numbers };

  // A leading choice number, optionally followed by their own words. The
  // negative lookahead keeps "1990s pixel art" and "2x scale" out of here.
  const m = trimmed.match(/^(\d+)(?!\w)\s*[-–—:.,)]*\s*([\s\S]*)$/);
  if (!m) return { kind: "freeform", text: trimmed };

  const picked = Number(m[1]);
  const note   = m[2].trim();
  if (picked >= 1 && picked <= optionCount) return { kind: "option", index: picked, note };
  if (picked === optionCount + 1) return note ? { kind: "freeform", text: note } : { kind: "askFreeform" };
  // A number that isn't on the menu: on its own it's a typo worth checking,
  // with words after it it was probably never a choice at all.
  return note ? { kind: "freeform", text: trimmed } : { kind: "unclear", numbers: [picked] };
}

// Spell out any option numbers mentioned inside a note. The model only ever
// sees the question and the answer, so a bare "a bit of 3" would be meaningless
// to it without this.
function glossRefs(note, options, exclude) {
  const seen = new Set([exclude]);
  const out = [];
  for (const m of String(note).matchAll(/\b(\d+)\b/g)) {
    const n = Number(m[1]);
    if (seen.has(n) || n < 1 || n > options.length) continue;
    seen.add(n);
    out.push(`${n} = "${options[n - 1]}"`);
  }
  return out.length ? ` (${out.join("; ")})` : "";
}

// The answer text recorded in the Q&A history for a picked option.
function buildAnswer(options, index, note) {
  const base = options[index - 1] || "";
  if (!note) return base;
  return `${base} — plus, in their words: "${note}"${glossRefs(note, options, index)}`;
}

// Answer text for a confirmed multi-pick. Out-of-range numbers are dropped;
// returns "" when none of them were real options.
function joinOptions(options, numbers) {
  const seen = new Set();
  const picked = [];
  for (const n of numbers) {
    if (n < 1 || n > options.length || seen.has(n)) continue;
    seen.add(n);
    picked.push(options[n - 1]);
  }
  return picked.join("; ");
}

// [2,3,4] -> "2, 3 and 4"
function listNumbers(numbers) {
  if (numbers.length < 2) return String(numbers[0] ?? "");
  return numbers.slice(0, -1).join(", ") + " and " + numbers[numbers.length - 1];
}

module.exports = {
  EFFORT_MAP, resolveEffort, resolveContextFlags, formatProjectContext,
  clampScore, validateScores, barLevel, safeJsonParse, parseOptimize,
  parseAnswer, buildAnswer, joinOptions, listNumbers,
};
