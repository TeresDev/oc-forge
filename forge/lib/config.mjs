// Forge configuration: built-in defaults <- install-level forge.json <- project forge.json.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deepMerge, readJson } from "./util.mjs";

/** Directory that holds this runtime (…/forge). */
export const FORGE_HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULTS = Object.freeze({
  models: {
    // Every Forge agent except the planner. "auto:luna" resolves at install time to the first
    // model `opencode models` lists whose id contains "luna" (GPT-6 Luna on your gateway).
    default: "auto:luna",
    // "inherit" = no pinned model: in the TUI the planner uses whatever model you pick with
    // /models; as a subagent it uses its caller's model. Or set "provider/model".
    planner: "inherit",
  },
  plan: {
    maxTasks: 40,
    maxFilesPerTask: 3,
    maxInstructionsPerTask: 8,
    maxObjectiveLength: 200,
    maxCriteriaPerTask: 6,
    requireMachineCheck: true,
    maxCheckTimeoutSec: 900,
    vagueTerms: [
      "properly",
      "correctly",
      "appropriately",
      "as needed",
      "as appropriate",
      "etc",
      "and so on",
      "robust",
      "clean",
      "nice",
      "good",
      "works well",
      "if necessary",
      "should work",
      "make sure it works",
    ],
    // Files a task may touch even though the plan does not list them (generated lockfiles).
    alwaysAllowedFiles: [
      "package-lock.json",
      "**/package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "bun.lock",
      "bun.lockb",
      "**/packages.lock.json",
      "go.sum",
      "Cargo.lock",
      "poetry.lock",
    ],
    // Paths no task may ever create or modify.
    deniedPaths: [
      ".env",
      ".env.*",
      "**/.env",
      "**/.env.*",
      ".git/**",
      "**/*.pem",
      "**/*.pfx",
      "**/*.key",
      "**/id_rsa*",
      "**/secrets.json",
      ".opencode/**",
      ".forge/**",
    ],
  },
  run: {
    maxAttempts: 3,
    maxParallelBuilders: 1,
    createBranch: true,
    branchPrefix: "forge/",
    commitPerTask: true,
    allowDirtyTree: false,
    defaultCheckTimeoutSec: 300,
  },
  review: {
    afterBuild: true,
    // Findings at or above this priority become fix tasks after a build (P1 = only critical).
    autoFixUpTo: "P1",
    maxFixRounds: 1,
    // Drop findings below this confidence: "low" keeps everything.
    minConfidence: "low",
    maxInlineComments: 30,
    postSummary: true,
    lenses: ["standards", "consistency", "risk"],
    standardsFiles: [
      "CODING_STANDARDS.md",
      "CODING-STANDARDS.md",
      "docs/coding-standards.md",
      "docs/CODING_STANDARDS.md",
      "STYLEGUIDE.md",
      "CONTRIBUTING.md",
      "AGENTS.md",
      ".editorconfig",
      ".github/copilot-instructions.md",
      "Directory.Build.props",
      ".eslintrc",
      ".eslintrc.json",
      ".eslintrc.js",
      "eslint.config.js",
      "eslint.config.mjs",
      "stylecop.json",
      ".prettierrc",
      "pyproject.toml",
      "ruff.toml",
    ],
  },
  delivery: {
    // After a build, Forge posts review comments to an existing PR for the branch if one exists.
    // Set createPullRequest to also push the branch and open a PR in Azure DevOps.
    createPullRequest: false,
    targetBranch: null,
  },
});

export function projectConfigPath(root) {
  return path.join(root, "forge.json");
}

export function installConfigPath() {
  return path.join(FORGE_HOME, "forge.json");
}

/** Load the merged configuration for a project root. */
export function loadConfig(root, { home = FORGE_HOME } = {}) {
  let cfg = structuredClone(DEFAULTS);
  const sources = [];
  for (const file of [path.join(home, "forge.json"), root ? projectConfigPath(root) : null]) {
    if (file && fs.existsSync(file)) {
      cfg = deepMerge(cfg, readJson(file));
      sources.push(file);
    }
  }
  Object.defineProperty(cfg, "__sources", { value: sources, enumerable: false });
  return cfg;
}

export const PRIORITIES = ["P1", "P2", "P3", "P4"];

export function priorityIndex(p) {
  const i = PRIORITIES.indexOf(String(p).toUpperCase());
  return i === -1 ? null : i;
}
