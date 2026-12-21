// Forge configuration: built-in defaults <- install-level forge.json <- project forge.json.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deepMerge, readJson } from "./util.mjs";

/** Directory that holds this runtime (…/forge). */
export const FORGE_HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULTS = Object.freeze({
  models: {
    // The agents you talk to (forge, and the session agents of /forge-review, /forge-address-review, /forge-pr,
    // /forge-wiki, /forge-release-notes). "inherit" = whatever you select with /models in OpenCode.
    main: "inherit",
    // Every subagent Forge launches (builder, verifier, critic, integrator, review lenses, …) except the planner.
    // "auto:luna" resolves at install time to the first model `opencode models` lists whose id contains "luna".
    default: "auto:luna",
    // "inherit" = no pinned model: in the TUI the planner uses whatever model you pick with
    // /models; as a subagent it uses its caller's model. Or set "provider/model".
    planner: "inherit",
    // Per-agent choices, e.g. { "forge-plan-critic": "anthropic/claude-sonnet-5-5", "forge-builder": "ollama/qwen3-coder:30b" }.
    // Each wins over the role model above for that agent only ("inherit" pins none). Set with `forge models --agent`.
    agents: {},
  },
  plan: {
    maxTasks: 40,
    // Files a task writes (create + modify). Above the soft limit the validator warns (the plan critic then checks the
    // task really is one job); above the hard limit it rejects. Files matched by `files.generated` globs do not count.
    maxFilesPerTask: 6,
    hardMaxFilesPerTask: 12,
    // Ask the user (via the orchestrator) when the plan depends on a decision only they can make: questions the
    // planner raises, plan-critic issues that stay open, and tasks that end blocked. false = never stop for
    // answers (unattended runs): the planner decides, open critic issues are accepted and blocked tasks stay blocked.
    askUser: true,
    maxInstructionsPerTask: 8,
    // Lean plans: shared names/signatures live in `contracts`, defined once; instructions say what, not every line.
    maxInstructionChars: 1200,
    maxContractChars: 600,
    maxContracts: 60,
    maxObjectiveLength: 200,
    maxCriteriaPerTask: 6,
    requireMachineCheck: true,
    // Plan critic: "auto" = only for plans with at least critiqueMinTasks tasks; "always"; "never".
    critique: "always",
    critiqueMinTasks: 3,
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
    // Reuse the builder's self-check results for command checks when the working tree is byte-for-byte the same
    // (HEAD + every uncommitted file), instead of running the same build/tests twice.
    reuseSelfCheck: true,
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
    lenses: ["standards", "consistency", "risk", "tests"],
    // Extra lenses that run only when the change touches matching files.
    conditionalLenses: {
      migrations: ["**/Migrations/**", "**/migrations/**", "**/*.sql", "**/*Migration*.cs", "**/alembic/versions/**", "**/db/migrate/**"],
    },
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
  memory: {
    // Team memory lives in your local Obsidian vault (Confluence notes, OpenCode sessions, …).
    enabled: true,
    // Vault folder. null = auto: $FORGE_VAULT, then Obsidian's vault registry (the open / most recent vault).
    vault: null,
    // Pick a vault from Obsidian's registry by folder name when you have several.
    vaultName: null,
    // The ONLY folder Forge writes to (run notes, lessons, review patterns, agent notes).
    forgeFolder: "Forge",
    // Restrict "company knowledge" search to these folders ([] = whole vault), e.g. ["Confluence"].
    knowledgeFolders: [],
    // Folders holding OpenCode session notes. [] = auto-detect top-level folders named like "OpenCode"/"Sessions".
    sessionFolders: [],
    exclude: ["**/attachments/**", "**/_resources/**"],
    maxResults: 8,
    maxNoteChars: 6000,
    // Record runs, lessons and recurring review findings into the vault.
    write: true,
  },
  delivery: {
    // After a build, Forge posts review comments to an existing PR for the branch if one exists.
    // Set createPullRequest to also push the branch and open a PR in Azure DevOps.
    createPullRequest: false,
    targetBranch: null,
  },
  azureDevOps: {
    // How Forge's agents reach Azure DevOps: "mcp" (an Azure DevOps MCP server in OpenCode) or "skills" (your own
    // CLI skills in OpenCode, e.g. wrapping the `az` CLI). Change with `forge ado --via skills|mcp` (re-renders agents).
    via: "mcp",
    // skills mode: the skill names to use. [] = any installed skill whose name or description mentions Azure DevOps.
    skills: [],
    // skills mode: shell commands the Azure DevOps-facing Forge agents may run for those skills (builders never can).
    commands: ["az *"],
    // skills mode: also allow the commands the skills' SKILL.md files use — `az`, scripts inside the skill's own folder
    // (pwsh/powershell/node/python/bash/sh or run directly) and REST calls to dev.azure.com. Deletions stay refused.
    detectCommands: true,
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
  // FORGE_MEMORY=off disables the vault entirely (used by the test suite; handy for one-off runs).
  if (/^(off|0|false|no)$/i.test(process.env.FORGE_MEMORY ?? "")) cfg.memory = { ...cfg.memory, enabled: false };
  Object.defineProperty(cfg, "__sources", { value: sources, enumerable: false });
  return cfg;
}

export const PRIORITIES = ["P1", "P2", "P3", "P4"];

export function priorityIndex(p) {
  const i = PRIORITIES.indexOf(String(p).toUpperCase());
  return i === -1 ? null : i;
}
