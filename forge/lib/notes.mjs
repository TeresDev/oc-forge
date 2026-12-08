// Release notes from git history between two refs: Azure DevOps merged PRs, conventional commits,
// and referenced work items.
import path from "node:path";
import * as G from "./git.mjs";
import { forgeDir } from "./paths.mjs";
import { ForgeError, writeText } from "./util.mjs";

const SECTIONS = [
  ["feat", "Features"],
  ["fix", "Fixes"],
  ["perf", "Performance"],
  ["refactor", "Refactoring"],
  ["docs", "Documentation"],
  ["other", "Other changes"],
];

export function previousTag(root, ref) {
  const r = G.git(root, ["describe", "--tags", "--abbrev=0", `${ref}^`], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

export function releaseNotes(root, { from, to = "HEAD" } = {}) {
  if (!G.revParse(root, to)) throw new ForgeError(`Unknown ref "${to}".`);
  const start = from ?? previousTag(root, to);
  if (!start) throw new ForgeError("No --from given and no earlier tag found. Pass --from <tag|sha>.");
  if (!G.revParse(root, start)) throw new ForgeError(`Unknown ref "${start}".`);
  const log = G.git(root, ["log", "--format=%H%x1f%s%x1f%b%x1f%an%x1e", `${start}..${to}`]).stdout;
  const entries = log.split("\x1e").map((x) => x.trim()).filter(Boolean).map((x) => {
    const [sha, subject, body, author] = x.split("\x1f");
    return { sha, subject, body: body ?? "", author };
  });
  const prs = [];
  const commits = [];
  const workItems = new Set();
  for (const e of entries) {
    for (const m of `${e.subject}\n${e.body}`.matchAll(/(?:AB)?#(\d{2,7})\b/g)) workItems.add(Number(m[1]));
    const pr = e.subject.match(/^Merged PR (\d+):\s*(.+)$/i);
    if (pr) prs.push({ id: Number(pr[1]), title: pr[2].trim(), sha: e.sha.slice(0, 8), author: e.author });
    else if (!/^Merge (branch|remote-tracking|pull request)/i.test(e.subject)) commits.push(e);
  }
  // Prefer PR titles; fall back to individual commits when the history has no PR merges.
  const items = prs.length ? prs.map((p) => ({ text: p.title, ref: `PR ${p.id}` })) : commits.map((c) => ({ text: c.subject.replace(/^forge\([^)]*\):\s*/, ""), ref: c.sha.slice(0, 8) }));
  const grouped = Object.fromEntries(SECTIONS.map(([k]) => [k, []]));
  for (const it of items) {
    const m = it.text.match(/^(\w+)(?:\([^)]*\))?!?:\s*(.+)$/);
    const type = m && grouped[m[1].toLowerCase()] ? m[1].toLowerCase() : /\bfix(es|ed)?\b|\bbug\b/i.test(it.text) ? "fix" : m ? "other" : "other";
    grouped[type].push({ ...it, text: m ? m[2] : it.text });
  }
  const md = [`# Release notes: ${start} → ${to}`, "", `${items.length} change(s)${workItems.size ? `, ${workItems.size} work item(s)` : ""}.`, ""];
  for (const [k, title] of SECTIONS) {
    if (!grouped[k].length) continue;
    md.push(`## ${title}`, ...grouped[k].map((i) => `- ${i.text} (${i.ref})`), "");
  }
  if (workItems.size) md.push("## Work items", ...[...workItems].sort((a, b) => a - b).map((id) => `- #${id}`), "");
  const file = path.join(forgeDir(root), "release-notes", `${start.replace(/[^\w.-]+/g, "_")}..${to.replace(/[^\w.-]+/g, "_")}.md`);
  writeText(file, md.join("\n"));
  return { from: start, to, prs: prs.length, commits: commits.length, workItems: [...workItems], path: path.relative(root, file).split(path.sep).join("/"), markdown: md.join("\n") };
}
