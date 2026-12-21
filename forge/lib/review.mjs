// The review pipeline's deterministic half:
//   init → prepare (diff + context + lens prompts) → add (per-lens findings, validated)
//   → rank (dedup, P1..P4, global rank, exact Azure DevOps thread payloads) → record (posted ids)
//   → to-tasks (turn top findings into Forge fix tasks after a build).
import fs from "node:fs";
import path from "node:path";
import * as G from "./git.mjs";
import { branchFromRef, lenientJson, parseAdoRemote, parsePrArg, prInfoFromResponse } from "./ado.mjs";
import { PRIORITIES, priorityIndex } from "./config.mjs";
import { lineInDiff, parseUnifiedDiff, toRanges } from "./diff.mjs";
import { assertSafeId, forgeInvocation, listDirs, reviewDir, reviewsDir } from "./paths.mjs";
import { normPath, validatePlan } from "./plan.mjs";
import { buildContext, repoName, resolveVault } from "./memory.mjs";
import { loadPlan, loadState, mutateState, savePlan } from "./run.mjs";
import {
  appendJsonl,
  ForgeError,
  isPlainObject,
  matchesAny,
  nowIso,
  readJson,
  readJsonIfExists,
  shortHash,
  stamp,
  writeJson,
  writeText,
} from "./util.mjs";

export const SEVERITIES = ["critical", "high", "medium", "low"];
export const CONFIDENCES = ["high", "medium", "low"];
export const CATEGORIES = [
  "security",
  "bug",
  "error-handling",
  "endpoint",
  "data",
  "performance",
  "concurrency",
  "standards",
  "design",
  "consistency",
  "maintainability",
  "testing",
  "documentation",
];
export const LENSES = {
  standards: { agent: "forge-review-standards", title: "Coding standards", focus: "code quality and design against the team's coding standards" },
  consistency: { agent: "forge-review-consistency", title: "App consistency", focus: "code quality and design consistency with the existing application" },
  risk: { agent: "forge-review-risk", title: "Errors & vulnerabilities", focus: "errors, endpoint failures, vulnerabilities and regressions introduced" },
  tests: { agent: "forge-review-tests", title: "Test coverage", focus: "new or changed behaviour that no test exercises" },
  migrations: { agent: "forge-review-migrations", title: "Database migrations", focus: "database migration safety (data loss, locking, rollback, deploy ordering)" },
};
const LENS_ORDER = ["risk", "migrations", "standards", "consistency", "tests"];

/** Lenses for this change: the configured ones plus conditional lenses whose file globs match. */
export function activeLenses(cfg, changedPaths) {
  const lenses = [...cfg.review.lenses];
  for (const [lens, globs] of Object.entries(cfg.review.conditionalLenses ?? {})) {
    if (!lenses.includes(lens) && changedPaths.some((p) => matchesAny(p, globs))) lenses.push(lens);
  }
  return lenses;
}
const PRIORITY_MEANING = {
  P1: "Must fix before merge — security hole, data loss, crash, broken endpoint/contract or build",
  P2: "Should fix before merge — likely bug, missing error handling or a serious standards breach",
  P3: "Fix soon — design, maintainability or consistency problem",
  P4: "Nit — minor style or readability",
};
const PRIORITY_ICON = { P1: "🔴", P2: "🟠", P3: "🟡", P4: "⚪" };
const FP_MARKER = /forge-review:fp=([a-f0-9]{8,40})/g;

// ---------------------------------------------------------------- files

const metaPath = (root, id) => path.join(reviewDir(root, id), "meta.json");
function event(root, id, type, data = {}) {
  appendJsonl(path.join(reviewDir(root, id), "events.jsonl"), { ts: nowIso(), type, ...data });
}
export function loadMeta(root, id) {
  assertSafeId(id, "review id");
  const f = metaPath(root, id);
  if (!fs.existsSync(f)) throw new ForgeError(`Review "${id}" not found. Start one with \`forge review init\`.`);
  return readJson(f);
}
function saveMeta(root, meta) {
  meta.updatedAt = nowIso();
  writeJson(metaPath(root, meta.reviewId), meta);
}
export function listReviews(root) {
  return listDirs(reviewsDir(root))
    .map((id) => readJsonIfExists(metaPath(root, id)))
    .filter(Boolean);
}
export function latestReviewId(root) {
  const all = listReviews(root).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (!all.length) throw new ForgeError("No reviews yet.");
  return all.at(-1).reviewId;
}

// ---------------------------------------------------------------- init

/**
 * Start a review of a PR (`pr`) or of a Forge run's changes (`runId`).
 * Repository/project default to the `origin` remote when it is an Azure DevOps remote.
 */
