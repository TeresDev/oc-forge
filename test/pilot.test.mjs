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
  assert.match(r.launch[0].prompt, /forge(\.mjs)? plan patch/, "fixes are patches, not rewrites");
  assert.match(r.launch[0].prompt, /do not rewrite the plan file/);

  // Valid plan → critic (on by default). Critic says revise → planner revises → critic again → approve → accept.
  fs.writeFileSync(planFile, JSON.stringify(samplePlan()));
  r = advance(dir, runId);
  assert.deepEqual(agents(r), ["forge-plan-critic"]);
  forge(dir, ["plan", "critique", runId], JSON.stringify({ verdict: "revise", issues: [{ taskId: "T2", severity: "blocking", problem: "The test check passes on an empty file", suggestion: "expect '# pass 1'" }] }));
  r = advance(dir, runId);
  assert.deepEqual(agents(r), ["forge-planner"]);
  assert.match(r.launch[0].prompt, /Revise .*plan-critic issues[\s\S]*T2: The test check passes on an empty file \(suggestion: expect '# pass 1'\)/);
  assert.match(r.launch[0].prompt, /plan patch/);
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

// ------------------------------------------------------------------ address review

/** An address-review run driven up to the integrator's push: a clone of a local "origin" with PR branch feature/sum. */
function addressRunToPush({ skills = false } = {}) {
  const seed = makeRepo({ "src/sum.js": SUM });
  const origin = path.join(path.dirname(seed), `origin-${path.basename(seed)}.git`);
  git(seed, "init", "-q", "--bare", "-b", "main", origin);
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "-q", "origin", "main", "main:feature/sum");
  const dir = `${seed}-me`;
  git(path.dirname(seed), "clone", "-q", origin, dir);
  fs.writeFileSync(path.join(dir, "forge.json"), JSON.stringify({ plan: { critique: "never" }, ...(skills ? { azureDevOps: { via: "skills" } } : {}) }));
  git(dir, "add", "forge.json");
  git(dir, "commit", "-qm", "config");
  git(dir, "push", "-q", "origin", "HEAD:feature/sum");

  // A bare PR id needs an Azure DevOps origin to know the repository.
  const bare = forge(dir, ["advance", "--address", "77"]);
  assert.equal(bare.json.stop, true);
  assert.match(bare.json.reason, /Pass the PR's URL/);

  let r = forge(dir, ["advance", "--address", "https://dev.azure.com/org/P/_git/r/pullrequest/77"]).json;
  const runId = r.runId;
  const runDir = path.join(dir, ".forge/runs", runId);
  assert.equal(r.phase, "fetch");
  assert.deepEqual(r.fetch.map((f) => [f.tool, f.args]), [
    ["repo_pull_request", { action: "get", repositoryId: "r", pullRequestId: 77, project: "P" }],
    ["repo_pull_request_thread", { action: "list", repositoryId: "r", pullRequestId: 77, project: "P" }],
  ]);
  if (skills) {
    assert.match(r.then, /Azure DevOps CLI skill[\s\S]*no Azure DevOps MCP server[\s\S]*raw JSON output[\s\S]*saveTo/);
    assert.doesNotMatch(r.then, /older servers/);
    assert.deepEqual(r.fetch.map((f) => f.op), ["get the pull request", "list the pull request's comment threads"]);
  } else assert.match(r.then, /Call both Azure DevOps tools/);
  fs.writeFileSync(path.join(runDir, "pr.json"), JSON.stringify({ pullRequestId: 77, title: "Sum", sourceRefName: "refs/heads/feature/sum", targetRefName: "refs/heads/main", repository: { id: "repo-guid", name: "r", project: { name: "P" } } }));
  fs.writeFileSync(path.join(runDir, "threads-raw.json"), JSON.stringify([
    { id: 1, status: "active", threadContext: { filePath: "/src/sum.js", rightFileStart: { line: 2 } }, comments: [{ id: 1, author: { displayName: "Ana" }, content: "Reject non-numbers.", commentType: "text" }] },
    { id: 2, status: "active", comments: [{ id: 1, author: { displayName: "Ben" }, content: "Use reduce?", commentType: "text" }] },
  ]));
  // Checked out the PR branch; the planner is told about the threads.
  r = advance(dir, runId);
  assert.deepEqual(agents(r), ["forge-planner"]);
  assert.match(r.launch[0].prompt, /address-review run for PR 77[\s\S]*threads\.md/);
  assert.equal(git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim(), "feature/sum");
  assert.ok(r.notes.some((n) => /2 open thread/.test(n)));

  const plan = samplePlan();
  plan.tasks = [{ ...plan.tasks[0], id: "T1", files: { create: [], modify: ["src/sum.js"], read: [] }, source: { type: "thread", threadId: 1 } }];
  plan.tasks[0].instructions = ["Make sum throw a TypeError for non-numbers."];
  plan.tasks[0].acceptance = [{ id: "T1-AC1", description: "sum.js throws a TypeError for non-numbers", check: { type: "file_contains", path: "src/sum.js", pattern: "TypeError" } }];
  plan.replies = [{ threadId: 2, answer: "Two arguments only, so a + b is clearer.", status: "Closed" }];
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify(plan));
  r = advance(dir, runId);
  assert.deepEqual(r.launch.map((l) => [l.agent, l.taskId]), [["forge-builder", "T1"]]);
  assert.equal(git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim(), "feature/sum", "no new branch in address mode");

  // Built → run checks pass → the integrator is asked to push (no review in address mode).
  writeFiles(dir, { "src/sum.js": "export function sum(a, b) {\n  if (typeof a !== 'number') throw new TypeError('numbers');\n  return a + b;\n}\n" });
  r = advance(dir, runId);
  assert.deepEqual(agents(r), ["forge-integrator"]);
  assert.match(r.launch[0].prompt, /address mode.*push the PR branch `feature\/sum`/);
  return { dir, runId, origin };
}

