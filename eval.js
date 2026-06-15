#!/usr/bin/env node
require("dotenv").config({ quiet: true });
const { GoogleGenerativeAI } = require("@google/generative-ai");
const readline = require("readline");
const { spawn, execSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  resolveEffort, resolveContextFlags, formatProjectContext,
  validateScores, barLevel, safeJsonParse, parseOptimize,
} = require("./lib");

if (process.platform === "win32") {
  try { execSync("reg add HKCU\\Console /v VirtualTerminalLevel /t REG_DWORD /d 1 /f", { stdio: "ignore" }); } catch (_) {}
}

// ── Config ──────────────────────────────────────────────────────────────────
const PROVIDER = (process.env.PB_PROVIDER || "gemini").toLowerCase();
const DEFAULT_MODELS = { gemini: "gemini-2.5-flash", anthropic: "claude-haiku-4-5-20251001" };
const MODEL = process.env.PB_MODEL || DEFAULT_MODELS[PROVIDER] || DEFAULT_MODELS.gemini;

// Context about the project in the current working directory. Loaded once in
// main() and folded into the question / optimize prompts so the tool is
// project-aware without anything being pasted by hand.
let projectContext = "";

// interactive  = we can run the Q&A / menu (both ends are a terminal)
// useColor     = stdout is a terminal and NO_COLOR isn't set
const interactive = Boolean(process.stdout.isTTY && process.stdin.isTTY);
const useColor    = !process.env.NO_COLOR && Boolean(process.stdout.isTTY);

// Green  = all tool UI chrome
// White  = user content (their prompt, their typed answers, the output prompt)
const C = {
  reset: useColor ? "\x1b[0m"  : "",
  bold:  useColor ? "\x1b[1m"  : "",
  dim:   useColor ? "\x1b[2m"  : "",
  green: useColor ? "\x1b[32m" : "",
  white: useColor ? "\x1b[97m" : "",
  red:   useColor ? "\x1b[31m" : "",
};

const W    = Math.min(process.stdout.columns || 72, 80);
const fill = (char, n) => char.repeat(Math.max(0, n));
const rule = (char = "─") => console.log(C.green + fill(char, W) + C.reset);
const g    = (s) => C.green + s + C.reset;
const gb   = (s) => C.green + C.bold + s + C.reset;
const red  = (s) => C.red + s + C.reset;

// Physical terminal rows a plain (un-colored) string occupies, accounting for wrap.
const rowsOf = (plain) => {
  const cols = process.stdout.columns || 80;
  return plain.split("\n").reduce((a, seg) => a + Math.max(1, Math.ceil(seg.length / cols)), 0);
};
// Move the cursor up n rows and clear from there to the end of the screen.
const eraseUp = (n) => { if (n > 0) process.stdout.write(`\x1b[${n}A\x1b[0J`); };

// ── Display ───────────────────────────────────────────────────────────────────

function banner() {
  console.log();
  console.log(gb("  PROMPT BUDDY"));
  rule();
  console.log();
}

function showOriginalPrompt(text) {
  console.log(g("  your prompt"));
  console.log(g("  " + fill("·", W - 2)));
  console.log(C.white + "  " + text + C.reset);
  console.log(g("  " + fill("·", W - 2)));
}

function bar(score) {
  const n = barLevel(score);
  return C.green + "█".repeat(n) + C.reset + C.green + C.dim + "░".repeat(10 - n) + C.reset;
}

const SCORE_DIMS = [
  ["clarity     ", "clarity"],
  ["specificity ", "specificity"],
  ["completeness", "completeness"],
];

function showScores(scores) {
  const label = "── SCORE ";
  console.log(gb(label + fill("─", W - label.length)));
  console.log();
  SCORE_DIMS.forEach(([name, key]) => {
    console.log(g(`  ${name}  `) + bar(scores[key]) + g(`  ${scores[key]}/10`));
  });
}

