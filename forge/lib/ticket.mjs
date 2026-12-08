// Azure Boards work item → Forge run: title, description and acceptance criteria (split into
// individually traceable items AC1..ACn that the plan must cover).
import fs from "node:fs";
import path from "node:path";
import { findKey, lenientJson } from "./ado.mjs";
import { runDir } from "./paths.mjs";
import { loadState, mutateState } from "./run.mjs";
import { ForgeError, writeJson, writeText } from "./util.mjs";

const ENTITIES = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };

export function htmlToText(html) {
  if (!html) return "";
  return String(html)
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "\n- ")
    .replace(/<\/\s*(p|div|li|h[1-6]|tr|ul|ol)\s*>/gi, "\n")
    .replace(/<\s*(p|div|h[1-6]|tr|ul|ol)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+|#39);/gi, (m, e) => {
      if (ENTITIES[e.toLowerCase()] !== undefined) return ENTITIES[e.toLowerCase()];
      if (e[0] === "#") return String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
      return m;
    })
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Split acceptance-criteria text into individual criteria. */
export function splitCriteria(text) {
  const lines = String(text).split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  // Gherkin: group Given/When/Then/And blocks into scenarios.
  if (lines.some((l) => /^(scenario|given)\b/i.test(l.replace(/^[-*\d.)\s]+/, "")))) {
    const out = [];
    let cur = null;
    for (const raw of lines) {
      const l = raw.replace(/^([-*•]|\d+[.)])\s+/, "");
      const isScenario = /^scenario\b/i.test(l);
      const isGiven = /^given\b/i.test(l);
      // A new criterion starts at "Scenario", or at "Given" unless it directly follows its Scenario line.
      const startNew = isScenario || (isGiven && !(cur && cur.length === 1 && /^scenario\b/i.test(cur[0])));
      if (startNew) {
        if (cur) out.push(cur.join(" "));
        cur = [l];
      } else if (cur) cur.push(l);
      else cur = [l];
    }
    if (cur?.length) out.push(cur.join(" "));
    return out;
  }
  const bullets = lines.filter((l) => /^([-*•]|\d+[.)])\s+/.test(l));
  if (bullets.length >= 1 && bullets.length >= lines.length / 2) return bullets.map((l) => l.replace(/^([-*•]|\d+[.)])\s+/, "").trim()).filter(Boolean);
  return lines;
}

/** Read a work item from any "get work item" response shape. */
export function parseWorkItem(raw) {
  const obj = typeof raw === "string" ? lenientJson(raw) : raw;
  if (!obj) throw new ForgeError("The work item file does not contain JSON. Save the raw output of the Azure DevOps get-work-item tool.");
  const fields = findKey(obj, "fields") ?? obj;
  const f = (k) => fields[k] ?? findKey(obj, k);
  const id = Number(obj.id ?? findKey(obj, "id") ?? f("System.Id"));
  const title = f("System.Title");
  if (!title) throw new ForgeError("No System.Title in the work item. Request it with fields or expand=All.");
  const acceptance = htmlToText(f("Microsoft.VSTS.Common.AcceptanceCriteria") ?? "");
  const description = htmlToText(f("System.Description") ?? f("Microsoft.VSTS.TCM.ReproSteps") ?? "");
  return {
    id,
    type: f("System.WorkItemType") ?? null,
    state: f("System.State") ?? null,
    title: String(title),
    description,
    acceptance,
    criteria: splitCriteria(acceptance).map((text, i) => ({ id: `AC${i + 1}`, text })),
  };
}

export function renderTicket(t) {
  return [
    `# Work item #${t.id}: ${t.title}`,
    "",
    `Type: ${t.type ?? "?"} · State: ${t.state ?? "?"}`,
    "",
    "## Description",
    t.description || "_(empty)_",
    "",
    "## Acceptance criteria (every one must be traced by at least one plan check via `traces`)",
    ...(t.criteria.length ? t.criteria.map((c) => `- **${c.id}**: ${c.text}`) : ["_(none on the work item — derive criteria from the description and note this in the plan)_"]),
    "",
  ].join("\n");
}

/** Import `<runDir>/workitem.json` (or `file`) into ticket.json + ticket.md and retitle the run. */
export function importTicket(root, runId, file) {
  loadState(root, runId);
  const src = file ?? path.join(runDir(root, runId), "workitem.json");
  if (!fs.existsSync(src)) throw new ForgeError(`No work item file at ${path.relative(root, src)}. Save the get-work-item tool output there first.`);
  const t = parseWorkItem(fs.readFileSync(src, "utf8"));
  writeJson(path.join(runDir(root, runId), "ticket.json"), t);
  writeText(path.join(runDir(root, runId), "ticket.md"), renderTicket(t));
  mutateState(root, runId, (s) => {
    s.ticketId = t.id;
    s.goal = `#${t.id}: ${t.title}`;
  }, "ticket.imported", { ticketId: t.id, criteria: t.criteria.length });
  return { ticket: t, ticketPath: path.relative(root, path.join(runDir(root, runId), "ticket.md")).split(path.sep).join("/") };
}
