// `forge sync`: bring the current feature branch up to date with main/master.
//
//   stash (incl. untracked) → fetch → checkout base → fast-forward base to <remote>/base
//   → checkout feature → merge base → pop the stash
//
// Every step is checked. If a merge conflicts, Forge stops with the merge in progress and the stash
// kept, and records where it stopped in .forge/sync.json; `--continue` finishes after the conflicts
// are resolved, `--abort` puts everything back. Nothing is ever force-reset, discarded or pushed.
import fs from "node:fs";
import path from "node:path";
import * as G from "./git.mjs";
import { forgeDir } from "./paths.mjs";
import { ForgeError, nowIso, readJsonIfExists, writeJson } from "./util.mjs";

const STASH_PREFIX = "forge-sync";
// Forge/OpenCode tooling stays in place so the CLI keeps working while changes are stashed.
const TOOLING_DIRS = [".forge", ".opencode"];

/** Keep Forge/OpenCode tooling out of the stash. Ignored folders are never stashed anyway, and git rejects
 *  pathspecs that name ignored paths, so only exclude the ones git doesn't already ignore. */
function stashExcludes(root) {
  return TOOLING_DIRS.filter((d) => g(root, ["check-ignore", "-q", d]).code !== 0).map((d) => `:(exclude,top)${d}`);
}

const statePath = (root) => path.join(forgeDir(root), "sync.json");
const g = (root, args) => G.git(root, args, { allowFail: true });

function gitDir(root) {
  return path.resolve(root, G.git(root, ["rev-parse", "--git-dir"]).stdout.trim());
}

function inProgressOperation(root) {
  const dir = gitDir(root);
  if (fs.existsSync(path.join(dir, "MERGE_HEAD"))) return "merge";
  if (fs.existsSync(path.join(dir, "rebase-merge")) || fs.existsSync(path.join(dir, "rebase-apply"))) return "rebase";
  if (fs.existsSync(path.join(dir, "CHERRY_PICK_HEAD"))) return "cherry-pick";
  if (fs.existsSync(path.join(dir, "REVERT_HEAD"))) return "revert";
  return null;
}

function conflictedFiles(root) {
  return g(root, ["diff", "--name-only", "--diff-filter=U"]).stdout.split("\n").filter(Boolean);
}

/** main or master: explicit flag → <remote>/HEAD → whichever exists on the remote → local. */
export function detectBase(root, remote, explicit) {
  if (explicit) return explicit;
  const head = g(root, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`]);
  if (head.code === 0) {
    const name = head.stdout.trim().replace(`refs/remotes/${remote}/`, "");
    if (name) return name;
  }
  for (const b of ["main", "master"]) if (G.revParse(root, `refs/remotes/${remote}/${b}`)) return b;
  const ls = g(root, ["ls-remote", "--heads", remote, "main", "master"]);
  for (const b of ["main", "master"]) if (new RegExp(`refs/heads/${b}$`, "m").test(ls.stdout)) return b;
  for (const b of ["main", "master"]) if (G.branchExists(root, b)) return b;
  throw new ForgeError(`Could not find a main or master branch on "${remote}". Pass --base <branch>.`);
}

function stashIndex(root, sha) {
  const list = g(root, ["stash", "list", "--format=%H"]).stdout.split("\n").filter(Boolean);
  const i = list.indexOf(sha);
  return i === -1 ? null : `stash@{${i}}`;
}

/** Pop our stash. Returns "restored", "none", "missing" or {conflict: files}. */
function popStash(root, sha) {
  if (!sha) return "none";
  const ref = stashIndex(root, sha);
  if (!ref) return "missing";
  const r = g(root, ["stash", "pop", ref]);
  if (r.code === 0) return "restored";
  const files = conflictedFiles(root);
  if (files.length) return { conflict: files, stash: ref };
  throw new ForgeError(`git stash pop ${ref} failed: ${(r.stderr || r.stdout).trim()}. Your changes are still safe in ${ref}.`);
}

/** Pop the stash at the end of a sync; the sync is over either way, so its state file goes. */
function popAtEnd(root, state) {
  try {
    return popStash(root, state.stashSha);
  } catch (e) {
    fs.rmSync(statePath(root), { force: true });
    throw new ForgeError(`${state.branch} is synced with ${state.base}, but your uncommitted changes could not be re-applied automatically. ${e.message}`);
  }
}

function finish(root, state, stashResult, extra = {}) {
  fs.rmSync(statePath(root), { force: true });
  const out = { ...summaryOf(state), ...extra };
  if (stashResult && typeof stashResult === "object") {
    return {
      ...out,
      status: "stash-conflict",
      stash: "kept",
      conflicts: stashResult.conflict,
      next:
        `The branch is synced, but re-applying your uncommitted changes conflicts in: ${stashResult.conflict.join(", ")}. ` +
        `Resolve the conflict markers in those files, then run \`git stash drop ${stashResult.stash}\` (the stash is kept until you do).`,
    };
  }
  return { ...out, status: "synced", stash: stashResult };
}

