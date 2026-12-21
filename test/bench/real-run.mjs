#!/usr/bin/env node
// Real-model benchmark: runs `/forge <idea>` through a real OpenCode binary on a small sample project, with a real
// model (default: Claude Haiku via ANTHROPIC_API_KEY), and reports wall time per phase, model calls, tokens and the
// outcome (tasks done, tests passing, review result). Nothing leaves this machine except the model calls.
//
//   ANTHROPIC_API_KEY=... node test/bench/real-run.mjs [--model anthropic/claude-haiku-5-5] [--planner <model>] [--forge <oc-forge checkout>]
//                                                     [--opencode <bin>] [--out <dir>] [--key-file <file>] [--label name]
//
// Everything runs in a throwaway folder with its own OpenCode config/data dirs; your own OpenCode setup is not used.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]?.startsWith("--") ? true : all[i + 1] ?? true]] : acc), []),
);
const MODEL = args.model ?? "anthropic/claude-haiku-5-5";
const PLANNER = args.planner ?? MODEL;
const FORGE_SRC = path.resolve(args.forge ?? REPO);
const BIN = args.opencode ?? process.env.OPENCODE_BIN ?? "opencode";
const LABEL = args.label ?? path.basename(FORGE_SRC);
const OUT = path.resolve(args.out ?? fs.mkdtempSync(path.join(os.tmpdir(), "forge-bench-")));
const DEFAULT_IDEA =
  "Add an applyDiscount(total, percent) function to src/cart.js that returns the total reduced by percent, rounded to " +
  "2 decimals, and throws a RangeError when percent is below 0 or above 100. Export it next to cartTotal and add " +
  "node:test tests for a normal discount, 0%, 100% and both invalid cases in test/discount.test.js.";
// --project <git repo> runs on your own (committed) project instead of the sample shop; --idea-file <file> for the idea.
const IDEA = args["idea-file"] ? fs.readFileSync(path.resolve(args["idea-file"]), "utf8").trim() : (args.idea ?? DEFAULT_IDEA);

const key = args["key-file"] ? fs.readFileSync(path.resolve(args["key-file"]), "utf8").trim() : process.env.ANTHROPIC_API_KEY;
if ([MODEL, PLANNER].some((m) => m.startsWith("anthropic/")) && !key) {
  console.error("Set ANTHROPIC_API_KEY (or pass --key-file <file>) for the Anthropic model.");
  process.exit(2);
}

const sh = (cwd, cmd, a, env) => {
  const r = spawnSync(cmd, a, { cwd, encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`${cmd} ${a.join(" ")}: ${r.stderr || r.stdout}`);
  return r.stdout;
};

// ---- project: the sample shop, or a copy of --project
// --in-place: work directly in --project (OpenCode's opencode.json is git-excluded there, not committed).
const IN_PLACE = Boolean(args["in-place"]) && Boolean(args.project);
const work = IN_PLACE ? path.resolve(args.project) : path.join(OUT, "project");
const git = (...a) => sh(work, "git", ["-c", "user.email=bench@forge", "-c", "user.name=Forge Bench", ...a]);
if (IN_PLACE) {
  fs.mkdirSync(OUT, { recursive: true });
} else if (args.project) {
  sh(OUT, "git", ["clone", "-q", path.resolve(args.project), work]);
  git("config", "user.email", "bench@forge");
  git("config", "user.name", "Forge Bench");
} else {
  fs.mkdirSync(path.join(work, "src"), { recursive: true });
  fs.mkdirSync(path.join(work, "test"), { recursive: true });
  const files = {
    "package.json": JSON.stringify({ name: "shop", version: "1.0.0", type: "commonjs", scripts: { test: "node --test" } }, null, 2) + "\n",
    "src/cart.js":
      "/** Sum of price * quantity over the cart lines, rounded to 2 decimals. */\nfunction cartTotal(lines) {\n  const total = lines.reduce((sum, l) => sum + l.price * l.quantity, 0);\n  return Math.round(total * 100) / 100;\n}\n\nmodule.exports = { cartTotal };\n",
    "test/cart.test.js":
      "const { test } = require('node:test');\nconst assert = require('node:assert/strict');\nconst { cartTotal } = require('../src/cart.js');\n\ntest('cartTotal sums lines', () => {\n  assert.equal(cartTotal([{ price: 2.5, quantity: 2 }, { price: 1, quantity: 3 }]), 8);\n});\n",
    "AGENTS.md": "# Shop\nCommonJS, Node 20, tests with node:test (`npm test`). Functions get a short JSDoc comment.\n",
    ".gitignore": "node_modules/\n",
  };
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(work, f), c);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "bench@forge");
  git("config", "user.name", "Forge Bench");
  git("add", "-A");
  git("commit", "-qm", "shop");
}

