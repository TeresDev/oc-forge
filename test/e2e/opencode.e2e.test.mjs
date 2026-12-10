// End-to-end: a real OpenCode binary + Forge's generated agents + a mock API gateway.
// Proves (1) `auto:luna` resolves against `opencode models`, (2) the orchestrator spawns Forge
// subagents through OpenCode's own subagent mechanism, (3) every non-planner agent's requests go
// to the Luna model while the planner uses its own configured model, and (4) agent permissions
// allow the Forge CLI but deny git commit for builders.
//
// Needs an `opencode` binary (1.x or 2.x): set OPENCODE_BIN or put it on PATH. Skipped otherwise. The mock scripts
// speak 1.x tool names; on 2.x the mock gateway translates (see mock-gateway.mjs) and `run` takes 2.x arguments.
// OpenCode downloads the @ai-sdk/openai-compatible provider on first use (network required).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { startMockGateway as startGateway } from "./mock-gateway.mjs";
import { makeRepo, REPO, tmpDir } from "../helpers.mjs";
import { parseVersion } from "../../forge/lib/install.mjs";

const BIN = process.env.OPENCODE_BIN || "opencode";
const version = spawnSync(BIN, ["--version"], { encoding: "utf8" });
const available = version.status === 0;
const V2 = available && parseVersion(version.stdout).major >= 2;
const startMockGateway = (script) => startGateway(script, { v2: V2 });
// A tool call refused by a permission rule (1.x wording / 2.x error type).
const REFUSED = /rule which prevents you|permission\.rejected/;

/** 1.x: `run --dir <dir> …`. 2.x: no --dir (cwd), private server. (Commands on 2.x: runCommandV2.) */
function runArgs(dir, args) {
  return V2 ? [args[0], "--standalone", ...args.slice(1)] : [...args.slice(0, 1), "--dir", dir, ...args.slice(1)];
}

function isolatedEnv() {
  const base = tmpDir("forge-oc-home-");
  const env = { ...process.env, FORGE_MEMORY: "off", FORGE_OPENCODE_BIN: BIN, OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_LSP_DOWNLOAD: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1" };
  for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
    env[k] = path.join(base, k.toLowerCase());
    fs.mkdirSync(env[k], { recursive: true });
  }
  return env;
}

