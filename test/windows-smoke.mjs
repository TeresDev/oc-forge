// CI smoke test for Windows: Forge starts OpenCode (an npm .cmd shim), reads its config, and installs into a repo.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run, findOnWindowsPath } from "../forge/lib/util.mjs";
import { opencodeView } from "../forge/lib/install.mjs";

const fail = (msg) => { console.error(`FAIL: ${msg}`); process.exitCode = 1; };
console.log("opencode resolves to", findOnWindowsPath("opencode"));
for (const [cmd, args] of [["opencode", ["--version"]], ["git", ["--version"]]]) {
  const r = run(cmd, args, { timeout: 120_000 });
  console.log(`${cmd} ${args.join(" ")} -> exit ${r.code} ${(r.stdout || r.stderr).trim().split("\n")[0]}`);
  if (r.code !== 0) fail(`${cmd} ${args.join(" ")}`);
}

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "forge-win-"));
run("git", ["init", "-q"], { cwd: repo });
fs.writeFileSync(path.join(repo, "README.md"), "# test\n");

const raw = run("opencode", ["debug", "config"], { cwd: repo, timeout: 120_000 });
console.log(`opencode debug config -> exit ${raw.code}, stdout ${raw.stdout.length} chars, stderr ${raw.stderr.length} chars`);
console.log("stdout head:", JSON.stringify(raw.stdout.slice(0, 300)));
console.log("stderr head:", JSON.stringify(raw.stderr.slice(0, 300)));
const view = opencodeView({ cwd: repo });
console.log("opencodeView:", view?.ok, view?.error ?? `${Object.keys(view?.agents ?? {}).length} agents`);
if (!view?.ok) fail("opencodeView");

const models = run("opencode", ["models"], { cwd: repo, timeout: 120_000 }).stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[\w.-]+\/\S+$/.test(l));
console.log("first model:", models[0]);
const cli = path.resolve("bin/oc-forge.mjs");
for (const extra of [["--dry-run"], []]) {
  const r = run(process.execPath, [cli, "install", "--dir", repo, "--model", models[0], ...extra], { timeout: 300_000 });
  console.log(`install ${extra.join(" ")} -> exit ${r.code}\n${(r.stdout + r.stderr).trim().split("\n").slice(-6).join("\n")}`);
  if (r.code !== 0) fail(`install ${extra.join(" ")}`);
}
const exclude = fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8");
console.log("exclude entries:", exclude.split(/\r?\n/).filter((l) => l.startsWith("/")).slice(0, 3));
if (!/^\/\.opencode\//m.test(exclude) || /\.\.\//.test(exclude)) fail("exclude entries are not repo-relative");
const st = run("git", ["status", "--porcelain"], { cwd: repo }).stdout;
console.log("git status:", JSON.stringify(st));
if (/\.opencode/.test(st)) fail(".opencode shows up in git status");
const doc = run(process.execPath, [cli, "doctor", "--dir", repo], { timeout: 300_000 });
console.log(`doctor -> exit ${doc.code}\n${(doc.stdout + doc.stderr).trim()}`);