function showScoreComparison(before, after) {
  const label = "── IMPROVEMENT ";
  console.log(gb(label + fill("─", W - label.length)));
  console.log();
  SCORE_DIMS.forEach(([name, key]) => {
    const b     = before[key];
    const a     = after[key];
    const delta = a - b;
    const sign  = delta > 0 ? gb(`+${delta}`) : delta < 0 ? g(`${delta}`) : g(` 0`);
    console.log(g(`  ${name}  `) + g(`${b}/10`) + g(`  →  `) + g(`${a}/10  `) + bar(a) + `  ` + sign);
  });
}

function showResult(optimizedPrompt, tips, originalScores, newScores) {
  console.log();
  rule("═");
  console.log();

  const startLabel = "── PROMPT START ";
  const endLabel   = "── PROMPT END ";
  console.log(gb(startLabel + fill("─", W - startLabel.length)));
  console.log();
  console.log(C.white + optimizedPrompt + C.reset);
  console.log();
  console.log(gb(endLabel + fill("─", W - endLabel.length)));

  if (tips && tips.length) {
    console.log();
    const fbLabel = "── FEEDBACK / CHANGES ";
    console.log(gb(fbLabel + fill("─", W - fbLabel.length)));
    console.log();
    tips.forEach((t) => console.log(g("  • " + t)));
  }

  if (originalScores && newScores) {
    console.log();
    showScoreComparison(originalScores, newScores);
  }

  console.log();
  rule("═");
}

// ── AI system prompts ─────────────────────────────────────────────────────────

const SCORE_SYSTEM = `Score a prompt on three dimensions, each 1-10.
Return ONLY valid JSON, no markdown:
{"clarity":<1-10>,"specificity":<1-10>,"completeness":<1-10>}
- clarity: how unambiguously the task is stated
- specificity: how much relevant detail is included
- completeness: whether context, constraints, and output format are present`;

const QUESTION_SYSTEM = `You are a prompt optimization assistant having a conversation to improve a user's prompt.

Each turn you receive the original prompt and the Q&A history so far.

Decide what single most important question to ask next, along with 2-4 short suggested answers.

Return ONLY valid JSON — no markdown, no code fences, nothing else:
{
  "question": "the question to ask",
  "options": ["option 1", "option 2", "option 3"],
  "done": false
}

Set "done": true only when you genuinely have enough to produce a meaningfully improved prompt. Ask as many questions as needed — up to 10 total.

Rules:
- One question per turn
- Options should be short, distinct, and cover the most likely directions
- 2-4 options max
- Take previous answers into account
- Do not ask about things already covered
- Do not repeat any rejected questions listed in the input
- If project context is provided, use it to make questions specific to that project, and don't ask about details the context already answers`;

const OPTIMIZE_SYSTEM = `You are a prompt optimization assistant. Given an original prompt and a conversation where the user answered clarifying questions, produce an improved version.

Return ONLY valid JSON — no markdown, no code fences, nothing else:
{
  "optimizedPrompt": "The improved, ready-to-use prompt. Apply T-C-C-O where relevant: Task, then Context, then Constraints, then Output format. Only include what's needed.",
  "tips": ["Short plain-English tip on one key improvement and why it helps"]
}

If project context is provided, tailor the optimized prompt to that project (its purpose, stack, and conventions).

Max 4 tips. Be friendly and brief.`;

// ── Provider abstraction (swappable backend) ───────────────────────────────────

