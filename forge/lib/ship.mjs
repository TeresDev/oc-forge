// "Ready to raise" helpers: detect project commands, scan the change for secrets, run the checks,
// and draft the PR title/description/work items from the branch's commits.
import fs from "node:fs";
import path from "node:path";
import { runChecks } from "./checks.mjs";
import * as G from "./git.mjs";
import { parseUnifiedDiff } from "./diff.mjs";
import { detectBase } from "./sync.mjs";
import { ForgeError, readJsonIfExists } from "./util.mjs";

function findFiles(root, test, depth = 3, rel = "") {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith(".") || ["node_modules", "bin", "obj", "dist", "build", "target", "packages"].includes(e.name)) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory() && depth > 0) out.push(...findFiles(root, test, depth - 1, r));
    else if (e.isFile() && test(e.name)) out.push(r);
  }
  return out;
}

/** build/test/lint commands: forge.json `project.commands` wins, else detected from the repo. */
export function detectCommands(root, cfg) {
  const configured = cfg.project?.commands ?? {};
  const found = {};
  const sln = findFiles(root, (n) => n.endsWith(".sln"), 1);
  const csproj = sln.length ? [] : findFiles(root, (n) => n.endsWith(".csproj"), 3);
  if (sln.length || csproj.length) {
    const target = sln.length === 1 ? ` "${sln[0]}"` : "";
    found.build = `dotnet build${target} --nologo`;
    found.test = `dotnet test${target} --nologo`;
    if (fs.existsSync(path.join(root, ".editorconfig"))) found.lint = `dotnet format${target} --verify-no-changes`;
  }
  const pkg = readJsonIfExists(path.join(root, "package.json"));
  if (pkg?.scripts) {
    const runner = fs.existsSync(path.join(root, "pnpm-lock.yaml")) ? "pnpm" : fs.existsSync(path.join(root, "yarn.lock")) ? "yarn" : "npm run";
    if (pkg.scripts.build) found.build ??= `${runner} build`;
    if (pkg.scripts.test && !/no test specified/.test(pkg.scripts.test)) found.test ??= runner === "npm run" ? "npm test" : `${runner} test`;
    if (pkg.scripts.lint) found.lint ??= `${runner} lint`;
  }
  if (fs.existsSync(path.join(root, "pyproject.toml")) || fs.existsSync(path.join(root, "pytest.ini"))) found.test ??= "pytest -q";
  if (fs.existsSync(path.join(root, "go.mod"))) {
    found.build ??= "go build ./...";
    found.test ??= "go test ./...";
  }
  return { ...found, ...Object.fromEntries(Object.entries(configured).filter(([, v]) => v !== undefined)) };
}

