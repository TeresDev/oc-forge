#!/usr/bin/env node
// Real-model benchmark: runs `/forge <idea>` through a real OpenCode binary on a small sample project, with a real
// model (default: Claude Haiku via ANTHROPIC_API_KEY), and reports wall time per phase, model calls, tokens and the
// outcome (tasks done, tests passing, review result). Nothing leaves this machine except the model calls.
//
//   ANTHROPIC_API_KEY=... node test/bench/real-run.mjs [--model anthropic/claude-haiku-5-5] [--planner <model>] [--main <model>] [--forge <oc-forge checkout>]
//                                                     [--opencode <bin>] [--out <dir>] [--key-file <file>] [--label name]
//
// Everything runs in a throwaway folder with its own OpenCode config/data dirs; your own OpenCode setup is not used.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { collectRunUsage } from "../../forge/lib/usage.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]?.startsWith("--") ? true : all[i + 1] ?? true]] : acc), []),
);
const MODEL = args.model ?? "anthropic/claude-haiku-5-5";
const PLANNER = args.planner ?? MODEL;
// The orchestrating `forge` agent: pinned here, otherwise OpenCode uses its own default (often a free model).
const MAIN = args.main ?? MODEL;
const FORGE_SRC = path.resolve(args.forge ?? REPO);
const BIN = args.opencode ?? process.env.OPENCODE_BIN ?? "opencode";
const LABEL = args.label ?? path.basename(FORGE_SRC);
const OUT = path.resolve(args.out ?? fs.mkdtempSync(path.join(os.tmpdir(), "forge-bench-")));
fs.mkdirSync(OUT, { recursive: true }); // --out may name a folder that doesn't exist yet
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

// The commit the run starts from (projects may use main, master or anything else).
const BASE_SHA = sh(work, "git", ["rev-parse", "HEAD"]).trim();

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
console.log(`[${LABEL}] running /forge with ${MODEL} (planner ${PLANNER}, orchestrator ${MAIN}) in ${work}`);
const t0 = Date.now();
const result = await new Promise((resolve) => {
  const runArgs = V2
    ? ["run", "--standalone", "--agent", "forge", "--model", MAIN, "--format", "json", IDEA]
    : ["run", "--dir", work, "--command", "forge", "--model", MAIN, "--format", "json", IDEA];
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

// ---- tokens and cost per agent across every session (orchestrator + all subagents), read the same way Forge's
// report does (forge/lib/usage.mjs of this checkout), so the benchmark and `report.md` always agree.
const usageRun = collectRunUsage({ root: work, since: new Date(t0 - 60_000).toISOString(), until: new Date().toISOString(), opencode: BIN, env });
const u = usageRun.ok ? usageRun.usage : null;
const calls = u
  ? {
      total: u.total.messages,
      byAgent: Object.fromEntries(Object.entries(u.byAgent).map(([a, v]) => [a, v.messages])),
      costByAgent: Object.fromEntries(Object.entries(u.byAgent).map(([a, v]) => [a, Math.round(v.cost * 10000) / 10000])),
      tokens: { input: u.total.input, output: u.total.output, cacheRead: u.total.cacheRead, cacheWrite: u.total.cacheWrite },
      cost: Math.round(u.total.cost * 1000) / 1000,
      sessions: u.sessions,
      unreadable: u.unreadable,
    }
  : { total: 0, byAgent: {}, costByAgent: {}, tokens: {}, cost: 0, sessions: 0, error: usageRun.reason };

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
  commits: sh(work, "git", ["log", "--oneline", `${BASE_SHA}..HEAD`]).trim().split("\n").filter(Boolean),
  out: OUT,
};
fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
