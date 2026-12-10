// Thin git wrapper. Every call is argv-based (no shell), so paths and refs are never interpolated.
import fs from "node:fs";
import path from "node:path";
import { ForgeError, run, toPosix } from "./util.mjs";

export function git(root, args, { allowFail = false, input } = {}) {
  const r = run("git", args, { cwd: root, ...(input !== undefined ? { input } : {}) });
  if (r.code !== 0 && !allowFail) {
    throw new ForgeError(`git ${args.join(" ")} failed (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
  }
  return r;
}

/** The repository root for `cwd`, or null when cwd is not inside a git work tree. */
export function findRepoRoot(cwd) {
  const r = run("git", ["rev-parse", "--show-toplevel"], { cwd });
  return r.code === 0 ? r.stdout.trim() : null;
}

export function headSha(root) {
  const r = git(root, ["rev-parse", "HEAD"], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

export function currentBranch(root) {
  const r = git(root, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

export function branchExists(root, name) {
  return git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], { allowFail: true }).code === 0;
}

/** Paths with uncommitted changes (tracked edits, staged changes, untracked files). */
export function dirtyFiles(root) {
  const r = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const out = [];
  const parts = r.stdout.split("\0").filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    const code = entry.slice(0, 2);
    out.push(toPosix(entry.slice(3)));
    if (code.startsWith("R") || code.startsWith("C")) i++; // skip rename source
  }
  return [...new Set(out)];
}

/** Make sure Forge's own state never shows up as a change in the user's repository. */
export function ensureExcluded(root, patterns = [".forge/"]) {
  const gitDir = git(root, ["rev-parse", "--git-dir"], { allowFail: true });
  if (gitDir.code !== 0) return;
  const dir = path.resolve(root, gitDir.stdout.trim());
  const file = path.join(dir, "info", "exclude");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const lines = existing.split("\n");
  const missing = patterns.filter((p) => !lines.includes(p));
  if (missing.length) {
    fs.appendFileSync(file, (existing.endsWith("\n") || !existing ? "" : "\n") + missing.join("\n") + "\n");
  }
}

export function remoteUrl(root, remote = "origin") {
  const r = git(root, ["remote", "get-url", remote], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

export function showFile(root, rev, file) {
  const r = git(root, ["show", `${rev}:${file}`], { allowFail: true });
  return r.code === 0 ? r.stdout : null;
}

export function revParse(root, rev) {
  const r = git(root, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}
