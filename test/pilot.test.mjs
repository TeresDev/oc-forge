// `forge advance`: the whole run driven by one command, with the test playing every agent's part.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { forge, git, makeRepo, samplePlan, writeFiles } from "./helpers.mjs";

const SUM = "export function sum(a, b) {\n  return a + b;\n}\n";
const SUM_TEST = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from '../src/sum.js';\ntest('sum', () => assert.equal(sum(2, 3), 5));\n";
const advance = (dir, runId) => {
  const r = forge(dir, ["advance", runId]);
  assert.ok(r.json, `advance printed JSON: ${r.stdout}${r.stderr}`);
  return r.json;
};
const agents = (r) => (r.launch ?? []).map((l) => l.agent);

test("advance drives plan → critique (revise, approve) → build (with a BLOCKED retry) → run checks → review → fix task → finish", () => {
  const dir = makeRepo();
  git(dir, "commit", "--allow-empty", "-qm", "base");
  const start = forge(dir, ["advance", "--goal", "Provide a sum helper with tests", "--context", "Use ES modules."]);
  const runId = start.json.runId;
  assert.equal(start.json.phase, "plan");
  assert.deepEqual(agents(start.json), ["forge-planner"]);
  assert.match(start.json.launch[0].prompt, /Goal: Provide a sum helper with tests\nUse ES modules\.\nWrite the plan JSON to `\.forge\/runs\/.+\/plan\.json`/);
  assert.match(start.json.then, /ONE message[\s\S]*advance/);

  // Planner writes an invalid plan → advance asks the planner to fix it, with the errors.
  const planFile = path.join(dir, ".forge/runs", runId, "plan.json");
  const bad = samplePlan();
  bad.tasks[0].objective = "Do it properly. Then more.";
  fs.writeFileSync(planFile, JSON.stringify(bad));
  let r = advance(dir, runId);
  assert.deepEqual(agents(r), ["forge-planner"]);
  assert.match(r.launch[0].prompt, /Fix these validation errors/);

  // Valid plan → critic (on by default). Critic says revise → planner revises → critic again → approve → accept.
  fs.writeFileSync(planFile, JSON.stringify(samplePlan()));
  r = advance(dir, runId);
  assert.deepEqual(agents(r), ["forge-plan-critic"]);
  forge(dir, ["plan", "critique", runId], JSON.stringify({ verdict: "revise", issues: [{ taskId: "T2", severity: "blocking", problem: "The test check passes on an empty file", suggestion: "expect '# pass 1'" }] }));
  r = advance(dir, runId);
  assert.deepEqual(agents(r), ["forge-planner"]);
  assert.match(r.launch[0].prompt, /Revise .*plan-critic issues[\s\S]*T2: The test check passes on an empty file \(suggestion: expect '# pass 1'\)/);
  const revised = samplePlan();
  revised.tasks[1].acceptance.push({ id: "T2-AC2", description: "The test file asserts the result of sum(2, 3)", check: { type: "file_contains", path: "test/sum.test.js", pattern: "sum\\(2, 3\\)" } });
  fs.writeFileSync(planFile, JSON.stringify(revised));
  r = advance(dir, runId);
  assert.deepEqual(agents(r), ["forge-plan-critic"]);
  forge(dir, ["plan", "critique", runId], JSON.stringify({ verdict: "approve", issues: [] }));

  // Accepted; T1's builder is launched straight away.
  r = advance(dir, runId);
  assert.equal(r.phase, "build");
  assert.deepEqual(r.launch.map((l) => [l.agent, l.taskId]), [["forge-builder", "T1"]]);
  assert.equal(git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim(), `forge/${runId}`);

  // The builder gives up once; the orchestrator records it and advances (one shell command).
  assert.equal(forge(dir, ["task", "fail", runId, "T1", "--reason", "brief unclear"]).code, 0);
  r = advance(dir, runId);
  assert.deepEqual(r.launch.map((l) => l.taskId), ["T1"], "T1 handed out again");
  assert.match(fs.readFileSync(path.join(dir, r.launch[0].prompt.split("brief at ")[1]), "utf8"), /brief unclear/);

  // Builder does T1 → advance verifies + commits it and launches T2's builder in the same call.
  writeFiles(dir, { "src/sum.js": SUM });
  r = advance(dir, runId);
  assert.deepEqual(r.launch.map((l) => [l.agent, l.taskId]), [["forge-builder", "T2"]]);
  assert.match(git(dir, "log", "-1", "--format=%s"), /^forge\(T1\)/);

  // T2 done → run-level checks (no Azure DevOps remote → no integrator) → review prepared → all lenses launched at once.
  writeFiles(dir, { "test/sum.test.js": SUM_TEST });
  r = advance(dir, runId);
  assert.equal(r.phase, "review", JSON.stringify(r).slice(0, 800));
  assert.deepEqual(agents(r).sort(), ["forge-review-consistency", "forge-review-risk", "forge-review-standards", "forge-review-tests"]);
  assert.ok(!agents(r).includes("forge-integrator"));
  const reviewId = r.launch[0].prompt.match(/Review id: (\S+)/)[1];

  // Three lenses submit; risk finds a P1 in sum.js; tests never submits → relaunched once, alone.
  for (const lens of ["standards", "consistency"]) forge(dir, ["review", "add", reviewId, "--lens", lens], "[]");
  forge(dir, ["review", "add", reviewId, "--lens", "risk"], JSON.stringify([{ file: "src/sum.js", line: 2, endLine: 2, severity: "critical", confidence: "high", category: "error-handling", title: "sum accepts strings and concatenates them", detail: "sum('2', 3) returns '23' instead of rejecting non-numbers." }]));
  r = advance(dir, runId);
  assert.deepEqual(agents(r), ["forge-review-tests"]);

  // Still missing → ranked anyway (noted); the P1 becomes fix task F1-1, which is built right away.
  r = advance(dir, runId);
  assert.equal(r.phase, "build");
  assert.deepEqual(r.launch.map((l) => l.taskId), ["F1-1"]);
  assert.ok(r.notes.some((n) => /without findings from: tests/.test(n)));
  assert.ok(r.notes.some((n) => /became fix tasks \(F1-1\)/.test(n)));

  // The fix task has a review criterion → after the builder, advance asks for the verifier.
  writeFiles(dir, { "src/sum.js": "export function sum(a, b) {\n  if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError('numbers only');\n  return a + b;\n}\n" });
  r = advance(dir, runId);
  assert.deepEqual(r.launch.map((l) => [l.agent, l.taskId]), [["forge-verifier", "F1-1"]]);
  forge(dir, ["task", "judge", runId, "F1-1", "F1-1-AC1", "pass", "--reason", "src/sum.js:2 rejects non-numbers"]);
  forge(dir, ["task", "verdict", runId, "F1-1"]);

  // Fix committed → run checks again → second review round → nothing new to fix (max rounds) → finish.
  r = advance(dir, runId);
  assert.equal(r.phase, "review");
  const review2 = r.launch[0].prompt.match(/Review id: (\S+)/)[1];
  assert.notEqual(review2, reviewId);
  for (const l of r.launch) forge(dir, ["review", "add", review2, "--lens", l.prompt.match(/--lens (\w+)/)[1]], "[]");
  r = advance(dir, runId);
  assert.equal(r.done, true, JSON.stringify(r));
  assert.equal(r.summary.status, "complete");
  assert.deepEqual(r.summary.tasks, { done: 3, total: 3, blocked: [] });
  assert.equal(r.summary.runChecks, "PASS");
  assert.equal(r.summary.review.reviewId, review2);
  assert.match(r.summary.report, /report\.md$/);
  assert.match(r.then, /Reply to the user/);
  assert.equal(r.summary.commits.length, 3);
  assert.ok(r.summary.notes.some((n) => /without findings from: tests/.test(n)), "notes from earlier advance calls reach the summary");
  assert.match(r.summary.commits[0], /^[0-9a-f]+ forge\(F1-1\)/);
  // Advancing a finished run just repeats the summary.
  assert.equal(advance(dir, runId).summary.status, "complete");
});

