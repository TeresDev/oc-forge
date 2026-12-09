// End-to-end: a real OpenCode binary + Forge's generated agents + a mock API gateway.
// Proves (1) `auto:luna` resolves against `opencode models`, (2) the orchestrator spawns Forge
// subagents through OpenCode's own subagent mechanism, (3) every non-planner agent's requests go
// to the Luna model while the planner uses its own configured model, and (4) agent permissions
// allow the Forge CLI but deny git commit for builders.
//
// Needs an `opencode` binary (1.x): set OPENCODE_BIN or put it on PATH. Skipped otherwise.
// OpenCode downloads the @ai-sdk/openai-compatible provider on first use (network required).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { startMockGateway } from "./mock-gateway.mjs";
import { makeRepo, REPO, tmpDir } from "../helpers.mjs";

const BIN = process.env.OPENCODE_BIN || "opencode";
const available = spawnSync(BIN, ["--version"], { encoding: "utf8" }).status === 0;

function isolatedEnv() {
  const base = tmpDir("forge-oc-home-");
  const env = { ...process.env, FORGE_MEMORY: "off", FORGE_OPENCODE_BIN: BIN, OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_LSP_DOWNLOAD: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1" };
  for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
    env[k] = path.join(base, k.toLowerCase());
    fs.mkdirSync(env[k], { recursive: true });
  }
  return env;
}

