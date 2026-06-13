#!/usr/bin/env node
require("dotenv").config();
const { GoogleGenerativeAI } = require("@google/generative-ai");
const readline = require("readline");

if (process.platform === "win32") {
  try { require("child_process").execSync("reg add HKCU\\Console /v VirtualTerminalLevel /t REG_DWORD /d 1 /f", { stdio: "ignore" }); } catch (_) {}
}

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// Green  = all tool UI chrome
// White  = user content (their prompt, their typed answers, the output prompt)
const C = {
  reset: "\x1b[0m",
  bold:  "\x1b[1m",
  dim:   "\x1b[2m",
  green: "\x1b[32m",
  white: "\x1b[97m",
};

const W    = Math.min(process.stdout.columns || 72, 80);
const fill = (char, n) => char.repeat(Math.max(0, n));
const rule = (char = "─") => console.log(C.green + fill(char, W) + C.reset);
const g    = (s) => C.green + s + C.reset;
const gb   = (s) => C.green + C.bold + s + C.reset;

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
  const n = Math.round(Math.max(1, Math.min(10, score)));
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

function showResult(optimizedPrompt, changes, originalScores, newScores) {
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

  if (changes) {
    console.log();
    const fbLabel = "── FEEDBACK / CHANGES ";
    console.log(gb(fbLabel + fill("─", W - fbLabel.length)));
    console.log();
    changes.split("\n").forEach((ln) => {
      if (ln.trim()) console.log(g("  " + ln.trim()));
    });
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
- Do not repeat any rejected questions listed in the input`;

const OPTIMIZE_SYSTEM = `You are a prompt optimization assistant. Given an original prompt and a conversation where the user answered clarifying questions, produce an improved version.

Return in this exact format — no extra text before or after:

OPTIMIZED PROMPT:
[The improved, ready-to-use prompt. Apply T-C-C-O where relevant: Task → Context → Constraints → Output format. Only include what's needed.]

FEEDBACK/CHANGES:
- [Short plain-English tip on one key improvement and why it helps]
- [Another tip if needed]
- [Another tip if needed]

Max 4 tips. Be friendly and brief.`;

// ── AI calls ──────────────────────────────────────────────────────────────────

async function scorePrompt(text) {
  const model = genAI.getGenerativeModel({
    model: "gemini-2.5-flash",
    systemInstruction: SCORE_SYSTEM,
    generationConfig: { responseMimeType: "application/json" },
  });
  const result = await model.generateContent(`Prompt:\n"""${text}"""`);
  return JSON.parse(result.response.text());
}

async function getNextQuestion(originalPrompt, history, rejectedQuestions = []) {
  const model = genAI.getGenerativeModel({
    model: "gemini-2.5-flash",
    systemInstruction: QUESTION_SYSTEM,
    generationConfig: { responseMimeType: "application/json" },
  });
  const historyText = history.length
    ? "\n\nConversation so far:\n" + history.map((h) => `Q: ${h.q}\nA: ${h.a}`).join("\n\n")
    : "";
  const rejectedText = rejectedQuestions.length
    ? "\n\nDo NOT ask these — already rejected by the user:\n" + rejectedQuestions.map((q) => `- ${q}`).join("\n")
    : "";
  const result = await model.generateContent(`Original prompt:\n"""${originalPrompt}"""${historyText}${rejectedText}`);
  return JSON.parse(result.response.text());
}

async function runOptimize(originalPrompt, history, refinements) {
  const qa = history.map((h) => `Q: ${h.q}\nA: ${h.a}`).join("\n\n");
  const refineCtx = refinements.length
    ? "\n\nRefinement requests:\n" + refinements.map((r, i) => `${i + 1}. ${r}`).join("\n")
    : "";
  const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash", systemInstruction: OPTIMIZE_SYSTEM });
  const result = await model.generateContent(
    `Original prompt:\n"""${originalPrompt}"""\n\nConversation:\n${qa}${refineCtx}`
  );
  const text         = result.response.text();
  const promptMatch  = text.match(/OPTIMIZED PROMPT:\s*([\s\S]*?)(?=FEEDBACK\/CHANGES:|$)/);
  const changesMatch = text.match(/FEEDBACK\/CHANGES:\s*([\s\S]*?)$/);
  return {
    optimizedPrompt: promptMatch  ? promptMatch[1].trim()  : text.trim(),
    changes:         changesMatch ? changesMatch[1].trim() : null,
  };
}

// ── Input helper ──────────────────────────────────────────────────────────────

function ask(rl, promptText) {
  return new Promise((resolve) => {
    process.stdout.write(promptText);
    rl.question("", resolve);
  });
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const args      = process.argv.slice(2);
  const effortIdx = args.findIndex((a) => a === "-e" || a === "--effort");
  let effort      = "m";
  if (effortIdx !== -1 && args[effortIdx + 1]) {
    effort = args[effortIdx + 1].toLowerCase();
    args.splice(effortIdx, 2);
  }
  const EFFORT_MAP  = { l: 2, m: 5, h: 10 };
  const MAX_ANSWERED = EFFORT_MAP[effort] ?? 5;

  let userPrompt = args.join(" ").trim();
  const rl       = readline.createInterface({ input: process.stdin, output: process.stdout });

  banner();

  if (!userPrompt) {
    console.log(g("  Enter your prompt"));
    console.log();
    userPrompt = (await ask(rl, C.green + "  ›  " + C.reset)).trim();
    console.log();
    if (!userPrompt) {
      console.error(g("  No prompt provided."));
      rl.close();
      process.exit(1);
    }
  }

  showOriginalPrompt(userPrompt);
  console.log();
  process.stdout.write(g("  Scoring your prompt...\n"));
  const originalScores = await scorePrompt(userPrompt);
  console.log();
  showScores(originalScores);
  console.log();

  console.log(g("  Asking questions to sharpen this up..."));
  console.log();

  const history           = [];
  const rejectedQuestions = [];

  while (history.length < MAX_ANSWERED) {
    const { question, options, done } = await getNextQuestion(userPrompt, history, rejectedQuestions);
    if (done && history.length > 0) break;

    rule();
    console.log();
    console.log(g(`  Q${history.length + 1}`) + "  " + gb(question));
    console.log();

    options.forEach((opt, idx) =>
      console.log(g(`    ${idx + 1}.  `) + g(opt))
    );
    console.log(g(`    ${options.length + 1}.  Something else...`));
    console.log(g(`         r   new question`));

    const raw     = await ask(rl, C.green + "\n  ›  " + C.reset);
    const trimmed = raw.trim();
    const lower   = trimmed.toLowerCase();

    if (lower === "r") {
      rejectedQuestions.push(question);
      console.log(g("\n  getting a new question...\n"));
      continue;
    }

    const picked = parseInt(trimmed, 10);
    let answer;
    if (picked >= 1 && picked <= options.length) {
      answer = options[picked - 1];
    } else if (picked === options.length + 1) {
      answer = (await ask(rl, C.green + "  ›  " + C.reset)).trim();
    } else {
      answer = trimmed;
    }

    console.log(g("\n  ✓  " + answer + "\n"));
    history.push({ q: question, a: answer });
  }

  const refinements = [];

  while (true) {
    process.stdout.write(g("\n  Optimizing...\n"));
    const { optimizedPrompt, changes } = await runOptimize(userPrompt, history, refinements);

    process.stdout.write(g("  Scoring...\n"));
    const newScores = await scorePrompt(optimizedPrompt);

    showResult(optimizedPrompt, changes, originalScores, newScores);

    const choice = await ask(
      rl,
      C.green + "  [r] refine   [s] done\n\n  ›  " + C.reset
    );

    if (choice.trim().toLowerCase() !== "r") break;

    console.log();
    const note = (await ask(rl, C.green + "  what to change?  ›  " + C.reset)).trim();
    if (note) {
      refinements.push(note);
      console.log(g("\n  ✓  " + note + "\n"));
    }
  }

  rl.close();
  console.log();
}

main().catch((err) => {
  console.error(g("  error:  ") + err.message);
  process.exit(1);
});