test("advance --address: fetch PR + threads → checkout → plan → build → push → replies → finish", () => {
  const { dir, runId, origin } = addressRunToPush();
  git(dir, "push", "-q", "origin", "feature/sum"); // the integrator pushes
  let r = advance(dir, runId);
  assert.equal(r.phase, "reply");
  assert.deepEqual(r.reply.map((x) => [x.threadId, x.args.status, x.args.action]), [[1, "Fixed", "reply"], [2, "Closed", "reply"]]);
  assert.match(r.reply[0].args.content, /Addressed in `[0-9a-f]{8}`/);
  assert.match(r.then, /address record .* ; … ; .*advance/);
  forge(dir, ["address", "record", runId, "1", "ok"]);
  forge(dir, ["address", "record", runId, "2", "failed:timeout"]);
  r = advance(dir, runId);
  assert.equal(r.done, true, JSON.stringify(r).slice(0, 500));
  assert.equal(r.summary.status, "complete");
  assert.equal(r.summary.pr, 77);
  assert.ok(r.summary.notes.some((n) => /Replied on 1 of 2 thread\(s\); failed: 2 \(failed:timeout\)/.test(n)), r.summary.notes.join("\n"));
  assert.match(git(origin, "log", "-1", "--format=%s", "feature/sum"), /^forge\(T1\)/);
});

test("advance --address never posts replies for fixes that are not on origin", () => {
  const { dir, runId } = addressRunToPush();
  const r = advance(dir, runId); // the integrator did not push
  assert.equal(r.done, true);
  assert.equal(r.phase, undefined);
  assert.ok(r.summary.notes.some((n) => /were not pushed to origin\/feature\/sum[\s\S]*no replies were posted/.test(n)));
});

test("advance --address with azureDevOps.via = skills: the same flow, told to use the user's CLI skill, never MCP tools", () => {
  const { dir, runId } = addressRunToPush({ skills: true });
  git(dir, "push", "-q", "origin", "feature/sum");
  const r = advance(dir, runId);
  assert.equal(r.phase, "reply");
  assert.match(r.then, /Azure DevOps CLI skill[\s\S]*reply on thread `threadId`[\s\S]*exactly `args.content`[\s\S]*address record/);
  assert.doesNotMatch(r.then, /repo_pull_request_thread_write|older servers/);
});
