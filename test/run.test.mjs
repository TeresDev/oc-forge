// End-to-end tests of the run/task state machine in a real git repository, driven through the
// same CLI the agents use.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { forge, git, makeRepo, samplePlan, writeFiles } from "./helpers.mjs";

function newRunWithPlan(dir, plan = samplePlan()) {
  const created = forge(dir, ["run", "new", "--goal", "Sum helper"]);
  assert.equal(created.code, 0, created.stderr);
  const { runId, planPath } = created.json;
  fs.writeFileSync(path.join(dir, planPath), JSON.stringify(plan, null, 2));
  return { runId, planPath };
}

test("happy path: plan → accept → build → verify → commit → complete → finish", () => {
  const dir = makeRepo();
  const { runId } = newRunWithPlan(dir);
  assert.match(fs.readFileSync(path.join(dir, ".git/info/exclude"), "utf8"), /^\.forge\/$/m, ".forge is git-excluded");

  assert.equal(forge(dir, ["plan", "validate", runId]).code, 0);
  const accepted = forge(dir, ["plan", "accept", runId]);
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.equal(accepted.json.branch, `forge/${runId}`);
  assert.equal(git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim(), `forge/${runId}`);
  assert.equal(accepted.json.next.action, "build");
  assert.deepEqual(accepted.json.next.tasks, ["T1"], "T2 waits for its dependency");

  // T1
  const started = forge(dir, ["task", "start", runId, "T1", "--json"]);
  assert.equal(started.code, 0, started.stderr);
  const brief = fs.readFileSync(path.join(dir, started.json.briefPath), "utf8");
  assert.match(brief, /## Your one job\nCreate src\/sum\.js exporting a sum\(a, b\) function\./);
  assert.match(brief, /task check .* T1/);
  assert.match(brief, /- `src\/sum\.js`/);

  // Starting a second task while one is in flight is refused (maxParallelBuilders = 1).
  assert.notEqual(forge(dir, ["task", "start", runId, "T2"]).code, 0);

  writeFiles(dir, { "src/sum.js": "export function sum(a, b) { return a + b; }\n" });
  const dry = forge(dir, ["task", "check", runId, "T1"]);
  assert.equal(dry.code, 0, dry.stdout);
  assert.equal(dry.json.mechanical, "pass");
  assert.equal(forge(dir, ["run", "status", runId, "--json"]).json.tasks.T1.status, "building", "check records nothing");

  const verified = forge(dir, ["task", "verify", runId, "T1"]);
  assert.equal(verified.code, 0, verified.stdout);
  assert.deepEqual(verified.json.changedFiles, ["src/sum.js"]);
  const verdict = forge(dir, ["task", "verdict", runId, "T1"]);
  assert.equal(verdict.json.status, "verified");
  assert.equal(verdict.json.next, "commit");
  assert.equal(forge(dir, ["task", "next", runId]).json.action, "commit");
  const committed = forge(dir, ["task", "commit", runId, "T1"]);
  assert.equal(committed.code, 0, committed.stderr);
  assert.match(git(dir, "log", "-1", "--format=%B"), /^forge\(T1\): Create sum helper/);
  assert.match(git(dir, "log", "-1", "--format=%B"), /Forge-Run: /);

  // T2
  assert.deepEqual(committed.json.next.tasks, ["T2"]);
  forge(dir, ["task", "start", runId, "T2"]);
  writeFiles(dir, { "test/sum.test.js": 'import { test } from "node:test";\nimport assert from "node:assert";\nimport { sum } from "../src/sum.js";\ntest("sum", () => assert.equal(sum(2, 3), 5));\n', "package.json": '{"type":"module"}\n' });
  // package.json is outside T2's file list → scope violation.
  let v = forge(dir, ["task", "verify", runId, "T2"]);
  assert.equal(v.json.mechanical, "fail");
  assert.match(v.json.scopeProblems.join(), /outside the task's file list: package\.json/);
  assert.equal(forge(dir, ["task", "verdict", runId, "T2"]).json.next, "retry");

  // Retry: the new brief carries the failure.
  const retry = forge(dir, ["task", "start", runId, "T2"]);
  assert.match(retry.stdout, /Previous attempts FAILED/);
  assert.match(retry.stdout, /package\.json/);
  fs.rmSync(path.join(dir, "package.json"));
  fs.renameSync(path.join(dir, "test/sum.test.js"), path.join(dir, "test/sum.test.mjs"));
  // Wrong file name → file missing + out of scope.
  v = forge(dir, ["task", "verify", runId, "T2"]);
  assert.equal(v.json.mechanical, "fail");
  fs.renameSync(path.join(dir, "test/sum.test.mjs"), path.join(dir, "test/sum.test.js"));
  fs.writeFileSync(path.join(dir, "test/sum.test.js"), fs.readFileSync(path.join(dir, "test/sum.test.js"), "utf8").replace('"../src/sum.js"', '"../src/sum.mjs"'));
  fs.renameSync(path.join(dir, "src/sum.js"), path.join(dir, "src/sum.mjs")); // break it on purpose
  forge(dir, ["task", "verdict", runId, "T2"]);
  fs.renameSync(path.join(dir, "src/sum.mjs"), path.join(dir, "src/sum.js"));

  // Third (last) attempt: do it right.
  forge(dir, ["task", "start", runId, "T2"]);
  fs.writeFileSync(path.join(dir, "test/sum.test.js"), 'import { test } from "node:test";\nimport assert from "node:assert";\nimport { sum } from "../src/sum.js";\ntest("sum", () => assert.equal(sum(2, 3), 5));\n');
  writeFiles(dir, { "package.json": '{"type":"module"}\n' });
  git(dir, "add", "package.json");
  git(dir, "commit", "-qm", "operator adds package.json"); // outside Forge, before verification
  v = forge(dir, ["task", "verify", runId, "T2"]);
  assert.equal(v.json.mechanical, "pass", JSON.stringify(v.json, null, 2));
  assert.equal(forge(dir, ["task", "verdict", runId, "T2"]).json.status, "verified");
  forge(dir, ["task", "commit", runId, "T2"]);
  assert.equal(forge(dir, ["task", "next", runId]).json.action, "complete");

  const rv = forge(dir, ["run", "verify", runId]);
  assert.equal(rv.code, 0, rv.stdout);
  const fin = forge(dir, ["run", "finish", runId]);
  assert.equal(fin.json.status, "complete");
  const report = fs.readFileSync(path.join(dir, fin.json.report), "utf8");
  assert.match(report, /\| T2 \| Test sum helper \| done \| 3 \|/);
  assert.match(report, /Failed attempts/);
  assert.match(forge(dir, ["run", "status"]).stdout, /complete/, "status falls back to the latest finished run");
});

test("a task that fails every attempt becomes blocked and blocks its dependents", () => {
  const dir = makeRepo();
  const { runId } = newRunWithPlan(dir);
  forge(dir, ["plan", "accept", runId]);
  for (let i = 0; i < 3; i++) {
    assert.equal(forge(dir, ["task", "start", runId, "T1"]).code, 0);
    forge(dir, ["task", "verify", runId, "T1"]);
    forge(dir, ["task", "verdict", runId, "T1"]);
  }
  const next = forge(dir, ["task", "next", runId]).json;
  assert.equal(next.action, "blocked");
  assert.deepEqual(next.tasks.sort(), ["T1", "T2"]);
  assert.match(next.message, /T2 \(depends on blocked T1\)/);
  assert.notEqual(forge(dir, ["task", "start", runId, "T1"]).code, 0);
});

test("review criteria must be judged before a verdict, and a failed judgement fails the task", () => {
  const dir = makeRepo();
  const plan = samplePlan();
  plan.tasks[0].acceptance.push({ id: "T1-AC2", description: "sum has no side effects such as logging", check: { type: "review" } });
  const { runId } = newRunWithPlan(dir, plan);
  forge(dir, ["plan", "accept", runId]);
  forge(dir, ["task", "start", runId, "T1"]);
  writeFiles(dir, { "src/sum.js": "export function sum(a, b) { console.log(a); return a + b; }\n" });
  const v = forge(dir, ["task", "verify", runId, "T1"]);
  assert.deepEqual(v.json.pendingReview, ["T1-AC2"]);
  assert.match(v.json.next, /task judge/);
  const early = forge(dir, ["task", "verdict", runId, "T1"]);
  assert.notEqual(early.code, 0);
  assert.match(early.stderr, /not judged yet: T1-AC2/);
  assert.notEqual(forge(dir, ["task", "judge", runId, "T1", "T1-AC1", "pass", "--reason", "x"]).code, 0, "machine criteria cannot be judged");
  assert.notEqual(forge(dir, ["task", "judge", runId, "T1", "T1-AC2", "pass"]).code, 0, "a reason is required");
  forge(dir, ["task", "judge", runId, "T1", "T1-AC2", "fail", "--reason", "src/sum.js:1 calls console.log"]);
  const verdict = forge(dir, ["task", "verdict", runId, "T1"]).json;
  assert.equal(verdict.status, "failed");
  assert.match(verdict.failures.join(), /console\.log/);
});

test("accept refuses a dirty tree and an invalid plan", () => {
  const dir = makeRepo();
  const { runId, planPath } = newRunWithPlan(dir);
  writeFiles(dir, { "notes.txt": "wip" });
  const dirty = forge(dir, ["plan", "accept", runId]);
  assert.notEqual(dirty.code, 0);
  assert.match(dirty.stderr, /uncommitted changes \(notes\.txt\)/);
  fs.rmSync(path.join(dir, "notes.txt"));
  const bad = samplePlan();
  bad.tasks[0].objective = "Do one thing. Then another.";
  fs.writeFileSync(path.join(dir, planPath), JSON.stringify(bad));
  const invalid = forge(dir, ["plan", "accept", runId]);
  assert.notEqual(invalid.code, 0);
  assert.match(invalid.stderr, /PLAN INVALID/);
  // Tooling directories never count as dirty.
  writeFiles(dir, { ".opencode/agents/x.md": "x" });
  fs.writeFileSync(path.join(dir, planPath), JSON.stringify(samplePlan()));
  assert.equal(forge(dir, ["plan", "accept", runId]).code, 0);
});

test("resume requeues tasks left in flight", () => {
  const dir = makeRepo();
  const { runId } = newRunWithPlan(dir);
  forge(dir, ["plan", "accept", runId]);
  forge(dir, ["task", "start", runId, "T1"]);
  const r = forge(dir, ["run", "resume"]);
  assert.deepEqual(r.json.requeued, ["T1"]);
  assert.equal(r.json.next.action, "build");
  assert.equal(forge(dir, ["run", "status", runId, "--json"]).json.tasks.T1.status, "failed");
});

test("plan amend appends validated tasks to an accepted plan", () => {
  const dir = makeRepo();
  const { runId } = newRunWithPlan(dir);
  forge(dir, ["plan", "accept", runId]);
  const amendment = [
    {
      id: "I1",
      title: "Document sum",
      objective: "Add a JSDoc comment to sum.",
      files: { create: [], modify: ["src/sum.js"], read: [] },
      dependsOn: ["T1"],
      instructions: ["Add /** Adds two numbers. */ above sum."],
      acceptance: [{ id: "I1-AC1", description: "sum has a JSDoc comment above it", check: { type: "file_contains", path: "src/sum.js", pattern: "/\\*\\*" } }],
    },
  ];
  fs.writeFileSync(path.join(dir, "amend.json"), JSON.stringify(amendment));
  const dry = forge(dir, ["plan", "amend", runId, "amend.json", "--dry-run"]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(forge(dir, ["plan", "show", runId]).json.tasks.length, 2, "dry run changes nothing");
  assert.equal(forge(dir, ["plan", "amend", runId, "amend.json"]).code, 0);
  assert.equal(forge(dir, ["plan", "show", runId]).json.tasks.length, 3);
  assert.equal(forge(dir, ["run", "status", runId, "--json"]).json.tasks.I1.status, "pending");
  const again = forge(dir, ["plan", "amend", runId, "amend.json"]);
  assert.match(again.stderr, /already in the plan: I1/);
});

test("builder-reported failure counts as an attempt", () => {
  const dir = makeRepo();
  const { runId } = newRunWithPlan(dir);
  forge(dir, ["plan", "accept", runId]);
  forge(dir, ["task", "start", runId, "T1"]);
  const f = forge(dir, ["task", "fail", runId, "T1", "--reason", "src/ is read-only"]);
  assert.equal(f.json.next, "retry");
  assert.match(forge(dir, ["task", "start", runId, "T1"]).stdout, /builder reported: src\/ is read-only/);
});

test("CLI errors are reported on stderr with a non-zero exit", () => {
  const dir = makeRepo();
  const r = forge(dir, ["task", "start", "nope", "T1"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Run "nope" not found/);
  assert.equal(forge(dir, ["frobnicate"]).code, 1);
  assert.match(forge(dir, ["run", "new", "--goal", "../../etc"]).json.runId, /^\d{8}-\d{6}-etc$/);
});

test("fast path: next --start, builder self-check reused by finish (verify + verdict + commit), critic on by default, skipped for small plans in auto mode", () => {
  const dir = makeRepo();
  const plan = samplePlan();
  // Count how often T2's command check really runs (the counter lives in .forge/, which is not part of the code).
  plan.tasks[1].acceptance[0].check.run = "node -e \"require('fs').appendFileSync('.forge/check-runs','x')\" && node --test test/sum.test.js";
  const { runId } = newRunWithPlan(dir, plan);
  assert.equal(forge(dir, ["plan", "validate", runId, "--json"]).json.critique, "required", "critic on by default");
  fs.writeFileSync(path.join(dir, "forge.json"), JSON.stringify({ plan: { critique: "auto" } }));
  const v = forge(dir, ["plan", "validate", runId, "--json"]);
  assert.equal(v.json.critique, "skip", "auto: a 2-task plan skips the critic");
  assert.equal(forge(dir, ["plan", "accept", runId]).code, 0);

  const n1 = forge(dir, ["task", "next", runId, "--start"]);
  assert.equal(n1.json.action, "build");
  assert.equal(n1.json.started[0].id, "T1");
  assert.match(n1.json.started[0].builderPrompt, /^Execute the Forge task brief at .*T1/);
  writeFiles(dir, { "src/sum.js": "export function sum(a, b) {\n  return a + b;\n}\n" });
  const f1 = forge(dir, ["task", "finish", runId, "T1"]);
  assert.equal(f1.code, 0, f1.stderr);
  assert.equal(f1.json.status, "done");
  assert.match(f1.json.commit, /^[0-9a-f]{40}$/);
  assert.equal(f1.json.next.action, "build");

  const n2 = forge(dir, ["task", "next", runId, "--start"]);
  assert.deepEqual(n2.json.started.map((t) => t.id), ["T2"]);
  writeFiles(dir, { "test/sum.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from '../src/sum.js';\ntest('sum', () => assert.equal(sum(2, 3), 5));\n" });
  const runs = () => (fs.existsSync(path.join(dir, ".forge/check-runs")) ? fs.readFileSync(path.join(dir, ".forge/check-runs"), "utf8").length : 0);
  assert.equal(forge(dir, ["task", "check", runId, "T2"]).code, 0);
  assert.equal(runs(), 1);
  // Code changed after the self-check → the check runs again; unchanged → reused.
  fs.appendFileSync(path.join(dir, "test/sum.test.js"), "// tidy\n");
  const f2 = forge(dir, ["task", "finish", runId, "T2"]);
  assert.equal(f2.json.status, "done", f2.stdout);
  assert.equal(runs(), 2, "changed code is re-checked");
  assert.equal(f2.json.next.action, "complete");
  const rv = forge(dir, ["run", "verify", runId]);
  assert.equal(rv.json.status, "pass");
  assert.deepEqual(rv.json.integration, { needed: false, reason: "no origin remote" }, "no Azure DevOps remote → no integrator");
  git(dir, "remote", "add", "origin", "https://dev.azure.com/org/Shop/_git/shop");
  assert.equal(forge(dir, ["run", "verify", runId]).json.integration.needed, true);
  const verify = JSON.parse(fs.readFileSync(path.join(dir, `.forge/runs/${runId}/tasks/T2/verify-1.json`), "utf8"));
  assert.ok(!verify.results[0].reused);
});

test("finish reuses an unchanged self-check, and hands review criteria to the verifier", () => {
  const dir = makeRepo();
  const plan = samplePlan();
  plan.tasks = [plan.tasks[0]];
  plan.tasks[0].acceptance.push(
    { id: "T1-AC2", description: "sum.js runs under node", check: { type: "command", run: "node -e \"require('fs').appendFileSync('.forge/check-runs','x')\" && node src/sum.js", expectExit: 0 } },
    { id: "T1-AC3", description: "The function has no side effects", check: { type: "review" } },
  );
  const { runId } = newRunWithPlan(dir, plan);
  assert.equal(forge(dir, ["plan", "accept", runId]).code, 0);
  forge(dir, ["task", "next", runId, "--start"]);
  writeFiles(dir, { "src/sum.js": "export function sum(a, b) {\n  return a + b;\n}\n" });
  forge(dir, ["task", "check", runId, "T1"]);
  const runs = () => fs.readFileSync(path.join(dir, ".forge/check-runs"), "utf8").length;
  assert.equal(runs(), 1);
  const f = forge(dir, ["task", "finish", runId, "T1"]);
  assert.equal(f.code, 0, f.stderr);
  assert.equal(f.json.status, "needs-review");
  assert.deepEqual(f.json.pendingReview, ["T1-AC3"]);
  assert.equal(runs(), 1, "unchanged code: the self-check result was reused");
  const rec = JSON.parse(fs.readFileSync(path.join(dir, `.forge/runs/${runId}/tasks/T1/verify-1.json`), "utf8"));
  assert.equal(rec.results.find((r) => r.id === "T1-AC2").reused, true);
  assert.equal(forge(dir, ["task", "judge", runId, "T1", "T1-AC3", "pass", "--reason", "pure function, src/sum.js:2"]).code, 0);
  const done = forge(dir, ["task", "finish", runId, "T1"]);
  assert.equal(done.json.status, "done", done.stdout);
});

test("large plans can be written in batches with plan append", () => {
  const dir = makeRepo();
  const created = forge(dir, ["run", "new", "--goal", "Sum helper"]);
  const { runId, planPath } = created.json;
  const full = samplePlan();
  assert.match(forge(dir, ["plan", "append", runId], JSON.stringify([full.tasks[0]])).stderr, /Write .*plan\.json first/);
  fs.writeFileSync(path.join(dir, planPath), JSON.stringify({ ...full, tasks: [] }));
  const a = forge(dir, ["plan", "append", runId], JSON.stringify([full.tasks[0]]));
  assert.deepEqual([a.json.added, a.json.total], [["T1"], 1]);
  assert.match(forge(dir, ["plan", "append", runId], JSON.stringify([full.tasks[0]])).stderr, /already in the plan: T1/);
  assert.equal(forge(dir, ["plan", "append", runId], JSON.stringify([full.tasks[1]])).json.total, 2);
  assert.equal(forge(dir, ["plan", "validate", runId]).code, 0);
  assert.equal(forge(dir, ["plan", "accept", runId]).code, 0);
  assert.match(forge(dir, ["plan", "append", runId], JSON.stringify([{ id: "T9" }])).stderr, /already accepted/);
});

test("lean plans: the brief carries the goal, stack and the task's own contracts only", async () => {
  const dir = makeRepo();
  const plan = samplePlan();
  plan.contracts = [
    { id: "C1", name: "sum", owner: "T1", definition: "export function sum(a: number, b: number): number in src/sum.js" },
    { id: "C2", name: "unrelated", owner: "T1", definition: "UNRELATED_CONTRACT_TEXT" },
  ];
  plan.tasks[1].uses = ["C1"];
  const { runId } = newRunWithPlan(dir, plan);
  assert.equal(forge(dir, ["plan", "accept", runId]).code, 0);

  const t1 = forge(dir, ["task", "start", runId, "T1", "--json"]);
  const brief1 = fs.readFileSync(path.join(dir, t1.json.briefPath), "utf8");
  assert.match(brief1, /## Why\nProvide a sum helper with tests/);
  assert.match(brief1, /## Contracts you must provide\n[^\n]*\n- \*\*C1 sum\*\*: export function sum\(a: number, b: number\): number in src\/sum\.js/);
  assert.doesNotMatch(brief1, /Contracts you can rely on/);
  assert.match(brief1, /- Stack: node/);

  const { normalizePlan } = await import("../forge/lib/plan.mjs");
  const { renderBrief } = await import("../forge/lib/run.mjs");
  const { cfg } = await import("./helpers.mjs");
  const p = normalizePlan(plan);
  const brief2 = renderBrief({ root: dir, runId, plan: p, task: p.tasks[1], ts: { attempts: 1, history: [] }, cfg: cfg() });
  assert.match(brief2, /## Contracts you can rely on\n[^\n]*\n- \*\*C1 sum\*\*/);
  assert.doesNotMatch(brief2, /Contracts you must provide/);
  assert.doesNotMatch(brief2, /UNRELATED_CONTRACT_TEXT/);
});

test("a plan without contracts gets no contract headings in its briefs", () => {
  const dir = makeRepo();
  const { runId } = newRunWithPlan(dir);
  assert.equal(forge(dir, ["plan", "accept", runId]).code, 0);
  const t1 = forge(dir, ["task", "start", runId, "T1", "--json"]);
  const brief = fs.readFileSync(path.join(dir, t1.json.briefPath), "utf8");
  assert.doesNotMatch(brief, /Contracts you/);
});

test("plan patch edits single tasks and contracts while planning, and validates", () => {
  const dir = makeRepo();
  const { runId, planPath } = newRunWithPlan(dir);
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, planPath), "utf8"));
  const titleBefore = read().tasks[1].title;

  // Replace one field of T2 only; add a contract.
  const r1 = forge(dir, ["plan", "patch", runId], JSON.stringify({
    tasks: { T2: { instructions: ["Assert sum(2, 3) === 5 in test/sum.test.js."], uses: ["C1"] } },
    contracts: { C1: { name: "sum", owner: "T1", definition: "export function sum(a, b) in src/sum.js" } },
  }));
  assert.equal(r1.code, 0, r1.stdout + r1.stderr);
  assert.match(r1.stdout, /PLAN VALID/);
  const p1 = read();
  assert.deepEqual(p1.tasks[1].instructions, ["Assert sum(2, 3) === 5 in test/sum.test.js."]);
  assert.equal(p1.tasks[1].title, titleBefore);
  assert.deepEqual(p1.contracts, [{ id: "C1", name: "sum", owner: "T1", definition: "export function sum(a, b) in src/sum.js" }]);

  // An invalid patch is reported (exit 1) and stays applied so the planner can keep fixing.
  const r2 = forge(dir, ["plan", "patch", runId], JSON.stringify({ tasks: { T2: { uses: ["C9"] } } }));
  assert.equal(r2.code, 1);
  assert.match(r2.stdout, /no contract C9/);
  assert.deepEqual(read().tasks[1].uses, ["C9"]);

  // --dry-run validates without saving; null removes.
  const r3 = forge(dir, ["plan", "patch", runId, "--dry-run"], JSON.stringify({ tasks: { T2: null }, contracts: { C1: null } }));
  assert.equal(read().tasks.length, 2, "dry run saved nothing");
  assert.equal(r3.code, 0, r3.stdout);
  const r4 = forge(dir, ["plan", "patch", runId], JSON.stringify({ tasks: { T2: null } }));
  assert.equal(r4.code, 0, r4.stdout + r4.stderr);
  assert.deepEqual(read().tasks.map((t) => t.id), ["T1"]);

  // show --task gives one task with its contracts.
  forge(dir, ["plan", "patch", runId], JSON.stringify({ tasks: { T1: { uses: [] } } }));
  const shown = forge(dir, ["plan", "show", runId, "--task", "T1"]);
  assert.equal(shown.code, 0, shown.stderr);
  assert.equal(shown.json.task.id, "T1");
  assert.deepEqual(shown.json.contracts.map((c) => c.id), ["C1"]);
});

test("plan patch is refused once the plan is accepted", () => {
  const dir = makeRepo();
  const { runId } = newRunWithPlan(dir);
  assert.equal(forge(dir, ["plan", "accept", runId]).code, 0);
  const r = forge(dir, ["plan", "patch", runId], JSON.stringify({ tasks: { T1: { title: "x" } } }));
  assert.notEqual(r.code, 0);
  assert.match(r.stderr + r.stdout, /plan patch works while planning; use plan amend or plan revise after the plan is accepted/);
});

test("an accepted plan with an old over-budget pending task can still be amended (the budget checks only new tasks)", () => {
  const dir = makeRepo();
  const plan = samplePlan();
  const { runId, planPath } = newRunWithPlan(dir, plan);
  assert.equal(forge(dir, ["plan", "accept", runId]).code, 0);
  // Simulate a plan accepted before the budget existed: T2 is pending with long instructions.
  const file = path.join(dir, planPath);
  const accepted = JSON.parse(fs.readFileSync(file, "utf8"));
  accepted.tasks[1].instructions = ["b".repeat(1500)];
  fs.writeFileSync(file, JSON.stringify(accepted));
  const ok = [{ id: "I1", title: "Doc", objective: "Add a JSDoc comment to sum.", files: { create: [], modify: ["src/sum.js"], read: [] }, dependsOn: ["T1"],
    instructions: ["Add a JSDoc comment above sum."], acceptance: [{ id: "I1-AC1", description: "sum has a JSDoc comment above it", check: { type: "file_contains", path: "src/sum.js", pattern: "/\\*\\*" } }] }];
  fs.writeFileSync(path.join(dir, "amend.json"), JSON.stringify(ok));
  const r = forge(dir, ["plan", "amend", runId, "amend.json", "--dry-run"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const long = [{ ...ok[0], id: "I2", instructions: ["c".repeat(1300)], acceptance: [{ ...ok[0].acceptance[0], id: "I2-AC1" }] }];
  fs.writeFileSync(path.join(dir, "amend2.json"), JSON.stringify(long));
  const bad = forge(dir, ["plan", "amend", runId, "amend2.json", "--dry-run"]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stdout + bad.stderr, /I2\)\.instructions: 1300 chars/);
});

test("plan patch keeps ids intact and rejects lists or unknown keys", () => {
  const dir = makeRepo();
  const { runId, planPath } = newRunWithPlan(dir);
  const r1 = forge(dir, ["plan", "patch", runId], JSON.stringify({ tasks: { T5: { id: "T1", title: "x" } } }));
  assert.equal(r1.code, 1);
  const ids = JSON.parse(fs.readFileSync(path.join(dir, planPath), "utf8")).tasks.map((t) => t.id);
  assert.deepEqual(ids, ["T1", "T2", "T5"], "the key is the id; a conflicting id field is ignored");
  const r2 = forge(dir, ["plan", "patch", runId], JSON.stringify({ tasks: [{ id: "T9" }] }));
  assert.notEqual(r2.code, 0);
  assert.match(r2.stderr, /"tasks" must be an object keyed by task id/);
  const r3 = forge(dir, ["plan", "patch", runId], JSON.stringify({ goal: "x" }));
  assert.notEqual(r3.code, 0);
  assert.match(r3.stderr, /only "tasks" and "contracts"/);
});

test("a retry may fix a file an earlier task wrote when the checks fail in it (instead of stalling)", () => {
  const dir = makeRepo();
  const plan = samplePlan();
  // T2's check fails with an error that points into T1's file (as a type check across files would).
  plan.tasks[1].acceptance = [{ id: "T2-AC1", description: "The project check passes for both files", check: { type: "command", run: "node check.mjs", expectExit: 0 } }];
  const { runId } = newRunWithPlan(dir, plan);
  writeFiles(dir, { "check.mjs": "import fs from 'node:fs';\nif (fs.readFileSync('src/sum.js','utf8').includes('BROKEN')) { console.error('src/sum.js:1: error: sum is broken'); process.exit(1); }\n" });
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "check script");
  assert.equal(forge(dir, ["plan", "accept", runId]).code, 0);

  // T1 passes its own check but leaves something only T2's check catches.
  forge(dir, ["task", "start", runId, "T1"]);
  writeFiles(dir, { "src/sum.js": "export function sum(a, b) { return a + b; } // BROKEN\n" });
  forge(dir, ["task", "verify", runId, "T1"]);
  assert.equal(forge(dir, ["task", "verdict", runId, "T1"]).json.status, "verified");
  assert.equal(forge(dir, ["task", "commit", runId, "T1"]).code, 0);

  // T2, attempt 1: fails in T1's file.
  forge(dir, ["task", "start", runId, "T2"]);
  writeFiles(dir, { "test/sum.test.js": "import { sum } from '../src/sum.js';\n" });
  forge(dir, ["task", "verify", runId, "T2"]);
  const v1 = forge(dir, ["task", "verdict", runId, "T2"]);
  assert.equal(v1.json.status, "failed");
  assert.deepEqual(forge(dir, ["run", "status", runId, "--json"]).json.tasks.T2.repairs, ["src/sum.js"]);

  // Attempt 2: the brief allows the repair, and changing src/sum.js is in scope.
  const s2 = forge(dir, ["task", "start", runId, "T2", "--json"]);
  const brief = fs.readFileSync(path.join(dir, s2.json.briefPath), "utf8");
  assert.match(brief, /## Files from earlier tasks you may fix\n[^\n]*\n- `src\/sum\.js`/);
  writeFiles(dir, { "src/sum.js": "export function sum(a, b) { return a + b; }\n" });
  const v2 = forge(dir, ["task", "verify", runId, "T2"]);
  assert.deepEqual(v2.json.scopeProblems, []);
  assert.equal(forge(dir, ["task", "verdict", runId, "T2"]).json.status, "verified");
});

test("files named in a failure that no done task wrote are not opened up", () => {
  const dir = makeRepo();
  const plan = samplePlan();
  plan.tasks[0].acceptance = [{ id: "T1-AC1", description: "The project check passes for the helper", check: { type: "command", run: "node -e \"console.error('README.md:1 broken'); process.exit(1)\"", expectExit: 0 } }];
  const { runId } = newRunWithPlan(dir, plan);
  assert.equal(forge(dir, ["plan", "accept", runId]).code, 0);
  forge(dir, ["task", "start", runId, "T1"]);
  writeFiles(dir, { "src/sum.js": "export function sum(a, b) { return a + b; }\n" });
  forge(dir, ["task", "verify", runId, "T1"]);
  assert.equal(forge(dir, ["task", "verdict", runId, "T1"]).json.status, "failed");
  assert.equal(forge(dir, ["run", "status", runId, "--json"]).json.tasks.T1.repairs, undefined);
});