export function initReview(root, { pr, runId, project, repo, org }) {
  if (!pr && !runId) throw new ForgeError("Give --pr <id|url> or --run <runId>.");
  G.ensureExcluded(root);
  const remote = parseAdoRemote(G.remoteUrl(root) ?? "");
  let prRef = null;
  if (pr) {
    prRef = parsePrArg(pr);
    if (!prRef) throw new ForgeError(`"${pr}" is not a PR id or Azure DevOps pull request URL.`);
    if (remote && prRef.repo && remote.repo.toLowerCase() !== prRef.repo.toLowerCase()) {
      throw new ForgeError(
        `PR ${prRef.prId} belongs to repository "${prRef.repo}" but this clone's origin is "${remote.repo}". Run the review from a clone of ${prRef.repo}.`,
      );
    }
  }
  if (runId) loadState(root, runId); // validates it exists
  const base = prRef ? `pr-${prRef.prId}` : `run-${runId.slice(0, 60)}`;
  let reviewId = `${base}-${stamp()}`;
  for (let n = 2; fs.existsSync(reviewDir(root, reviewId)); n++) reviewId = `${base}-${stamp()}-${n}`;
  const meta = {
    reviewId,
    mode: prRef ? "pr" : "run",
    runId: runId ?? null,
    pr: prRef
      ? {
          id: prRef.prId,
          org: org ?? prRef.org ?? remote?.org ?? null,
          project: project ?? prRef.project ?? remote?.project ?? null,
          repository: repo ?? prRef.repo ?? remote?.repo ?? null,
          repositoryId: null,
        }
      : null,
    status: "init",
    createdAt: nowIso(),
  };
  fs.mkdirSync(reviewDir(root, reviewId), { recursive: true });
  saveMeta(root, meta);
  if (runId) {
    mutateState(root, runId, (s) => (s.reviews = [...(s.reviews ?? []), reviewId]), "review.started", { reviewId });
    // The integrator saves the run's PR (found or created) here; reuse it so findings get posted.
    const runPr = path.join(root, ".forge", "runs", runId, "pr.json");
    if (fs.existsSync(runPr)) fs.copyFileSync(runPr, path.join(reviewDir(root, reviewId), "pr.json"));
  }
  event(root, reviewId, "review.created", { mode: meta.mode });
  return { meta, reviewDir: path.relative(root, reviewDir(root, reviewId)).split(path.sep).join("/") };
}

// ---------------------------------------------------------------- prepare

/**
 * Resolve the commits under review, write diff.patch / changed.json / context.md and the
 * per-lens prompts. In PR mode the reviewer first saves the MCP "get pull request" response
 * as pr.json in the review directory (or passes --source-ref/--target-ref).
 */