function createProvider() {
  if (PROVIDER === "anthropic") {
    const key = process.env.ANTHROPIC_API_KEY;
    return {
      async complete({ system, prompt, temperature = 0, maxTokens = 1024 }) {
        const res = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "x-api-key": key,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: MODEL,
            max_tokens: maxTokens,
            temperature,
            system,
            messages: [{ role: "user", content: prompt }],
          }),
        });
        if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${(await res.text()).slice(0, 300)}`);
        const data = await res.json();
        return (data.content || []).map((b) => b.text || "").join("");
      },
    };
  }

  // default: gemini
  const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
  return {
    async complete({ system, prompt, json = false, temperature = 0, maxTokens }) {
      // Disable "thinking": gemini-2.5-* models otherwise spend the output
      // budget on hidden thought tokens and can hit MAX_TOKENS before emitting
      // any text, returning an empty response. These are short, structured
      // tasks that don't need it.
      const generationConfig = { temperature, thinkingConfig: { thinkingBudget: 0 } };
      if (json) generationConfig.responseMimeType = "application/json";
      if (maxTokens) generationConfig.maxOutputTokens = maxTokens;
      const model = genAI.getGenerativeModel({ model: MODEL, systemInstruction: system, generationConfig });
      const result = await model.generateContent(prompt);
      try { return result.response.text(); }
      catch (_) { return ""; } // blocked / empty response → treat as empty, don't crash
    },
  };
}

const provider = createProvider();

// ── AI calls ──────────────────────────────────────────────────────────────────

async function scorePrompt(text) {
  const raw = await provider.complete({
    system: SCORE_SYSTEM,
    prompt: `Prompt:\n"""${text}"""`,
    json: true, temperature: 0, maxTokens: 256,
  });
  const scores = validateScores(safeJsonParse(raw));
  if (!scores) throw new Error("couldn't read a score from the model response");
  return scores;
}

async function getNextQuestion(originalPrompt, history, rejectedQuestions = [], temperature = 0) {
  const historyText = history.length
    ? "\n\nConversation so far:\n" + history.map((h) => `Q: ${h.q}\nA: ${h.a}`).join("\n\n")
    : "";
  const rejectedText = rejectedQuestions.length
    ? "\n\nDo NOT ask these — already rejected by the user:\n" + rejectedQuestions.map((q) => `- ${q}`).join("\n")
    : "";
  const contextText = projectContext ? `\n\n${projectContext}` : "";
  const raw = await provider.complete({
    system: QUESTION_SYSTEM,
    prompt: `Original prompt:\n"""${originalPrompt}"""${contextText}${historyText}${rejectedText}`,
    json: true, temperature, maxTokens: 512,
  });
  const j = safeJsonParse(raw) || {};
  return {
    question: typeof j.question === "string" ? j.question.trim() : "",
    options: Array.isArray(j.options)
      ? j.options.filter((o) => typeof o === "string" && o.trim()).map((o) => o.trim())
      : [],
    done: Boolean(j.done),
  };
}

async function runOptimize(originalPrompt, history, refinements) {
  const qa = history.map((h) => `Q: ${h.q}\nA: ${h.a}`).join("\n\n");
  const refineCtx = refinements.length
    ? "\n\nRefinement requests:\n" + refinements.map((r, i) => `${i + 1}. ${r}`).join("\n")
    : "";
  const contextText = projectContext ? `\n\n${projectContext}` : "";
  const raw = await provider.complete({
    system: OPTIMIZE_SYSTEM,
    prompt: `Original prompt:\n"""${originalPrompt}"""${contextText}\n\nConversation:\n${qa}${refineCtx}`,
    json: true, temperature: 0.3, maxTokens: 2048,
  });
  const parsed = parseOptimize(raw);
  if (!parsed.optimizedPrompt) throw new Error("couldn't read an optimized prompt from the model response");
  return parsed;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retry transient failures with exponential backoff. Skips retries for errors
// that won't recover (bad key / 4xx) so we fail fast on those.
async function withRetry(fn, { tries = 3, base = 600 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      const msg = String((e && e.message) || e);
      if (/\b(400|401|403)\b/.test(msg) || /api key/i.test(msg)) break;
      if (i < tries - 1) await sleep(base * 2 ** i);
    }
  }
  throw last;
}

const SPINNER = ["|", "/", "-", "\\"];
async function withSpinner(label, promise) {
  if (!interactive) return promise;
  let i = 0;
  const id = setInterval(() => {
    process.stdout.write("\r" + g("  " + SPINNER[i++ % SPINNER.length] + "  " + label));
  }, 80);
  try {
    return await promise;
  } finally {
    clearInterval(id);
    process.stdout.write("\r" + " ".repeat(label.length + 8) + "\r");
  }
}

function ask(rl, promptText) {
  return new Promise((resolve) => {
    process.stdout.write(promptText);
    rl.question("", resolve);
  });
}

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data.trim()));
  });
}

// Cross-platform clipboard copy via the OS-native tool (no dependency).
function copyToClipboard(text) {
  return new Promise((resolve, reject) => {
    let cmd, args = [];
    if (process.platform === "darwin") cmd = "pbcopy";
    else if (process.platform === "win32") cmd = "clip";
    else { cmd = "xclip"; args = ["-selection", "clipboard"]; }

    let cp;
    try { cp = spawn(cmd, args); } catch (e) { return reject(e); }
    cp.on("error", reject);
    cp.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`))));
    cp.stdin.on("error", () => {}); // ignore EPIPE
    cp.stdin.end(text);
  });
}