function summaryOf(s) {
  return {
    branch: s.branch,
    base: s.base,
    remote: s.remote,
    baseUpdated: s.baseBefore !== s.baseAfter ? { from: s.baseBefore?.slice(0, 10), to: s.baseAfter?.slice(0, 10), commits: s.pulledCommits } : null,
    merge: s.merge ?? null,
    mergedCommits: s.mergedCommits ?? 0,
  };
}

/**
 * @param {{base?: string, remote?: string}} opts
 */
export function sync(root, opts = {}) {
  if (fs.existsSync(statePath(root))) {
    throw new ForgeError("A forge sync is already in progress. Finish it with `forge sync --continue` or undo it with `forge sync --abort`.");
  }
  const op = inProgressOperation(root);
  if (op) throw new ForgeError(`A git ${op} is already in progress. Finish or abort it before syncing.`);
  const branch = G.currentBranch(root);
  if (!branch || branch === "HEAD") throw new ForgeError("HEAD is detached. Check out your feature branch first.");
  const remote = opts.remote ?? "origin";
  if (!G.remoteUrl(root, remote)) throw new ForgeError(`No git remote named "${remote}". Pass --remote <name>.`);

  const fetched = g(root, ["fetch", "--prune", "--quiet", remote]);
  if (fetched.code !== 0) throw new ForgeError(`git fetch ${remote} failed: ${fetched.stderr.trim()}`);
  const base = detectBase(root, remote, opts.base);
  if (branch === base) throw new ForgeError(`You are on ${base} itself. Check out your feature branch, then sync.`);
  const remoteBase = G.revParse(root, `refs/remotes/${remote}/${base}`);
  if (!remoteBase) throw new ForgeError(`${remote}/${base} does not exist.`);

  G.ensureExcluded(root);
  const state = { branch, base, remote, startedAt: nowIso(), featureBefore: G.headSha(root), stashSha: null, phase: "starting" };

  // 1. Stash everything uncommitted, including untracked files.
  const dirty = G.dirtyFiles(root).filter((f) => !f.startsWith(".forge/") && !f.startsWith(".opencode/"));
  if (dirty.length) {
    const before = g(root, ["rev-parse", "--verify", "--quiet", "refs/stash"]).stdout.trim();
    const msg = `${STASH_PREFIX}: ${branch} ${state.startedAt}`;
    const r = g(root, ["stash", "push", "--include-untracked", "-m", msg, "--", ":/", ...stashExcludes(root)]);
    const after = g(root, ["rev-parse", "--verify", "--quiet", "refs/stash"]).stdout.trim();
    if (r.code !== 0 || !after || after === before) throw new ForgeError(`Could not stash your changes: ${(r.stderr || r.stdout).trim()}`);
    state.stashSha = after;
    state.stashed = dirty;
  }
  writeJson(statePath(root), state);

  // Anything that goes wrong before the merge: return to the feature branch and restore the stash.
  const rollback = (why) => {
    if (G.currentBranch(root) !== branch) g(root, ["checkout", "-q", branch]);
    let restored = "none";
    try {
      restored = popStash(root, state.stashSha);
    } catch (e) {
      restored = e.message;
    }
    fs.rmSync(statePath(root), { force: true });
    throw new ForgeError(`${why}\nNothing was changed on ${branch}; your uncommitted changes were ${typeof restored === "string" ? restored : `re-applied with conflicts in ${restored.conflict.join(", ")}`}.`);
  };

  // 2. Update the local base branch to the remote (fast-forward only — never rewrites local work).
  state.phase = "updating-base";
  writeJson(statePath(root), state);
  const co = G.branchExists(root, base) ? g(root, ["checkout", "-q", base]) : g(root, ["checkout", "-q", "-b", base, "--track", `${remote}/${base}`]);
  if (co.code !== 0) rollback(`Could not check out ${base}: ${co.stderr.trim()}`);
  state.baseBefore = G.headSha(root);
  const ff = g(root, ["merge", "--ff-only", "--quiet", `${remote}/${base}`]);
  if (ff.code !== 0) {
    rollback(`Local ${base} has commits that are not on ${remote}/${base}, so it cannot be fast-forwarded. Sort out ${base} by hand (e.g. push or reset it), then sync again.`);
  }
  state.baseAfter = G.headSha(root);
  state.pulledCommits = Number(g(root, ["rev-list", "--count", `${state.baseBefore}..${state.baseAfter}`]).stdout.trim() || 0);

  // 3. Merge base into the feature branch.
  state.phase = "merging";
  writeJson(statePath(root), state);
  const back = g(root, ["checkout", "-q", branch]);
  if (back.code !== 0) rollback(`Could not switch back to ${branch}: ${back.stderr.trim()}`);
  state.mergedCommits = Number(g(root, ["rev-list", "--count", `${branch}..${base}`]).stdout.trim() || 0);
  const merge = g(root, ["merge", "--no-edit", base]);
  if (merge.code !== 0) {
    const files = conflictedFiles(root);
    if (!files.length) {
      g(root, ["merge", "--abort"]);
      rollback(`git merge ${base} failed: ${(merge.stderr || merge.stdout).trim()}`);
    }
    state.phase = "merge-conflict";
    state.conflicts = files;
    writeJson(statePath(root), state);
    return {
      ...summaryOf(state),
      status: "merge-conflict",
      conflicts: files,
      stash: state.stashSha ? "kept" : "none",
      next:
        `Merging ${base} into ${branch} conflicts in: ${files.join(", ")}. Resolve the conflict markers, \`git add\` each file, ` +
        "then run `forge sync --continue` (it commits the merge and re-applies your stashed changes). " +
        "Or run `forge sync --abort` to undo the merge and restore everything.",
    };
  }
  const featureAfter = G.headSha(root);
  state.merge =
    featureAfter === state.featureBefore ? "already-up-to-date" : G.git(root, ["rev-list", "--parents", "-n", "1", "HEAD"]).stdout.trim().split(" ").length > 2 ? "merge-commit" : "fast-forward";
  return finish(root, state, popAtEnd(root, state));
}