// ---- isolated OpenCode
const env = { ...process.env, FORGE_MEMORY: "off", FORGE_OPENCODE_BIN: BIN, OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_LSP_DOWNLOAD: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1", PWD: work };
// Room to write after thinking: adaptive-thinking models can otherwise spend the whole output budget reasoning.
if (args["output-max"]) env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX = String(args["output-max"]);
if (key) env.ANTHROPIC_API_KEY = key;
for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
  env[k] = path.join(OUT, "oc", k.toLowerCase());
  fs.mkdirSync(env[k], { recursive: true });
}
// Non-interactive run: anything not explicitly allowed by an agent's permissions is denied rather than prompting.
fs.writeFileSync(path.join(work, "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", autoupdate: false, share: "disabled" }, null, 2));
if (IN_PLACE) {
  const ex = path.join(work, ".git", "info", "exclude");
  if (!fs.readFileSync(ex, "utf8").includes("/opencode.json")) fs.appendFileSync(ex, "\n/opencode.json\n");
} else {
  git("add", "opencode.json");
  git("commit", "-qm", "opencode config");
}
const inst = spawnSync(process.execPath, [path.join(FORGE_SRC, "bin/oc-forge.mjs"), "install", "--model", MODEL, "--planner", PLANNER], { cwd: work, env, encoding: "utf8" });
if (inst.status !== 0) throw new Error(`install failed: ${inst.stderr || inst.stdout}`);
// `opencode run` is one non-interactive turn: nobody can answer Forge's questions, so the planner decides instead
// (pass --ask to see where a run would have stopped to ask).
if (!args.ask) {
  const f = path.join(work, ".opencode", "forge", "forge.json");
  const c = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {};
  c.plan = { ...(c.plan ?? {}), askUser: false };
  fs.writeFileSync(f, JSON.stringify(c, null, 2));
}

// OpenCode 2.x: `run` has no --dir/--command (it runs in cwd; the forge agent takes the idea directly), and the CLI
// uses a shared background service unless --standalone, which would ignore this run's private config dirs.
const versionOut = spawnSync(BIN, ["--version"], { cwd: work, env, encoding: "utf8" });
const V2 = Number(/(\d+)\./.exec(String(versionOut.stdout))?.[1] ?? 1) >= 2;