export function prepareReview(root, reviewId, cfg, opts = {}) {
  const meta = loadMeta(root, reviewId);
  const dir = reviewDir(root, reviewId);
  const prFile = path.join(dir, "pr.json");
  let info = {};
  if (fs.existsSync(prFile)) {
    const parsed = lenientJson(fs.readFileSync(prFile, "utf8"));
    if (!parsed) throw new ForgeError(`${path.relative(root, prFile)} does not contain JSON. Save the raw output of the Azure DevOps "get pull request" tool there.`);
    info = prInfoFromResponse(parsed);
  }
  const sourceRef = opts.sourceRef ?? info.sourceRefName;
  const targetRef = opts.targetRef ?? info.targetRefName;
  let sourceSha;
  let baseSha;

  if (meta.mode === "pr") {
    if (info.prId && meta.pr.id !== info.prId) {
      throw new ForgeError(`pr.json describes PR ${info.prId} but this review is for PR ${meta.pr.id}.`);
    }
    if (!sourceRef || !targetRef) {
      throw new ForgeError(
        "Unknown source/target branch. Save the Azure DevOps get-pull-request response to " +
          `${path.relative(root, prFile)} or pass --source-ref and --target-ref.`,
      );
    }
    const ns = `refs/forge-review/${meta.pr.id}`;
    if (!opts.noFetch) {
      const r = G.git(
        root,
        ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${branchFromRef(sourceRef)}:${ns}/source`, `+refs/heads/${branchFromRef(targetRef)}:${ns}/target`],
        { allowFail: true },
      );
      if (r.code !== 0) {
        throw new ForgeError(`git fetch of the PR branches failed: ${r.stderr.trim()}. Is this a clone of the PR's repository with access to origin?`);
      }
    }
    const pick = (commit, ref, nsRef) =>
      (commit && G.revParse(root, commit)) || G.revParse(root, nsRef) || G.revParse(root, ref) || G.revParse(root, `origin/${branchFromRef(ref)}`);
    sourceSha = pick(opts.sourceCommit ?? info.sourceCommit, sourceRef, `${ns}/source`);
    const targetSha = pick(opts.targetCommit ?? info.targetCommit, targetRef, `${ns}/target`);
    if (!sourceSha || !targetSha) throw new ForgeError(`Could not resolve ${sourceRef} / ${targetRef} locally.`);
    baseSha = G.git(root, ["merge-base", targetSha, sourceSha]).stdout.trim();
    meta.pr.repositoryId = info.repositoryId ?? meta.pr.repositoryId;
    meta.pr.repository = info.repositoryName ?? meta.pr.repository;
    meta.pr.project = info.project ?? meta.pr.project;
    meta.pr.title = info.title ?? meta.pr.title;
    meta.pr.description = info.description ?? meta.pr.description;
    meta.pr.sourceRefName = sourceRef;
    meta.pr.targetRefName = targetRef;
  } else {
    const state = loadState(root, meta.runId);
    baseSha = opts.base ?? state.baseSha;
    sourceSha = G.headSha(root);
    if (!baseSha) throw new ForgeError(`Run ${meta.runId} has no base commit (was the plan accepted?).`);
    if (info.prId) {
      // A PR exists for the run's branch: remember it so findings can be posted.
      meta.pr = {
        id: info.prId,
        project: info.project ?? null,
        repository: info.repositoryName ?? null,
        repositoryId: info.repositoryId ?? null,
        title: info.title,
        sourceRefName: info.sourceRefName,
        targetRefName: info.targetRefName,
      };
    }
  }

  const diffText = G.git(root, ["diff", "--no-color", "--no-ext-diff", "-M", "-U3", baseSha, sourceSha]).stdout;
  const files = parseUnifiedDiff(diffText).filter((f) => !f.binary);
  if (files.length === 0) throw new ForgeError(`No reviewable changes between ${baseSha.slice(0, 8)} and ${sourceSha.slice(0, 8)}.`);
  writeText(path.join(dir, "diff.patch"), diffText);
  const changed = files.map((f) => ({
    path: f.path,
    oldPath: f.oldPath !== f.path ? f.oldPath : undefined,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    addedLines: toRanges(f.added),
    hunks: f.hunks.map((h) => `${h.newStart}-${h.newStart + Math.max(h.newLines, 1) - 1}`),
  }));
  writeJson(path.join(dir, "changed.json"), changed);

  const standards = cfg.review.standardsFiles.filter((f) => fs.existsSync(path.join(root, f)));
  meta.baseSha = baseSha;
  meta.sourceSha = sourceSha;
  meta.files = files.length;
  meta.standardsFiles = standards;
  meta.status = "prepared";
  meta.lenses = Object.fromEntries(activeLenses(cfg, changed.map((f) => f.path)).map((l) => [l, "pending"]));
  saveMeta(root, meta);

  const rel = (p) => path.relative(root, p).split(path.sep).join("/");
  let context = renderContext(meta, changed, standards, cfg);
  // Team memory: relevant company notes, recurring findings in this repo (best effort).
  if (cfg.memory?.enabled) {
    try {
      const v = resolveVault(cfg);
      if (v) {
        const query = [meta.pr?.title ?? "", ...changed.map((f) => f.path.replace(/[/._-]+/g, " "))].join(" ").slice(0, 600);
        context += `\n${buildContext(v.path, cfg, { repo: repoName(root), query, kind: "review" })}`;
        meta.memory = v.path;
      }
    } catch (e) {
      context += `\n_(Team memory unavailable: ${e.message})_\n`;
    }
  }
  writeText(path.join(dir, "context.md"), context);
  const F = forgeInvocation(root);
  const prompts = {};
  for (const lens of Object.keys(meta.lenses)) {
    const L = LENSES[lens];
    if (!L) throw new ForgeError(`Unknown review lens "${lens}" in config. Known: ${Object.keys(LENSES).join(", ")}.`);
    prompts[lens] = {
      agent: L.agent,
      prompt:
        `Review ${meta.mode === "pr" ? `pull request ${meta.pr.id}` : `Forge run ${meta.runId}`} for ${L.focus}.\n` +
        `Review id: ${reviewId}\n` +
        `Read first: ${rel(path.join(dir, "context.md"))} (scope, changed files, standards), then ${rel(path.join(dir, "diff.patch"))}.\n` +
        `The source version of every changed file is commit ${sourceSha}` +
        (sourceSha === G.headSha(root) ? " (the current working tree)." : ` — read files with \`git show ${sourceSha.slice(0, 12)}:<path>\`, NOT from the working tree.`) +
        `\nSubmit findings with: ${F} review add ${reviewId} --lens ${lens} (JSON array on stdin; [] if none).\n` +
        "Reply with a one-line summary when your findings are submitted.",
    };
  }
  writeJson(path.join(dir, "lens-prompts.json"), prompts);
  event(root, reviewId, "review.prepared", { files: files.length, baseSha, sourceSha });
  return {
    reviewId,
    reviewDir: rel(dir),
    base: baseSha,
    source: sourceSha,
    files: changed.length,
    additions: files.reduce((a, f) => a + f.additions, 0),
    deletions: files.reduce((a, f) => a + f.deletions, 0),
    standardsFiles: standards,
    pr: meta.pr,
    lenses: prompts,
  };
}