function runOpencode(dir, env, args, timeoutMs = 240_000) {
  return new Promise((resolve) => {
    // The npm launcher resolves the project from $PWD, so set it as well as cwd.
    const child = spawn(BIN, [...args.slice(0, 1), "--dir", dir, ...args.slice(1)], { cwd: dir, env: { ...env, PWD: dir }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

test("OpenCode spawns Forge subagents on the Luna model; planner uses its own model", { skip: !available && "opencode binary not found", timeout: 600_000 }, async () => {
  const gw = await startMockGateway((req) => {
    const done = req.toolResults.length;
    switch (req.agent) {
      case "Forge": // orchestrator
        if (done === 0) return { toolCall: { name: "task", args: { subagent_type: "forge-builder", description: "build one task", prompt: "Execute the Forge task brief at .forge/runs/x/tasks/T1/brief-1.md" } } };
        return { text: `ORCHESTRATOR SAW: ${req.toolResults.at(-1).slice(0, 200)}` };
      case "Forge builder":
        if (done === 0) return { toolCall: { name: "bash", args: { command: "node .opencode/forge/bin/forge.mjs help", description: "Show forge help" } } };
        if (done === 1) return { toolCall: { name: "bash", args: { command: "git commit --allow-empty -m sneaky", description: "Try to commit" } } };
        return { text: "DONE: builder finished" };
      case "Forge planner":
        if (done === 0) return { toolCall: { name: "bash", args: { command: "node .opencode/forge/bin/forge.mjs config get plan.maxFilesPerTask", description: "Read limit" } } };
        return { text: "PLANNER DONE" };
      default:
        return { text: "Forge test session" };
    }
  });
  try {
    const dir = makeRepo();
    const env = isolatedEnv();
    fs.writeFileSync(
      path.join(dir, "opencode.json"),
      JSON.stringify(
        {
          $schema: "https://opencode.ai/config.json",
          provider: {
            gateway: {
              npm: "@ai-sdk/openai-compatible",
              name: "Mock API gateway",
              options: { baseURL: `http://127.0.0.1:${gw.port}/v1`, apiKey: "test" },
              models: {
                "gpt-6-luna": { name: "GPT-6 Luna (mock)", tool_call: true },
                "planner-x": { name: "Planner (mock)", tool_call: true },
              },
            },
          },
          model: "gateway/planner-x",
          small_model: "gateway/planner-x",
          autoupdate: false,
          share: "disabled",
        },
        null,
        2,
      ),
    );

    // 1. Install with auto:luna detection against the real `opencode models`.
    const inst = spawnSync(process.execPath, [path.join(REPO, "bin/oc-forge.mjs"), "install", "--planner", "gateway/planner-x"], { cwd: dir, env: { ...env, PWD: dir }, encoding: "utf8" });
    assert.equal(inst.status, 0, inst.stderr + inst.stdout);
    assert.match(inst.stdout, /worker model \(all agents except planner\): gateway\/gpt-6-luna/);

    // 2. Orchestrator → builder subagent → bash.
    const run = await runOpencode(dir, env, ["run", "--agent", "forge", "--format", "json", "Build the thing"]);
    if (process.env.FORGE_E2E_DEBUG) console.error(JSON.stringify(gw.log.map(({ model, agent, tools, toolResults, reply }) => ({ model, agent, tools: tools.length, toolResults: toolResults.map((t) => t.slice(0, 160)), reply })), null, 1));
    const forgeReqs = gw.log.filter((l) => l.agent === "Forge");
    const builderReqs = gw.log.filter((l) => l.agent === "Forge builder");
    assert.ok(forgeReqs.length >= 2, `orchestrator was called (log: ${JSON.stringify(gw.log.map((l) => l.agent))}; stderr: ${run.err.slice(-2000)})`);
    assert.ok(builderReqs.length >= 3, `builder subagent was spawned and ran its tools (stderr: ${run.err.slice(-2000)})`);
    assert.ok(forgeReqs.every((l) => l.model === "gpt-6-luna"), "orchestrator runs on Luna");
    assert.ok(builderReqs.every((l) => l.model === "gpt-6-luna"), "builder subagent runs on Luna");
    assert.ok(forgeReqs[0].tools.includes("task"), "orchestrator can launch subagents");
    assert.ok(!builderReqs[0].tools.includes("task"), "builders cannot launch subagents");
    assert.match(builderReqs[1].toolResults[0], /forge — Forge for OpenCode runtime/, "builder may run the Forge CLI");
    assert.doesNotMatch(builderReqs[2].toolResults[1] ?? "", /\[main [0-9a-f]+\] sneaky/, "git commit was not executed");
    assert.match(builderReqs[2].toolResults[1] ?? "", /denied|not allowed|permission|rejected/i, "builder git commit is denied");
    assert.match(forgeReqs.at(-1).toolResults.at(-1), /DONE: builder finished/, "subagent result returns to the orchestrator");

    // 3. Planner on its own model.
    gw.log.length = 0;
    // The planner is not a Tab agent; /forge-plan runs it in the session (subtask: false).
    const plan = await runOpencode(dir, env, ["run", "--command", "forge-plan", "--format", "json", "Plan something"]);
    const plannerReqs = gw.log.filter((l) => l.agent === "Forge planner");
    assert.ok(plannerReqs.length >= 2, `planner ran (stderr: ${plan.err.slice(-2000)})`);
    assert.ok(plannerReqs.every((l) => l.model === "planner-x"), "planner uses its configured model");
    assert.match(plannerReqs[1].toolResults[0], /^3\s*$/m, "planner may read Forge config");

    // 4. Switch the planner to inherit → it follows the session model chosen at run time.
    const models = spawnSync(process.execPath, [path.join(dir, ".opencode/forge/bin/forge.mjs"), "models", "--planner", "inherit"], { cwd: dir, env: { ...env, PWD: dir }, encoding: "utf8" });
    assert.equal(models.status, 0, models.stderr);
    gw.log.length = 0;
    await runOpencode(dir, env, ["run", "--command", "forge-plan", "--model", "gateway/gpt-6-luna", "--format", "json", "Plan again"]);
    const inherited = gw.log.filter((l) => l.agent === "Forge planner");
    assert.ok(inherited.length >= 1 && inherited.every((l) => l.model === "gpt-6-luna"), `planner follows the chosen model: ${JSON.stringify(inherited.map((l) => l.model))}`);
  } finally {
    await gw.close();
  }
});

// ------------------------------------------------------------------------------------------------
// Full pipeline: every Forge agent plays its part through real OpenCode tools and permissions.
// The mock only scripts *which* tool each agent calls; OpenCode executes them for real, and the
// Forge CLI makes every decision (validation, scope, verification, ranking).

const F = "node .opencode/forge/bin/forge.mjs";
const bash = (command, description = "forge") => ({ name: "bash", args: { command, description } });
const task = (subagent_type, prompt) => ({ name: "task", args: { subagent_type, description: subagent_type, prompt } });
const lastJson = (results) => {
  for (const r of [...results].reverse()) {
    const start = r.indexOf("{");
    if (start === -1) continue;
    try {
      return JSON.parse(r.slice(start, r.lastIndexOf("}") + 1));
    } catch {
      /* not JSON */
    }
  }
  return {};
};
const find = (results, re) => {
  for (const r of results) {
    const m = r.match(re);
    if (m) return m[1];
  }
  throw new Error(`nothing matches ${re}`);
};

const GREET_PLAN = {
  version: 1,
  goal: "Add a greet helper",
  context: { stack: "node", commands: { test: "node --test" }, conventions: ["CommonJS modules"] },
  acceptance: [{ id: "RUN-1", description: "The greet module exists in src", check: { type: "file_exists", path: "src/greet.js" } }],
  tasks: [
    {
      id: "T1",
      title: "Create greet helper",
      objective: "Create src/greet.js exporting greet(name) that returns `Hello, <name>!`.",
      kind: "code",
      files: { create: ["src/greet.js"], modify: [], read: [] },
      dependsOn: [],
      instructions: ["Create src/greet.js with `exports.greet = (name) => `Hello, ${name}!`;`."],
      acceptance: [
        { id: "T1-AC1", description: "greet('Ada') returns the string Hello, Ada!", check: { type: "command", run: "node -e \"process.exit(require('./src/greet.js').greet('Ada') === 'Hello, Ada!' ? 0 : 1)\"", expectExit: 0 } },
        { id: "T1-AC2", description: "greet is a single exported function with no side effects", check: { type: "review" } },
      ],
    },
  ],
};

test("full Forge pipeline runs through OpenCode: plan → build → verify → commit → integrate → parallel reviewers → rank", { skip: !available && "opencode binary not found", timeout: 600_000 }, async () => {
  let dir;
  const gw = await startMockGateway((req) => {
    const R = req.toolResults;
    const n = R.length;
    switch (req.agent) {
      case "Forge": {
        const runId = n >= 1 ? find(R, /"runId": "([^"]+)"/) : null;
        const steps = [
          () => bash(`${F} run new --goal 'Add a greet helper'`),
          () => task("forge-planner", `Plan Forge run \`${runId}\`. Idea: Add a greet helper. Write the plan JSON to \`.forge/runs/${runId}/plan.json\` and make \`${F} plan validate ${runId}\` pass.`),
          () => bash(`${F} plan accept ${runId}`),
          () => bash(`${F} task next ${runId} --start`),
          () => task("forge-builder", lastJson(R).started[0].builderPrompt),
          () => bash(`${F} task finish ${runId} T1`), // → needs-review (T1-AC2)
          () => task("forge-verifier", `Verify Forge task T1 of run ${runId}`),
          () => bash(`${F} task finish ${runId} T1`), // → done (verdict + commit)
          () => bash(`${F} run verify ${runId}`), // integration.needed is false (no Azure DevOps remote): no integrator
          () => bash(`${F} review init --run ${runId}`),
          () => bash(`${F} review prepare ${find(R, /"reviewId": "([^"]+)"/)}`),
          () => {
            const lenses = lastJson(R).lenses;
            return { toolCalls: Object.keys(lenses).map((l) => task(lenses[l].agent, lenses[l].prompt)) };
          },
          () => bash(`${F} review rank ${find(R, /"reviewId": "([^"]+)"/)}`),
          () => bash(`${F} review to-tasks ${find(R, /"reviewId": "([^"]+)"/)}`),
          () => bash(`${F} run finish ${runId}`),
        ];
        // The parallel review tasks (one per lens) return together: one step, several results.
        const lensCount = (() => {
          const prep = R.find((r) => r.includes('"lenses"'));
          return prep ? Object.keys(JSON.parse(prep.slice(prep.indexOf("{"))).lenses).length : 1;
        })();
        const step = steps[n <= 11 ? n : n - (lensCount - 1)];
        if (!step) return { text: `FORGE FINISHED after ${n} tool results` };
        const r = step();
        return r.name ? { toolCall: r } : r;
      }
      case "Forge planner": {
        const runId = find([req.prompt], /Plan Forge run `([^`]+)`/);
        if (n === 0) return { toolCall: { name: "write", args: { filePath: path.join(dir, ".forge/runs", runId, "plan.json"), content: JSON.stringify(GREET_PLAN, null, 2) } } };
        if (n === 1) return { toolCall: bash(`${F} plan validate ${runId}`) };
        return { text: `PLANNED: ${R.at(-1).split("\n")[0]}` };
      }
      case "Forge builder": {
        const brief = find([req.prompt], /brief at (\S+)/);
        const [, runId] = brief.match(/runs\/([^/]+)\//);
        // GPT-family models (Luna) get OpenCode's apply_patch tool instead of write/edit.
        if (n === 0) {
          assert.ok(req.tools.includes("apply_patch"), `builder has apply_patch: ${req.tools}`);
          return { toolCall: { name: "apply_patch", args: { patchText: "*** Begin Patch\n*** Add File: src/greet.js\n+exports.greet = (name) => `Hello, ${name}!`;\n*** End Patch" } } };
        }
        if (n === 1) return { toolCall: bash(`${F} task check ${runId} T1`) };
        return { text: "DONE: created src/greet.js" };
      }
      case "Forge verifier": {
        const [, taskId, runId] = req.prompt.match(/Verify Forge task (\S+) of run (\S+)/);
        if (n === 0) return { toolCall: bash(`${F} task verify ${runId} ${taskId}`) };
        if (n === 1) return { toolCall: bash(`${F} task judge ${runId} ${taskId} ${lastJson(R).pendingReview[0]} pass --reason 'src/greet.js:1 single pure export'`) };
        if (n === 2) return { toolCall: bash(`${F} task verdict ${runId} ${taskId}`) };
        return { text: `VERDICT: ${lastJson(R).status}` };
      }
      case "Forge integrator": {
        const runId = find([req.prompt], /Integrate Forge run `([^`]+)`/);
        if (n === 0) return { toolCall: bash(`${F} run verify ${runId}`) };
        return { text: `checks ${lastJson(R).status}; PR none` };
      }
      case "Forge standards reviewer":
      case "Forge consistency reviewer":
      case "Forge test-coverage reviewer":
      case "Forge risk reviewer": {
        const reviewId = find([req.prompt], /Review id: (\S+)/);
        const lens = find([req.prompt], /--lens (\w+)/);
        const findings = {
          standards: [],
          tests: [],
          consistency: [{ file: "src/greet.js", line: 1, endLine: 1, severity: "low", confidence: "high", category: "consistency", title: "Arrow export differs from module style", detail: "Other modules in src export named functions declared with the function keyword, not arrows." }],
          risk: [{ file: "src/greet.js", line: 1, endLine: 1, severity: "high", confidence: "high", category: "error-handling", title: "greet accepts undefined and prints Hello, undefined!", detail: "Calling greet() without a name returns 'Hello, undefined!' to the user instead of rejecting the input." }],
        }[lens];
        if (n === 0) return { toolCall: bash(`${F} review add ${reviewId} --lens ${lens} <<'FORGE_JSON'\n${JSON.stringify(findings, null, 2)}\nFORGE_JSON`, `submit ${lens} findings`) };
        return { text: `SUBMITTED ${findings.length} findings: ${R.at(-1).slice(0, 120)}` };
      }
      default:
        return { text: "Forge e2e" };
    }
  });
  try {
    dir = makeRepo({ "README.md": "# greet\n", "src/index.js": "module.exports = {};\n" });
    const env = isolatedEnv();
    writeGatewayConfig(dir, gw.port);
    const inst = spawnSync(process.execPath, [path.join(REPO, "bin/oc-forge.mjs"), "install", "--planner", "gateway/planner-x"], { cwd: dir, env: { ...env, PWD: dir }, encoding: "utf8" });
    assert.equal(inst.status, 0, inst.stderr);
    // The team commits .opencode/ so it is not "dirty" state; Forge ignores tooling dirs anyway.
    const run = await runOpencode(dir, env, ["run", "--agent", "forge", "--format", "json", "Add a greet helper"]);
    const dump = () => JSON.stringify(gw.log.map(({ model, agent, toolResults, reply }) => ({ model, agent, last: toolResults.at(-1)?.slice(0, 300), reply: JSON.stringify(reply).slice(0, 200) })), null, 1);
    if (process.env.FORGE_E2E_DUMP) fs.writeFileSync(process.env.FORGE_E2E_DUMP, JSON.stringify(gw.log, null, 1));

    const final = gw.log.filter((l) => l.agent === "Forge").at(-1);
    assert.match(JSON.stringify(final.reply), /FORGE FINISHED/, `orchestrator reached the end\n${dump()}\n${run.err.slice(-2000)}`);

    // Every agent spoke, each on the right model.
    const agents = new Set(gw.log.map((l) => l.agent));
    assert.ok(!gw.log.some((l) => l.agent === "Forge integrator"), "no integrator without an Azure DevOps remote");
    const verifyOut = gw.log.filter((l) => l.agent === "Forge").at(-1).toolResults.find((r) => r.includes('"integration"'));
    assert.match(verifyOut, /"needed": false/);
    for (const a of ["Forge", "Forge planner", "Forge builder", "Forge verifier", "Forge standards reviewer", "Forge consistency reviewer", "Forge risk reviewer", "Forge test-coverage reviewer"]) {
      assert.ok(agents.has(a), `${a} ran`);
    }
    for (const l of gw.log.filter((x) => x.agent.startsWith("Forge"))) {
      assert.equal(l.model, l.agent === "Forge planner" ? "planner-x" : "gpt-6-luna", `${l.agent} model`);
    }
    // No tool call was refused by a permission rule anywhere in the pipeline.
    const refusals = gw.log.flatMap((l) => l.toolResults.filter((r) => /rule which prevents you/.test(r)).map((r) => `${l.agent}: ${r.slice(0, 200)}`));
    assert.deepEqual([...new Set(refusals)], [], "no permission refusals");

    // The repository and Forge state reflect a real run.
    const runs = fs.readdirSync(path.join(dir, ".forge/runs"));
    assert.equal(runs.length, 1);
    const state = JSON.parse(fs.readFileSync(path.join(dir, ".forge/runs", runs[0], "state.json"), "utf8"));
    assert.equal(state.status, "complete");
    assert.equal(state.tasks.T1.status, "done");
    const orch = gw.log.filter((l) => l.agent === "Forge").at(-1).toolResults;
    assert.ok(orch.some((r) => /"status": "needs-review"/.test(r)), "finish handed the review criterion to the verifier");
    assert.ok(orch.some((r) => /"status": "done"/.test(r) && /"commit": "[0-9a-f]{40}"/.test(r)), "finish committed the task");
    const verify = JSON.parse(fs.readFileSync(path.join(dir, ".forge/runs", runs[0], "tasks/T1/verify-1.json"), "utf8"));
    assert.equal(verify.results.find((r) => r.id === "T1-AC1").reused, true, "builder's self-check reused, not run twice");
    assert.match(spawnSync("git", ["log", "-1", "--format=%s"], { cwd: dir, encoding: "utf8" }).stdout, /^forge\(T1\): Create greet helper/);
    assert.equal(spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim(), `forge/${runs[0]}`);
    const reviewId = state.reviews[0];
    const meta = JSON.parse(fs.readFileSync(path.join(dir, ".forge/reviews", reviewId, "meta.json"), "utf8"));
    assert.equal(meta.status, "ranked");
    assert.deepEqual(meta.counts, { P1: 0, P2: 1, P3: 0, P4: 1 });
    assert.ok(fs.existsSync(path.join(dir, ".forge/runs", runs[0], "report.md")));
  } finally {
    await gw.close();
  }
});

function writeGatewayConfig(dir, port, extra = {}) {
  fs.writeFileSync(
    path.join(dir, "opencode.json"),
    JSON.stringify({
      ...extra,
      $schema: "https://opencode.ai/config.json",
      provider: {
        gateway: {
          npm: "@ai-sdk/openai-compatible",
          name: "Mock API gateway",
          options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "test" },
          models: { "gpt-6-luna": { name: "GPT-6 Luna (mock)", tool_call: true }, "planner-x": { name: "Planner (mock)", tool_call: true } },
        },
      },
      model: "gateway/planner-x",
      small_model: "gateway/planner-x",
      autoupdate: false,
      share: "disabled",
    }),
  );
  // Commit the tooling config so the run starts from a clean tree.
  spawnSync("git", ["add", "opencode.json"], { cwd: dir });
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "opencode config"], { cwd: dir });
}

// ------------------------------------------------------------------------------------------------
// Standalone PR review (/forge-review 42) against a mock Azure DevOps MCP server.

test("/forge-review posts ranked findings to the Azure DevOps PR through the MCP connection", { skip: !available && "opencode binary not found", timeout: 600_000 }, async () => {
  // A clone sitting on main, whose origin has PR branch feature/orders.
  const work = makeRepo({ "src/api.js": "module.exports = function list(req, res) {\n  res.json([]);\n};\n" });
  const origin = path.join(tmpDir(), "origin.git");
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const g = (cwd, ...a) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, encoding: "utf8" });
  g(work, "remote", "add", "origin", origin);
  g(work, "push", "-q", "origin", "main");
  g(work, "checkout", "-q", "-b", "feature/orders");
  fs.writeFileSync(path.join(work, "src/api.js"), 'module.exports = async function getOrder(req, res) {\n  const rows = await db.query("SELECT * FROM orders WHERE id = " + req.query.id);\n  res.json(rows[0]);\n};\n');
  g(work, "commit", "-qam", "orders");
  g(work, "push", "-q", "origin", "feature/orders");
  const sourceSha = g(work, "rev-parse", "HEAD").stdout.trim();
  const dir = path.join(tmpDir(), "clone");
  g(tmpDir(), "clone", "-q", origin, dir);

  const adoLog = path.join(tmpDir(), "ado.jsonl");
  const pr = { pullRequestId: 42, title: "Orders endpoint", sourceRefName: "refs/heads/feature/orders", targetRefName: "refs/heads/main", lastMergeSourceCommit: { commitId: sourceSha }, repository: { id: "repo-guid", name: "orders", project: { name: "Shop" } } };

  let reviewDir;
  let reviewId;
  const gw = await startMockGateway((req) => {
    const R = req.toolResults;
    const n = R.length;
    const ado = (tool) => req.tools.find((t) => t.endsWith(tool));
    const addFile = (rel, text) => ({ name: "apply_patch", args: { patchText: `*** Begin Patch\n*** Add File: ${rel}\n${text.split("\n").map((l) => `+${l}`).join("\n")}\n*** End Patch` } });
    switch (req.agent) {
      case "Forge reviewer": {
        if (n >= 1) ({ reviewId, reviewDir } = JSON.parse(R[0].slice(R[0].indexOf("{"))));
        if (n === 0) return { toolCall: bash(`${F} review init --pr 42`) };
        if (n === 1) return { toolCall: { name: ado("repo_pull_request"), args: { action: "get", repositoryId: "orders", pullRequestId: 42, project: "Shop" } } };
        if (n === 2) return { toolCall: addFile(`${reviewDir}/pr.json`, R[1]) };
        if (n === 3) return { toolCall: bash(`${F} review prepare ${reviewId}`) };
        if (n === 4) {
          const lenses = lastJson(R).lenses;
          return { toolCalls: Object.keys(lenses).map((l) => task(lenses[l].agent, lenses[l].prompt)) };
        }
        const L = n > 4 ? Object.keys(JSON.parse(R[3].slice(R[3].indexOf("{"))).lenses).length : 0;
        if (n === 4 + L) return { toolCall: { name: ado("repo_pull_request_thread"), args: { action: "list", repositoryId: "repo-guid", pullRequestId: 42, project: "Shop" } } };
        if (n === 5 + L) return { toolCall: addFile(`${reviewDir}/existing-threads.json`, R[4 + L]) };
        if (n === 6 + L) return { toolCall: bash(`${F} review rank ${reviewId}`) };
        if (n === 7 + L) {
          const post = lastJson(R).post;
          return { toolCalls: [...post.inline, post.summary].map((c) => ({ name: ado("repo_pull_request_thread_write"), args: c.args })) };
        }
        if (n > 7 + L && !R.at(-1).includes('"ok"')) {
          const post = JSON.parse(fs.readFileSync(path.join(dir, reviewDir, "comments.json"), "utf8"));
          const created = R.slice(8 + L).map((r) => JSON.parse(r.slice(r.indexOf("{"))).id);
          const fps = [...post.map((c) => c.fingerprint), "summary"];
          return { toolCall: bash(fps.map((fp, i) => `${F} review record ${reviewId} ${fp} ${created[i]}`).join(" && ")) };
        }
        return { text: "REVIEW POSTED" };
      }
      case "Forge standards reviewer":
      case "Forge consistency reviewer":
      case "Forge test-coverage reviewer":
      case "Forge risk reviewer": {
        const id = req.prompt.match(/Review id: (\S+)/)[1];
        const lens = req.prompt.match(/--lens (\w+)/)[1];
        const f = (o) => ({ file: "src/api.js", line: 2, endLine: 2, confidence: "high", detail: "req.query.id flows straight into the SQL text, so a crafted id reads every order in the table.", ...o });
        const findings = {
          risk: [f({ severity: "critical", category: "security", title: "SQL injection through the id query parameter" })],
          standards: [f({ severity: "medium", category: "security", title: "SQL built by string concatenation with id" }), f({ line: 3, endLine: 3, severity: "low", category: "standards", title: "Response not typed", detail: "The standards ask for typed DTO responses rather than raw database rows being returned." })],
          consistency: [f({ line: 1, endLine: 1, severity: "medium", category: "consistency", title: "Handler bypasses the repository layer", detail: "Every other handler goes through src/repositories, this one queries db directly from the route." })],
          tests: [],
        }[lens];
        if (n === 0) return { toolCall: bash(`${F} review add ${id} --lens ${lens} <<'FORGE_JSON'\n${JSON.stringify(findings)}\nFORGE_JSON`) };
        return { text: `SUBMITTED ${findings.length}` };
      }
      default:
        return { text: "Forge review e2e" };
    }
  });
  try {
    const env = isolatedEnv();
    writeGatewayConfig(dir, gw.port, {
      mcp: {
        "azure-devops": {
          type: "local",
          command: [process.execPath, path.join(REPO, "test/e2e/mock-ado-mcp.mjs")],
          environment: { MOCK_ADO_LOG: adoLog, MOCK_ADO_PR: JSON.stringify(pr) },
          enabled: true,
        },
      },
    });
    const inst = spawnSync(process.execPath, [path.join(REPO, "bin/oc-forge.mjs"), "install"], { cwd: dir, env: { ...env, PWD: dir }, encoding: "utf8" });
    assert.equal(inst.status, 0, inst.stderr);
    const run = await runOpencode(dir, env, ["run", "--command", "forge-review", "--format", "json", "42"]);
    if (process.env.FORGE_E2E_DUMP) fs.writeFileSync(process.env.FORGE_E2E_DUMP, JSON.stringify(gw.log, null, 1));

    const reviewer = gw.log.filter((l) => l.agent === "Forge reviewer");
    assert.match(JSON.stringify(reviewer.at(-1)?.reply), /REVIEW POSTED/, `reviewer finished; stderr: ${run.err.slice(-1500)}`);
    assert.ok(reviewer[0].tools.some((t) => t.endsWith("repo_pull_request_thread_write")), `ADO MCP tools visible: ${reviewer[0].tools}`);
    for (const l of gw.log.filter((x) => x.agent.startsWith("Forge"))) assert.equal(l.model, "gpt-6-luna", `${l.agent} on Luna`);
    const refusals = gw.log.flatMap((l) => l.toolResults.filter((r) => /rule which prevents you/.test(r)));
    assert.deepEqual(refusals, []);

    const calls = fs.readFileSync(adoLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const creates = calls.filter((c) => c.name === "repo_pull_request_thread_write");
    assert.equal(creates.length, 4, "3 inline comments (duplicate merged) + 1 summary");
    const [p1] = creates;
    assert.equal(p1.args.filePath, "/src/api.js");
    assert.equal(p1.args.rightFileStartLine, 2);
    assert.equal(p1.args.rightFileEndOffset, '  const rows = await db.query("SELECT * FROM orders WHERE id = " + req.query.id);'.length + 1);
    assert.equal(p1.args.repositoryId, "repo-guid");
    assert.equal(p1.args.project, "Shop");
    assert.match(p1.args.content, /🔴 P1 · security\*\* — SQL injection/);
    assert.match(p1.args.content, /Also flagged: standards/);
    const summary = creates.at(-1);
    assert.equal(summary.args.filePath, undefined);
    assert.match(summary.args.content, /Forge review — 🔴 Changes required/);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, reviewDir, "meta.json"), "utf8"));
    assert.equal(meta.status, "posted");
    assert.deepEqual(meta.posted, { ok: 4, failed: 0, expected: 4 });
    assert.equal(spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim(), "main", "checkout untouched");
  } finally {
    await gw.close();
  }
});

