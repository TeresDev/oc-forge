# Forge configuration

Three layers are merged, with later ones winning:

1. built-in defaults (`forge/lib/config.mjs`)
2. install config: `.opencode/forge/forge.json` (project install) or `~/.config/opencode/forge/forge.json` (global)
3. project override: `forge.json` at the repository root (commit it to share it)

Inspect the result with `node .opencode/forge/bin/forge.mjs config show`. Read one key with `config get <dotted.key>`.

## `models` (rendered into the agent files at install time — run `forge models` after changing)

| Key | Default | Meaning |
|---|---|---|
| `models.default` | `"auto:luna"` | Model for every agent except the planner. `auto:<text>` picks the first `opencode models` id containing `<text>`, preferring GPT-6 ids. |
| `models.planner` | `"inherit"` | Planner model. `inherit` = not pinned: choose it in the TUI with `/models`. Or set `"provider/model"`. |
| `models.agents` | `{}` | Per-agent models, e.g. `{"forge-plan-critic": "anthropic/claude-sonnet-5-5", "forge-builder": "ollama/qwen3-coder:30b"}`. Each wins over its role's model for that agent only (`inherit` pins none, `auto:<text>` resolves as above). Set with `forge models --agent name=model,...`. |

## `plan` — granularity rules enforced by `forge plan validate`

| Key | Default | Meaning |
|---|---|---|
| `maxTasks` | 40 | Tasks per run |
| `maxFilesPerTask` | 6 | Soft limit on files created + modified per task: above it the validator warns and the critic checks the task is one job |
| `hardMaxFilesPerTask` | 12 | Hard limit: above it the plan is rejected. Files matched by a task's `files.generated` globs count toward neither |
| `askUser` | true | Pause the run and ask you (numbered questions with suggested defaults) when the plan needs a decision only you can make: planner questions, critic issues marked `needsUser` or still open after the revision rounds, tasks that failed every attempt. `false` = never pause: the planner decides, open critic issues are accepted, blocked tasks stay blocked (use for unattended/headless runs) |
| `maxInstructionsPerTask` | 8 | Steps per task |
| `maxInstructionChars` | 1200 | Characters of instructions per task. Instructions say what and where; shared names and signatures go in `contracts`; builders read the code for the rest. Finished tasks of an accepted plan are exempt |
| `maxContracts` | 60 | Contracts per plan |
| `maxContractChars` | 600 | Characters per contract `definition` |
| `maxCriteriaPerTask` | 6 | Acceptance criteria per task |
| `maxObjectiveLength` | 200 | Characters in a task objective (which must also be one sentence) |
| `requireMachineCheck` | true | Each task needs ≥1 non-`review` check |
| `critique` | `"always"` | Plan critic: `always`, `auto` (only plans with ≥ `critiqueMinTasks` tasks; saves ~15–30 s on tiny plans), or `never` |
| `critiqueMinTasks` | 3 | Smallest plan the critic reviews in `auto` mode |
| `maxCheckTimeoutSec` | 900 | Upper bound for any check's `timeoutSec` |
| `vagueTerms` | properly, correctly, robust, … | Words rejected in acceptance descriptions |
| `alwaysAllowedFiles` | lockfiles | Files any task may change without listing them |
| `deniedPaths` | `.env*`, `.git/**`, keys, `.opencode/**`, `.forge/**` | Files no task may list or change |

## `run`

| Key | Default | Meaning |
|---|---|---|
| `maxAttempts` | 3 | Builder attempts per task before it is blocked |
| `maxParallelBuilders` | 1 | Tasks in flight at once (their builders are launched together). Tasks writing the same file never run together. All builders share one working tree, so raise this only when tasks are independent and the project's checks don't trip over each other's half-finished edits (e.g. one compiled project). |
| `createBranch` | true | Build on `forge/<runId>` instead of the current branch |
| `branchPrefix` | `"forge/"` | Prefix for run branches. The integrator may only push branches matching `forge/*`. |
| `commitPerTask` | true | One commit per verified task (`forge(T3): <title>` plus `Forge-Run`/`Forge-Task` trailers) |
| `allowDirtyTree` | false | Allow accepting a plan with uncommitted changes |
| `defaultCheckTimeoutSec` | 300 | Timeout for checks without `timeoutSec` |
| `reuseSelfCheck` | true | Official verification reuses the builder's self-check result for command checks when the code is byte-for-byte identical (HEAD + every uncommitted file), so the build/tests don't run twice |