test("advance stops with a reason when the plan can't be accepted (dirty tree)", () => {
  const dir = makeRepo();
  const start = forge(dir, ["advance", "--goal", "Provide a sum helper with tests"]);
  const runId = start.json.runId;
  const plan = samplePlan();
  fs.writeFileSync(path.join(dir, ".forge/runs", runId, "plan.json"), JSON.stringify(plan));
  fs.writeFileSync(path.join(dir, "forge.json"), JSON.stringify({ plan: { critique: "never" } }));
  writeFiles(dir, { "notes.txt": "uncommitted\n" });
  const r = forge(dir, ["advance", runId]);
  assert.equal(r.code, 1);
  assert.equal(r.json.stop, true);
  assert.match(r.json.reason, /uncommitted changes/);
});

test("a planner attempt that saved nothing gets a write-early, batch-by-batch retry prompt", () => {
  const dir = makeRepo();
  const first = forge(dir, ["advance", "--goal", "Provide a sum helper with tests"]).json;
  assert.doesNotMatch(first.launch[0].prompt, /previous planning attempt/);
  const retry = advance(dir, first.runId);
  assert.deepEqual(agents(retry), ["forge-planner"]);
  assert.match(retry.launch[0].prompt, /previous planning attempt ran out of output[\s\S]*"tasks": \[\][\s\S]*plan append/);
});

// ------------------------------------------------------------------ asking the user

