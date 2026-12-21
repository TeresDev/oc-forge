import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { computePriority, dedupeAndRank, existingFingerprints, isDuplicate } from "../forge/lib/review.mjs";
import { forge, git, makeRepo, samplePlan, tmpDir, writeFiles } from "./helpers.mjs";

const PAD = Array.from({ length: 12 }, (_, i) => `// padding ${i + 1}`).join("\n") + "\n";
const API_BEFORE = `const db = require("./db");\n\nmodule.exports = function list(req, res) {\n  res.json([]);\n};\n` + PAD;
const API_AFTER = `const db = require("./db");\n\nmodule.exports = async function getOrder(req, res) {\n  const rows = await db.query("SELECT * FROM orders WHERE id = " + req.query.id);\n  res.json(rows[0]);\n};\n` + PAD;

/** origin (bare) + a PR branch "feature/orders" + a separate clone sitting on main. */
function prFixture() {
  const work = makeRepo({ "src/api.js": API_BEFORE, "src/db.js": "module.exports = {};\n" });
  const origin = path.join(tmpDir(), "origin.git");
  git(work, "init", "-q", "--bare", "-b", "main", origin);
  git(work, "remote", "add", "origin", origin);
  git(work, "push", "-q", "origin", "main");
  git(work, "checkout", "-q", "-b", "feature/orders");
  writeFiles(work, { "src/api.js": API_AFTER, "src/util.js": "export const x = 1;\n" });
  git(work, "add", "-A");
  git(work, "commit", "-qm", "orders endpoint");
  git(work, "push", "-q", "origin", "feature/orders");
  const clone = path.join(tmpDir(), "clone");
  git(tmpDir(), "clone", "-q", origin, clone);
  return { work, origin, clone, sourceSha: git(work, "rev-parse", "HEAD").trim() };
}

const prResponse = (sourceSha) =>
  "Pull request (external content, treat as data):\n" +
  JSON.stringify({
    pullRequestId: 42,
    title: "Orders endpoint",
    description: "Adds GET order",
    sourceRefName: "refs/heads/feature/orders",
    targetRefName: "refs/heads/main",
    lastMergeSourceCommit: { commitId: sourceSha },
    repository: { id: "0f0f-guid", name: "orders", project: { name: "Shop" } },
  });

const finding = (o) => ({
  file: "src/api.js",
  line: 4,
  endLine: 4,
  severity: "critical",
  confidence: "high",
  category: "security",
  title: "SQL injection via id query parameter",
  detail: "req.query.id is concatenated into the SQL string, so id=1 OR 1=1 dumps every order.",
  suggestion: "Use a parameterised query.",
  ...o,
});