export function syncContinue(root) {
  const state = readJsonIfExists(statePath(root));
  if (!state) throw new ForgeError("No forge sync is in progress.");
  if (G.currentBranch(root) !== state.branch) throw new ForgeError(`Expected to be on ${state.branch}; check it out first.`);
  const unresolved = conflictedFiles(root);
  if (unresolved.length) throw new ForgeError(`Still unresolved: ${unresolved.join(", ")}. Fix the conflict markers and \`git add\` them first.`);
  if (inProgressOperation(root) === "merge") {
    const c = g(root, ["commit", "--no-edit", "-q"]);
    if (c.code !== 0) throw new ForgeError(`Could not commit the merge: ${(c.stderr || c.stdout).trim()}`);
  }
  state.merge = "merge-commit (conflicts resolved)";
  return finish(root, state, popAtEnd(root, state));
}

export function syncAbort(root) {
  const state = readJsonIfExists(statePath(root));
  if (!state) throw new ForgeError("No forge sync is in progress.");
  if (inProgressOperation(root) === "merge") g(root, ["merge", "--abort"]);
  if (G.currentBranch(root) !== state.branch) {
    const r = g(root, ["checkout", "-q", state.branch]);
    if (r.code !== 0) throw new ForgeError(`Could not check out ${state.branch}: ${r.stderr.trim()}`);
  }
  if (state.featureBefore && G.headSha(root) !== state.featureBefore) {
    throw new ForgeError(`${state.branch} has moved since the sync started (${state.featureBefore.slice(0, 10)} → ${G.headSha(root).slice(0, 10)}); not touching it. Your stash is kept.`);
  }
  const restored = popStash(root, state.stashSha);
  fs.rmSync(statePath(root), { force: true });
  return {
    status: "aborted",
    branch: state.branch,
    stash: typeof restored === "string" ? restored : "re-applied with conflicts",
    note: `${state.branch} is back where it was. Local ${state.base} may have been fast-forwarded to ${state.remote}/${state.base}, which is harmless.`,
  };
}