/** A repo with forge.json committed (so the tree is clean) and a run whose planner prompt has been handed out. */
function startRun(config = {}) {
  const dir = makeRepo();
  fs.writeFileSync(path.join(dir, "forge.json"), JSON.stringify(config));
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "config");
  const runId = forge(dir, ["advance", "--goal", "Provide a sum helper with tests"]).json.runId;
  return { dir, runId, planFile: path.join(dir, ".forge/runs", runId, "plan.json") };
}

test("planner questions go to the user; the answer goes back to the planner", () => {
  const { dir, runId, planFile } = startRun();
  const skeleton = { ...samplePlan(), tasks: [], questions: [{ question: "Should sum accept strings?", why: "Changes T1's checks", default: "no" }] };
  fs.writeFileSync(planFile, JSON.stringify(skeleton));
  let r = advance(dir, runId);
  assert.equal(r.phase, "question");
  assert.deepEqual(r.questions, [{ id: "Q1", question: "Should sum accept strings?", context: "Changes T1's checks", default: "no" }]);
  assert.match(r.then, /END YOUR TURN[\s\S]*answer .*FORGE_TEXT/);
  // Advancing again without an answer repeats the question instead of guessing.
  assert.equal(advance(dir, runId).phase, "question");
  assert.equal(forge(dir, ["answer", runId], "").code, 1, "empty answers are refused");
  const a = forge(dir, ["answer", runId], "Numbers only; throw a TypeError for strings.\n");
  assert.equal(a.code, 0, a.stderr);
  r = advance(dir, runId);
  assert.deepEqual(agents(r), ["forge-planner"]);
  assert.match(r.launch[0].prompt, /Should sum accept strings\?[\s\S]*Numbers only; throw a TypeError for strings\.[\s\S]*remove the `questions` field/);
  assert.match(r.launch[0].prompt, /answers\.md/);
  assert.match(fs.readFileSync(path.join(dir, ".forge/runs", runId, "answers.md"), "utf8"), /Should sum accept strings\?[\s\S]*Numbers only/);
  // Planner finishes the plan → critic.
  fs.writeFileSync(planFile, JSON.stringify(samplePlan()));
  assert.deepEqual(agents(advance(dir, runId)), ["forge-plan-critic"]);
  assert.equal(forge(dir, ["answer", runId], "late").code, 1, "no open question any more");
});

test("critic issues that need the user are asked at once; issues the planner can't resolve are asked after the rounds", () => {
  const { dir, runId, planFile } = startRun();
  fs.writeFileSync(planFile, JSON.stringify(samplePlan()));
  assert.deepEqual(agents(advance(dir, runId)), ["forge-plan-critic"]);
  forge(dir, ["plan", "critique", runId], JSON.stringify({ verdict: "revise", issues: [{ severity: "blocking", problem: "The goal does not say whether sum handles floats", needsUser: true, question: "Must sum round floats?", suggestion: "no rounding" }] }));
  let r = advance(dir, runId);
  assert.equal(r.phase, "question");
  assert.deepEqual(r.questions, [{ id: "Q1", question: "Must sum round floats?", context: "The goal does not say whether sum handles floats", default: "no rounding" }]);
  forge(dir, ["answer", runId], "No rounding.");
  r = advance(dir, runId);
  assert.match(r.launch[0].prompt, /answered the open plan issues[\s\S]*No rounding\./);
  // The planner revises; the critic still objects (not a user question) → one planner round is left after an answer,
  // then the user decides instead of the run going ahead with the open issue.
  fs.writeFileSync(planFile, JSON.stringify(samplePlan()));
  assert.deepEqual(agents(advance(dir, runId)), ["forge-plan-critic"]);
  forge(dir, ["plan", "critique", runId], JSON.stringify({ verdict: "revise", issues: [{ taskId: "T2", severity: "blocking", problem: "T2's check passes on an empty test file" }] }));
  r = advance(dir, runId);
  assert.equal(r.phase, "question");
  assert.equal(r.questions[0].taskId, "T2");
});

test("with plan.askUser false nothing is asked: the planner decides and open issues are accepted", () => {
  const { dir, runId, planFile } = startRun({ plan: { askUser: false } });
  fs.writeFileSync(planFile, JSON.stringify({ ...samplePlan(), tasks: [], questions: ["Should sum accept strings?"] }));
  let r = advance(dir, runId);
  assert.deepEqual(agents(r), ["forge-planner"]);
  assert.match(r.launch[0].prompt, /user is not available[\s\S]*suggested default/);
  fs.writeFileSync(planFile, JSON.stringify(samplePlan()));
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(agents(advance(dir, runId)), ["forge-plan-critic"]);
    forge(dir, ["plan", "critique", runId], JSON.stringify({ verdict: "revise", issues: [{ severity: "blocking", problem: "Needs a decision on floats", needsUser: true }] }));
    r = advance(dir, runId);
    if (i === 0) {
      assert.match(r.launch[0].prompt, /cannot be asked: decide/);
      fs.writeFileSync(planFile, JSON.stringify(samplePlan()));
    }
  }
  assert.equal(r.phase, "build");
  assert.ok(r.notes.some((n) => /Accepted with 1 open plan-critic issue/.test(n)));
});

