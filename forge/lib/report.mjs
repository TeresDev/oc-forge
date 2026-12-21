// Run report: what was built, how each task went, what the reviewers found.
import path from "node:path";
import { loadMeta } from "./review.mjs";
import { loadPlan, loadState } from "./run.mjs";
import { runDir } from "./paths.mjs";
import { readJsonIfExists, readJsonl, writeText } from "./util.mjs";
import { usageTable } from "./usage.mjs";

export function writeReport(root, runId) {
  const state = loadState(root, runId);
  const plan = state.status === "planning" ? null : loadPlan(root, runId);
  const events = readJsonl(path.join(runDir(root, runId), "events.jsonl"));
  const L = [];
  L.push(`# Forge run report — ${runId}`, "");
  L.push(`- **Goal:** ${state.goal}`);
  L.push(`- **Status:** ${state.status}`);
  if (state.branch) L.push(`- **Branch:** \`${state.branch}\` (from \`${state.baseBranch}\` @ \`${state.baseSha?.slice(0, 10)}\`)`);
  L.push(`- **Started:** ${state.createdAt}${state.finishedAt ? ` · **Finished:** ${state.finishedAt}` : ""}`);
  if (plan) {
    const tasks = plan.tasks;
    const done = tasks.filter((t) => state.tasks[t.id]?.status === "done").length;
    const attempts = tasks.reduce((a, t) => a + (state.tasks[t.id]?.attempts ?? 0), 0);
    L.push(`- **Tasks:** ${done}/${tasks.length} done · ${attempts} builder attempt(s) · ${state.fixRounds ?? 0} review fix round(s)`);
    L.push("", "## Tasks", "", "| Task | Title | Status | Attempts | Commit |", "|---|---|---|---|---|");
    for (const t of tasks) {
      const s = state.tasks[t.id] ?? {};
      L.push(`| ${t.id} | ${t.title.replace(/\|/g, "\\|")} | ${s.status ?? "?"} | ${s.attempts ?? 0} | ${s.commit ? `\`${s.commit.slice(0, 8)}\`` : ""} |`);
    }
    const troubled = tasks.filter((t) => (state.tasks[t.id]?.history ?? []).some((h) => h.failures?.length));
    if (troubled.length) {
      L.push("", "## Failed attempts (what went wrong before the fix)");
      for (const t of troubled) {
        for (const h of state.tasks[t.id].history.filter((x) => x.failures?.length)) {
          L.push(`- **${t.id}** attempt ${h.attempt}: ${h.failures.map((f) => f.split("\n")[0]).join("; ")}`);
        }
      }
    }
    const ticket = readJsonIfExists(path.join(runDir(root, runId), "ticket.json"));
    if (ticket?.criteria?.length) {
      L.push("", `## Work item #${ticket.id} traceability`, "", "| Ticket criterion | Verified by | Result |", "|---|---|---|");
      const all = [...plan.acceptance.map((c) => ({ c, task: null })), ...tasks.flatMap((t) => t.acceptance.map((c) => ({ c, task: t })))];
      for (const ac of ticket.criteria) {
        const by = all.filter(({ c }) => (c.traces ?? []).includes(ac.id));
        const ok = by.length && by.every(({ task, c }) => (task ? state.tasks[task.id]?.status === "done" : (state.runVerification?.results ?? []).find((r) => r.id === c.id)?.status === "pass"));
        L.push(`| **${ac.id}** ${ac.text.replace(/\|/g, "\\|").slice(0, 120)} | ${by.map(({ c }) => c.id).join(", ") || "—"} | ${ok ? "✅" : "❌"} |`);
      }
    }
    if (state.runVerification) {
      L.push("", "## Run-level acceptance");
      for (const r of state.runVerification.results) L.push(`- ${r.status === "pass" ? "✅" : "❌"} **${r.id}** — ${r.description ?? ""} (${r.detail})`);
    }
  }
  if (state.reviews?.length) {
    L.push("", "## Reviews");
    for (const id of state.reviews) {
      try {
        const m = loadMeta(root, id);
        const c = m.counts ? Object.entries(m.counts).map(([k, v]) => `${k}:${v}`).join(" ") : "not ranked";
        L.push(`- \`${id}\` — ${m.verdict ?? m.status} (${c})${m.pr ? ` · PR ${m.pr.id}` : ""}${m.posted ? ` · posted ${m.posted.ok}/${m.posted.expected}` : ""}`);
      } catch {
        L.push(`- \`${id}\` — (missing)`);
      }
    }
  }
  const usage = readJsonIfExists(path.join(runDir(root, runId), "usage.json"));
  if (usage?.byAgent) {
    L.push("", "## Cost by agent", "", usageTable(usage), "", `_From ${usage.sessions ?? "?"} OpenCode session(s); cost as reported by the provider._`);
    if (usage.unreadable?.length) L.push("", `**Incomplete:** ${usage.unreadable.length} session(s) could not be read (${usage.unreadable.join(", ")}), so the totals are too low.`);
  }
  else if (usage?.ok === false) L.push("", `Usage: not collected (${usage.reason})`);
  L.push("", `_${events.length} events in .forge/runs/${runId}/events.jsonl_`);
  const file = path.join(runDir(root, runId), "report.md");
  writeText(file, L.join("\n") + "\n");
  return path.relative(root, file).split(path.sep).join("/");
}
