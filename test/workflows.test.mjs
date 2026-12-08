import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { htmlToText, parseWorkItem, splitCriteria } from "../forge/lib/ticket.mjs";
import { normalizeThreads } from "../forge/lib/address.mjs";
import { describePr, detectCommands, scanSecrets, workItemIds } from "../forge/lib/ship.mjs";
import { parseDotnetVulnerable, parseNpmAudit, depsPlan } from "../forge/lib/deps.mjs";
import { activeLenses } from "../forge/lib/review.mjs";
import { validatePlan } from "../forge/lib/plan.mjs";
import { cfg, forge, git, makeRepo, samplePlan, tmpDir, writeFiles } from "./helpers.mjs";

const C = cfg();

// ---------------------------------------------------------------- tickets

const WORK_ITEM = {
  id: 4321,
  fields: {
    "System.Title": "Export orders as CSV",
    "System.WorkItemType": "User Story",
    "System.State": "Active",
    "System.Description": "<div>Users need to <b>export</b> their orders.&nbsp;Finance asked for it.</div>",
    "Microsoft.VSTS.Common.AcceptanceCriteria": "<ul><li>An Export button is shown on the orders page</li><li>The CSV has columns Id, Date, Total</li><li>Exports over 10&#160;000 rows are streamed</li></ul>",
  },
};

test("work item parsing: HTML to text, criteria split into AC1..n", () => {
  assert.equal(htmlToText("<p>a &amp; b</p><p>c&lt;d</p>"), "a & b\n\nc<d");
  const t = parseWorkItem(`Work item (external):\n${JSON.stringify(WORK_ITEM)}`);
  assert.equal(t.id, 4321);
  assert.equal(t.title, "Export orders as CSV");
  assert.match(t.description, /Users need to export their orders\. Finance/);
  assert.deepEqual(t.criteria.map((c) => c.id), ["AC1", "AC2", "AC3"]);
  assert.equal(t.criteria[2].text, "Exports over 10 000 rows are streamed");
  assert.deepEqual(splitCriteria("Scenario: happy\nGiven a user\nWhen they export\nThen a file downloads\nGiven no orders\nThen the button is disabled"), [
    "Scenario: happy Given a user When they export Then a file downloads",
    "Given no orders Then the button is disabled",
  ]);
  assert.deepEqual(splitCriteria("1. first\n2) second"), ["first", "second"]);
  assert.throws(() => parseWorkItem({ id: 1, fields: {} }), /System\.Title/);
});

