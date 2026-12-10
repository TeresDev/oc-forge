// Address PR review comments: PR threads → fix tasks / replies → build → reply on each thread.
import fs from "node:fs";
import path from "node:path";
import { branchFromRef, findKey, lenientJson, parseAdoRemote, parsePrArg, prInfoFromResponse } from "./ado.mjs";
import * as G from "./git.mjs";
import { runDir } from "./paths.mjs";
import { loadPlan, loadState, mutateState, newRun, TOOLING_PATHS } from "./run.mjs";
import { ForgeError, matchesAny, nowIso, readJsonIfExists, writeJson, writeText } from "./util.mjs";

const STATUS_BY_NUMBER = { 0: "Unknown", 1: "Active", 2: "Fixed", 3: "WontFix", 4: "Closed", 5: "ByDesign", 6: "Pending" };
const OPEN = new Set(["active", "pending", "unknown"]);

export function startAddress(root, prArg) {
  const pr = parsePrArg(prArg);
  if (!pr) throw new ForgeError(`"${prArg}" is not a PR id or Azure DevOps pull request URL.`);
  const r = newRun(root, `Address review comments on PR ${pr.prId}`, { mode: "address", noBranch: true, prId: pr.prId });
  // Where the PR lives: from its URL, else from origin (a bare id means "a PR of this repository").
  const remote = parseAdoRemote(G.remoteUrl(root) ?? "");
  const target = { prId: pr.prId, project: pr.project ?? remote?.project ?? null, repo: pr.repo ?? remote?.repo ?? null };
  mutateState(root, r.runId, (s) => {
    s.prTarget = target;
  });
  return { ...r, prId: pr.prId, target };
}

function readPr(root, runId) {
  const file = path.join(runDir(root, runId), "pr.json");
  if (!fs.existsSync(file)) throw new ForgeError(`Save the get-pull-request tool output to ${path.relative(root, file)} first.`);
  const info = prInfoFromResponse(lenientJson(fs.readFileSync(file, "utf8")));
  if (!info.sourceRefName) throw new ForgeError("pr.json has no sourceRefName.");
  return info;
}