export const SECRET_PATTERNS = [
  { name: "private key", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY( BLOCK)?-----/ },
  { name: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Azure storage account key", re: /AccountKey=[A-Za-z0-9+/=]{40,}/ },
  { name: "Azure SAS signature", re: /[?&]sig=[A-Za-z0-9%+/=]{30,}/ },
  { name: "connection string password", re: /\b(?:Password|Pwd)\s*=\s*[^;'"\s]{6,}/i },
  { name: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { name: "Azure DevOps PAT / generic token assignment", re: /\b(?:pat|token|secret|api[_-]?key|client[_-]?secret)\s*[:=]\s*["'][A-Za-z0-9_\-+/=.]{16,}["']/i },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { name: "JWT", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
];

/** Scan lines ADDED on this branch (committed since base + uncommitted) for secrets. */
export function scanSecrets(root, baseRef) {
  const mergeBase = G.git(root, ["merge-base", baseRef, "HEAD"], { allowFail: true }).stdout.trim() || baseRef;
  const diffs = [G.git(root, ["diff", "--no-color", "-U0", mergeBase], { allowFail: true }).stdout];
  const findings = [];
  for (const d of diffs) {
    for (const f of parseUnifiedDiff(d)) {
      if (f.binary || !f.added.length || !fs.existsSync(path.join(root, f.path))) continue;
      const lines = fs.readFileSync(path.join(root, f.path), "utf8").split("\n");
      for (const n of f.added) {
        const text = lines[n - 1] ?? "";
        if (/forge:allow-secret/.test(text)) continue;
        for (const p of SECRET_PATTERNS) if (p.re.test(text)) findings.push({ file: f.path, line: n, kind: p.name });
      }
    }
  }
  for (const f of G.git(root, ["ls-files", "--others", "--exclude-standard"], { allowFail: true }).stdout.split("\n").filter(Boolean)) {
    if (f.startsWith(".forge/") || f.startsWith(".opencode/")) continue;
    let text;
    try {
      text = fs.readFileSync(path.join(root, f), "utf8");
    } catch {
      continue;
    }
    text.split("\n").forEach((line, i) => {
      if (/forge:allow-secret/.test(line)) return;
      for (const p of SECRET_PATTERNS) if (p.re.test(line)) findings.push({ file: f, line: i + 1, kind: p.name });
    });
  }
  return findings;
}

/** Build, test, lint and secret scan. */
export async function shipCheck(root, cfg, { base, skip = [] } = {}) {
  const remote = "origin";
  const baseBranch = base ?? (G.remoteUrl(root, remote) ? detectBase(root, remote) : "main");
  const baseRef = G.revParse(root, `${remote}/${baseBranch}`) ? `${remote}/${baseBranch}` : baseBranch;
  const commands = detectCommands(root, cfg);
  const criteria = Object.entries(commands)
    .filter(([k, v]) => v && !skip.includes(k))
    .map(([k, v]) => ({ id: k, description: `${k} passes`, check: { type: "command", run: v, expectExit: 0, timeoutSec: cfg.ship?.timeoutSec ?? 1800 } }));
  const results = await runChecks(criteria, { root, defaultTimeoutSec: 1800 });
  const secrets = skip.includes("secrets") ? [] : scanSecrets(root, baseRef);
  const failed = results.filter((r) => r.status === "fail").map((r) => r.id);
  if (secrets.length) failed.push("secrets");
  return { status: failed.length ? "fail" : "pass", base: baseBranch, commands, failed, results: results.map(({ id, status, detail, output }) => ({ id, status, detail, ...(status === "fail" ? { output } : {}) })), secrets };
}

/** Work item ids referenced by a branch name or commit messages (#123, AB#123, feature/123-x). */
export function workItemIds(branch, messages) {
  const ids = new Set();
  const b = String(branch ?? "").match(/(?:^|[/_-])(\d{3,7})(?=[/_-]|$)/);
  if (b) ids.add(Number(b[1]));
  for (const m of messages) for (const x of String(m).matchAll(/(?:AB)?#(\d{1,7})\b/g)) ids.add(Number(x[1]));
  return [...ids];
}

/** PR title, markdown description and work items, drafted from the branch's commits. */
export function describePr(root, { base } = {}) {
  const branch = G.currentBranch(root);
  if (!branch || branch === "HEAD") throw new ForgeError("Not on a branch.");
  const baseBranch = base ?? (G.remoteUrl(root) ? detectBase(root, "origin") : "main");
  const baseRef = G.revParse(root, `origin/${baseBranch}`) ? `origin/${baseBranch}` : baseBranch;
  const log = G.git(root, ["log", "--no-merges", "--format=%h%x1f%s%x1f%b%x1e", `${baseRef}..HEAD`], { allowFail: true }).stdout;
  const commits = log.split("\x1e").map((c) => c.trim()).filter(Boolean).map((c) => {
    const [sha, subject, body] = c.split("\x1f");
    return { sha, subject, body: (body ?? "").trim() };
  });
  if (!commits.length) throw new ForgeError(`No commits on ${branch} that are not on ${baseRef}.`);
  const stat = G.git(root, ["diff", "--shortstat", `${baseRef}...HEAD`], { allowFail: true }).stdout.trim();
  const files = G.git(root, ["diff", "--name-only", `${baseRef}...HEAD`], { allowFail: true }).stdout.split("\n").filter(Boolean);
  const areas = [...new Set(files.map((f) => f.split("/").slice(0, 2).join("/")))].slice(0, 12);
  const wi = workItemIds(branch, commits.flatMap((c) => [c.subject, c.body]));
  const humanBranch = branch.replace(/^(feature|feat|bugfix|fix|hotfix|chore)\//i, "").replace(/^\d+[-_]/, "").replace(/[-_]+/g, " ").trim();
  const title = commits.length === 1 ? commits[0].subject.replace(/^forge\([^)]*\):\s*/, "") : humanBranch.charAt(0).toUpperCase() + humanBranch.slice(1);
  const description = [
    "## Summary",
    "<!-- forge:summary -->",
    "",
    "## Changes",
    ...commits.map((c) => `- ${c.subject} (\`${c.sha}\`)`),
    "",
    `## Files`,
    `${stat || `${files.length} file(s) changed`} — ${areas.map((a) => `\`${a}\``).join(", ")}`,
    ...(wi.length ? ["", "## Work items", ...wi.map((id) => `- #${id}`)] : []),
  ].join("\n");
  return { branch, base: baseBranch, title: title.slice(0, 200), description, workItems: wi, commits: commits.length, files: files.length };
}