test("ticket runs: every acceptance criterion must be traced; commits mention the work item", () => {
  const dir = makeRepo();
  const run = forge(dir, ["run", "new", "--goal", "placeholder", "--mode", "ticket", "--ticket", "4321"]).json;
  fs.writeFileSync(path.join(dir, run.runDir, "workitem.json"), JSON.stringify(WORK_ITEM));
  const imp = forge(dir, ["ticket", "import", run.runId]);
  assert.equal(imp.code, 0, imp.stderr);
  assert.equal(imp.json.criteria.length, 3);
  assert.equal(forge(dir, ["run", "status", run.runId, "--json"]).json.goal, "#4321: Export orders as CSV");

  const plan = samplePlan();
  plan.tasks = plan.tasks.slice(0, 1);
  plan.tasks[0].acceptance[0].traces = ["AC1", "AC2"];
  fs.writeFileSync(path.join(dir, run.planPath), JSON.stringify(plan));
  const v = forge(dir, ["plan", "validate", run.runId]);
  assert.equal(v.code, 1);
  assert.match(v.stdout, /not covered by any check: AC3 \("Exports over 10 000 rows are streamed"\)/);
  plan.acceptance[0].traces = ["AC3", "AC9"];
  fs.writeFileSync(path.join(dir, run.planPath), JSON.stringify(plan));
  assert.match(forge(dir, ["plan", "validate", run.runId]).stdout, /traces unknown ticket criterion "AC9"/);
  plan.acceptance[0].traces = ["AC3"];
  fs.writeFileSync(path.join(dir, run.planPath), JSON.stringify(plan));
  assert.equal(forge(dir, ["plan", "validate", run.runId]).code, 0);

  forge(dir, ["plan", "accept", run.runId]);
  forge(dir, ["task", "start", run.runId, "T1"]);
  writeFiles(dir, { "src/sum.js": "export function sum(a, b) { return a + b; }\n" });
  forge(dir, ["task", "verify", run.runId, "T1"]);
  forge(dir, ["task", "verdict", run.runId, "T1"]);
  forge(dir, ["task", "commit", run.runId, "T1"]);
  const msg = git(dir, "log", "-1", "--format=%B");
  assert.match(msg, /^forge\(T1\): Create sum helper #4321/);
  assert.match(msg, /Work-Item: #4321/);
  forge(dir, ["run", "verify", run.runId]);
  const report = fs.readFileSync(path.join(dir, forge(dir, ["run", "finish", run.runId]).json.report), "utf8");
  assert.match(report, /## Work item #4321 traceability/);
  assert.match(report, /\*\*AC3\*\* Exports over 10 000 rows are streamed \| RUN-1 \| ✅/);
});

// ---------------------------------------------------------------- plan critic

test("plan critique gates accept until the plan is revised", async () => {
  const dir = makeRepo();
  const run = forge(dir, ["run", "new", "--goal", "x"]).json;
  fs.writeFileSync(path.join(dir, run.planPath), JSON.stringify(samplePlan()));
  assert.match(forge(dir, ["plan", "critique", run.runId], JSON.stringify({ verdict: "revise", issues: [] })).stderr, /needs at least one blocking issue/);
  const rec = forge(dir, ["plan", "critique", run.runId], JSON.stringify({ verdict: "revise", issues: [{ taskId: "T2", severity: "blocking", problem: "T2's test only checks that the file exists, not sum's result", suggestion: "assert sum(2,3) === 5" }] }));
  assert.equal(rec.code, 0, rec.stderr);
  const refused = forge(dir, ["plan", "accept", run.runId]);
  assert.match(refused.stderr, /plan critic asked for revisions \(1 blocking/);
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(path.join(dir, run.planPath), JSON.stringify(samplePlan())); // revised
  assert.equal(forge(dir, ["plan", "accept", run.runId]).code, 0);
});

// ---------------------------------------------------------------- address review threads

const THREADS = {
  value: [
    { id: 1, status: 1, threadContext: { filePath: "/src/sum.js", rightFileStart: { line: 1 }, rightFileEnd: { line: 1 } }, comments: [{ author: { displayName: "Ana" }, content: "Please validate that a and b are numbers.", commentType: 1 }] },
    { id: 2, status: "active", comments: [{ author: { displayName: "Ben" }, content: "Why not use reduce here?", commentType: "text" }] },
    { id: 3, status: 2, comments: [{ author: { displayName: "Ana" }, content: "fixed earlier", commentType: 1 }] },
    { id: 4, status: 1, comments: [{ author: { displayName: "Azure DevOps" }, content: "Ana voted 10", commentType: 3 }] },
    { id: 5, status: 1, comments: [{ author: { displayName: "Forge" }, content: "## Forge review\n<!-- forge-review:summary=pr-1 -->" }] },
    { id: 6, status: 1, isDeleted: true, comments: [{ content: "gone" }] },
  ],
};

test("thread normalisation keeps only open, human, non-summary threads", () => {
  const t = normalizeThreads(JSON.stringify(THREADS));
  assert.deepEqual(t.map((x) => x.threadId), [1, 2]);
  assert.equal(t[0].file, "src/sum.js");
  assert.equal(t[0].line, 1);
  assert.equal(t[1].file, null);
});

test("address flow: checkout PR branch → threads → plan (tasks + replies) → build → reply payloads", () => {
  // origin with PR branch feature/sum
  const seed = makeRepo({ "src/sum.js": "export function sum(a, b) { return a + b; }\n" });
  const origin = path.join(tmpDir(), "o.git");
  git(seed, "init", "-q", "--bare", "-b", "main", origin);
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "-q", "origin", "main");
  git(seed, "push", "-q", "origin", "main:feature/sum");
  const dir = path.join(tmpDir(), "me");
  git(tmpDir(), "clone", "-q", origin, dir);
  git(dir, "config", "user.email", "me@t");
  git(dir, "config", "user.name", "me");

  const start = forge(dir, ["address", "start", "--pr", "77"]).json;
  assert.match(start.runId, /address-review-comments-on-pr-77/);
  assert.match(forge(dir, ["address", "checkout", start.runId]).stderr, /pr\.json/);
  fs.writeFileSync(path.join(dir, start.runDir, "pr.json"), JSON.stringify({ pullRequestId: 77, sourceRefName: "refs/heads/feature/sum", targetRefName: "refs/heads/main", repository: { id: "rid", name: "r", project: { name: "P" } } }));
  const co = forge(dir, ["address", "checkout", start.runId]);
  assert.equal(co.code, 0, co.stderr);
  assert.equal(git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim(), "feature/sum");
  fs.writeFileSync(path.join(dir, start.runDir, "threads-raw.json"), JSON.stringify(THREADS));
  const th = forge(dir, ["address", "threads", start.runId]).json;
  assert.equal(th.threads, 2);
  assert.match(fs.readFileSync(path.join(dir, th.threadsPath), "utf8"), /## Thread 1 — `src\/sum\.js:1`[\s\S]*Please validate[\s\S]*1  export function sum/);

  const plan = {
    version: 1,
    goal: "Address PR 77",
    context: { commands: { test: "node -e 0" } },
    acceptance: [{ id: "RUN-1", description: "sum.js still exists in src", check: { type: "file_exists", path: "src/sum.js" } }],
    tasks: [
      {
        id: "T1",
        title: "Validate sum arguments",
        objective: "Make sum throw a TypeError when a or b is not a number.",
        files: { create: [], modify: ["src/sum.js"], read: [] },
        instructions: ["Add a typeof check for a and b that throws TypeError('sum expects numbers')."],
        acceptance: [{ id: "T1-AC1", description: "sum throws TypeError for non-numbers", check: { type: "file_contains", path: "src/sum.js", pattern: "TypeError" } }],
        source: { type: "thread", threadId: 1 },
      },
    ],
  };
  fs.writeFileSync(path.join(dir, start.planPath), JSON.stringify(plan));
  const missing = forge(dir, ["plan", "validate", start.runId]);
  assert.match(missing.stdout, /Active PR thread\(s\) 2 have neither a fix task/);
  plan.replies = [{ threadId: 2, answer: "Kept the explicit addition: reduce adds no clarity for two arguments.", status: "Closed" }];
  fs.writeFileSync(path.join(dir, start.planPath), JSON.stringify(plan));
  assert.equal(forge(dir, ["plan", "validate", start.runId]).code, 0);

  const acc = forge(dir, ["plan", "accept", start.runId]);
  assert.equal(acc.code, 0, acc.stderr);
  assert.equal(acc.json.branch, "feature/sum", "address runs stay on the PR branch");
  forge(dir, ["task", "start", start.runId, "T1"]);
  writeFiles(dir, { "src/sum.js": "export function sum(a, b) {\n  if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError('sum expects numbers');\n  return a + b;\n}\n" });
  forge(dir, ["task", "verify", start.runId, "T1"]);
  forge(dir, ["task", "verdict", start.runId, "T1"]);
  const sha = forge(dir, ["task", "commit", start.runId, "T1"]).json.commit;
  const r = forge(dir, ["address", "replies", start.runId]).json;
  assert.equal(r.tool, "repo_pull_request_thread_write");
  assert.deepEqual(r.replies.map((x) => [x.threadId, x.status]), [[1, "Fixed"], [2, "Closed"]]);
  assert.deepEqual({ ...r.replies[0].args, content: undefined }, { action: "reply", repositoryId: "rid", pullRequestId: 77, project: "P", threadId: 1, status: "Fixed", content: undefined });
  assert.match(r.replies[0].args.content, new RegExp(`Addressed in \`${sha.slice(0, 8)}\`: Make sum throw a TypeError`));
  assert.match(r.replies[1].args.content, /reduce adds no clarity/);
  assert.equal(forge(dir, ["address", "record", start.runId, "1", "ok"]).json.posted, 1);
});

// ---------------------------------------------------------------- ship / PR

test("command detection: dotnet, npm, python, go, config override", () => {
  const d = tmpDir();
  writeFiles(d, { "Shop.sln": "", ".editorconfig": "", "src/Api/Api.csproj": "<Project/>" });
  assert.deepEqual(detectCommands(d, C), { build: 'dotnet build "Shop.sln" --nologo', test: 'dotnet test "Shop.sln" --nologo', lint: 'dotnet format "Shop.sln" --verify-no-changes' });
  const n = tmpDir();
  writeFiles(n, { "package.json": JSON.stringify({ scripts: { build: "tsc", test: "vitest run", lint: "eslint ." } }), "pnpm-lock.yaml": "" });
  assert.deepEqual(detectCommands(n, C), { build: "pnpm build", test: "pnpm test", lint: "pnpm lint" });
  writeFiles(n, { "package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) });
  fs.rmSync(path.join(n, "pnpm-lock.yaml"));
  assert.deepEqual(detectCommands(n, C), {});
  assert.deepEqual(detectCommands(n, { ...C, project: { commands: { test: "make test" } } }), { test: "make test" });
});

test("secret scan flags only added lines and honours forge:allow-secret", () => {
  const dir = makeRepo({ "app.config": "Password=existing-old-secret;\n" });
  git(dir, "checkout", "-q", "-b", "feature/x");
  writeFiles(dir, {
    "src/keys.ts": 'const apiKey = "sk_live_abcdefghijklmnopqrstuvwx";\nconst ok = "hello";\n',
    "src/fixture.ts": 'const token = "abcdefghijklmnop1234"; // forge:allow-secret\n',
    "id_rsa": "-----BEGIN OPENSSH PRIVATE KEY-----\nxxx\n",
  });
  git(dir, "add", "src/keys.ts");
  git(dir, "commit", "-qm", "keys");
  const found = scanSecrets(dir, "main");
  assert.deepEqual(found.map((f) => `${f.file}:${f.line}`).sort(), ["id_rsa:1", "src/keys.ts:1"]);
  assert.ok(!found.some((f) => f.file === "app.config"), "pre-existing secrets on main are not this branch's problem");
});

test("ship check runs detected commands and the secret scan", () => {
  const dir = makeRepo({ "package.json": JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"", lint: "node -e \"process.exit(3)\"" } }) });
  git(dir, "checkout", "-q", "-b", "feature/x");
  const r = forge(dir, ["ship", "check", "--base", "main"]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.failed, ["lint"]);
  assert.equal(forge(dir, ["ship", "check", "--base", "main", "--skip", "lint"]).code, 0);
});

test("PR description: title, commits, files, work items from branch and messages", () => {
  const dir = makeRepo();
  git(dir, "checkout", "-q", "-b", "feature/4321-export-orders-csv");
  writeFiles(dir, { "src/a.ts": "a\n" });
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Add export endpoint AB#4400");
  writeFiles(dir, { "src/b.ts": "b\n" });
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Add CSV writer");
  const d = describePr(dir, { base: "main" });
  assert.equal(d.title, "Export orders csv");
  assert.deepEqual(d.workItems.sort(), [4321, 4400]);
  assert.match(d.description, /## Changes\n- Add CSV writer[\s\S]*- Add export endpoint AB#4400/);
  assert.match(d.description, /## Work items\n- #4321\n- #4400/);
  assert.deepEqual(workItemIds("bugfix/12-x", ["fixes #9"]), [9]);
});

// ---------------------------------------------------------------- CI triage

test("CI analysis classifies build / test / infra / flaky and finds repo files", () => {
  const dir = makeRepo({ "src/Orders/OrderService.cs": "class X {}\n", "tests/OrderTests.cs": "\n" });
  const init = forge(dir, ["ci", "init", "991"]).json;
  writeFiles(dir, {
    [`${init.logsDir}/7.txt`]: "2026-12-08T10:00:00.000Z ##[section]Starting: Build\n2026-12-08T10:00:01.000Z D:\\a\\1\\s\\src\\Orders\\OrderService.cs(42,17): error CS0103: The name 'total' does not exist in the current context\n##[error]Build FAILED.\n",
  });
  const b = forge(dir, ["ci", "analyze", "991"]).json;
  assert.equal(b.classification, "build");
  assert.equal(b.fixable, true);
  assert.deepEqual(b.suspectFiles[0], { path: "src/Orders/OrderService.cs", lines: [42], hits: 1 });
  assert.match(b.goal, /Fix the build failure in CI build 991 around src\/Orders\/OrderService\.cs/);

  forge(dir, ["ci", "init", "992"]);
  writeFiles(dir, { ".forge/ci/992/logs/1.txt": "  Failed Shop.Tests.OrderTests.Total_AppliesDiscount [12 ms]\n  Error Message:\n   Assert.Equal() Failure\nTotal tests: 40 Passed: 39 Failed: 1\n" });
  const t = forge(dir, ["ci", "analyze", "992"]).json;
  assert.equal(t.classification, "test");
  assert.deepEqual(t.failedTests, ["Shop.Tests.OrderTests.Total_AppliesDiscount"]);

  forge(dir, ["ci", "init", "993"]);
  writeFiles(dir, { ".forge/ci/993/logs/1.txt": "##[error]We stopped hearing from agent Hosted Agent. Verify the agent machine is running. The agent was lost.\n" });
  const i = forge(dir, ["ci", "analyze", "993"]).json;
  assert.equal(i.classification, "infrastructure");
  assert.equal(i.fixable, false);
  assert.equal(i.goal, null);

  forge(dir, ["ci", "init", "994"]);
  writeFiles(dir, { ".forge/ci/994/logs/1.txt": "  Failed Shop.Tests.Api.Get_Works [30 s]\n  Error Message:\n   System.TaskCanceledException: The operation timed out\n" });
  assert.equal(forge(dir, ["ci", "analyze", "994"]).json.classification, "flaky");
  assert.match(forge(dir, ["ci", "analyze", "995"]).stderr, /forge ci init 995/);
});

// ---------------------------------------------------------------- dependencies

test("dependency scan parsing and the generated upgrade plan is valid", () => {
  const root = makeRepo({ "src/Api/Api.csproj": "<Project/>", "web/package.json": JSON.stringify({ scripts: { test: "vitest run" } }) });
  const dotnet = parseDotnetVulnerable(
    {
      projects: [
        {
          path: path.join(root, "src/Api/Api.csproj"),
          frameworks: [
            {
              framework: "net8.0",
              topLevelPackages: [{ id: "Newtonsoft.Json", requestedVersion: "12.0.1", resolvedVersion: "12.0.1", vulnerabilities: [{ severity: "High", advisoryurl: "https://github.com/advisories/GHSA-5crp" }] }],
              transitivePackages: [{ id: "System.Text.RegularExpressions", resolvedVersion: "4.3.0", vulnerabilities: [{ severity: "Moderate", advisoryurl: "https://x" }, { severity: "Critical", advisoryurl: "https://y" }] }],
            },
          ],
        },
      ],
    },
    root,
  );
  assert.deepEqual(dotnet.map((v) => [v.package, v.direct, v.severity]), [["Newtonsoft.Json", true, "high"], ["System.Text.RegularExpressions", false, "critical"]]);
  const npm = parseNpmAudit({ vulnerabilities: { lodash: { severity: "high", isDirect: true, range: "<4.17.21", via: [{ url: "https://ghsa" }], fixAvailable: { name: "lodash", version: "4.17.21", isSemVerMajor: false } }, ancient: { severity: "low", isDirect: false, via: ["x"], fixAvailable: false } } }, "web");
  assert.equal(npm[0].fix.version, "4.17.21");

  const run = forge(root, ["run", "new", "--goal", "deps", "--mode", "deps"]).json;
  const r = depsPlan(root, run.runId, C, { vulnerabilities: [...dotnet, ...npm] });
  assert.equal(r.tasks, 3, "unfixable npm finding skipped");
  const plan = JSON.parse(fs.readFileSync(path.join(root, run.planPath), "utf8"));
  assert.deepEqual(plan.tasks.map((t) => [t.id, t.dependsOn]), [["D1", []], ["D2", ["D1"]], ["D3", []]], "same project file → chained");
  assert.equal(plan.tasks[0].acceptance[0].check.rejectOutput, ">\\s+Newtonsoft\\.Json\\s");
  assert.match(plan.tasks[2].instructions[0], /npm install lodash@4\.17\.21/);
  const v = validatePlan(plan, C);
  assert.deepEqual(v.errors, []);
});

test("rejectOutput fails a command check when the pattern appears", async () => {
  const { runCheck } = await import("../forge/lib/checks.mjs");
  const r = await runCheck({ id: "x", description: "d", check: { type: "command", run: "echo '> Newtonsoft.Json 12.0.1 High'", expectExit: 0, rejectOutput: ">\\s+Newtonsoft\\.Json\\s" } }, { root: tmpDir() });
  assert.equal(r.status, "fail");
  assert.match(r.detail, /must not appear/);
});

// ---------------------------------------------------------------- release notes

test("release notes group merged PRs and collect work items", () => {
  const dir = makeRepo();
  git(dir, "tag", "v1.0.0");
  for (const m of ["Merged PR 101: feat(orders): CSV export #4321", "Merged PR 102: Fix rounding bug in totals", "Merged PR 103: docs: update README"]) {
    writeFiles(dir, { [`f${m.slice(10, 13)}.txt`]: m });
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", m);
  }
  const r = forge(dir, ["notes", "--json"]).json;
  assert.equal(r.from, "v1.0.0");
  assert.equal(r.prs, 3);
  assert.deepEqual(r.workItems, [4321]);
  assert.match(r.markdown, /## Features\n- CSV export #4321 \(PR 101\)/);
  assert.match(r.markdown, /## Fixes\n- Fix rounding bug in totals \(PR 102\)/);
  assert.match(r.markdown, /## Documentation\n- update README \(PR 103\)/);
  assert.ok(fs.existsSync(path.join(dir, r.path)));
});

// ---------------------------------------------------------------- review lenses

test("conditional lenses: migrations lens only when migration files change", () => {
  assert.deepEqual(activeLenses(C, ["src/Api/OrdersController.cs"]), ["standards", "consistency", "risk", "tests"]);
  assert.deepEqual(activeLenses(C, ["src/Data/Migrations/20261208_AddTotals.cs"]), ["standards", "consistency", "risk", "tests", "migrations"]);
  assert.deepEqual(activeLenses(C, ["db/schema/001_init.sql"]), ["standards", "consistency", "risk", "tests", "migrations"]);
});