/** Check out the PR's source branch, fast-forwarded to the remote. Refuses on a dirty tree. */
export function checkoutPrBranch(root, runId) {
  const state = loadState(root, runId);
  const pr = readPr(root, runId);
  if (state.prId && pr.prId && pr.prId !== state.prId) throw new ForgeError(`pr.json is PR ${pr.prId}, this run is for PR ${state.prId}.`);
  const branch = branchFromRef(pr.sourceRefName);
  const dirty = G.dirtyFiles(root).filter((f) => !matchesAny(f, TOOLING_PATHS));
  if (dirty.length) throw new ForgeError(`Uncommitted changes (${dirty.slice(0, 5).join(", ")}). Commit or stash them before addressing a PR.`);
  const f = G.git(root, ["fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { allowFail: true });
  if (f.code !== 0) throw new ForgeError(`Could not fetch ${branch}: ${f.stderr.trim()}`);
  if (G.currentBranch(root) !== branch) {
    const co = G.branchExists(root, branch) ? G.git(root, ["checkout", "-q", branch], { allowFail: true }) : G.git(root, ["checkout", "-q", "-b", branch, "--track", `origin/${branch}`], { allowFail: true });
    if (co.code !== 0) throw new ForgeError(`Could not check out ${branch}: ${co.stderr.trim()}`);
  }
  const ff = G.git(root, ["merge", "--ff-only", "--quiet", `origin/${branch}`], { allowFail: true });
  if (ff.code !== 0) throw new ForgeError(`Local ${branch} has diverged from origin/${branch}; reconcile it by hand first.`);
  mutateState(root, runId, (s) => {
    s.branch = branch;
    s.pr = { id: pr.prId, repositoryId: pr.repositoryId ?? pr.repositoryName, project: pr.project, title: pr.title };
  }, "address.checkout", { branch });
  return { branch, sha: G.headSha(root), pr: pr.prId };
}

function threadList(obj) {
  if (Array.isArray(obj)) return obj;
  for (const k of ["value", "threads", "items", "result"]) if (Array.isArray(obj?.[k])) return obj[k];
  const found = findKey(obj, "value");
  return Array.isArray(found) ? found : [];
}

/** Normalise raw PR threads (any MCP output) into actionable threads. */
export function normalizeThreads(raw) {
  const obj = typeof raw === "string" ? lenientJson(raw) : raw;
  if (!obj) throw new ForgeError("The threads file does not contain JSON.");
  const out = [];
  for (const t of threadList(obj)) {
    if (!t || t.isDeleted) continue;
    const status = typeof t.status === "number" ? STATUS_BY_NUMBER[t.status] ?? "Unknown" : String(t.status ?? "Unknown");
    if (!OPEN.has(status.toLowerCase())) continue;
    const comments = (t.comments ?? [])
      .filter((c) => !c.isDeleted && c.content && !(c.commentType === "system" || c.commentType === 3))
      .map((c) => ({ author: c.author?.displayName ?? c.author?.uniqueName ?? "unknown", content: String(c.content) }));
    if (!comments.length) continue;
    if (comments.some((c) => c.content.includes("forge-review:summary="))) continue; // Forge's PR summary
    const ctx = t.threadContext ?? t.pullRequestThreadContext?.threadContext ?? null;
    const fp = comments.map((c) => c.content.match(/forge-review:fp=([a-f0-9]+)/)?.[1]).find(Boolean) ?? null;
    out.push({
      threadId: Number(t.id),
      status,
      file: ctx?.filePath ? String(ctx.filePath).replace(/^\/+/, "") : null,
      line: ctx?.rightFileStart?.line ?? null,
      endLine: ctx?.rightFileEnd?.line ?? ctx?.rightFileStart?.line ?? null,
      comments,
      forgeFinding: fp,
    });
  }
  return out.sort((a, b) => a.threadId - b.threadId);
}

/** threads-raw.json → threads.json + threads.md (with code excerpts) for the planner. */
export function importThreads(root, runId) {
  loadState(root, runId);
  const dir = runDir(root, runId);
  const src = path.join(dir, "threads-raw.json");
  if (!fs.existsSync(src)) throw new ForgeError(`Save the list-threads tool output to ${path.relative(root, src)} first.`);
  const threads = normalizeThreads(fs.readFileSync(src, "utf8"));
  writeJson(path.join(dir, "threads.json"), threads);
  const md = [`# Open review threads (${threads.length})`, ""];
  for (const t of threads) {
    md.push(`## Thread ${t.threadId}${t.file ? ` — \`${t.file}${t.line ? `:${t.line}` : ""}\`` : " — (general)"}${t.forgeFinding ? " — Forge finding" : ""}`);
    for (const c of t.comments) md.push(`> **${c.author}:** ${c.content.replace(/<!--[\s\S]*?-->/g, "").trim().replace(/\n/g, "\n> ")}`);
    if (t.file && t.line && fs.existsSync(path.join(root, t.file))) {
      const lines = fs.readFileSync(path.join(root, t.file), "utf8").split("\n");
      const from = Math.max(1, t.line - 3);
      const to = Math.min(lines.length, (t.endLine ?? t.line) + 3);
      md.push("", "```", ...lines.slice(from - 1, to).map((l, i) => `${String(from + i).padStart(5)}  ${l}`), "```");
    }
    md.push("");
  }
  writeText(path.join(dir, "threads.md"), md.join("\n"));
  return { threads: threads.length, threadsPath: path.relative(root, path.join(dir, "threads.md")).split(path.sep).join("/") };
}

/** Exact reply payloads for every thread once the run is built. */
export function replyPayloads(root, runId) {
  const state = loadState(root, runId);
  const plan = loadPlan(root, runId);
  const threads = readJsonIfExists(path.join(runDir(root, runId), "threads.json"), []);
  const pr = state.pr;
  if (!pr) throw new ForgeError("Run `forge address checkout` first (it records the PR).");
  const target = { repositoryId: pr.repositoryId, pullRequestId: pr.id, ...(pr.project ? { project: pr.project } : {}) };
  const out = [];
  for (const th of threads) {
    const tasks = plan.tasks.filter((t) => t.source?.threadId === th.threadId);
    const reply = (plan.replies ?? []).find((r) => r.threadId === th.threadId);
    let content;
    let status;
    if (tasks.length) {
      const done = tasks.filter((t) => state.tasks[t.id]?.status === "done");
      if (done.length === tasks.length) {
        const shas = [...new Set(done.map((t) => state.tasks[t.id].commit).filter(Boolean))].map((s) => `\`${s.slice(0, 8)}\``);
        content = `✅ Addressed${shas.length ? ` in ${shas.join(", ")}` : ""}: ${done.map((t) => t.objective).join(" ")}${reply ? `\n\n${reply.answer}` : ""}`;
        status = "Fixed";
      } else {
        const failed = tasks.find((t) => state.tasks[t.id]?.status !== "done");
        const why = state.tasks[failed.id]?.history?.at(-1)?.failures?.[0]?.split("\n")[0] ?? `task ${state.tasks[failed.id]?.status ?? "not run"}`;
        content = `⚠️ Forge could not address this automatically (${why}). Leaving it open for a human.`;
        status = "Active";
      }
    } else if (reply) {
      content = reply.answer;
      status = reply.status ?? "Active";
    } else continue;
    out.push({ threadId: th.threadId, status, args: { action: "reply", ...target, threadId: th.threadId, content: `${content}\n\n<sub>Forge · run ${runId}</sub>`, status } });
  }
  writeJson(path.join(runDir(root, runId), "replies.json"), out);
  return { tool: "repo_pull_request_thread_write", replies: out };
}

export function recordReply(root, runId, threadId, result) {
  const file = path.join(runDir(root, runId), "replies-posted.json");
  const posted = readJsonIfExists(file, {});
  posted[threadId] = { result: String(result), at: nowIso() };
  writeJson(file, posted);
  return { posted: Object.keys(posted).length };
}
