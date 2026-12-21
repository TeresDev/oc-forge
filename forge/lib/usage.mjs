// Tokens and cost per agent for a run, read from OpenCode's own session storage. OpenCode records
// `tokens` and `cost` on every assistant message for whatever provider and model answered, so this
// works the same for any model a team plugs in. Best-effort by design: it never fails a run.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadState } from "./run.mjs";
import { runDir } from "./paths.mjs";
import { readJsonIfExists, writeJson } from "./util.mjs";

const empty = () => ({ messages: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
const round = (n) => Math.round(n * 1e6) / 1e6;

/**
 * One message in either export format: OpenCode ≤2.5 nests role/agent/tokens/cost under `info` with `parts`;
 * 2.6 puts `type`, `agent`, `tokens`, `cost` and `time` on the message and its parts under `content`.
 */
function readMessage(m) {
  const info = m?.info ?? {};
  return {
    role: info.role ?? m?.type,
    agent: info.agent ?? m?.agent ?? info.mode ?? "unknown",
    tokens: info.tokens ?? m?.tokens ?? {},
    cost: info.cost ?? m?.cost ?? 0,
    at: info.time?.created ?? m?.time?.created,
    parts: m?.parts ?? (Array.isArray(m?.content) ? m.content : []),
    child: m?.metadata?.childID,
  };
}

/** Subagent session ids a message's tool calls launched (both export formats). */
function childSessions(m) {
  const msg = readMessage(m);
  const ids = msg.parts.filter((p) => p?.type === "tool").map((p) => p.state?.metadata?.sessionId ?? p.state?.metadata?.sessionID).filter(Boolean);
  return msg.child ? [...ids, msg.child] : ids;
}

/**
 * Sum assistant messages' tokens and cost from session exports, grouped by agent. With a window, only messages
 * created inside it count (a long session that spans several runs is split between them, not counted in each).
 */
export function aggregateUsage(exports, { from = -Infinity, to = Infinity } = {}) {
  const byAgent = {};
  const total = empty();
  for (const data of exports) {
    for (const raw of data?.messages ?? []) {
      const m = readMessage(raw);
      if (m.role !== "assistant") continue;
      if (typeof m.at === "number" && (m.at < from || m.at > to)) continue;
      const agent = m.agent;
      const t = m.tokens;
      const row = (byAgent[agent] ??= empty());
      for (const target of [row, total]) {
        target.messages += 1;
        target.input += t.input ?? 0;
        target.output += (t.output ?? 0) + (t.reasoning ?? 0); // reasoning is billed as output
        target.cacheRead += t.cache?.read ?? 0;
        target.cacheWrite += t.cache?.write ?? 0;
        target.cost = round(target.cost + (m.cost ?? 0));
      }
    }
  }
  return { byAgent, total };
}

function sameDir(a, b) {
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(a) === real(b);
}

/**
 * Collect usage for the sessions OpenCode ran in `root` between `since` and `until`, following subagent
 * sessions through task tool calls. Exports go to a temp file: OpenCode truncates large exports on a pipe.
 */
export function collectRunUsage({ root, since, until, opencode = process.env.FORGE_OPENCODE_BIN || "opencode", env = {}, timeoutMs = 60_000 }) {
  const deadline = Date.now() + timeoutMs;
  const run = (args, opts = {}) =>
    spawnSync(opencode, args, { cwd: root, env: { ...process.env, ...env }, encoding: "utf8", timeout: Math.max(1000, deadline - Date.now()), ...opts });
  try {
    // OpenCode 2.x moved export under `session` and talks to a shared background service unless --standalone;
    // a private server reads this machine's sessions directly. 1.x keeps the old commands.
    const version = run(["--version"]);
    const major = version.status === 0 ? Number(/(\d+)\./.exec(String(version.stdout))?.[1] ?? 1) : 1;
    const listArgs = major >= 2 ? ["session", "list", "--format", "json", "--standalone"] : ["session", "list", "--format", "json"];
    const exportArgs = (id) => (major >= 2 ? ["session", "export", id, "--standalone"] : ["export", id]);
    const list = run(listArgs);
    if (list.error || list.status !== 0) {
      const why = list.error?.message ?? ((list.stderr || "").trim() || "exit " + list.status);
      return { ok: false, reason: `opencode session list failed: ${why}` };
    }
    let sessions;
    try {
      sessions = JSON.parse(list.stdout.slice(list.stdout.indexOf("[")));
    } catch {
      return { ok: false, reason: "opencode session list did not return JSON" };
    }
    const from = Date.parse(since);
    const to = Date.parse(until);
    // OpenCode has printed times both as `time: {created, updated}` and top-level `created`/`updated`; accept either.
    // A session with no time at all can't be placed in the run's window, so it is left out.
    const created = (s) => s.time?.created ?? s.created;
    const updated = (s) => s.time?.updated ?? s.updated ?? created(s);
    const queue = sessions
      .filter((s) => s?.id && (!s.directory || sameDir(s.directory, root)))
      .filter((s) => typeof created(s) === "number" && updated(s) >= from && created(s) <= to)
      .map((s) => s.id);
    const unreadable = [];
    const seen = new Set();
    const exports = [];
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "forge-usage-"));
    try {
      while (queue.length) {
        if (Date.now() > deadline) return { ok: false, reason: `timed out after ${timeoutMs / 1000}s reading sessions` };
        const id = queue.shift();
        if (seen.has(id)) continue;
        seen.add(id);
        const file = path.join(tmp, `${id}.json`);
        const fd = fs.openSync(file, "w");
        let exported;
        try {
          exported = run(exportArgs(id), { stdio: ["ignore", fd, "ignore"], encoding: undefined });
        } finally {
          fs.closeSync(fd);
        }
        const text = fs.readFileSync(file, "utf8");
        let data;
        try {
          if (exported.error || exported.status !== 0) throw new Error("export failed");
          data = JSON.parse(text.slice(text.indexOf("{")));
        } catch {
          unreadable.push(id);
          continue;
        }
        exports.push(data);
        for (const m of data.messages ?? []) queue.push(...childSessions(m));
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    if (seen.size > 0 && unreadable.length === seen.size) return { ok: false, reason: `none of the ${seen.size} session(s) could be exported` };
    return { ok: true, usage: { ...aggregateUsage(exports, { from, to }), sessions: seen.size, unreadable, since, until } };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

/** Markdown table rows for a usage object (shared by `forge usage` and the report). */
export function usageTable(usage) {
  const rows = Object.entries(usage.byAgent).sort((a, b) => b[1].cost - a[1].cost);
  const money = (n) => (n > 0 && n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);
  const line = (name, u) => `| ${name} | ${u.messages} | ${u.input} | ${u.output} | ${u.cacheRead} | ${money(u.cost)} |`;
  return [
    "| Agent | Messages | Input | Output | Cache read | Cost |",
    "|---|---|---|---|---|---|",
    ...rows.map(([name, u]) => line(name, u)),
    line("**total**", usage.total),
  ].join("\n");
}

/**
 * Collect a run's usage and save it as usage.json for the report. A failed collection never replaces a good one
 * saved earlier (it is only recorded when there is nothing better). Never throws.
 */
export function saveRunUsage(root, runId, opts = {}) {
  try {
    const state = loadState(root, runId);
    const r = collectRunUsage({ root, since: state.createdAt, until: state.finishedAt ?? new Date().toISOString(), ...opts });
    const file = path.join(runDir(root, runId), "usage.json");
    if (r.ok) writeJson(file, r.usage);
    else if (!readJsonIfExists(file)?.byAgent) writeJson(file, { ok: false, reason: r.reason });
    return r;
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}