test("a task that fails every attempt is put to the user, and the planner revises it with the answer", () => {
  const { dir, runId, planFile } = startRun({ plan: { critique: "never" } });
  fs.writeFileSync(planFile, JSON.stringify(samplePlan()));
  let r = advance(dir, runId);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(r.launch.map((l) => l.taskId), ["T1"]);
    forge(dir, ["task", "fail", runId, "T1", "--reason", "the brief names a file that does not exist"]);
    r = advance(dir, runId);
  }
  assert.equal(r.phase, "question");
  assert.equal(r.questions[0].taskId, "T1");
  assert.match(r.questions[0].question, /failed all 3 attempts \(T2 wait on it\)/);
  assert.match(r.questions[0].context, /names a file that does not exist/);
  forge(dir, ["answer", runId], "Put it in src/sum.js and export it as a named export.");
  r = advance(dir, runId);
  assert.equal(r.phase, "revise");
  assert.match(r.launch[0].prompt, /named export[\s\S]*revise\.json[\s\S]*plan revise .* --dry-run/);
  // The planner writes the revised task; advance applies it and hands T1 out again with a clean slate.
  const t1 = samplePlan().tasks[0];
  t1.instructions = ["Create src/sum.js with `export function sum(a, b) { return a + b; }` (a named export)."];
  fs.writeFileSync(path.join(dir, ".forge/runs", runId, "revise.json"), JSON.stringify([t1]));
  assert.equal(forge(dir, ["plan", "revise", runId, `.forge/runs/${runId}/revise.json`, "--dry-run"]).code, 0);
  r = advance(dir, runId);
  assert.deepEqual(r.launch.map((l) => l.taskId), ["T1"]);
  assert.ok(r.notes.some((n) => /Revised task\(s\) T1/.test(n)));
  const brief = fs.readFileSync(path.join(dir, r.launch[0].prompt.split("brief at ")[1]), "utf8");
  assert.match(brief, /attempt 1 of 3/);
  assert.match(brief, /named export/);
  assert.doesNotMatch(brief, /Previous attempts FAILED/);
  // Done tasks can't be revised.
  writeFiles(dir, { "src/sum.js": SUM });
  advance(dir, runId);
  const again = forge(dir, ["plan", "revise", runId, `.forge/runs/${runId}/revise.json.none`]);
  assert.equal(again.code, 1);
  fs.writeFileSync(path.join(dir, "rev.json"), JSON.stringify([t1]));
  assert.match(forge(dir, ["plan", "revise", runId, "rev.json"]).stderr, /done or in progress/);
});

test("generated files are in scope and committed with the task, however many there are", () => {
  const { dir, runId, planFile } = startRun({ plan: { critique: "never" } });
  const plan = samplePlan();
  plan.tasks = [plan.tasks[0]];
  plan.tasks[0].files.create.push("tools/render.sh");
  plan.tasks[0].files.generated = ["assets/sprites/**"];
  plan.tasks[0].instructions.push("Run `sh tools/render.sh` to generate assets/sprites/*.txt.");
  fs.writeFileSync(planFile, JSON.stringify(plan));
  let r = advance(dir, runId);
  const brief = fs.readFileSync(path.join(dir, r.launch[0].prompt.split("brief at ")[1]), "utf8");
  assert.match(brief, /Generated \(any file[\s\S]*assets\/sprites\/\*\*/);
  const sprites = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`assets/sprites/frame_${String(i).padStart(4, "0")}.txt`, `${i}\n`]));
  writeFiles(dir, { "src/sum.js": SUM, "tools/render.sh": "echo render\n", ...sprites, "assets/other/stray.txt": "x\n" });
  r = advance(dir, runId);
  // The stray file outside the glob fails the scope check; the retry without it passes.
  assert.deepEqual(r.launch.map((l) => l.taskId), ["T1"]);
  assert.match(fs.readFileSync(path.join(dir, r.launch[0].prompt.split("brief at ")[1]), "utf8"), /outside the task's file list: assets\/other\/stray\.txt/);
  fs.rmSync(path.join(dir, "assets/other"), { recursive: true });
  r = advance(dir, runId);
  assert.notEqual(r.phase, "build", JSON.stringify(r).slice(0, 400));
  const committed = git(dir, "ls-files", "assets/sprites").trim().split("\n");
  assert.equal(committed.length, 400);
  assert.match(git(dir, "log", "-1", "--format=%s", "--", "assets/sprites"), /^forge\(T1\)/);
});