// Load project context from the current working directory. With an explicit
// file, read that; otherwise auto-discover .promptbuddy.md / README, then fall
// back to package.json name+description. Returns { block, source } — block is
// "" and source is null when there's nothing usable.
function loadProjectContext(explicitFile) {
  const tryRead = (p) => { try { return fs.readFileSync(p, "utf8"); } catch (_) { return null; } };
  const cwd = process.cwd();

  if (explicitFile) {
    const abs = path.resolve(cwd, explicitFile);
    const text = tryRead(abs);
    if (text === null) {
      console.error(g(`  couldn't read context file: ${explicitFile} — continuing without it`));
      return { block: "", source: null };
    }
    return { block: formatProjectContext(path.basename(abs), text), source: path.basename(abs) };
  }

  for (const name of [".promptbuddy.md", ".promptbuddy", "README.md", "readme.md"]) {
    const text = tryRead(path.join(cwd, name));
    if (text !== null) {
      const block = formatProjectContext(name, text);
      if (block) return { block, source: name };
    }
  }

  const pkgRaw = tryRead(path.join(cwd, "package.json"));
  if (pkgRaw !== null) {
    try {
      const pkg = JSON.parse(pkgRaw);
      const bits = [
        pkg.name && `name: ${pkg.name}`,
        pkg.description && `description: ${pkg.description}`,
      ].filter(Boolean);
      const block = formatProjectContext("package.json", bits.join("\n"));
      if (block) return { block, source: "package.json" };
    } catch (_) { /* malformed package.json — ignore */ }
  }

  return { block: "", source: null };
}

async function saveHistory(entry) {
  try {
    const dir = path.join(os.homedir(), ".promptbuddy");
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.appendFile(path.join(dir, "history.jsonl"), JSON.stringify(entry) + "\n");
  } catch (_) { /* non-fatal */ }
}