export function syncStatus(root) {
  return readJsonIfExists(statePath(root)) ?? { status: "idle" };
}

// ---------------------------------------------------------------- conflict-resolution proposals

const proposalRoot = (root) => path.join(forgeDir(root), "sync");
const MARKERS = /^(<{7}|={7}|>{7})( |$)/m;

/**
 * For every conflicted file, write the base / ours / theirs versions next to an (empty) proposal
 * slot so a resolver agent can propose a merged file without touching the working tree.
 */
export function syncPropose(root) {
  const files = conflictedFiles(root);
  if (!files.length) throw new ForgeError("There are no conflicted files.");
  const dir = proposalRoot(root);
  const out = [];
  for (const f of files) {
    const versions = {};
    for (const [stage, name] of [[1, "base"], [2, "ours"], [3, "theirs"]]) {
      const r = g(root, ["show", `:${stage}:${f}`]);
      const dest = path.join(dir, "versions", `${f}.${name}`);
      if (r.code === 0) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, r.stdout);
        versions[name] = path.relative(root, dest).split(path.sep).join("/");
      } else versions[name] = null;
    }
    out.push({ file: f, ...versions, proposal: path.relative(root, path.join(dir, "proposals", f)).split(path.sep).join("/") });
  }
  writeJson(path.join(dir, "conflicts.json"), out);
  return { conflicts: out, note: "ours = your feature branch (or your stashed work during a stash conflict); theirs = the incoming main/master changes." };
}

/** Apply proposals: copy each into place (refusing any that still contain conflict markers) and git add it. */
export function syncAccept(root, files = []) {
  const dir = proposalRoot(root);
  const conflicts = conflictedFiles(root);
  const targets = files.length ? files : conflicts;
  const accepted = [];
  const problems = [];
  for (const f of targets) {
    const prop = path.join(dir, "proposals", f);
    if (!conflicts.includes(f)) problems.push(`${f}: not a conflicted file`);
    else if (!fs.existsSync(prop)) problems.push(`${f}: no proposal at ${path.relative(root, prop)}`);
    else if (MARKERS.test(fs.readFileSync(prop, "utf8"))) problems.push(`${f}: proposal still contains conflict markers`);
    else {
      fs.copyFileSync(prop, path.join(root, f));
      const add = g(root, ["add", "--", f]);
      if (add.code !== 0) problems.push(`${f}: git add failed: ${add.stderr.trim()}`);
      else accepted.push(f);
    }
  }
  return { accepted, problems, remaining: conflictedFiles(root) };
}
