// Tokens and cost per agent for a run, read from OpenCode's own session storage. OpenCode records
// `tokens` and `cost` on every assistant message for whatever provider and model answered, so this
// works the same for any model a team plugs in. Best-effort by design: it never fails a run.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const empty = () => ({ messages: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
const round = (n) => Math.round(n * 1e6) / 1e6;

/** Sum assistant messages' tokens and cost from session exports, grouped by agent. */
export function aggregateUsage(exports) {
  const byAgent = {};
  const total = empty();
  for (const data of exports) {
    for (const m of data?.messages ?? []) {
      if (m?.info?.role !== "assistant") continue;
      const agent = m.info.agent ?? m.info.mode ?? "unknown";
      const t = m.info.tokens ?? {};
      const row = (byAgent[agent] ??= empty());
      for (const target of [row, total]) {
        target.messages += 1;
        target.input += t.input ?? 0;
        target.output += t.output ?? 0;
        target.cacheRead += t.cache?.read ?? 0;
        target.cacheWrite += t.cache?.write ?? 0;
        target.cost = round(target.cost + (m.info.cost ?? 0));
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
    const list = run(["session", "list", "--format", "json"]);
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
    const queue = sessions
      .filter((s) => s?.id && (!s.directory || sameDir(s.directory, root)))
      .filter((s) => (s.time?.updated ?? s.time?.created ?? to) >= from && (s.time?.created ?? from) <= to)
      .map((s) => s.id);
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
        try {
          run(["export", id], { stdio: ["ignore", fd, "ignore"], encoding: undefined });
        } finally {
          fs.closeSync(fd);
        }
        const text = fs.readFileSync(file, "utf8");
        let data;
        try {
          data = JSON.parse(text.slice(text.indexOf("{")));
        } catch {
          continue;
        }
        exports.push(data);
        for (const m of data.messages ?? []) {
          for (const p of m.parts ?? []) {
            const child = p?.type === "tool" ? p.state?.metadata?.sessionId : null;
            if (child) queue.push(child);
          }
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    return { ok: true, usage: { ...aggregateUsage(exports), sessions: seen.size, since, until } };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

/** Markdown table rows for a usage object (shared by `forge usage` and the report). */
export function usageTable(usage) {
  const rows = Object.entries(usage.byAgent).sort((a, b) => b[1].cost - a[1].cost);
  const line = (name, u) => `| ${name} | ${u.messages} | ${u.input} | ${u.output} | ${u.cacheRead} | $${u.cost.toFixed(2)} |`;
  return [
    "| Agent | Messages | Input | Output | Cache read | Cost |",
    "|---|---|---|---|---|---|",
    ...rows.map(([name, u]) => line(name, u)),
    line("**total**", usage.total),
  ].join("\n");
}