function spawnAsync(args, { cwd, env, timeoutMs = 120_000 }) {
  return new Promise((resolve) => {
    const child = spawn(BIN, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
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

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * OpenCode 2.x `run` sends `/name …` as plain text, so a slash command runs through the server API instead: a
 * private service (own port, isolated XDG dirs) → session in `dir` → session.command → wait until no session
 * (including background subagents) is running → stop the service. This is what the TUI does for `/name …`.
 */
async function runCommandV2(dir, env, { name, text, model }, timeoutMs) {
  const opts = { cwd: dir, env: { ...env, PWD: dir } };
  const oc = (...a) => spawnAsync(a, opts);
  await oc("service", "set", "port", String(await freePort()));
  const started = await oc("service", "start");
  if (started.code !== 0) return started;
  try {
    const body = { location: { directory: dir } };
    if (model) body.model = { providerID: model.split("/")[0], id: model.split("/").slice(1).join("/") };
    const created = await oc("api", "POST", "/api/session", "-d", JSON.stringify(body));
    if (created.code !== 0) return created;
    const id = JSON.parse(created.out).data.id;
    const sent = await oc("api", "POST", `/api/session/${id}/command`, "-d", JSON.stringify({ name, text }));
    if (sent.code !== 0) return sent;
    const deadline = Date.now() + timeoutMs;
    for (let idle = 0; idle < 3 && Date.now() < deadline; ) {
      await new Promise((r) => setTimeout(r, 1000));
      const active = await oc("api", "GET", "/api/session/active");
      idle = active.code === 0 && /"data":\s*\{\s*\}/.test(active.out) ? idle + 1 : 0;
    }
    return { code: 0, out: "", err: "" };
  } finally {
    await oc("service", "stop");
  }
}

function runOpencode(dir, env, args, timeoutMs = 240_000) {
  if (V2 && args.includes("--command")) {
    const at = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
    return runCommandV2(dir, env, { name: at("--command"), text: args.at(-1), model: at("--model") }, timeoutMs);
  }
  return new Promise((resolve) => {
    // The npm launcher resolves the project from $PWD, so set it as well as cwd.
    const child = spawn(BIN, runArgs(dir, args), { cwd: dir, env: { ...env, PWD: dir }, stdio: ["ignore", "pipe", "pipe"] });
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
    assert.match(inst.stdout, /worker model \(Forge's subagents except the planner\): gateway\/gpt-6-luna/);
    assert.match(inst.stdout, /main model \(forge and the agents you talk to\): inherit/);

    // 2. Orchestrator → builder subagent → bash.
    const run = await runOpencode(dir, env, ["run", "--agent", "forge", "--format", "json", "Build the thing"]);
    if (process.env.FORGE_E2E_DEBUG) console.error(JSON.stringify(gw.log.map(({ model, agent, tools, toolResults, reply }) => ({ model, agent, tools: tools.length, toolResults: toolResults.map((t) => t.slice(0, 160)), reply })), null, 1));
    const forgeReqs = gw.log.filter((l) => l.agent === "Forge");
    const builderReqs = gw.log.filter((l) => l.agent === "Forge builder");
    assert.ok(forgeReqs.length >= 2, `orchestrator was called (log: ${JSON.stringify(gw.log.map((l) => l.agent))}; stderr: ${run.err.slice(-2000)})`);
    assert.ok(builderReqs.length >= 3, `builder subagent was spawned and ran its tools (stderr: ${run.err.slice(-2000)})`);
    assert.ok(forgeReqs.every((l) => l.model === "planner-x"), `the forge agent follows the session model (/models): ${JSON.stringify(forgeReqs.map((l) => l.model))}`);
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
    assert.match(plannerReqs[1].toolResults[0], /^6\s*$/m, "planner may read Forge config");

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
        // The orchestrator's whole job is the advance loop: advance → launch what it says → advance → … → reply.
        if (n === 0) return { toolCall: bash(`${F} advance --goal 'Add a greet helper'`) };
        const runId = find(R, /"runId": "([^"]+)"/);
        const last = (() => {
          const r = R.at(-1);
          try {
            return JSON.parse(r.slice(r.indexOf("{")));
          } catch {
            return null;
          }
        })();
        if (last?.launch) return { toolCalls: last.launch.map((l) => task(l.agent, l.prompt)) };
        if (last?.done) return { text: `FORGE FINISHED after ${n} tool results: ${JSON.stringify(last.summary).slice(0, 300)}` };
        if (last?.stop) return { text: `FORGE STOPPED: ${last.reason}` };
        return { toolCall: bash(`${F} advance ${runId}`) };
      }
      case "Forge plan critic": {
        const id = req.prompt.match(/run (\S+)$/)[1];
        if (n === 0) return { toolCall: bash(`${F} plan critique ${id} <<'FORGE_JSON'\n{"verdict":"approve","issues":[]}\nFORGE_JSON`) };
        return { text: "CRITIQUE: approve" };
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
    for (const a of ["Forge", "Forge planner", "Forge plan critic", "Forge builder", "Forge verifier", "Forge standards reviewer", "Forge consistency reviewer", "Forge risk reviewer", "Forge test-coverage reviewer"]) {
      assert.ok(agents.has(a), `${a} ran`);
    }
    for (const l of gw.log.filter((x) => x.agent.startsWith("Forge"))) {
      assert.equal(l.model, expectedModel(l.agent), `${l.agent} model`);
    }
    // No tool call was refused by a permission rule anywhere in the pipeline.
    const refusals = gw.log.flatMap((l) => l.toolResults.filter((r) => REFUSED.test(r)).map((r) => `${l.agent}: ${r.slice(0, 200)}`));
    assert.deepEqual([...new Set(refusals)], [], "no permission refusals");

    // The repository and Forge state reflect a real run.
    const runs = fs.readdirSync(path.join(dir, ".forge/runs"));
    assert.equal(runs.length, 1);
    const state = JSON.parse(fs.readFileSync(path.join(dir, ".forge/runs", runs[0], "state.json"), "utf8"));
    assert.equal(state.status, "complete");
    assert.equal(state.tasks.T1.status, "done");
    const orch = gw.log.filter((l) => l.agent === "Forge").at(-1).toolResults;
    assert.ok(orch.some((r) => /"phase": "verify"/.test(r)), "advance handed the review criterion to the verifier");
    // 2.x: launches return at once; the orchestrator waited for the background results instead of advancing.
    if (V2) assert.ok(gw.waits.some((w) => w.agent === "Forge"), "orchestrator waited for background subagents");
    const orchCalls = gw.log.filter((l) => l.agent === "Forge").length;
    assert.ok(orchCalls <= 13, `orchestrator made ${orchCalls} model calls`);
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

/** The agents you talk to follow the session model (/models; gpt-6-main in these configs); subagents run on Luna. */
const MAIN_AGENTS = new Set(["Forge", "Forge reviewer", "Forge address-review", "Forge shipper", "Forge docs"]);
const expectedModel = (agent) => (MAIN_AGENTS.has(agent) ? "gpt-6-main" : agent === "Forge planner" ? "planner-x" : "gpt-6-luna");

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
          models: {
            "gpt-6-luna": { name: "GPT-6 Luna (mock)", tool_call: true },
            "planner-x": { name: "Planner (mock)", tool_call: true },
            "gpt-6-main": { name: "Session model (mock)", tool_call: true },
          },
        },
      },
      // The model selected with /models: the agents you talk to follow it (GPT-style id, so OpenCode offers apply_patch).
      model: "gateway/gpt-6-main",
      small_model: "gateway/gpt-6-main",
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
    // 2.x: Code Mode is off for Forge's agents, so MCP tools are direct tools (not only reachable through `execute`).
    if (V2) assert.ok(!reviewer[0].rawTools.includes("execute"), `no Code Mode for Forge agents: ${reviewer[0].rawTools}`);
    for (const l of gw.log.filter((x) => x.agent.startsWith("Forge"))) assert.equal(l.model, expectedModel(l.agent), `${l.agent} model`);
    const refusals = gw.log.flatMap((l) => l.toolResults.filter((r) => REFUSED.test(r)));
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
// Azure DevOps through the team's own CLI skill instead of an MCP server (`install --ado skills`).
test("--ado skills: Forge agents load the team's Azure DevOps skill and may run az (never deletions); builders may not", { skip: !available && "opencode binary not found", timeout: 600_000 }, async () => {
  let skillDir = "";
  let outsider = "";
  const gw = await startMockGateway((req) => {
    const done = req.toolResults.length;
    switch (req.agent) {
      case "Forge":
        if (done === 0) {
          assert.match(req.system, /through your CLI skills/, "the orchestrator is told to use the skills");
          assert.match(req.system, /`ado-cli`/, "the team's skill is named");
          return { toolCall: { name: "skill", args: { name: "ado-cli" } } };
        }
        if (done === 1) return { toolCall: { name: "bash", args: { command: "az repos pr show --id 7 --output json > .forge/pr.json", description: "Get the PR" } } };
        if (done === 2) return { toolCall: { name: "bash", args: { command: "az repos pr delete --id 7", description: "Try a deletion" } } };
        if (done === 3) return { toolCall: { name: "bash", args: { command: `sh ${skillDir}/scripts/threads.sh > .forge/threads.json`, description: "Run the skill's script" } } };
        if (done === 4) return { toolCall: { name: "bash", args: { command: `sh ${outsider}`, description: "Run a script from elsewhere" } } };
        if (done === 5) return { toolCall: { name: "task", args: { subagent_type: "forge-builder", description: "build one task", prompt: "Execute the Forge task brief at .forge/runs/x/tasks/T1/brief-1.md" } } };
        return { text: "ADO SKILL FLOW DONE" };
      case "Forge builder":
        if (done === 0) return { toolCall: { name: "bash", args: { command: "az repos pr list --output json", description: "Try az" } } };
        return { text: "DONE: builder finished" };
      default:
        return { text: "Forge test session" };
    }
  });
  try {
    const dir = makeRepo();
    const env = isolatedEnv();
    // A fake `az` on PATH that records its calls.
    const bin = tmpDir("forge-az-");
    const calls = path.join(bin, "calls.log");
    fs.writeFileSync(path.join(bin, "az"), `#!/bin/sh\necho "$*" >> "${calls}"\necho '{"pullRequestId": 7, "title": "From az"}'\n`, { mode: 0o755 });
    env.PATH = `${bin}${path.delimiter}${env.PATH}`;
    fs.mkdirSync(path.join(dir, ".forge"), { recursive: true });
    fs.mkdirSync(path.join(dir, ".opencode/skills/ado-cli"), { recursive: true });
    // The skill uses az, and a script of its own for threads (Forge allows scripts from the skill's folder only).
    skillDir = path.join(dir, ".opencode/skills/ado-cli");
    fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(skillDir, "scripts/threads.sh"), `echo "threads $*" >> "${calls}"\necho '[{"id": 1}]'\n`);
    outsider = path.join(bin, "elsewhere.sh");
    fs.writeFileSync(outsider, `echo "outsider ran" >> "${calls}"\n`);
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: ado-cli\ndescription: Azure DevOps pull requests and threads with the az CLI\n---\nGet a PR: `az repos pr show --id <id> --output json`.\nList threads:\n```bash\nsh {baseDir}/scripts/threads.sh <id>\n```\n");
    fs.writeFileSync(
      path.join(dir, "opencode.json"),
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        provider: { gateway: { npm: "@ai-sdk/openai-compatible", name: "Mock API gateway", options: { baseURL: `http://127.0.0.1:${gw.port}/v1`, apiKey: "test" }, models: { "gpt-6-luna": { name: "GPT-6 Luna (mock)", tool_call: true } } } },
        model: "gateway/gpt-6-luna",
        small_model: "gateway/gpt-6-luna",
        autoupdate: false,
        share: "disabled",
      }),
    );
    const inst = spawnSync(process.execPath, [path.join(REPO, "bin/oc-forge.mjs"), "install", "--ado", "skills"], { cwd: dir, env: { ...env, PWD: dir }, encoding: "utf8" });
    assert.equal(inst.status, 0, inst.stderr + inst.stdout);

    const run = await runOpencode(dir, env, ["run", "--agent", "forge", "--format", "json", "Address the PR"]);
    if (process.env.FORGE_E2E_DEBUG) console.error(JSON.stringify(gw.log.map(({ agent, toolResults, reply }) => ({ agent, toolResults: toolResults.map((t) => t.slice(0, 200)), reply })), null, 1));
    const forgeReqs = gw.log.filter((l) => l.agent === "Forge");
    const builderReqs = gw.log.filter((l) => l.agent === "Forge builder");
    assert.ok(forgeReqs.length >= 7, `orchestrator ran the whole flow (log: ${JSON.stringify(gw.log.map((l) => l.agent))}; stderr: ${run.err.slice(-2000)})`);
    assert.match(forgeReqs[1].toolResults[0], /az repos pr show/, "the skill's instructions were loaded");
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".forge/pr.json"), "utf8")).pullRequestId, 7, "az ran and its JSON was saved");
    assert.match(forgeReqs[3].toolResults[2] ?? "", /denied|not allowed|permission|rejected/i, "az deletions are refused");
    assert.match(builderReqs[1]?.toolResults[0] ?? "", /denied|not allowed|permission|rejected/i, "builders may not run az");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, ".forge/threads.json"), "utf8")), [{ id: 1 }], "the skill's own script ran");
    assert.match(forgeReqs[5].toolResults[4] ?? "", /denied|not allowed|permission|rejected/i, "a script from outside the skill is refused");
    const log = fs.readFileSync(calls, "utf8");
    assert.match(log, /repos pr show --id 7/);
    assert.doesNotMatch(log, /delete|pr list|outsider ran/, "neither the deletion, the outside script nor the builder's az call ran");
  } finally {
    await gw.close();
  }
});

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
  let pending = null;
  const gw = await startMockGateway((req) => {
    const R = req.toolResults;
    const n = R.length;
    const ado = (tool) => req.tools.find((t) => t.endsWith(tool));
    const addFile = (rel, text) => ({ name: "apply_patch", args: { patchText: `*** Begin Patch\n*** Add File: ${rel}\n${text.split("\n").map((l) => `+${l}`).join("\n")}\n*** End Patch` } });
    const one = (c) => ({ toolCall: c });
    switch (req.agent) {
      case "Forge address-review": {
        // The agent only runs the advance loop: fetch from Azure DevOps when told, launch agents, post replies.
        if (n === 0) return one(bash(`${F} advance --address https://dev.azure.com/org/P/_git/r/pullrequest/77`));
        const last = (() => {
          const r = R.at(-1);
          try {
            return JSON.parse(r.slice(r.indexOf("{")));
          } catch {
            return null;
          }
        })();
        if (last?.runId && !runId) ({ runId } = last), (runDir = `.forge/runs/${runId}`);
        if (pending?.kind === "fetch") {
          // Save each raw tool output to its file: the PR is the object with pullRequestId, the threads are the array.
          const outs = R.slice(-pending.items.length);
          const prOut = outs.find((o) => o.includes("pullRequestId") && !o.trim().startsWith("["));
          const thOut = outs.find((o) => o.trim().startsWith("["));
          pending = { kind: "wrote" };
          // This model gets apply_patch (not write) for edits, as GPT-style models do in OpenCode.
          return { toolCalls: [addFile(`${runDir}/pr.json`, prOut), addFile(`${runDir}/threads-raw.json`, thOut)] };
        }
        if (pending?.kind === "reply") {
          const ids = pending.ids;
          pending = null;
          return one(bash(`${ids.map((id) => `${F} address record ${runId} ${id} ok`).join(" ; ")} ; ${F} advance ${runId}`));
        }
        if (pending?.kind === "wrote") {
          pending = null;
          return one(bash(`${F} advance ${runId}`));
        }
        if (last?.fetch) {
          pending = { kind: "fetch", items: last.fetch };
          return { toolCalls: last.fetch.map((f) => ({ name: ado(f.tool), args: f.args })) };
        }
        if (last?.reply) {
          pending = { kind: "reply", ids: last.reply.map((x) => x.threadId) };
          return { toolCalls: last.reply.map((x) => ({ name: ado(x.tool), args: x.args })) };
        }
        if (last?.launch) return { toolCalls: last.launch.map((l) => task(l.agent, l.prompt)) };
        if (last?.done) return { text: `ADDRESSED: ${JSON.stringify(last.summary).slice(0, 300)}` };
        if (last?.stop) return { text: `STOPPED: ${last.reason}` };
        return one(bash(`${F} advance ${runId}`));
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
        assert.match(req.prompt, /Deliver Forge run `[^`]+` \(address mode\).*push the PR branch `feature\/sum`/);
        if (n === 0) return one(bash("git push origin feature/sum"));
        return { text: "pushed feature/sum" };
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
        provider: { gateway: { npm: "@ai-sdk/openai-compatible", name: "gw", options: { baseURL: `http://127.0.0.1:${gw.port}/v1`, apiKey: "t" }, models: { "gpt-6-luna": { name: "Luna", tool_call: true }, "planner-x": { name: "P", tool_call: true }, "gpt-6-main": { name: "Session", tool_call: true } } } },
        model: "gateway/gpt-6-main",
        small_model: "gateway/gpt-6-main",
        mcp: { "azure-devops": { type: "local", command: [process.execPath, path.join(REPO, "test/e2e/mock-ado-mcp.mjs")], environment: { MOCK_ADO_LOG: adoLog, MOCK_ADO_PR: JSON.stringify(pr), MOCK_ADO_THREADS: JSON.stringify(threads) }, enabled: true } },
      }),
    );
    const inst = spawnSync(process.execPath, [path.join(REPO, "bin/oc-forge.mjs"), "install", "--planner", "gateway/planner-x"], { cwd: dir, env: { ...env, PWD: dir }, encoding: "utf8" });
    assert.equal(inst.status, 0, inst.stderr);
    const run = await runOpencode(dir, env, ["run", "--command", "forge-address-review", "--format", "json", "77"]);
    if (process.env.FORGE_E2E_DUMP) fs.writeFileSync(process.env.FORGE_E2E_DUMP, JSON.stringify(gw.log, null, 1));

    const main = gw.log.filter((l) => l.agent === "Forge address-review");
    assert.match(JSON.stringify(main.at(-1)?.reply), /ADDRESSED/, `finished; stderr: ${run.err.slice(-1500)}`);
    const refusals = gw.log.flatMap((l) => l.toolResults.filter((r) => REFUSED.test(r)).map((r) => `${l.agent}: ${r.slice(0, 160)}`));
    assert.deepEqual([...new Set(refusals)], []);
    for (const l of gw.log.filter((x) => x.agent.startsWith("Forge"))) assert.equal(l.model, expectedModel(l.agent), l.agent);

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