// ------------------------------------------------------------------------------------------------
// /forge-sync: OpenCode's default agent discovers the forge-sync skill, loads it and syncs the branch.

test("/forge-sync: the default agent loads the forge-sync skill and syncs the feature branch with main", { skip: !available && "opencode binary not found", timeout: 600_000 }, async () => {
  const g = (cwd, ...a) => {
    const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };
  const seed = makeRepo({ "app.txt": "v1\n" });
  const origin = path.join(tmpDir(), "origin.git");
  g(seed, "init", "-q", "--bare", "-b", "main", origin);
  g(seed, "remote", "add", "origin", origin);
  g(seed, "push", "-q", "origin", "main");
  const dir = path.join(tmpDir(), "me");
  g(tmpDir(), "clone", "-q", origin, dir);
  g(dir, "checkout", "-q", "-b", "feature/sync");

  const gw = await startMockGateway((req) => {
    if (!req.tools.includes("skill")) return { text: "Sync session" }; // title generation etc.
    const n = req.toolResults.length;
    if (n === 0) {
      assert.match(req.system, /forge-sync/, "the skill is advertised to the agent");
      return { toolCall: { name: "skill", args: { name: "forge-sync" } } };
    }
    if (n === 1) return { toolCall: bash(`${F} sync`, "Sync branch with main") };
    return { text: `SYNC REPORTED: ${req.toolResults.at(-1).slice(0, 200)}` };
  });
  try {
    const env = isolatedEnv();
    writeGatewayConfig(dir, gw.port); // commits opencode.json on the feature branch
    const inst = spawnSync(process.execPath, [path.join(REPO, "bin/oc-forge.mjs"), "install", "--model", "gateway/gpt-6-luna"], { cwd: dir, env: { ...env, PWD: dir }, encoding: "utf8" });
    assert.equal(inst.status, 0, inst.stderr);
    assert.ok(fs.existsSync(path.join(dir, ".opencode/skills/forge-sync/SKILL.md")));
    // A teammate updates main; we have uncommitted work (and an untracked .opencode/ install).
    const mate = path.join(tmpDir(), "mate");
    g(tmpDir(), "clone", "-q", origin, mate);
    fs.writeFileSync(path.join(mate, "app.txt"), "v2 from main\n");
    g(mate, "commit", "-qam", "main moves on");
    g(mate, "push", "-q", "origin", "main");
    fs.writeFileSync(path.join(dir, "wip.txt"), "my uncommitted work\n");

    const run = await runOpencode(dir, env, ["run", "--command", "forge-sync", "--format", "json", ""]);
    const agentReqs = gw.log.filter((l) => l.tools.includes("skill"));
    assert.ok(agentReqs.length >= 3, `agent ran the skill flow (stderr: ${run.err.slice(-1500)})`);
    assert.match(agentReqs[1].toolResults[0], /Sync the feature branch with main\/master/, "skill content loaded");
    assert.match(agentReqs[2].toolResults[1], /"status": "synced"/, agentReqs[2].toolResults[1]);
    assert.equal(fs.readFileSync(path.join(dir, "app.txt"), "utf8"), "v2 from main\n", "main merged in");
    assert.equal(fs.readFileSync(path.join(dir, "wip.txt"), "utf8"), "my uncommitted work\n", "wip restored");
    assert.ok(fs.existsSync(path.join(dir, ".opencode/forge/bin/forge.mjs")), "tooling untouched by the stash");
    assert.equal(g(dir, "rev-parse", "--abbrev-ref", "HEAD").trim(), "feature/sync");
    assert.equal(g(dir, "stash", "list").trim(), "");
  } finally {
    await gw.close();
  }
});