function renderContext(meta, changed, standards, cfg) {
  const lines = [`# Review context — ${meta.reviewId}`, ""];
  if (meta.pr) {
    lines.push(`PR ${meta.pr.id}${meta.pr.title ? `: ${meta.pr.title}` : ""}`);
    if (meta.pr.sourceRefName) lines.push(`Branches: ${meta.pr.sourceRefName} → ${meta.pr.targetRefName}`);
    if (meta.pr.description) lines.push("", "## PR description", meta.pr.description.slice(0, 4000));
  }
  if (meta.runId) lines.push(`Forge run: ${meta.runId}`);
  lines.push("", `Comparing base ${meta.baseSha} → source ${meta.sourceSha}.`);
  lines.push("", "## Changed files (new-file line numbers)");
  for (const f of changed) {
    lines.push(
      `- \`${f.path}\` — ${f.status}${f.oldPath ? ` (from ${f.oldPath})` : ""}, +${f.additions}/-${f.deletions}; added lines: ${f.addedLines.join(", ") || "none"}`,
    );
  }
  lines.push("", "## Coding standards sources found in the repository");
  lines.push(standards.length ? standards.map((s) => `- \`${s}\``).join("\n") : "- none found — apply widely accepted conventions for the language and say so in `reference`.");
  lines.push(
    "",
    "## Finding format (JSON array submitted with `forge review add`)",
    "```json",
    JSON.stringify(
      [
        {
          file: "src/orders/OrderController.cs",
          line: 42,
          endLine: 44,
          severity: "critical | high | medium | low",
          confidence: "high | medium | low",
          category: CATEGORIES.join(" | "),
          title: "Short statement of the defect (max 120 chars)",
          detail: "What is wrong, why it matters, and the concrete failure scenario.",
          suggestion: "The specific change that fixes it.",
          reference: "Optional: the standard/rule or existing file:line this is judged against.",
        },
      ],
      null,
      2,
    ),
    "```",
    "",
    "Rules: `file` must be one of the changed files above; `line`/`endLine` are line numbers in the NEW version of the file",
    "and must point at lines inside the diff (added or context lines) so the comment anchors on the PR. Use `file: null` only for",
    "a finding that is not about a specific line. One finding per distinct problem. No praise, no summaries of the change.",
    "",
    "Severity → priority: critical = P1 (must fix), high = P2, medium = P3, low = P4 (nit). Low confidence drops one priority level.",
    `Max inline comments posted: ${cfg.review.maxInlineComments}; extra findings go into the summary.`,
  );
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------- add findings

export function validateFindings(raw, changedFiles) {
  const errors = [];
  const findings = [];
  if (!Array.isArray(raw)) return { errors: ["Findings must be a JSON array (use [] when there are none)."], findings };
  const byPath = new Map(changedFiles.map((f) => [normPath(f.path), f]));
  raw.forEach((f, i) => {
    const at = `findings[${i}]`;
    if (!isPlainObject(f)) return errors.push(`${at}: must be an object.`);
    const e = [];
    let file = f.file == null || f.file === "" ? null : normPath(String(f.file).replace(/^\/+/, ""));
    if (file !== null && !byPath.has(file)) e.push(`file "${f.file}" is not one of the changed files`);
    let line = f.line == null ? null : Number(f.line);
    let endLine = f.endLine == null ? line : Number(f.endLine);
    if (file !== null) {
      if (!Number.isInteger(line) || line < 1) e.push("`line` must be a positive integer (new-file line number)");
      if (!Number.isInteger(endLine) || endLine < line) e.push("`endLine` must be an integer >= line");
    } else {
      line = endLine = null;
    }
    if (!SEVERITIES.includes(f.severity)) e.push(`severity must be one of ${SEVERITIES.join("/")}`);
    if (!CONFIDENCES.includes(f.confidence)) e.push(`confidence must be one of ${CONFIDENCES.join("/")}`);
    if (!CATEGORIES.includes(f.category)) e.push(`category must be one of ${CATEGORIES.join("/")}`);
    if (typeof f.title !== "string" || !f.title.trim()) e.push("title is required");
    else if (f.title.length > 120) e.push("title must be at most 120 characters");
    if (typeof f.detail !== "string" || f.detail.trim().length < 20) e.push("detail must explain the problem (at least 20 characters)");
    if (f.suggestion != null && typeof f.suggestion !== "string") e.push("suggestion must be a string");
    if (e.length) return errors.push(`${at}${f.title ? ` ("${String(f.title).slice(0, 50)}")` : ""}: ${e.join("; ")}`);
    const diffFile = file ? byPath.get(file) : null;
    findings.push({
      file,
      line,
      endLine,
      severity: f.severity,
      confidence: f.confidence,
      category: f.category,
      title: f.title.trim(),
      detail: f.detail.trim(),
      suggestion: f.suggestion?.trim() || null,
      reference: typeof f.reference === "string" && f.reference.trim() ? f.reference.trim() : null,
      inDiff: diffFile ? lineInDiff(diffToSets(diffFile), line, endLine) : false,
    });
  });
  return { errors, findings };
}

function diffToSets(changedEntry) {
  // changed.json stores ranges; expand them back into explicit sets for lineInDiff.
  const expand = (ranges) =>
    ranges.flatMap((r) => {
      const [a, b] = r.split("-").map(Number);
      return Array.from({ length: (b ?? a) - a + 1 }, (_, i) => a + i);
    });
  const hunkLines = expand(changedEntry.hunks ?? []);
  return { added: expand(changedEntry.addedLines ?? []), context: hunkLines };
}

export function addFindings(root, reviewId, lens, rawText) {
  const meta = loadMeta(root, reviewId);
  if (!LENSES[lens]) throw new ForgeError(`--lens must be one of: ${Object.keys(LENSES).join(", ")}.`);
  if (meta.status === "init") throw new ForgeError(`Review ${reviewId} is not prepared yet; run \`forge review prepare\` first.`);
  const parsed = lenientJson(String(rawText ?? "").trim() || "[]");
  if (parsed === null) throw new ForgeError("Could not parse findings: stdin/--file must contain a JSON array.");
  const changed = readJson(path.join(reviewDir(root, reviewId), "changed.json"));
  const { errors, findings } = validateFindings(Array.isArray(parsed) ? parsed : parsed?.findings ?? parsed, changed);
  if (errors.length) {
    throw new ForgeError(`Findings rejected — fix these and submit the whole array again:\n${errors.map((e) => `  ✗ ${e}`).join("\n")}`);
  }
  for (const f of findings) f.lens = lens;
  writeJson(path.join(reviewDir(root, reviewId), `findings-${lens}.json`), findings);
  meta.lenses = { ...(meta.lenses ?? {}), [lens]: "submitted" };
  saveMeta(root, meta);
  event(root, reviewId, "review.findings", { lens, count: findings.length });
  const outside = findings.filter((f) => f.file && !f.inDiff).length;
  return { lens, accepted: findings.length, outsideDiff: outside };
}

// ---------------------------------------------------------------- rank

export function computePriority(severity, confidence) {
  const base = SEVERITIES.indexOf(severity) + 1; // critical=1 .. low=4
  const adj = confidence === "low" ? 1 : 0;
  return `P${Math.min(4, base + adj)}`;
}

function tokens(s) {
  return new Set(
    String(s)
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOP.has(w)),
  );
}
const STOP = new Set(["the", "and", "for", "with", "this", "that", "from", "are", "not", "into", "when", "should", "missing", "uses"]);
function similarity(a, b) {
  const A = tokens(a);
  const B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / Math.min(A.size, B.size);
}

