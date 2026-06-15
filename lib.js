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

module.exports = {
  EFFORT_MAP, resolveEffort, resolveContextFlags, formatProjectContext,
  clampScore, validateScores, barLevel, safeJsonParse, parseOptimize,
};
