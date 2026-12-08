# Forge for OpenCode

Forge turns an idea into **verified, committed, reviewed code** inside [OpenCode](https://opencode.ai), and reviews
**Azure DevOps pull requests** with three independent reviewers whose findings are ranked **P1…P4** and posted as PR comments.

It is the OpenCode edition of Forge. The original Forge's plan → build → verify → integrate loop, verifiable acceptance criteria,
tripwires and run reports are kept. Temporal, LiteLLM and the dashboard are replaced by OpenCode's own agents, subagents,
permissions and model gateway.

```
 /forge <idea>
   │
   ├─ forge-planner ──▶ plan.json ──▶ forge plan validate  (rejects big/vague tasks)
   │
   ├─ for each task (dependency order, one small job each):
   │     forge task start ─▶ forge-builder ─▶ forge-verifier ─▶ forge task commit
   │                      (brief file)     (CLI runs the checks; retries carry the failure output)
   │
   ├─ forge-integrator ──▶ run-level checks · find/create the Azure DevOps PR
   │
   └─ review ──▶ forge-review-standards ┐
                 forge-review-consistency├─(parallel)─▶ forge review rank ─▶ P1…P4 ─▶ PR comments
                 forge-review-risk      ┘                                    └─▶ P1 → fix tasks → build again

 /forge-review <PR id | PR URL>    same review, standalone, for any Azure DevOps PR
```

## Why it is hard for an agent to get wrong

* **Tiny tasks.** The plan validator rejects any task that writes more than 3 files, has more than 8 steps or 6 criteria,
  states its objective in more than one sentence, or lacks a machine-checkable acceptance criterion. Vague wording
  ("properly", "correctly", "robust", …) is also rejected. Each builder sees only its own brief.
* **The CLI decides, not the agents.** `forge task verify` runs the acceptance checks (commands, file checks, HTTP
  endpoint checks that start and stop the server) and a **scope check**: changing a file outside the task's list fails
  the task. Only `review`-type criteria are judged by the verifier agent, and each judgement must cite evidence.
* **Bounded retries with memory.** A failed attempt goes back to the queue. The next brief contains the exact failure
  output. After `maxAttempts` the task is blocked, along with everything that depends on it.
* **Least privilege.** Builders cannot commit, push, switch branches, touch `.env`, `.git`, `.opencode` or `.forge`, or
  launch subagents. Reviewers and the verifier cannot edit code. Only `forge-*` subagents can be launched.

## Install

Requirements: Node ≥ 20, git, OpenCode 1.x (`opencode-ai`). V2 output is available too (see Assumptions).
You also need your API-gateway provider, with the GPT-6 Luna model, configured in OpenCode. For PR comments, OpenCode
needs an Azure DevOps MCP server connected (for example Microsoft's `@azure-devops/mcp`).

```bash
# into the current repository (.opencode/), for the whole team — commit .opencode/ afterwards
npx github:TeresDev/oc-forge install

# or for your user (~/.config/opencode/), for every repository
npx github:TeresDev/oc-forge install --global

npx github:TeresDev/oc-forge doctor      # checks node, git, opencode, models, Azure DevOps MCP
```

Restart OpenCode after installing.

### Models

| Agent | Model |
|---|---|
| `forge` (orchestrator), `forge-builder`, `forge-verifier`, `forge-integrator`, `forge-reviewer`, the three `forge-review-*` lenses | **worker model** — default `auto:luna` |
| `forge-planner` | **planner model** — default `inherit` |

* `auto:luna` runs `opencode models` at install time and pins the first model whose id contains `luna`, preferring
  GPT-6 ids (e.g. `gateway/gpt-6-luna`). Override with `--model <provider/model>`.
* `inherit` means the planner has no pinned model. Pick it in the TUI with `/models` (the planner is a selectable agent),
  or pass `--model` to `opencode run`. Pin one instead with `--planner <provider/model>`.
* Change either later without reinstalling:
  ```bash
  node .opencode/forge/bin/forge.mjs models --planner anthropic/claude-opus-5-5
  node .opencode/forge/bin/forge.mjs models --model gateway/gpt-6-luna
  ```
  Or override per agent in `opencode.json`: `{"agent": {"forge-planner": {"model": "provider/model"}}}`.

## Use

| Command | What it does |
|---|---|
| `/forge <idea>` | Full pipeline: plan → build → verify → integrate → review → finish |
| `/forge-plan <idea>` | Plan only, with the planner (its own model). Ends with `PLAN VALID` and a run id |
| `/forge-build [runId]` | Accept and build a planned run (default: the current run) |
| `/forge-resume [runId]` | Requeue tasks a crashed session left in flight, then continue |
| `/forge-review <PR id or URL>` | Standalone three-lens review of an Azure DevOps PR, posted as comments |
| `/forge-status [runId]` | Show run status |
| `/forge-sync [--base <branch>]` | Bring your feature branch up to date with main/master before you commit, push or open a PR (see below) |

Headless: `opencode run --command forge-review 1234`, or `opencode run --agent forge "Add CSV export to the orders page"`.

Run `/forge-review` from a clone of the PR's repository. Forge fetches the PR branches into
`refs/forge-review/<id>/*` and reads files at the PR commit, so your checkout and branches are never touched.

## Syncing your feature branch with main/master

When your dev work is done, say "sync my branch with main" (the `forge-sync` **skill** triggers on requests like
this) or run `/forge-sync`. It replaces the manual routine with one safe command:

```
git stash -u → git checkout main → git pull → git checkout feature → git merge main → git stash pop
```

`node .opencode/forge/bin/forge.mjs sync` (which you can also run yourself):

* auto-detects the base branch: the remote's default branch, then `main`, then `master` (override with `--base develop`);
* stashes tracked **and untracked** changes under a named stash and pops exactly that stash, never someone else's;
* updates local main/master **fast-forward only**, so local commits on main are never rewritten. If main has unpushed
  commits, it stops and restores everything;
* stops on a **merge conflict** with the merge in progress and your work still stashed. Resolve the files, `git add`
  them, then run `forge sync --continue`, which commits the merge and restores your work. Or run `forge sync --abort`
  to put everything back;
* if your uncommitted work itself conflicts with main's changes, keeps the stash and tells you which files to resolve.
  Nothing is ever lost.

It never resets, cleans, force-pushes or pushes. After a successful sync, the agent carries on with the commit, push or
PR you asked for.

## The review

| Lens (subagent) | Looks for |
|---|---|
| `forge-review-standards` | Code quality and design against your **coding standards**: CODING_STANDARDS, CONTRIBUTING, AGENTS.md, .editorconfig, linter/analyzer configs, or the language's accepted conventions when none exist |
| `forge-review-consistency` | Code quality and design **in line with the app**: layering, reuse of existing helpers, DI/logging/error/API/data/test patterns. Each finding cites an existing example |
| `forge-review-risk` | **Errors, endpoint failures, vulnerabilities, regressions**: unhandled exceptions, missing awaits, broken contracts and status codes, missing validation/authz, injection, XSS, SSRF, path traversal, secrets, unsafe deserialisation, breaking migrations |

The CLI merges duplicates across lenses: same lines and category, or nearby lines with similar titles. It then assigns
priorities and a global rank:

| Priority | From | Meaning |
|---|---|---|
| 🔴 **P1** | critical | Must fix before merge — security hole, data loss, crash, broken endpoint/contract/build |
| 🟠 **P2** | high | Should fix before merge — likely bug, missing error handling, serious standards breach |
| 🟡 **P3** | medium | Fix soon — design, maintainability, consistency |
| ⚪ **P4** | low | Nit |

Low confidence lowers a finding one level. Each finding becomes an inline comment anchored to the exact right-side lines,
with offsets computed from the PR's source commit. A PR-level summary thread carries the verdict, a table and the ranked
list. Findings outside the diff appear only in the summary. Every comment has a hidden fingerprint, so re-running a review
posts only new findings. Forge never votes on, approves or rejects a PR.

After a `/forge` build, the same review runs on the run's diff. Findings are posted if a PR exists for the run branch (or
if `delivery.createPullRequest` is on). Findings at or above `review.autoFixUpTo` (default **P1**) become fix tasks,
which are built, verified and re-reviewed once (`review.maxFixRounds`).

## Configuration

The install-level config is `.opencode/forge/forge.json`; a project override is `forge.json` at the repository root.
See [docs/CONFIG.md](docs/CONFIG.md) for every key, or run `node .opencode/forge/bin/forge.mjs config show`.

## State

Everything lives in `.forge/`, which is automatically git-excluded:
`runs/<runId>/{plan.json,state.json,events.jsonl,report.md,tasks/<id>/brief-N.md,verify-N.json}` and
`reviews/<reviewId>/{pr.json,diff.patch,changed.json,context.md,findings-*.json,ranked.json,comments.json,summary.md,posted.json}`.
State is written atomically after each transition, so `/forge-resume` picks up exactly where a session stopped.

## Development

```bash
npm test                                   # 55 unit/integration tests (real git repos, real processes)
OPENCODE_BIN=$(which opencode) npm run test:e2e
```
The e2e suite runs the **real OpenCode binary** against a mock OpenAI-compatible API gateway and a mock Azure DevOps MCP server. It proves that:

* the orchestrator spawns Forge subagents through OpenCode's own `task` tool;
* every non-planner agent's requests go to the Luna model, while the planner uses its own;
* the whole pipeline (plan → build → verify → commit → integrate → three parallel reviewers → rank → finish) runs with no permission refusals;
* `/forge-review 42` posts correctly anchored comments and a summary through the MCP tools;
* builders' `git commit` is denied;
* `/forge-sync` makes OpenCode's default agent load the `forge-sync` skill and sync a dirty feature branch with an updated main.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design.