/**
 * Two findings are the same problem when they sit in the same file and
 *  - overlap the same lines with the same category (different lenses, different wording), or
 *  - are within 3 lines and their titles are similar (looser when the category matches).
 */
export function isDuplicate(a, b) {
  if (a.file !== b.file) return false;
  const sim = similarity(a.title, b.title);
  if (a.file === null) return a.category === b.category ? sim >= 0.34 : sim >= 0.5;
  const overlap = a.line <= b.endLine && b.line <= a.endLine;
  if (overlap && a.category === b.category) return true;
  const near = a.line <= b.endLine + 3 && b.line <= a.endLine + 3;
  if (!near) return false;
  return a.category === b.category ? sim >= 0.34 : sim >= 0.5;
}

/** Merge duplicates (keeping the most severe, most confident wording) and order everything. */
export function dedupeAndRank(findings, { minConfidence = "low" } = {}) {
  const minIdx = CONFIDENCES.indexOf(minConfidence);
  const kept = findings.filter((f) => CONFIDENCES.indexOf(f.confidence) <= (minIdx === -1 ? 2 : minIdx));
  const strength = (f) => SEVERITIES.indexOf(f.severity) * 10 + CONFIDENCES.indexOf(f.confidence);
  const sorted = [...kept].sort((a, b) => strength(a) - strength(b));
  const merged = [];
  for (const f of sorted) {
    const dup = merged.find((m) => isDuplicate(m, f));
    if (dup) {
      if (!dup.lenses.includes(f.lens)) dup.lenses.push(f.lens);
      dup.alsoNoted.push(`${f.lens}: ${f.title}`);
      dup.line = dup.line === null ? null : Math.min(dup.line, f.line);
      dup.endLine = dup.endLine === null ? null : Math.max(dup.endLine, f.endLine);
      dup.inDiff = dup.inDiff || f.inDiff;
      continue;
    }
    merged.push({ ...f, lenses: [f.lens], alsoNoted: [] });
  }
  for (const f of merged) {
    f.priority = computePriority(f.severity, f.confidence);
    f.fingerprint = shortHash(`${f.file ?? ""}|${f.category}|${[...tokens(f.title)].sort().join(" ")}`, 12);
  }
  merged.sort(
    (a, b) =>
      priorityIndex(a.priority) - priorityIndex(b.priority) ||
      SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) ||
      CONFIDENCES.indexOf(a.confidence) - CONFIDENCES.indexOf(b.confidence) ||
      LENS_ORDER.indexOf(a.lenses[0]) - LENS_ORDER.indexOf(b.lenses[0]) ||
      String(a.file).localeCompare(String(b.file)) ||
      (a.line ?? 0) - (b.line ?? 0),
  );
  merged.forEach((f, i) => (f.rank = i + 1));
  return merged;
}

