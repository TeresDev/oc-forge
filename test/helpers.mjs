import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULTS } from "../forge/lib/config.mjs";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const FORGE_BIN = path.join(REPO, "forge", "bin", "forge.mjs");

export function tmpDir(prefix = "forge-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function sh(cwd, cmd, args) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

export function git(cwd, ...args) {
  return sh(cwd, "git", ["-c", "user.email=forge@test", "-c", "user.name=Forge Test", ...args]);
}

/** A git repo with one commit and an identity configured. */
export function makeRepo(files = { "README.md": "# demo\n" }) {
  const dir = tmpDir();
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "forge@test");
  git(dir, "config", "user.name", "Forge Test");
  writeFiles(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

export function writeFiles(dir, files) {
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), c);
  }
}

export function cfg(overrides = {}) {
  const c = structuredClone(DEFAULTS);
  for (const [k, v] of Object.entries(overrides)) c[k] = { ...c[k], ...v };
  return c;
}

/** Run the forge CLI; returns {code, stdout, stderr, json}. */
export function forge(cwd, args, input, env = {}) {
  // Memory is off unless a test opts in with FORGE_VAULT, so tests never touch a real vault.
  const r = spawnSync(process.execPath, [FORGE_BIN, ...args], { cwd, encoding: "utf8", input, env: { ...process.env, FORGE_MEMORY: "off", ...env } });
  let json;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    json = undefined;
  }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

/** A small valid plan: T1 creates src/sum.js; T2 creates its test; T3 modifies sum.js. */
export function samplePlan() {
  return {
    version: 1,
    goal: "Provide a sum helper with tests",
    context: { stack: "node", commands: { test: "node --test" }, conventions: ["ES modules"] },
    acceptance: [{ id: "RUN-1", description: "The sum module exists in the repository", check: { type: "file_exists", path: "src/sum.js" } }],
    tasks: [
      {
        id: "T1",
        title: "Create sum helper",
        objective: "Create src/sum.js exporting a sum(a, b) function.",
        kind: "code",
        files: { create: ["src/sum.js"], modify: [], read: [] },
        dependsOn: [],
        instructions: ["Create src/sum.js with `export function sum(a, b) { return a + b; }`."],
        acceptance: [
          { id: "T1-AC1", description: "src/sum.js exports the sum function", check: { type: "file_contains", path: "src/sum.js", pattern: "export function sum\\(a, b\\)" } },
        ],
      },
      {
        id: "T2",
        title: "Test sum helper",
        objective: "Add a node:test file proving sum(2, 3) returns 5.",
        kind: "test",
        files: { create: ["test/sum.test.js"], modify: [], read: ["src/sum.js"] },
        dependsOn: ["T1"],
        instructions: ["Create test/sum.test.js importing sum from ../src/sum.js and asserting sum(2, 3) === 5."],
        acceptance: [
          { id: "T2-AC1", description: "The sum test file passes under node --test", check: { type: "command", run: "node --test test/sum.test.js", expectExit: 0 } },
        ],
      },
    ],
  };
}