## `review`

| Key | Default | Meaning |
|---|---|---|
| `afterBuild` | true | Review the run's diff after building |
| `autoFixUpTo` | `"P1"` | Findings at or above this priority become fix tasks after a build |
| `maxFixRounds` | 1 | Review → fix → rebuild cycles per run |
| `minConfidence` | `"low"` | Drop findings below this confidence |
| `maxInlineComments` | 30 | Inline comments per review; the rest go into the summary |
| `postSummary` | true | Post the PR-level summary thread |
| `lenses` | standards, consistency, risk, tests | Reviewer subagents to run |
| `conditionalLenses` | `migrations` on `**/Migrations/**`, `**/*.sql`, … | Extra lenses that run only when the change touches matching files |
| `standardsFiles` | CODING_STANDARDS.md, CONTRIBUTING.md, AGENTS.md, .editorconfig, linter configs… | Files the standards lens treats as the team's standards |

## `memory` (Obsidian vault)

| Key | Default | Meaning |
|---|---|---|
| `enabled` | true | Use the vault at all. `FORGE_MEMORY=off` also disables it. |
| `vault` | null | Vault folder. null = `$FORGE_VAULT`, then Obsidian's vault registry (the open vault, else the most recent). |
| `vaultName` | null | Pick a vault from the registry by folder name |
| `forgeFolder` | `"Forge"` | The only folder Forge writes to (`Forge/<repo>/…`) |
| `knowledgeFolders` | `[]` | Limit "company knowledge" search to these folders, e.g. `["Confluence"]` (`[]` = whole vault) |
| `sessionFolders` | `[]` | Folders of OpenCode session notes (`[]` = auto-detect folders named like "OpenCode"/"Sessions") |
| `exclude` | attachments, `_resources` | Globs never indexed (dot-folders such as `.obsidian` are always skipped) |
| `maxResults` / `maxNoteChars` | 8 / 6000 | Search hits per query / characters shown when reading a note |
| `write` | true | Record runs, lessons and review patterns in the vault |

## `project`

| Key | Default | Meaning |
|---|---|---|
| `commands` | detected | `{ "build": "…", "test": "…", "lint": "…" }` overrides what `forge project commands` detects (dotnet, npm/pnpm/yarn, pytest, go). Used by `/forge-pr` and `/forge-deps`. |

## `delivery`

| Key | Default | Meaning |
|---|---|---|
| `createPullRequest` | false | After a build, push `forge/<runId>` and open a **draft** Azure DevOps PR if none exists |
| `targetBranch` | null | PR target; null = the branch the run started from |

## `azureDevOps`

| Key | Default | Meaning |
|---|---|---|
| `via` | `"mcp"` | How Forge's agents reach Azure DevOps: `"mcp"` (an Azure DevOps MCP server in OpenCode) or `"skills"` (your own CLI skills in OpenCode). Change with `forge ado --via skills\|mcp` or `oc-forge install --ado …`, which re-render the agents. |
| `skills` | `[]` | Skills mode: the skill names to use. `[]` = any installed skill whose name or description mentions Azure DevOps. |
| `commands` | `["az *"]` | Skills mode: shell commands the Azure DevOps-facing agents may always run. Deletions (`az … delete`, `az devops invoke … DELETE`, `-Method Delete`, `curl -X DELETE`) stay refused; builders can never run `az`. Re-run `forge ado --via skills` after changing it. |
| `detectCommands` | true | Skills mode: also allow what the skills' `SKILL.md` files use — `az`, scripts inside the skill's own folder, REST calls to `dev.azure.com`, JSON helpers (`jq`, `ConvertFrom-Json`, …). `forge ado` lists the result. |

Example `forge.json`:

```json
{
  "run": { "maxParallelBuilders": 2 },
  "review": { "autoFixUpTo": "P2", "standardsFiles": ["docs/engineering/csharp-standards.md", ".editorconfig"] },
  "delivery": { "createPullRequest": true, "targetBranch": "develop" }
}
```