export function existingFingerprints(text) {
  const out = new Set();
  for (const m of String(text).matchAll(FP_MARKER)) out.add(m[1]);
  return out;
}

export function commentBody(f, total) {
  const lensNames = f.lenses.map((l) => LENSES[l]?.title ?? l).join(", ");
  const parts = [`**${PRIORITY_ICON[f.priority]} ${f.priority} · ${f.category}** — ${f.title}`, "", f.detail];
  if (f.suggestion) parts.push("", `**Suggested fix:** ${f.suggestion}`);
  if (f.reference) parts.push("", `**Reference:** ${f.reference}`);
  if (f.alsoNoted.length) parts.push("", `_Also flagged: ${f.alsoNoted.join("; ")}_`);
  parts.push(
    "",
    `<sub>Forge review · rank #${f.rank} of ${total} · ${PRIORITY_MEANING[f.priority].split(" — ")[0]} · lens: ${lensNames} · confidence: ${f.confidence}</sub>`,
    `<!-- forge-review:fp=${f.fingerprint} -->`,
  );
  return parts.join("\n");
}

export function verdictOf(ranked) {
  if (ranked.some((f) => f.priority === "P1")) return "🔴 Changes required";
  if (ranked.some((f) => f.priority === "P2")) return "🟠 Changes recommended";
  if (ranked.length) return "🟢 Approvable — minor suggestions";
  return "🟢 No issues found";
}

export function summaryBody(meta, ranked, { inlineSet, skipped, missingLenses }) {
  const counts = Object.fromEntries(PRIORITIES.map((p) => [p, ranked.filter((f) => f.priority === p).length]));
  const lines = [
    `## Forge review — ${verdictOf(ranked)}`,
    "",
    `Reviewed ${meta.files} changed file(s) with ${Object.keys(meta.lenses ?? {}).length || 3} independent reviewers: ${Object.keys(meta.lenses ?? {}).map((l) => LENSES[l]?.title ?? l).join(", ").toLowerCase()}.`,
    "",
    "| Priority | Findings | Meaning |",
    "|---|---|---|",
    ...PRIORITIES.map((p) => `| ${PRIORITY_ICON[p]} ${p} | ${counts[p]} | ${PRIORITY_MEANING[p].split(" — ")[1]} |`),
    "",
  ];
  if (ranked.length) {
    lines.push("### Ranked findings");
    for (const f of ranked) {
      const where = f.file ? `\`${f.file}${f.line ? `:${f.line}` : ""}\`` : "_general_";
      const note = inlineSet.has(f.fingerprint) ? "" : f.file && !f.inDiff ? " _(outside the diff — not commented inline)_" : f.file ? " _(summary only)_" : "";
      lines.push(`${f.rank}. ${PRIORITY_ICON[f.priority]} **${f.priority}** ${where} — ${f.title} · _${f.lenses.join(", ")}_${note}`);
    }
    const summaryOnly = ranked.filter((f) => !inlineSet.has(f.fingerprint));
    if (summaryOnly.length) {
      lines.push("", "<details><summary>Details for findings without an inline comment</summary>", "");
      for (const f of summaryOnly) {
        lines.push(`**#${f.rank} ${f.priority} — ${f.title}**`, "", f.detail, ...(f.suggestion ? ["", `Suggested fix: ${f.suggestion}`] : []), "");
      }
      lines.push("</details>");
    }
  }
  if (skipped) lines.push("", `_${skipped} finding(s) already have a Forge comment on this PR and were not re-posted._`);
  if (missingLenses.length) lines.push("", `⚠️ Incomplete review: no results from ${missingLenses.join(", ")}.`);
  lines.push("", `<!-- forge-review:summary=${meta.reviewId} -->`);
  return lines.join("\n");
}

/**
 * Rank all submitted findings and produce the exact Azure DevOps thread payloads.
 * `existingText`: raw text of the PR's current threads (any format) — fingerprints found in it
 * are not posted again, which makes re-running a review on the same PR idempotent.
 */
