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

## `plan` — granularity rules enforced by `forge plan validate`

| Key | Default | Meaning |
|---|---|---|
| `maxTasks` | 40 | Tasks per run |
| `maxFilesPerTask` | 3 | Files created + modified per task |
| `maxInstructionsPerTask` | 8 | Steps per task |
| `maxCriteriaPerTask` | 6 | Acceptance criteria per task |
| `maxObjectiveLength` | 200 | Characters in a task objective (which must also be one sentence) |
| `requireMachineCheck` | true | Each task needs ≥1 non-`review` check |
| `maxCheckTimeoutSec` | 900 | Upper bound for any check's `timeoutSec` |
| `vagueTerms` | properly, correctly, robust, … | Words rejected in acceptance descriptions |
| `alwaysAllowedFiles` | lockfiles | Files any task may change without listing them |
| `deniedPaths` | `.env*`, `.git/**`, keys, `.opencode/**`, `.forge/**` | Files no task may list or change |

## `run`

| Key | Default | Meaning |
|---|---|---|
| `maxAttempts` | 3 | Builder attempts per task before it is blocked |
| `maxParallelBuilders` | 1 | Tasks in flight at once. Tasks writing the same file never run together. |
| `createBranch` | true | Build on `forge/<runId>` instead of the current branch |
| `branchPrefix` | `"forge/"` | Prefix for run branches. The integrator may only push branches matching `forge/*`. |
| `commitPerTask` | true | One commit per verified task (`forge(T3): <title>` plus `Forge-Run`/`Forge-Task` trailers) |
| `allowDirtyTree` | false | Allow accepting a plan with uncommitted changes |
| `defaultCheckTimeoutSec` | 300 | Timeout for checks without `timeoutSec` |

## `review`

| Key | Default | Meaning |
|---|---|---|
| `afterBuild` | true | Review the run's diff after building |
| `autoFixUpTo` | `"P1"` | Findings at or above this priority become fix tasks after a build |
| `maxFixRounds` | 1 | Review → fix → rebuild cycles per run |
| `minConfidence` | `"low"` | Drop findings below this confidence |
| `maxInlineComments` | 30 | Inline comments per review; the rest go into the summary |
| `postSummary` | true | Post the PR-level summary thread |
| `lenses` | standards, consistency, risk | Reviewer subagents to run |
| `standardsFiles` | CODING_STANDARDS.md, CONTRIBUTING.md, AGENTS.md, .editorconfig, linter configs… | Files the standards lens treats as the team's standards |

## `delivery`

| Key | Default | Meaning |
|---|---|---|
| `createPullRequest` | false | After a build, push `forge/<runId>` and open a **draft** Azure DevOps PR if none exists |
| `targetBranch` | null | PR target; null = the branch the run started from |

Example `forge.json`:

```json
{
  "run": { "maxParallelBuilders": 2 },
  "review": { "autoFixUpTo": "P2", "standardsFiles": ["docs/engineering/csharp-standards.md", ".editorconfig"] },
  "delivery": { "createPullRequest": true, "targetBranch": "develop" }
}
```