function printHelp() {
  console.log([
    "",
    "  PROMPT BUDDY — sharpen any prompt",
    "",
    "  Usage:",
    "    pb [options] [your prompt]",
    '    echo "your prompt" | pb        one-shot; prints only the optimized prompt',
    "",
    "  Options:",
    "    -e, --effort  l|m|h   clarifying questions to ask (2 / 5 / 10, default m)",
    "    --context <file>      use this file as project context",
    "    --no-context          ignore project context for this run",
    "    --no-save             don't append this session to history",
    "    -h, --help            show this help",
    "",
    "  Project context:",
    "    Run pb from inside a project and it auto-loads context from the current",
    "    folder: .promptbuddy.md, then README.md, then package.json. Drop a",
    "    .promptbuddy.md in a project to describe it once; every run there is aware.",
    "",
    "  Environment:",
    "    PB_PROVIDER           gemini (default) | anthropic",
    "    PB_MODEL              override the model id",
    "    GEMINI_API_KEY        required for the gemini provider",
    "    ANTHROPIC_API_KEY     required for the anthropic provider",
    "    NO_COLOR              disable colored output",
    "",
    "  History is saved to ~/.promptbuddy/history.jsonl",
    "",
  ].join("\n"));
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  let argv = process.argv.slice(2);
  if (argv.includes("-h") || argv.includes("--help")) { printHelp(); return; }

  const noSave = argv.includes("--no-save");
  argv = argv.filter((a) => a !== "--no-save");
  const { maxAnswered, rest: afterEffort } = resolveEffort(argv);
  const { noContext, contextFile, rest } = resolveContextFlags(afterEffort);

  // Friendly, early API-key check.
  if (PROVIDER === "gemini" && !process.env.GEMINI_API_KEY) {
    console.error(g("  Missing GEMINI_API_KEY. Add it to a .env file or your environment."));
    process.exit(1);
  }
  if (PROVIDER === "anthropic" && !process.env.ANTHROPIC_API_KEY) {
    console.error(g("  Missing ANTHROPIC_API_KEY. Add it to a .env file or your environment."));
    process.exit(1);
  }

  // Pick up context from the current project directory (unless opted out).
  const ctx = noContext ? { block: "", source: null } : loadProjectContext(contextFile);
  projectContext = ctx.block;

  let userPrompt = rest.join(" ").trim();
  const rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;

  if (interactive) {
    banner();
    if (ctx.source) console.log(g(`  ✓  using project context from ${ctx.source}`) + "\n");
  }

  if (!userPrompt) {
    if (interactive) {
      console.log(g("  Enter your prompt"));
      console.log();
      userPrompt = (await ask(rl, C.green + "  ›  " + C.reset)).trim();
      console.log();
    } else {
      userPrompt = await readStdin();
    }
    if (!userPrompt) {
      console.error(g("  No prompt provided."));
      if (rl) rl.close();
      process.exit(1);
    }
  }

  if (interactive) {
    showOriginalPrompt(userPrompt);
    console.log();
  }

  // Score and (when interactive) fetch the first question concurrently.
  const scoreP  = withRetry(() => scorePrompt(userPrompt));
  const firstQP = interactive ? withRetry(() => getNextQuestion(userPrompt, [], [])).catch(() => null) : Promise.resolve(null);
  const [originalScores, firstQuestion] = await withSpinner("Scoring your prompt...", Promise.all([scoreP, firstQP]));

  if (interactive) {
    console.log();
    showScores(originalScores);
    console.log();
    console.log(g("  Asking questions to sharpen this up..."));
    console.log();
  }

  const history = [];
  const rejectedQuestions = [];

  if (interactive) {
    // Fetch the next usable question. Retries with rising temperature so a rejected
    // question yields a genuinely different one (at temp 0 the model just repeats
    // itself or gives up). Returns null only if the model truly can't produce
    // another — the caller then moves on to optimize instead of crashing.
    const fetchQuestion = async (preloaded) => {
      if (preloaded && preloaded.question) return preloaded;
      for (const t of [0, 0.7, 1.0]) {
        let q;
        try {
          q = await withSpinner("Thinking of a question...", withRetry(() => getNextQuestion(userPrompt, history, rejectedQuestions, t)));
        } catch (_) {
          return null; // hard failure — degrade gracefully
        }
        if (q.done && history.length > 0) return null; // model has enough to work with
        if (q.question) return q;
        // empty / blocked response — bump temperature and try again
      }
      return null;
    };

    let q = await fetchQuestion(firstQuestion);
    while (q && history.length < maxAnswered) {
      const { question, options } = q;

      // Print the question block while tallying how many physical rows it spans,
      // so a rejected question can be erased in place.
      let blockRows = 0;
      const line = (colored, plain) => { console.log(colored); blockRows += rowsOf(plain); };

      line(C.green + fill("─", W) + C.reset, fill("─", W));
      line("", "");
      line(g(`  Q${history.length + 1}`) + "  " + gb(question), `  Q${history.length + 1}  ${question}`);
      line("", "");
      options.forEach((opt, idx) => line(g(`    ${idx + 1}.  `) + g(opt), `    ${idx + 1}.  ${opt}`));
      line(g(`    ${options.length + 1}.  Something else...`), `    ${options.length + 1}.  Something else...`);
      line(g(`         r   new question`), `         r   new question`);

      const raw     = await ask(rl, C.green + "\n  ›  " + C.reset);
      const trimmed = raw.trim();
      const lower   = trimmed.toLowerCase();

      if (lower === "r") {
        rejectedQuestions.push(question);
        eraseUp(blockRows + 2);    // wipe the rejected question + the input line
        q = await fetchQuestion(); // draw the next one in its place
        continue;
      }

      const picked = parseInt(trimmed, 10);
      let answer;
      if (picked >= 1 && picked <= options.length) answer = options[picked - 1];
      else if (picked === options.length + 1) answer = (await ask(rl, C.green + "  ›  " + C.reset)).trim();
      else answer = trimmed;

      console.log(g("\n  ✓  " + answer + "\n"));
      history.push({ q: question, a: answer });
      q = history.length < maxAnswered ? await fetchQuestion() : null;
    }
  }

  // Ran out of questions before the user answered anything → no basis for a prompt.
  if (interactive && history.length === 0) {
    console.log();
    console.log(red("  promptbuddy ran out of questions. sorry."));
    console.log();
    if (rl) rl.close();
    return;
  }

  // Optimize, then (interactive only) a refine / copy / done loop.
  const refinements = [];
  let result = null;
  let newScores = null;
  let needOptimize = true;

  while (true) {
    if (needOptimize) {
      try {
        result = await withSpinner("Optimizing...", withRetry(() => runOptimize(userPrompt, history, refinements)));
      } catch (_) {
        // Last resort: hand back the original prompt rather than nothing.
        result = { optimizedPrompt: userPrompt, tips: ["Couldn't generate an improved version this time — returning your original prompt."] };
      }
      try {
        newScores = await withSpinner("Scoring...", withRetry(() => scorePrompt(result.optimizedPrompt)));
      } catch (_) {
        newScores = originalScores;
      }
      needOptimize = false;
      if (interactive) showResult(result.optimizedPrompt, result.tips, originalScores, newScores);
    }

    if (!interactive) break;

    const choice = (await ask(rl, C.green + "\n  [r] refine   [c] copy   [s] done\n\n  ›  " + C.reset)).trim().toLowerCase();

    if (choice === "c") {
      try { await copyToClipboard(result.optimizedPrompt); console.log(g("\n  ✓  copied to clipboard")); }
      catch (_) { console.log(g("\n  couldn't access the clipboard on this system")); }
      continue;
    }
    if (choice === "r") {
      console.log();
      const note = (await ask(rl, C.green + "  what to change?  ›  " + C.reset)).trim();
      if (note) { refinements.push(note); console.log(g("\n  ✓  " + note + "\n")); needOptimize = true; }
      continue;
    }
    break; // s / anything else = done
  }

  if (rl) rl.close();

  // Non-interactive (piped): stdout = clean prompt only, stderr = diagnostics.
  if (!interactive) {
    process.stdout.write(result.optimizedPrompt + "\n");
    if (result.tips.length) result.tips.forEach((t) => console.error("• " + t));
    console.error(
      `clarity ${originalScores.clarity}->${newScores.clarity}  ` +
      `specificity ${originalScores.specificity}->${newScores.specificity}  ` +
      `completeness ${originalScores.completeness}->${newScores.completeness}`
    );
  } else {
    console.log();
  }

  if (!noSave) {
    await saveHistory({
      at: new Date().toISOString(),
      provider: PROVIDER, model: MODEL,
      original: userPrompt, optimized: result.optimizedPrompt,
      tips: result.tips, originalScores, newScores,
    });
  }
}

main().catch((err) => {
  console.error(g("  error:  ") + ((err && err.message) ? err.message : String(err)));
  process.exit(1);
});