// ---- run /forge
console.log(`[${LABEL}] running /forge with ${MODEL} (planner ${PLANNER}) in ${work}`);
const t0 = Date.now();
const result = await new Promise((resolve) => {
  const runArgs = V2 ? ["run", "--standalone", "--agent", "forge", "--format", "json", IDEA] : ["run", "--dir", work, "--command", "forge", "--format", "json", IDEA];
  const child = spawn(BIN, runArgs, { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const timer = setTimeout(() => child.kill("SIGKILL"), Number(args.timeout ?? 90 * 60) * 1000);
  child.on("close", (code) => {
    clearTimeout(timer);
    resolve({ code, out, err });
  });
});
const wallSec = (Date.now() - t0) / 1000;
fs.writeFileSync(path.join(OUT, "opencode-stdout.jsonl"), result.out);
fs.writeFileSync(path.join(OUT, "opencode-stderr.txt"), result.err);

// ---- model calls and tokens across every session (orchestrator + all subagents), from OpenCode's own storage
const calls = { total: 0, byAgent: {}, costByAgent: {}, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 };
const exp = spawnSync(BIN, ["session", "list", "--format", "json", ...(V2 ? ["--standalone"] : [])], { cwd: work, env, encoding: "utf8" });
let sessions = [];
try {
  sessions = JSON.parse(exp.stdout);
} catch {
  /* older OpenCode */
}
// `session list` shows root sessions only; subagent sessions are found through each task tool call's sessionId.
const queue = sessions.map((s) => s.id);
const seen = new Set();
while (queue.length) {
  const id = queue.shift();
  if (seen.has(id)) continue;
  seen.add(id);
  // Export to a file: OpenCode truncates large exports written to a pipe.
  const tmp = path.join(OUT, `export-${id}.json`);
  const fd = fs.openSync(tmp, "w");
  spawnSync(BIN, V2 ? ["session", "export", id, "--standalone"] : ["export", id], { cwd: work, env, stdio: ["ignore", fd, "ignore"] });
  fs.closeSync(fd);
  const text = fs.readFileSync(tmp, "utf8");
  fs.rmSync(tmp, { force: true });
  let data;
  try {
    data = JSON.parse(text.slice(text.indexOf("{")));
  } catch {
    continue;
  }
  for (const m of data.messages ?? []) {
    for (const p of m.parts ?? []) {
      const child = p.type === "tool" ? p.state?.metadata?.sessionId : null;
      if (child) queue.push(child);
    }
  }
  for (const m of data.messages ?? []) {
    if (m.info?.role !== "assistant") continue;
    const steps = (m.parts ?? []).filter((p) => p.type === "step-finish");
    const n = Math.max(1, steps.length);
    calls.total += n;
    const agent = m.info.agent ?? m.info.mode ?? "?";
    calls.byAgent[agent] = (calls.byAgent[agent] ?? 0) + n;
    const t = m.info.tokens ?? {};
    calls.tokens.input += t.input ?? 0;
    calls.tokens.output += t.output ?? 0;
    calls.tokens.cacheRead += t.cache?.read ?? 0;
    calls.tokens.cacheWrite += t.cache?.write ?? 0;
    calls.cost += m.info.cost ?? 0;
    calls.costByAgent[agent] = Math.round(((calls.costByAgent[agent] ?? 0) + (m.info.cost ?? 0)) * 10000) / 10000;
  }
}
calls.sessions = seen.size;
calls.cost = Math.round(calls.cost * 1000) / 1000;

// ---- Forge's own timeline
const runsDir = path.join(work, ".forge/runs");
const runId = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).sort().at(-1) : null;
const events = runId ? fs.readFileSync(path.join(runsDir, runId, "events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const state = runId ? JSON.parse(fs.readFileSync(path.join(runsDir, runId, "state.json"), "utf8")) : null;
const at = (type, last = false) => {
  const list = events.filter((e) => e.type === type);
  const e = last ? list.at(-1) : list[0];
  return e ? Date.parse(e.ts) : null;
};
const secs = (a, b) => (a && b ? Math.round((b - a) / 100) / 10 : null);
const created = at("run.created") ?? t0;
const accepted = at("plan.accepted");
const lastTask = Math.max(...events.filter((e) => e.type.startsWith("task.")).map((e) => Date.parse(e.ts)), 0) || null;
const finished = at("run.finished", true) ?? Date.now();
const tests = spawnSync("npm", ["test", "--silent"], { cwd: work, encoding: "utf8" });
const reviewMeta = (() => {
  const id = state?.reviews?.[0];
  const f = id && path.join(work, ".forge/reviews", id, "meta.json");
  return f && fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
})();
const report = {
  label: LABEL,
  model: MODEL,
  planner: PLANNER,
  forge: FORGE_SRC,
  exitCode: result.code,
  wallSec: Math.round(wallSec),
  phases: {
    startToPlanAccepted: secs(t0, accepted),
    build: secs(accepted, lastTask),
    integrateReviewFinish: secs(lastTask, finished),
  },
  modelCalls: calls,
  tasks: state ? Object.fromEntries(Object.entries(state.tasks).map(([id, t]) => [id, { status: t.status, attempts: t.attempts }])) : null,
  critiques: events.filter((e) => e.type === "plan.critique").length,
  runStatus: state?.status ?? "no run",
  review: reviewMeta ? { status: reviewMeta.status, counts: reviewMeta.counts } : null,
  testsPass: tests.status === 0,
  commits: sh(work, "git", ["log", "--oneline", "main..HEAD"]).trim().split("\n").filter(Boolean),
  out: OUT,
};
fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