// ------------------------------------------------------------------------------------------------
// /forge-address-review: PR threads → plan (fix task + reply) → critic → build on the PR branch →
// push → replies posted on each thread.

test("/forge-address-review fixes a review comment on the PR branch, pushes, and replies on every thread", { skip: !available && "opencode binary not found", timeout: 600_000 }, async () => {
  const g = (cwd, ...a) => {
    const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };
  const seed = makeRepo({ "src/sum.js": "export function sum(a, b) {\n  return a + b;\n}\n" });
  const origin = path.join(tmpDir(), "origin.git");
  g(seed, "init", "-q", "--bare", "-b", "main", origin);
  g(seed, "remote", "add", "origin", origin);
  g(seed, "push", "-q", "origin", "main");
  g(seed, "push", "-q", "origin", "main:feature/sum");
  const dir = path.join(tmpDir(), "me");
  g(tmpDir(), "clone", "-q", origin, dir);

  const adoLog = path.join(tmpDir(), "ado.jsonl");
  const pr = { pullRequestId: 77, title: "Sum", sourceRefName: "refs/heads/feature/sum", targetRefName: "refs/heads/main", repository: { id: "repo-guid", name: "r", project: { name: "P", id: "proj-guid" } } };
  const threads = [
    { id: 1, status: "active", threadContext: { filePath: "/src/sum.js", rightFileStart: { line: 2 }, rightFileEnd: { line: 2 } }, comments: [{ id: 1, author: { displayName: "Ana" }, content: "Please reject non-numbers with a TypeError.", commentType: "text" }] },
    { id: 2, status: "active", comments: [{ id: 1, author: { displayName: "Ben" }, content: "Should we use reduce?", commentType: "text" }] },
  ];
  const PLAN = {
    version: 1,
    goal: "Address PR 77 review comments",
    context: { commands: {} },
    acceptance: [{ id: "RUN-1", description: "src/sum.js still exists after the fixes", check: { type: "file_exists", path: "src/sum.js" } }],
    tasks: [
      {
        id: "T1",
        title: "Reject non-number arguments",
        objective: "Make sum throw a TypeError when a or b is not a number.",
        files: { create: [], modify: ["src/sum.js"], read: [] },
        instructions: ["At the top of sum, throw new TypeError('sum expects numbers') unless both arguments are numbers."],
        acceptance: [{ id: "T1-AC1", description: "sum.js throws a TypeError for non-number input", check: { type: "file_contains", path: "src/sum.js", pattern: "throw new TypeError" } }],
        source: { type: "thread", threadId: 1 },
      },
    ],
    replies: [{ threadId: 2, answer: "Kept `a + b`: reduce adds nothing for exactly two arguments.", status: "Closed" }],
  };

  let runId;
  let runDir;
  const gw = await startMockGateway((req) => {
    const R = req.toolResults;
    const n = R.length;
    const ado = (tool) => req.tools.find((t) => t.endsWith(tool));
    const addFile = (rel, text) => ({ name: "apply_patch", args: { patchText: `*** Begin Patch\n*** Add File: ${rel}\n${text.split("\n").map((l) => `+${l}`).join("\n")}\n*** End Patch` } });
    const one = (c) => ({ toolCall: c });
    switch (req.agent) {
      case "Forge address-review": {
        if (n >= 1) ({ runId, runDir } = JSON.parse(R[0].slice(R[0].indexOf("{"))));
        const steps = [
          () => bash(`${F} address start --pr 77`),
          () => ({ name: ado("repo_pull_request"), args: { action: "get", repositoryId: "r", pullRequestId: 77, project: "P" } }),
          () => addFile(`${runDir}/pr.json`, R[1]),
          () => ({ name: ado("repo_pull_request_thread"), args: { action: "list", repositoryId: "repo-guid", pullRequestId: 77, project: "P" } }),
          () => addFile(`${runDir}/threads-raw.json`, R[3]),
          () => bash(`${F} address checkout ${runId}`),
          () => bash(`${F} address threads ${runId}`),
          () => task("forge-planner", `Plan Forge run \`${runId}\`. This is an address-review run for PR 77. Every open thread in \`${runDir}/threads.md\` must get a fix task or a reply.`),
          () => bash(`${F} plan validate ${runId}`),
          () => task("forge-plan-critic", `Critique the plan of Forge run ${runId}`),
          () => bash(`${F} plan accept ${runId}`),
          () => bash(`${F} task start ${runId} T1 --json`),
          () => task("forge-builder", `Execute the Forge task brief at ${JSON.parse(R[11].slice(R[11].indexOf("{"))).briefPath}`),
          () => task("forge-verifier", `Verify Forge task T1 of run ${runId}`),
          () => bash(`${F} task commit ${runId} T1`),
          () => task("forge-integrator", `Integrate Forge run ${runId} (address mode): run the run-level checks and push the PR branch`),
          () => bash(`${F} address replies ${runId}`),
          () => ({ toolCalls: JSON.parse(R[16].slice(R[16].indexOf("{"))).replies.map((r) => ({ name: ado("repo_pull_request_thread_write"), args: r.args })) }),
        ];
        if (n < steps.length) {
          const r = steps[n]();
          return r.name ? one(r) : r;
        }
        if (n === steps.length + 1) return one(bash(`${F} address record ${runId} 1 ok && ${F} address record ${runId} 2 ok && ${F} run finish ${runId}`));
        return { text: "ADDRESSED" };
      }
      case "Forge planner": {
        const id = req.prompt.match(/Plan Forge run `([^`]+)`/)[1];
        if (n === 0) return one({ name: "write", args: { filePath: path.join(dir, ".forge/runs", id, "plan.json"), content: JSON.stringify(PLAN, null, 2) } });
        if (n === 1) return one(bash(`${F} plan validate ${id}`));
        return { text: "PLANNED" };
      }
      case "Forge plan critic": {
        const id = req.prompt.match(/run (\S+)$/)[1];
        if (n === 0) return one(bash(`${F} plan critique ${id} <<'FORGE_JSON'\n{"verdict":"approve","issues":[{"taskId":"T1","severity":"minor","problem":"The check only greps for the throw statement, not the behaviour.","suggestion":"Add a node -e check calling sum('x', 1)."}]}\nFORGE_JSON`));
        return { text: "CRITIQUE: approve — 0 blocking, 1 minor" };
      }
      case "Forge builder": {
        const id = req.prompt.match(/runs\/([^/]+)\//)[1];
        if (n === 0) return one({ name: "apply_patch", args: { patchText: "*** Begin Patch\n*** Update File: src/sum.js\n@@ export function sum(a, b) {\n+  if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError('sum expects numbers');\n   return a + b;\n*** End Patch" } });
        if (n === 1) return one(bash(`${F} task check ${id} T1`));
        return { text: "DONE: TypeError guard added" };
      }
      case "Forge verifier": {
        const [, t, id] = req.prompt.match(/Verify Forge task (\S+) of run (\S+)/);
        if (n === 0) return one(bash(`${F} task verify ${id} ${t}`));
        if (n === 1) return one(bash(`${F} task verdict ${id} ${t}`));
        return { text: "VERDICT: verified" };
      }
      case "Forge integrator": {
        const id = req.prompt.match(/Integrate Forge run (\S+)/)[1];
        if (n === 0) return one(bash(`${F} run verify ${id}`));
        if (n === 1) return one(bash("git push origin feature/sum"));
        return { text: "checks PASS; pushed feature/sum" };
      }
      default:
        return { text: "Forge address e2e" };
    }
  });
  try {
    const env = isolatedEnv();
    // Keep the clone clean: Forge's opencode.json lives in .opencode/ (tooling, ignored by Forge).
    fs.mkdirSync(path.join(dir, ".opencode"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".opencode", "opencode.json"),
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        provider: { gateway: { npm: "@ai-sdk/openai-compatible", name: "gw", options: { baseURL: `http://127.0.0.1:${gw.port}/v1`, apiKey: "t" }, models: { "gpt-6-luna": { name: "Luna", tool_call: true }, "planner-x": { name: "P", tool_call: true } } } },
        model: "gateway/planner-x",
        small_model: "gateway/planner-x",
        mcp: { "azure-devops": { type: "local", command: [process.execPath, path.join(REPO, "test/e2e/mock-ado-mcp.mjs")], environment: { MOCK_ADO_LOG: adoLog, MOCK_ADO_PR: JSON.stringify(pr), MOCK_ADO_THREADS: JSON.stringify(threads) }, enabled: true } },
      }),
    );
    const inst = spawnSync(process.execPath, [path.join(REPO, "bin/oc-forge.mjs"), "install", "--planner", "gateway/planner-x"], { cwd: dir, env: { ...env, PWD: dir }, encoding: "utf8" });
    assert.equal(inst.status, 0, inst.stderr);
    const run = await runOpencode(dir, env, ["run", "--command", "forge-address-review", "--format", "json", "77"]);
    if (process.env.FORGE_E2E_DUMP) fs.writeFileSync(process.env.FORGE_E2E_DUMP, JSON.stringify(gw.log, null, 1));

    const main = gw.log.filter((l) => l.agent === "Forge address-review");
    assert.match(JSON.stringify(main.at(-1)?.reply), /ADDRESSED/, `finished; stderr: ${run.err.slice(-1500)}`);
    const refusals = gw.log.flatMap((l) => l.toolResults.filter((r) => /rule which prevents you/.test(r)).map((r) => `${l.agent}: ${r.slice(0, 160)}`));
    assert.deepEqual([...new Set(refusals)], []);
    for (const l of gw.log.filter((x) => x.agent.startsWith("Forge"))) assert.equal(l.model, l.agent === "Forge planner" ? "planner-x" : "gpt-6-luna", l.agent);

    // The fix is committed on the PR branch and pushed to origin.
    assert.match(g(origin, "show", "feature/sum:src/sum.js"), /throw new TypeError/);
    assert.match(g(origin, "log", "-1", "--format=%s", "feature/sum"), /^forge\(T1\): Reject non-number arguments/);
    // Every thread got its reply, with the right status.
    const calls = fs.readFileSync(adoLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((c) => c.args.action === "reply");
    assert.deepEqual(calls.map((c) => [c.args.threadId, c.args.status]), [[1, "Fixed"], [2, "Closed"]]);
    assert.match(calls[0].args.content, /Addressed in `[0-9a-f]{8}`: Make sum throw a TypeError/);
    const state = JSON.parse(fs.readFileSync(path.join(dir, runDir, "state.json"), "utf8"));
    assert.equal(state.status, "complete");
    assert.ok(fs.existsSync(path.join(dir, runDir, "critiques", "critique-01.json")), "critic verdict recorded");
  } finally {
    await gw.close();
  }
});