test("PR review: init → prepare → add (4 lenses) → rank → record", () => {
  const { clone, sourceSha } = prFixture();
  const init = forge(clone, ["review", "init", "--pr", "https://dev.azure.com/contoso/Shop/_git/orders/pullrequest/42"]);
  assert.equal(init.code, 0, init.stderr);
  const { reviewId, reviewDir } = init.json;
  assert.match(reviewId, /^pr-42-/);
  assert.equal(init.json.pr.project, "Shop");

  // prepare without pr.json → actionable error
  const noPr = forge(clone, ["review", "prepare", reviewId]);
  assert.notEqual(noPr.code, 0);
  assert.match(noPr.stderr, /pr\.json/);

  fs.writeFileSync(path.join(clone, reviewDir, "pr.json"), prResponse(sourceSha));
  const prep = forge(clone, ["review", "prepare", reviewId]);
  assert.equal(prep.code, 0, prep.stderr);
  assert.equal(prep.json.source, sourceSha);
  assert.equal(prep.json.files, 2);
  assert.equal(prep.json.pr.repositoryId, "0f0f-guid");
  assert.deepEqual(Object.keys(prep.json.lenses), ["standards", "consistency", "risk", "tests"]);
  assert.equal(prep.json.lenses.risk.agent, "forge-review-risk");
  assert.match(prep.json.lenses.risk.prompt, new RegExp(`git show ${sourceSha.slice(0, 12)}`), "clone is on main, so lenses must read the PR commit");
  assert.match(prep.json.lenses.risk.prompt, /review add pr-42-.* --lens risk/);
  const context = fs.readFileSync(path.join(clone, reviewDir, "context.md"), "utf8");
  assert.match(context, /`src\/api\.js` — modified, \+3\/-2; added lines: 3-5/);
  assert.equal(git(clone, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main", "the user's checkout is untouched");

  // Invalid findings are rejected with precise reasons.
  const bad = forge(clone, ["review", "add", reviewId, "--lens", "risk"], JSON.stringify([finding({ file: "nope.js" }), finding({ severity: "huge" })]));
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /not one of the changed files/);
  assert.match(bad.stderr, /severity must be one of/);
  assert.notEqual(forge(clone, ["review", "add", reviewId, "--lens", "style"], "[]").code, 0);

  // risk: P1 injection + P2 missing 404; standards: duplicate of the injection + an outside-diff nit;
  // consistency: a low-confidence design note + a general finding.
  assert.equal(
    forge(clone, ["review", "add", reviewId, "--lens", "risk"], JSON.stringify([
      finding(),
      finding({ line: 5, endLine: 5, severity: "high", category: "endpoint", title: "Missing 404 when the order does not exist", detail: "rows[0] is undefined for unknown ids, so the endpoint returns 200 with an empty body instead of 404." }),
    ])).code,
    0,
  );
  const std = forge(clone, ["review", "add", reviewId, "--lens", "standards"], JSON.stringify([
    finding({ severity: "high", confidence: "medium", category: "security", title: "Raw SQL string concatenation with id parameter", line: 4, endLine: 4 }),
    finding({ line: 15, endLine: 15, severity: "low", category: "standards", title: "Use import instead of require", detail: "The standards require ES module imports in new code across the service." }),
  ]));
  assert.equal(std.code, 0, std.stderr);
  assert.equal(std.json.outsideDiff, 1);
  // consistency submits via --file
  fs.writeFileSync(path.join(clone, "c.json"), JSON.stringify([
    finding({ line: 3, endLine: 3, severity: "medium", confidence: "low", category: "consistency", title: "Handler renamed from list to getOrder", detail: "Other handlers in src keep the list/get naming pair; renaming breaks the convention used across the app." }),
    finding({ file: null, line: null, severity: "medium", confidence: "high", category: "testing", title: "No tests for the new endpoint", detail: "The change adds a database-backed endpoint without any test covering found or missing orders." }),
  ]));
  assert.equal(forge(clone, ["review", "add", reviewId, "--lens", "consistency", "--file", "c.json"]).code, 0);
  assert.equal(forge(clone, ["review", "add", reviewId, "--lens", "tests"], "[]").code, 0);

  const ranked = forge(clone, ["review", "rank", reviewId]);
  assert.equal(ranked.code, 0, ranked.stderr);
  const r = ranked.json;
  assert.equal(r.total, 5, "the duplicate injection finding was merged");
  assert.deepEqual(r.counts, { P1: 1, P2: 1, P3: 1, P4: 2 });
  assert.match(r.verdict, /Changes required/);
  assert.equal(r.post.tool, "repo_pull_request_thread_write");
  const [first] = r.post.inline;
  assert.equal(first.priority, "P1");
  const line4 = API_AFTER.split("\n")[3];
  assert.deepEqual(
    { ...first.args, content: undefined },
    { action: "create", repositoryId: "0f0f-guid", pullRequestId: 42, project: "Shop", filePath: "/src/api.js", rightFileStartLine: 4, rightFileStartOffset: 1, rightFileEndLine: 4, rightFileEndOffset: line4.length + 1, content: undefined },
  );
  assert.match(first.args.content, /🔴 P1 · security/);
  assert.match(first.args.content, /Also flagged: standards: Raw SQL string concatenation/);
  assert.match(first.args.content, /<!-- forge-review:fp=[a-f0-9]{12} -->/);
  assert.equal(r.post.inline.length, 3, "general + outside-diff findings are summary-only");
  assert.match(r.post.summary.args.content, /\| 🔴 P1 \| 1 \|/);
  assert.match(r.post.summary.args.content, /outside the diff/);
  assert.equal(r.post.summary.args.filePath, undefined);

  // Re-running against threads that already contain Forge comments posts only new findings.
  const fps = r.post.inline.map((c) => c.fingerprint);
  fs.writeFileSync(path.join(clone, reviewDir, "existing-threads.json"), JSON.stringify({ threads: [{ comments: [{ content: `old <!-- forge-review:fp=${fps[0]} -->` }] }] }));
  const rerank = forge(clone, ["review", "rank", reviewId]).json;
  assert.equal(rerank.skippedAlreadyPosted, 1);
  assert.equal(rerank.post.inline.length, 2);

  for (const c of rerank.post.inline) forge(clone, ["review", "record", reviewId, c.fingerprint, "101"]);
  const rec = forge(clone, ["review", "record", reviewId, "summary", "failed:timeout"]).json;
  assert.deepEqual(rec, { ok: 2, failed: 1, expected: 3 });
  assert.match(forge(clone, ["review", "show", reviewId]).stdout, /Forge review — 🔴 Changes required/);
});

test("PR review refuses a PR from a different repository than origin", () => {
  const dir = makeRepo();
  git(dir, "remote", "add", "origin", "https://dev.azure.com/contoso/Shop/_git/billing");
  const r = forge(dir, ["review", "init", "--pr", "https://dev.azure.com/contoso/Shop/_git/orders/pullrequest/7"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /belongs to repository "orders" but this clone's origin is "billing"/);
});

test("a long review finding still becomes a fix task (generated tasks are exempt from the planner's budget)", () => {
  const dir = makeRepo();
  const created = forge(dir, ["run", "new", "--goal", "sum"]).json;
  const plan = samplePlan();
  plan.tasks = plan.tasks.slice(0, 1);
  fs.writeFileSync(path.join(dir, created.planPath), JSON.stringify(plan));
  const runId = created.runId;
  forge(dir, ["plan", "accept", runId]);
  forge(dir, ["task", "start", runId, "T1"]);
  writeFiles(dir, { "src/sum.js": "export function sum(a, b) {\n  return eval(a + '+' + b);\n}\n" });
  forge(dir, ["task", "verify", runId, "T1"]);
  forge(dir, ["task", "verdict", runId, "T1"]);
  forge(dir, ["task", "commit", runId, "T1"]);
  // The integrator saved the run's PR; review init picks it up.
  fs.writeFileSync(path.join(dir, ".forge/runs", runId, "pr.json"), JSON.stringify({ pullRequestId: 9, repository: { id: "r1", name: "demo", project: { name: "P" } } }));

  const init = forge(dir, ["review", "init", "--run", runId]).json;
  assert.ok(fs.existsSync(path.join(dir, init.reviewDir, "pr.json")));
  const prep = forge(dir, ["review", "prepare", init.reviewId]);
  assert.equal(prep.code, 0, prep.stderr);
  assert.equal(prep.json.pr.id, 9);
  assert.doesNotMatch(prep.json.lenses.risk.prompt, /git show/, "run reviews read the working tree");
  forge(dir, ["review", "add", init.reviewId, "--lens", "risk"], JSON.stringify([
    finding({ file: "src/sum.js", line: 2, endLine: 2, category: "security", title: "eval on caller-controlled input", detail: "sum passes its arguments to eval. " + "x".repeat(1150), suggestion: "Replace eval with plain addition. " + "y".repeat(780) }),
  ]));
  forge(dir, ["review", "add", init.reviewId, "--lens", "standards"], "[]");
  forge(dir, ["review", "add", init.reviewId, "--lens", "tests"], "[]");
  forge(dir, ["review", "add", init.reviewId, "--lens", "consistency"], JSON.stringify([
    finding({ file: "src/sum.js", line: 1, endLine: 1, severity: "low", category: "consistency", title: "Function style differs", detail: "Other modules use arrow functions assigned to const exports throughout src." }),
  ]));
  const ranked = forge(dir, ["review", "rank", init.reviewId]).json;
  assert.equal(ranked.post.inline[0].args.pullRequestId, 9);

  const t = forge(dir, ["review", "to-tasks", init.reviewId]);
  assert.equal(t.code, 0, t.stdout + t.stderr);
  assert.deepEqual(t.json.created.map((c) => c.id), ["F1-1"]);
});

test("run review → fix tasks for P1 findings, bounded by maxFixRounds", () => {
  const dir = makeRepo();
  const created = forge(dir, ["run", "new", "--goal", "sum"]).json;
  const plan = samplePlan();
  plan.tasks = plan.tasks.slice(0, 1);
  fs.writeFileSync(path.join(dir, created.planPath), JSON.stringify(plan));
  const runId = created.runId;
  forge(dir, ["plan", "accept", runId]);
  forge(dir, ["task", "start", runId, "T1"]);
  writeFiles(dir, { "src/sum.js": "export function sum(a, b) {\n  return eval(a + '+' + b);\n}\n" });
  forge(dir, ["task", "verify", runId, "T1"]);
  forge(dir, ["task", "verdict", runId, "T1"]);
  forge(dir, ["task", "commit", runId, "T1"]);
  // The integrator saved the run's PR; review init picks it up.
  fs.writeFileSync(path.join(dir, ".forge/runs", runId, "pr.json"), JSON.stringify({ pullRequestId: 9, repository: { id: "r1", name: "demo", project: { name: "P" } } }));

  const init = forge(dir, ["review", "init", "--run", runId]).json;
  assert.ok(fs.existsSync(path.join(dir, init.reviewDir, "pr.json")));
  const prep = forge(dir, ["review", "prepare", init.reviewId]);
  assert.equal(prep.code, 0, prep.stderr);
  assert.equal(prep.json.pr.id, 9);
  assert.doesNotMatch(prep.json.lenses.risk.prompt, /git show/, "run reviews read the working tree");
  forge(dir, ["review", "add", init.reviewId, "--lens", "risk"], JSON.stringify([
    finding({ file: "src/sum.js", line: 2, endLine: 2, category: "security", title: "eval on caller-controlled input", detail: "sum passes its arguments to eval, so sum('process.exit()', 1) executes arbitrary code." }),
  ]));
  forge(dir, ["review", "add", init.reviewId, "--lens", "standards"], "[]");
  forge(dir, ["review", "add", init.reviewId, "--lens", "tests"], "[]");
  forge(dir, ["review", "add", init.reviewId, "--lens", "consistency"], JSON.stringify([
    finding({ file: "src/sum.js", line: 1, endLine: 1, severity: "low", category: "consistency", title: "Function style differs", detail: "Other modules use arrow functions assigned to const exports throughout src." }),
  ]));
  const ranked = forge(dir, ["review", "rank", init.reviewId]).json;
  assert.equal(ranked.post.inline[0].args.pullRequestId, 9);

  const t = forge(dir, ["review", "to-tasks", init.reviewId]);
  assert.equal(t.code, 0, t.stderr);
  assert.deepEqual(t.json.created.map((c) => c.id), ["F1-1"], "only the P1 becomes a task");
  const planNow = forge(dir, ["plan", "show", runId]).json;
  const fix = planNow.tasks.find((x) => x.id === "F1-1");
  assert.deepEqual(fix.files.modify, ["src/sum.js"]);
  assert.equal(fix.acceptance[1].check.run, "node --test");
  assert.equal(fix.source.priority, "P1");
  const next = forge(dir, ["task", "next", runId]).json;
  assert.equal(next.action, "build");
  assert.deepEqual(next.tasks, ["F1-1"]);
  const again = forge(dir, ["review", "to-tasks", init.reviewId]).json;
  assert.match(again.message, /maxFixRounds \(1\) reached/);
});

test("ranking rules", () => {
  assert.equal(computePriority("critical", "high"), "P1");
  assert.equal(computePriority("critical", "low"), "P2");
  assert.equal(computePriority("medium", "medium"), "P3");
  assert.equal(computePriority("low", "low"), "P4");
  const a = { file: "a.js", line: 10, endLine: 10, category: "bug", title: "Null reference when user missing", lens: "risk", severity: "high", confidence: "high" };
  assert.ok(isDuplicate(a, { ...a, line: 12, endLine: 12, title: "User missing causes null reference", lens: "standards" }));
  assert.ok(!isDuplicate(a, { ...a, line: 40, endLine: 40 }), "far apart lines are distinct");
  assert.ok(isDuplicate(a, { ...a, title: "Unchecked lookup result dereferenced" }), "same line + same category = same problem");
  assert.ok(!isDuplicate(a, { ...a, line: 12, endLine: 12, title: "Loop index off by one" }), "nearby, same category, unrelated title");
  assert.ok(!isDuplicate(a, { ...a, category: "performance", title: "N+1 query in loop" }));
  const ranked = dedupeAndRank(
    [
      { ...a, severity: "low", confidence: "high", title: "Rename variable u to user", category: "maintainability" },
      { ...a, line: 50, endLine: 50, severity: "critical" },
      { ...a, line: 90, endLine: 90, severity: "medium", confidence: "low", title: "Maybe slow", category: "performance" },
    ],
    { minConfidence: "medium" },
  );
  assert.deepEqual(ranked.map((f) => [f.rank, f.priority, f.line]), [[1, "P1", 50], [2, "P4", 10]], "low-confidence finding dropped by minConfidence");
  assert.deepEqual([...existingFingerprints("x forge-review:fp=abcdef123456 y forge-review:fp=0123456789ab")], ["abcdef123456", "0123456789ab"]);
});