export function rankReview(root, reviewId, cfg, { existingText = "", allowMissing = false } = {}) {
  const meta = loadMeta(root, reviewId);
  const dir = reviewDir(root, reviewId);
  if (meta.status === "init") throw new ForgeError("Review not prepared yet.");
  const lensList = Object.keys(meta.lenses ?? {}).length ? Object.keys(meta.lenses) : cfg.review.lenses;
  const missingLenses = lensList.filter((l) => !fs.existsSync(path.join(dir, `findings-${l}.json`)));
  if (missingLenses.length && !allowMissing) {
    throw new ForgeError(
      `No findings submitted yet by: ${missingLenses.map((l) => LENSES[l].agent).join(", ")}. Run those reviewers (or pass --allow-missing to rank anyway).`,
    );
  }
  const all = lensList.flatMap((l) => readJsonIfExists(path.join(dir, `findings-${l}.json`), []));
  const ranked = dedupeAndRank(all, { minConfidence: cfg.review.minConfidence });
  const existing = existingFingerprints(existingText);
  const fresh = ranked.filter((f) => !existing.has(f.fingerprint));
  const skipped = ranked.length - fresh.length;

  const inlineCandidates = fresh.filter((f) => f.file && f.inDiff);
  const inline = inlineCandidates.slice(0, cfg.review.maxInlineComments);
  const inlineSet = new Set(inline.map((f) => f.fingerprint));
  const target = meta.pr
    ? { repositoryId: meta.pr.repositoryId ?? meta.pr.repository, pullRequestId: meta.pr.id, ...(meta.pr.project ? { project: meta.pr.project } : {}) }
    : null;

  const fileLines = new Map();
  const lineLength = (file, n) => {
    if (!fileLines.has(file)) fileLines.set(file, (G.showFile(root, meta.sourceSha, file) ?? "").split("\n"));
    const l = fileLines.get(file)[n - 1];
    return l === undefined ? null : l.length;
  };

  const comments = inline.map((f) => {
    const endLen = lineLength(f.file, f.endLine);
    const anchor =
      endLen === null
        ? { rightFileStartLine: f.line }
        : { rightFileStartLine: f.line, rightFileStartOffset: 1, rightFileEndLine: f.endLine, rightFileEndOffset: endLen + 1 };
    return {
      fingerprint: f.fingerprint,
      priority: f.priority,
      rank: f.rank,
      args: target ? { action: "create", ...target, filePath: `/${f.file}`, ...anchor, content: commentBody(f, ranked.length) } : null,
      file: f.file,
      line: f.line,
      content: commentBody(f, ranked.length),
    };
  });
  const summary = summaryBody(meta, ranked, { inlineSet, skipped, missingLenses });
  writeJson(path.join(dir, "ranked.json"), ranked);
  writeJson(path.join(dir, "comments.json"), comments);
  writeText(path.join(dir, "summary.md"), summary + "\n");
  meta.status = "ranked";
  meta.verdict = verdictOf(ranked);
  meta.counts = Object.fromEntries(PRIORITIES.map((p) => [p, ranked.filter((f) => f.priority === p).length]));
  saveMeta(root, meta);
  event(root, reviewId, "review.ranked", { total: ranked.length, inline: comments.length, skipped });

  const rel = (p) => path.relative(root, p).split(path.sep).join("/");
  return {
    reviewId,
    verdict: meta.verdict,
    counts: meta.counts,
    total: ranked.length,
    skippedAlreadyPosted: skipped,
    missingLenses,
    post: target
      ? {
          tool: "repo_pull_request_thread_write",
          inline: comments.map((c) => ({ fingerprint: c.fingerprint, priority: c.priority, args: c.args })),
          summary: cfg.review.postSummary ? { fingerprint: "summary", args: { action: "create", ...target, content: summary } } : null,
        }
      : null,
    files: { ranked: rel(path.join(dir, "ranked.json")), comments: rel(path.join(dir, "comments.json")), summary: rel(path.join(dir, "summary.md")) },
  };
}

export function recordPost(root, reviewId, fingerprint, result) {
  const meta = loadMeta(root, reviewId);
  const file = path.join(reviewDir(root, reviewId), "posted.json");
  const posted = readJsonIfExists(file, {});
  posted[fingerprint] = { result: String(result), at: nowIso() };
  writeJson(file, posted);
  const comments = readJsonIfExists(path.join(reviewDir(root, reviewId), "comments.json"), []);
  const expected = comments.length + 1;
  const ok = Object.values(posted).filter((p) => !p.result.startsWith("failed")).length;
  meta.posted = { ok, failed: Object.keys(posted).length - ok, expected };
  if (ok >= expected) meta.status = "posted";
  saveMeta(root, meta);
  return meta.posted;
}

// ---------------------------------------------------------------- findings → fix tasks

/**
 * Append fix tasks for findings at or above `maxPriority` to the run's plan. Each finding becomes
 * one task that modifies exactly one file, verified by the project's test/build command plus a
 * review criterion the verifier judges.
 */
