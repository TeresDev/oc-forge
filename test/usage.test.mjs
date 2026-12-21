import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { aggregateUsage, collectRunUsage } from "../forge/lib/usage.mjs";
import { forge, makeRepo, samplePlan, tmpDir } from "./helpers.mjs";
import { writeReport } from "../forge/lib/report.mjs";

const msg = (agent, input, output, cost, extra = {}) => ({
  info: { role: "assistant", agent, tokens: { input, output, cache: { read: 10, write: 1 } }, cost, ...extra },
  parts: [{ type: "step-finish" }],
});

test("aggregateUsage sums tokens and cost per agent, assistant messages only", () => {
  const u = aggregateUsage([
    { messages: [msg("forge-planner", 1000, 400, 0.5), { info: { role: "user" }, parts: [] }] },
    { messages: [msg("forge-builder", 300, 100, 0.01), msg("forge-builder", 200, 50, 0.02)] },
  ]);
  assert.deepEqual(u.byAgent["forge-planner"], { messages: 1, input: 1000, output: 400, cacheRead: 10, cacheWrite: 1, cost: 0.5 });
  assert.deepEqual(u.byAgent["forge-builder"], { messages: 2, input: 500, output: 150, cacheRead: 20, cacheWrite: 2, cost: 0.03 });
  assert.equal(u.total.cost, 0.53);
  assert.equal(u.total.messages, 3);
});

/** A fake `opencode` that lists and exports sessions from JSON files in FAKE_OC_DIR. */
function fakeOpencode(dir, { fail = false } = {}) {
  const bin = path.join(dir, "fake-opencode.mjs");
  fs.writeFileSync(bin, `#!/usr/bin/env node
import fs from "node:fs";
const d = process.env.FAKE_OC_DIR;
const [cmd, ...a] = process.argv.slice(2);
if (${fail}) { process.stderr.write("boom"); process.exit(1); }
if (cmd === "session") { process.stdout.write(fs.readFileSync(d + "/sessions.json", "utf8")); process.exit(0); }
if (cmd === "export") { process.stdout.write("Exporting session...\\n" + fs.readFileSync(d + "/" + a[0] + ".json", "utf8")); process.exit(0); }
process.exit(2);
`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

function fixtures(dir, root) {
  const now = Date.now();
  const sessions = [
    { id: "ses_root", directory: root, time: { created: now - 1000, updated: now } },
    { id: "ses_other_dir", directory: "/somewhere/else", time: { created: now - 1000, updated: now } },
    { id: "ses_old", directory: root, time: { created: now - 10 * 86400_000, updated: now - 9 * 86400_000 } },
  ];
  fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify(sessions));
  // The root session launches a planner subagent through a task tool call; its export is over 1 MB.
  const big = "x".repeat(1_200_000);
  fs.writeFileSync(path.join(dir, "ses_root.json"), JSON.stringify({ messages: [
    { info: { role: "assistant", agent: "forge", tokens: { input: 10, output: 5 }, cost: 0.001 }, parts: [{ type: "text", text: big }, { type: "tool", state: { metadata: { sessionId: "ses_child" } } }] },
  ] }));
  fs.writeFileSync(path.join(dir, "ses_child.json"), JSON.stringify({ messages: [msg("forge-planner", 5000, 2000, 0.25)] }));
  fs.writeFileSync(path.join(dir, "ses_other_dir.json"), JSON.stringify({ messages: [msg("forge-planner", 9, 9, 9)] }));
  fs.writeFileSync(path.join(dir, "ses_old.json"), JSON.stringify({ messages: [msg("forge-planner", 9, 9, 9)] }));
  return { since: new Date(now - 60_000).toISOString(), until: new Date(now + 60_000).toISOString() };
}

test("collectRunUsage reads this repo's sessions in the run's time window, children included, big exports in full", () => {
  const dir = tmpDir();
  const root = tmpDir();
  const { since, until } = fixtures(dir, root);
  const r = collectRunUsage({ root, since, until, opencode: fakeOpencode(dir), env: { FAKE_OC_DIR: dir } });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(Object.keys(r.usage.byAgent).sort(), ["forge", "forge-planner"]);
  assert.equal(r.usage.byAgent["forge-planner"].input, 5000);
  assert.equal(r.usage.sessions, 2);
});

test("a failing opencode gives ok:false with a reason, never an exception", () => {
  const dir = tmpDir();
  const r = collectRunUsage({ root: tmpDir(), since: new Date().toISOString(), until: new Date().toISOString(), opencode: fakeOpencode(dir, { fail: true }), env: {} });
  assert.equal(r.ok, false);
  assert.match(r.reason, /session list/);
});

test("forge run usage writes usage.json, and the report shows cost by agent (or why it is missing)", () => {
  const repo = makeRepo();
  const created = forge(repo, ["run", "new", "--goal", "Sum helper"]);
  const { runId, planPath } = created.json;
  fs.writeFileSync(path.join(repo, planPath), JSON.stringify(samplePlan()));
  const dir = tmpDir();
  const now = Date.now();
  fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify([{ id: "ses_a", directory: fs.realpathSync(repo), time: { created: now, updated: now } }]));
  fs.writeFileSync(path.join(dir, "ses_a.json"), JSON.stringify({ messages: [msg("forge-planner", 100, 50, 0.12)] }));

  const r = forge(repo, ["run", "usage", runId], "", { FORGE_OPENCODE_BIN: fakeOpencode(dir), FAKE_OC_DIR: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /forge-planner/);
  const usage = JSON.parse(fs.readFileSync(path.join(repo, ".forge/runs", runId, "usage.json"), "utf8"));
  assert.equal(usage.byAgent["forge-planner"].cost, 0.12);
  writeReport(repo, runId);
  const report = fs.readFileSync(path.join(repo, ".forge/runs", runId, "report.md"), "utf8");
  assert.match(report, /## Cost by agent[\s\S]*\| forge-planner \| 1 \| 100 \| 50 \| 10 \| \$0\.12 \|/);

  fs.rmSync(path.join(repo, ".forge/runs", runId, "usage.json"));
  fs.writeFileSync(path.join(repo, ".forge/runs", runId, "usage.json"), JSON.stringify({ ok: false, reason: "opencode not found" }));
  writeReport(repo, runId);
  assert.match(fs.readFileSync(path.join(repo, ".forge/runs", runId, "report.md"), "utf8"), /Usage: not collected \(opencode not found\)/);
});