export function findingsToTasks(root, reviewId, cfg, { maxPriority = cfg.review.autoFixUpTo, limit = 10 } = {}) {
  const meta = loadMeta(root, reviewId);
  if (!meta.runId) throw new ForgeError("Only reviews of a Forge run (--run) can become fix tasks.");
  const ranked = readJsonIfExists(path.join(reviewDir(root, reviewId), "ranked.json"));
  if (!ranked) throw new ForgeError("Rank the review first (`forge review rank`).");
  const cap = priorityIndex(maxPriority);
  if (cap === null) throw new ForgeError(`--max-priority must be one of ${PRIORITIES.join(", ")}.`);
  const state = loadState(root, meta.runId);
  const plan = loadPlan(root, meta.runId);
  const round = (state.fixRounds ?? 0) + 1;
  if (round > cfg.review.maxFixRounds) {
    return { created: [], skipped: [], message: `review.maxFixRounds (${cfg.review.maxFixRounds}) reached; remaining findings are left for a human.` };
  }
  const eligible = ranked.filter((f) => priorityIndex(f.priority) <= cap);
  const created = [];
  const skipped = [];
  const lastTaskForFile = new Map();
  const cmds = plan.context.commands;
  const machineCheck = cmds.test || cmds.build;
  for (const f of eligible) {
    if (created.length >= limit) {
      skipped.push({ fingerprint: f.fingerprint, reason: `limit of ${limit} fix tasks per round` });
      continue;
    }
    if (!f.file || !fs.existsSync(path.join(root, f.file))) {
      skipped.push({ fingerprint: f.fingerprint, reason: "not tied to an existing file" });
      continue;
    }
    const id = `F${round}-${created.length + 1}`;
    const acceptance = [
      {
        id: `${id}-AC1`,
        description: `The defect reported as finding ${f.fingerprint} at ${f.file}:${f.line} no longer occurs in the changed code`,
        check: { type: "review" },
      },
    ];
    if (machineCheck) {
      acceptance.push({
        id: `${id}-AC2`,
        description: `The project ${cmds.test ? "test suite" : "build"} still passes after the fix (\`${machineCheck}\` exits 0)`,
        check: { type: "command", run: machineCheck, expectExit: 0 },
      });
    } else {
      acceptance.push({ id: `${id}-AC2`, description: `${f.file} still exists after the fix`, check: { type: "file_exists", path: f.file } });
    }
    const dep = lastTaskForFile.get(f.file);
    created.push({
      id,
      title: `Fix ${f.priority}: ${f.title}`.slice(0, 80),
      objective: `Resolve review finding ${f.fingerprint} in ${f.file}`,
      kind: "fix",
      files: { create: [], modify: [f.file], read: [] },
      dependsOn: dep ? [dep] : [],
      instructions: [
        `Open ${f.file} around line ${f.line}${f.endLine && f.endLine !== f.line ? `-${f.endLine}` : ""}.`,
        `Problem (${f.category}, ${f.priority}): ${f.title}. ${f.detail}`.slice(0, 1200),
        f.suggestion ? `Apply this fix: ${f.suggestion}`.slice(0, 800) : "Apply the smallest change that removes the problem.",
        "Change nothing else in the file; keep the existing style.",
      ],
      acceptance,
      outOfScope: ["Other review findings", "Refactoring unrelated code"],
      source: { type: "review", reviewId, fingerprint: f.fingerprint, priority: f.priority },
    });
    lastTaskForFile.set(f.file, id);
  }
  if (!created.length) return { created: [], skipped, message: "No findings qualified for automatic fixing." };

  const newPlan = { ...plan, tasks: [...plan.tasks, ...created] };
  const settled = new Set(Object.entries(state.tasks).filter(([, t]) => t.status === "done").map(([id]) => id));
  // Fix tasks are generated from reviewer findings, not written by the planner: the planner's instruction budget
  // doesn't apply to them (budgetFor: none), nor to the plan's existing tasks.
  const check = validatePlan(newPlan, { ...cfg, plan: { ...cfg.plan, maxTasks: Math.max(cfg.plan.maxTasks, newPlan.tasks.length) } }, { settled, budgetFor: new Set() });
  if (check.errors.length) {
    throw new ForgeError(`Generated fix tasks failed validation:\n${check.errors.map((e) => `  ✗ ${e.path}: ${e.message}`).join("\n")}`);
  }
  savePlan(root, meta.runId, check.plan);
  mutateState(
    root,
    meta.runId,
    (s) => {
      for (const t of created) s.tasks[t.id] = { status: "pending", attempts: 0, history: [] };
      s.fixRounds = round;
      s.status = "building";
    },
    "plan.fix_tasks",
    { reviewId, tasks: created.map((t) => t.id) },
  );
  return { created: created.map((t) => ({ id: t.id, title: t.title, file: t.files.modify[0] })), skipped, message: `Added ${created.length} fix task(s) (round ${round}).` };
}
