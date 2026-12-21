# Forge for OpenCode

Forge turns an idea into **verified, committed, reviewed code** inside [OpenCode](https://opencode.ai), and reviews
**Azure DevOps pull requests** with independent parallel reviewers (standards, app consistency, errors/vulnerabilities, test coverage, migrations) whose findings are ranked **P1…P4** and posted as PR comments.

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

* **Small tasks.** Each task has one objective in one sentence, at most 8 steps and 6 criteria, and at least one
  machine-checkable acceptance criterion; vague wording ("properly", "correctly", "robust", …) is rejected. A task
  names every file it writes. Over 6 files gets a warning (the critic checks it is really one job), over 12 is rejected.
  Files a task's commands generate, such as rendered images, are declared as folder globs (`files.generated`). They
  don't count toward the limit and are committed with the task. Each builder sees only its own brief.
* **Short plans, shared names defined once.** Anything two tasks must agree on (a signature, a data shape, a file
  format, a constant) is a **contract** in the plan, owned by the task that creates it and shown in the brief of every
  task that `uses` it. Instructions say what and where in about 1,200 characters; the builder reads the code and
  decides the details, so the planner (usually your most expensive model) writes far less, and invents no values
  nobody asked for. The planner and critic fix problems with `forge plan patch` (one task at a time), never by
  rewriting the plan.
* **No stalls on someone else's file.** When a task's checks fail in a file an earlier, finished task wrote (a type
  error a later build check finds, say), the retry is allowed to fix that file. Its brief lists it under "Files from
  earlier tasks you may fix". Before this, the retry could not touch it and the run stalled.
* **It asks you instead of guessing.** The plan is what everything else runs off, so decisions only you can make are
  put to you: questions the planner raises before designing tasks, plan problems the critic says need you or that
  the planner could not fix in its revision rounds, and tasks that failed every attempt. The run pauses with numbered
  questions and suggested defaults; answer in the chat (or "use the defaults") and it carries on with your answers
  baked into the plan. Set `plan.askUser: false` for unattended runs.
* **The CLI decides, not the agents.** `forge task verify` runs the acceptance checks (commands, file checks, HTTP
  endpoint checks that start and stop the server) and a **scope check**: changing a file outside the task's list fails
  the task. Only `review`-type criteria are judged by the verifier agent, and each judgement must cite evidence.
* **Bounded retries with memory.** A failed attempt goes back to the queue. The next brief contains the exact failure
  output. After `maxAttempts` the task is blocked, along with everything that depends on it, until you say how to
  proceed; the planner then rewrites it (`forge plan revise`).
* **Least privilege.** Builders cannot commit, push, switch branches, touch `.env`, `.git`, `.opencode` or `.forge`, or
  launch subagents. Reviewers and the verifier cannot edit code. Only `forge-*` subagents can be launched.

## Install

Installing takes about five minutes. Forge installs into **one repository at a time**: it only adds files under that
repository's `.opencode/`, keeps them out of git, and uninstalls without a trace. Your other repositories and your
OpenCode setup are not touched (see [It won't break your existing OpenCode setup](#it-wont-break-your-existing-opencode-setup)).

### 1. Dependencies

Forge itself has **no npm dependencies**: it is plain Node.js and runs from its own folder. What it needs on the machine:

| Needed | Version | Why | Check |
|---|---|---|---|
| **Node.js** | 20 or newer | Runs the installer and Forge's CLI | `node --version` |
| **git** | 2.26 or newer | Forge creates a local branch per run and commits each verified task (nothing is pushed unless you ask) | `git --version` |
| **OpenCode** | 1.x or 2.x (tested on 1.19.6, the npm dev build and 2.5.1; the installer picks the matching agent format) | Forge is a set of OpenCode agents | `opencode --version` |
| **A model provider in OpenCode** | — | The agents need a model. By default Forge looks for a model with `luna` in its id (GPT-6 Luna on the company gateway) | `opencode models` lists it |

Optional, only for the features that use them:

| Optional | Used by | Without it |
|---|---|---|
| **Azure DevOps access** in OpenCode: an MCP server (Microsoft's `@azure-devops/mcp`) **or** your own CLI skills (e.g. wrapping `az`) | PR comments (`/forge-review`), finding/creating PRs, `/forge-ticket`, `/forge-ci`, `/forge-wiki`, `/forge-address-review` | Everything else works; reviews are written to `.forge/reviews/` for you to post |
| **Obsidian vault** (company Confluence notes, past OpenCode sessions) | Team memory: planner briefings, reviewer context, `/forge-memory` | Forge plans from the repository alone |

Don't have them yet?
- **Node.js:** install the LTS from [nodejs.org](https://nodejs.org) (or `nvm install --lts`).
- **OpenCode:** 2.x from [opencode.ai](https://opencode.ai) (its installer, or the binaries on OpenCode's GitHub releases),
  or 1.x with `npm install -g opencode-ai`. Start it
  once and connect your model provider: `opencode auth` (2.x) or `opencode providers login` (1.x), or the provider block your team uses in
  `opencode.json`. `opencode models` should then list the model you want Forge to use.

Tested on Linux. The code handles macOS and Windows paths (the Obsidian registry, shells for checks, npm's `.cmd`
launchers on Windows). CI runs the full suite on Linux against OpenCode 1.x and 2.x, and installs Forge on Windows with
both; treat the rest of Windows and macOS as lightly tested.

### 2. Install Forge into a repository

Pick **one** way. Both install the same thing; the clone is easier to update and works behind proxies that block `npx`.

**A. Straight from GitHub with `npx`** (nothing to keep around afterwards):

```bash
cd <your repo>
npx --yes github:TeresDev/oc-forge install --dry-run   # shows every file it would add and any name clashes; writes nothing
npx --yes github:TeresDev/oc-forge install
```

**B. From a clone** (recommended for regular use):

```bash
git clone https://github.com/TeresDev/oc-forge.git ~/tools/oc-forge     # once
cd <your repo>
node ~/tools/oc-forge/bin/oc-forge.mjs install --dry-run
node ~/tools/oc-forge/bin/oc-forge.mjs install
```
Run it **from your repository**, not from Forge's folder: Forge installs into the current directory
(`--dir <your repo>` instead of `cd` works too).

On Windows (Command Prompt or PowerShell), with Forge unzipped or cloned to `C:\Repos\oc-forge-main`:

```bat
cd C:\Repos\<your repo>
node C:\Repos\oc-forge-main\bin\oc-forge.mjs install --dry-run
node C:\Repos\oc-forge-main\bin\oc-forge.mjs install
```

The installer asks OpenCode which models you have and pins the Luna model for Forge's agents. If that isn't the
model you want, or you have none with `luna` in its id, name it yourself:

```bash
… install --model <provider>/<model> --planner <provider>/<stronger-model>
```
`--planner` is optional: without it the planner uses whatever model you select in OpenCode (see [Models](#models)).

When it finishes, the installer has already re-checked everything with OpenCode (and rolled back if anything was off).

### 3. Check it and start

```bash
npx --yes github:TeresDev/oc-forge doctor        # or: node ~/tools/oc-forge/bin/oc-forge.mjs doctor
```
Every line should be ✓. Two `!` lines are normal if you don't use Azure DevOps: "origin is not an Azure DevOps
remote" and "could not confirm an Azure DevOps MCP server".

Then **restart OpenCode** in that repository and either press **Tab** until the agent is `forge`, or type:

```
/forge Add a /health endpoint that returns {"status":"ok"} with a test
```

You'll see it launch its agents (planner, critic, builders, reviewers) as it goes. It finishes with a summary: the branch it built on
(`forge/<run id>`), one commit per task, the run checks, the review and a report under `.forge/runs/<run id>/`. If the
request leaves a decision open, it stops first with numbered questions; answer in the chat (or say "use the defaults").
Forge leaves you checked out on its branch and never changes the branch you started from; review the commits and merge
the Forge branch when you're happy with it.

### Updating

- **Clone (B):** `git -C ~/tools/oc-forge pull`, then run `install` again in each repository. Reinstalling updates
  Forge's files in place and keeps your Forge settings (`.opencode/forge/forge.json`).
- **npx (A):** run the same `npx --yes github:TeresDev/oc-forge install` again.

### Uninstall

```bash
npx --yes github:TeresDev/oc-forge uninstall     # or: node ~/tools/oc-forge/bin/oc-forge.mjs uninstall
```
This removes every file Forge added and its `.git/info/exclude` entries, restores anything `--force` replaced, and
leaves the repository as it was. Forge's own work stays: the `forge/<run id>` branches and their commits are ordinary
git branches, and `.forge/` (run records, git-excluded) can be deleted by hand.

### Install for every repository (`--global`)

`install --global` puts Forge in `~/.config/opencode/` for every repository you open. Try a project install first;
`uninstall --global` reverses it.

### Optional: Azure DevOps

Forge reaches Azure DevOps one of two ways. It never edits your `opencode.json` for you.

**A. Your own CLI skills** (no MCP server). If your team already has OpenCode skills for Azure DevOps — for example
ones that run the `az` CLI — install with:

```bash
node <oc-forge>/bin/oc-forge.mjs install --ado skills                     # uses any skill that mentions Azure DevOps
node <oc-forge>/bin/oc-forge.mjs install --ado skills --ado-skill ado-prs  # or name yours (comma-separated)
```
Already installed? Switch without reinstalling, from the repository:
`node .opencode/forge/bin/forge.mjs ado --via skills` (`forge ado` alone shows the setting and the skills it found;
`--via mcp` switches back). Forge's agents are then told to load your skill for every Azure DevOps step (get a PR,
list/post/reply to threads, create a PR, work items, builds, wiki) and save the raw JSON it prints. The Azure
DevOps-facing agents (orchestrator, reviewer, integrator, address, CI triage, docs, shipper) may run what your skills
use, which Forge reads from each skill's `SKILL.md`:

| Your skill uses | Allowed |
|---|---|
| `az …` | `az *` (always allowed in skills mode) |
| its own scripts (`pwsh`/`powershell`/`node`/`python`/`bash`/`sh` `<skill folder>/scripts/…`, or run directly) | only scripts inside that skill's folder |
| REST calls (`Invoke-RestMethod`, `curl`, …) to `dev.azure.com` | those, to `dev.azure.com` |
| JSON helpers in pipes (`jq`, `ConvertFrom-Json`, `Select-Object`, `Out-File`) | those |

Deletions are always refused (`az … delete`, `az devops invoke … DELETE`, `-Method Delete`, `curl -X DELETE`), and
the builders may not run `az` at all. Anything else your skills need can be added to `azureDevOps.commands` in
`forge.json` (see [docs/CONFIG.md](docs/CONFIG.md)); run `forge ado --via skills` again after changing skills or
settings. `install`, `doctor` and `forge ado` show exactly what is allowed; `doctor` also checks the skill is found and
`az` is on PATH.

**B. An MCP server.** With Microsoft's server, add this to `opencode.json` (in the repository or `~/.config/opencode/`):

```json
{
  "mcp": {
    "azure-devops": {
      "type": "local",
      "command": ["npx", "-y", "@azure-devops/mcp", "<your-organisation>"],
      "enabled": true
    }
  }
}
```
Sign-in follows that server's documentation. `opencode mcp list` should then show it, and `doctor` turns both
Azure DevOps lines into ✓ in a repository whose `origin` is on Azure DevOps.

### Optional: Obsidian vault (team memory)

Nothing to configure if Obsidian is installed and the vault is open or was the last one used: Forge finds it through
Obsidian's own registry. Otherwise set `FORGE_VAULT=/path/to/vault` or `memory.vault` in `forge.json`. Check with
`node .opencode/forge/bin/forge.mjs memory status`. See [Team memory](#team-memory-your-obsidian-vault).

### Troubleshooting

| Message | Fix |
|---|---|
| `No model matching "luna" in opencode models` | Configure your provider in OpenCode first, or pass `--model <provider>/<model>`. |
| `Could not list models with opencode models` / `opencode: not found` / `spawnSync opencode ENOENT` | OpenCode isn't on your PATH: `opencode --version` must work in the same terminal (on Windows, `where opencode`). Install it, or point Forge at it: `FORGE_OPENCODE_BIN=/path/to/opencode` (Windows: `set FORGE_OPENCODE_BIN=C:\path\to\opencode.cmd`). On Windows, also update Forge: versions before December 2026 could not start npm's `opencode.cmd`. |
| `Nothing was installed: these Forge names are already used…` | Something of yours already uses a `forge…` name; the installer lists it and writes nothing. Rename yours, or use `--force` for files at Forge's exact paths (backed up; uninstall restores them). |
| `OpenCode already fails to load its configuration here` | Your existing OpenCode config is broken before Forge is added. Fix it first; Forge won't add to a setup it can't check. |
| `The working tree has uncommitted changes` when a run starts | Commit or stash first, so every change Forge makes can be attributed to a task. |
| The `forge` agent or `/forge` commands don't appear | Restart OpenCode in the repository you installed into. |
| A headless run (`opencode run`) ends with questions | It needs a decision. Answer in an interactive session, or set `"plan": {"askUser": false}` in `forge.json`. |

### What changes in OpenCode

* **Tab cycle:** one new agent, `forge`, the orchestrator. Your default agent stays the default.
* **`@` menu:** `forge-planner`, `forge-reviewer`, `forge-address`, `forge-shipper` and `forge-docs`. Forge's internal
  workers (builder, verifier, integrator, critic, review lenses, …) are hidden; Forge launches them by name.
* **Slash commands:** 15 `/forge*` commands. Each runs its agent in your current session.
* **Skills your own agents can use:** `forge-sync` and `forge-memory`. Forge's working guides (debugging, TDD,
  verification) are not skills, so they don't change how your other agents work.
* **Nothing runs in the background:** no plugins or hooks. Forge only acts when you run a `/forge*` command, use the
  `forge` agent, or ask to sync your branch.

### It won't break your existing OpenCode setup

* **It only adds files.** Forge's agents, commands and skills (all named `forge*`) plus its runtime folder
  (`.opencode/forge/`). It never edits `opencode.json`, providers, MCP servers, plugins, `AGENTS.md`, or anyone
  else's agents, commands or skills.
* **It never shadows yours.** Before writing, it asks OpenCode what it already loads (`opencode debug config`,
  `opencode debug skill`) and scans the config folders, `opencode.json(c)`, `.claude/skills` and `.agents/skills`. If
  any Forge name is already taken by something that isn't Forge's, it stops and lists the clashes, and nothing is
  written. Settings-only entries such as `{"agent": {"forge-planner": {"model": "…"}}}` are fine.
* **It checks the result with OpenCode and rolls back.** The install is one transaction. Afterwards it asks OpenCode
  again. It puts every file back exactly as it was if any of these are true:
  * the configuration no longer loads;
  * a Forge definition isn't the one in effect;
  * any of your own agents, commands, skills or settings changed.

  Model changes (`forge models`) go through the same check. If OpenCode's config already fails to load before
  installing, Forge refuses rather than adding to a setup it can't check.
* **It stays out of git.** A project install lists its files in `.git/info/exclude`, never `.gitignore`. They don't
  appear in `git status` and can't be committed to the team repo by accident. Pass `--share` if the team should commit
  them.
* **It uninstalls cleanly.** `uninstall` removes exactly the files it created, its exclude entries, and any folders it
  created. It restores anything `--force` replaced. It keeps your Forge settings outside the project, in
  `~/.local/state/oc-forge/`, and the next install picks them up.
* **It writes to your Obsidian vault only under `Forge/`.** Set `memory.write: false` in `forge.json` for read-only
  use.

### Models

Forge has three model settings:

| Setting | Agents | Default |
|---|---|---|
| **main** | the agents you talk to: `forge` (Tab / `/forge`), and the session agents of `/forge-review`, `/forge-address-review`, `/forge-pr`, `/forge-wiki`, `/forge-release-notes` | `inherit` — **whatever you pick with `/models`** |
| **worker** | every subagent Forge launches: builder, verifier, plan critic, integrator, the `forge-review-*` lenses, CI triage, conflict resolver | `auto:luna` |
| **planner** | `forge-planner` | `inherit` |

* `inherit` means no pinned model. In the TUI the agent uses the model you select with `/models` (`--model` with
  `opencode run`); as a subagent it uses its caller's model. So the planner inside `/forge` runs on the main model.
* `auto:luna` runs `opencode models` at install time and pins the first model whose id contains `luna`. If you have
  several (for example the same model through two providers), pick the right one with `/forge-models`.
* Change them without reinstalling: **`/forge-models`** in OpenCode (shows your models by provider and asks), or
  ```bash
  node .opencode/forge/bin/forge.mjs models --model <provider/model>      # worker (subagents)
  node .opencode/forge/bin/forge.mjs models --planner <provider/model>    # planner (or: inherit)
  node .opencode/forge/bin/forge.mjs models --main <provider/model>       # pin the main agents (default: inherit)
  ```
  Restart OpenCode afterwards (on 2.x also `opencode service restart` if the old model is still used).
* **Any agent on any model.** Give single agents their own model, from any provider OpenCode supports:
  ```bash
  node .opencode/forge/bin/forge.mjs models --agent forge-plan-critic=anthropic/claude-sonnet-5-5,forge-builder=ollama/qwen3-coder:30b
  ```
  It is saved in `forge.json` (`models.agents`) and kept on reinstall. You can also override one agent in
  `opencode.json`: `{"agent": {"forge-planner": {"model": "provider/model"}}}` (allowed by the clash check, because
  it only changes settings).

## Commands and skills

Type these in OpenCode (in the repository Forge is installed in). Arguments go after the command, like
`/forge-review 1234`. Commands marked **ADO** need Azure DevOps access — an MCP server or your own CLI skills (see
[Optional: Azure DevOps](#optional-azure-devops)); without it they do the local part and leave the results in `.forge/`.

| Command | In one line |
|---|---|
| [`/forge <idea>`](#forge-idea) | Plan, build, verify, integrate and review an idea end to end |
| [`/forge-ticket <id>`](#forge-ticket-work-item-id) | The same, from an Azure Boards work item **(ADO)** |
| [`/forge-review <PR>`](#forge-review-pr-id-or-url) | Multi-lens review of a PR, posted as ranked comments **(ADO)** |
| [`/forge-address-review <PR>`](#forge-address-review-pr-id-or-url) | Fix the PR's open review comments, push, reply on every thread **(ADO)** |
| [`/forge-pr`](#forge-pr) | Sync, check, push, open the PR and review it **(ADO)** |
| [`/forge-ci [build]`](#forge-ci-build-id) | Triage a failed pipeline build and fix it if it's code **(ADO)** |
| [`/forge-deps`](#forge-deps) | Patch vulnerable NuGet/npm packages, one verified upgrade per task |
| [`/forge-sync`](#forge-sync) | Bring your feature branch up to date with main/master |
| [`/forge-plan <idea>`](#forge-plan-idea-and-forge-build-runid) | Plan only; build later with `/forge-build` |
| [`/forge-build [runId]`](#forge-plan-idea-and-forge-build-runid) | Build a run that was planned with `/forge-plan` |
| [`/forge-resume [runId]`](#forge-resume-runid-and-forge-status-runid) | Continue a run an interrupted session left behind |
| [`/forge-status [runId]`](#forge-resume-runid-and-forge-status-runid) | Show where a run is |
| [`/forge-release-notes [from] [to]`](#forge-release-notes-from-to) | Release notes between two refs **(ADO for PR/work-item titles)** |
| [`/forge-wiki <page> …`](#forge-wiki-page-runid-or-description) | Update an Azure DevOps wiki page **(ADO)** |
| [`/forge-memory <question>`](#forge-memory-question) | Answer from the team's Obsidian vault |
| [`/forge-models …`](#forge-models) | Choose the models Forge's subagents use |

### `/forge <idea>`
The full pipeline. You can also press **Tab** to the `forge` agent and just type the idea.
```
/forge Add CSV export to the orders page, with a test for the header row
```
The planner splits the idea into small tasks with checks; the critic challenges the plan; builders implement one task
each; the verifier re-runs the checks and the scope check; each task is committed on a new branch `forge/<runId>`;
the run-level checks run; the review lenses review the whole diff and P1 findings become fix tasks. If the idea leaves
a decision open, Forge stops first and asks you numbered questions — answer in the chat (or say "use the defaults").
You end up on the `forge/<runId>` branch with one commit per task and a report in `.forge/runs/<runId>/`. Nothing is
pushed unless `delivery.createPullRequest` is on.

### `/forge-ticket <work item id>`
```
/forge-ticket 48213
```
Like `/forge`, but the goal and acceptance criteria come from the Azure Boards work item. Every acceptance criterion
must be covered by a check in the plan, commits mention `#48213`, and if a PR is created it is linked to the work item.

### `/forge-review <PR id or URL>`
Point it at a pull request and it runs the full review and comments on the PR:
```
/forge-review 1234
/forge-review https://dev.azure.com/<org>/<project>/_git/<repo>/pullrequest/1234
```
* **Where to run it:** in a clone of the PR's repository (any branch — your checkout is never touched). A bare id
  works when `origin` is that Azure DevOps repository; otherwise paste the PR's URL.
* **What happens:** Forge reads the PR (source/target branches) through Azure DevOps, fetches both branches into
  `refs/forge-review/<id>/*`, and runs the review lenses in parallel — standards, consistency with the app,
  errors/vulnerabilities/regressions, test coverage, and migrations when SQL/migrations changed. The CLI merges
  duplicates and ranks everything **P1…P4** (see [The review](#the-review)). It checks the PR's existing comments, so
  a re-run only posts new findings.
* **What you get on the PR:** one inline comment per finding on the exact lines, plus a summary thread with the
  verdict and the ranked list. Forge never votes, approves or rejects. Locally: `.forge/reviews/<id>/summary.md`.
* **Review a Forge run instead:** `/forge-review <runId>` reviews that run's diff (and posts to its PR if it has one).
* Headless (CI or a script): `opencode run --command forge-review 1234`.

### `/forge-address-review <PR id or URL>`
```
/forge-address-review 1234
```
Works through the PR's open comment threads: checks out the PR branch, plans one fix task per actionable thread (and a
written answer for questions), builds and verifies them like `/forge`, pushes the PR branch (never force), then replies
on every thread — "Fixed" with the commit for fixes, "Closed" or left "Active" for answers. Replies are only posted
once the fixes are actually on the PR branch; if the push didn't happen, nothing is posted and Forge tells you.

### `/forge-pr`
```
/forge-pr
/forge-pr --base develop draft
```
For when your branch is ready: syncs with main/master, runs build/test/lint and a secret scan, pushes the branch,
creates the PR (description generated from the commits, work items linked, draft if you say so), then reviews it like
`/forge-review`. Never pushes to main/master.

### `/forge-ci [build id]`
```
/forge-ci 90211
/forge-ci
```
Reads the failed build and its logs (without an id: the latest failed build of the current branch). Build, test and
lint failures become a Forge fix run; infrastructure problems and flaky tests are reported, not "fixed".

### `/forge-deps`
```
/forge-deps
/forge-deps --min-severity high
```
Scans NuGet and npm for packages with known vulnerabilities and patches them, one upgrade per task. Each upgrade is
verified: the advisory is gone and the build/tests still pass.

### `/forge-sync`
```
/forge-sync
/forge-sync --base develop
```
Before you commit, push or open a PR: stashes your uncommitted work, fetches, merges the latest main/master into your
branch and restores your work. On conflicts, the `forge-conflict-resolver` proposes a merged file per conflict and you
approve each one. Details in [Syncing your feature branch](#syncing-your-feature-branch-with-mainmaster). Uses the
`forge-sync` skill, so you can also just ask any agent to "sync my branch with main".

### `/forge-plan <idea>` and `/forge-build [runId]`
```
/forge-plan Split the invoice service into read and write handlers
/forge-build
```
`/forge-plan` creates a run and writes a validated plan (with the planner's model) without building anything. Look at
`.forge/runs/<runId>/plan.json` (or ask the planner to change it), then `/forge-build` (default: the current run)
builds it.

### `/forge-resume [runId]` and `/forge-status [runId]`
`/forge-status` shows a run's tasks and where it is (default: the current run). `/forge-resume` continues a run after
OpenCode was closed or crashed mid-run: tasks that were in flight are requeued, then the pipeline carries on.

### `/forge-release-notes [from] [to]`
```
/forge-release-notes
/forge-release-notes v2.3.0 v2.4.0
```
Release notes from the merged PRs, conventional commits and work-item titles between two refs (default: the last tag
→ HEAD). A copy goes to the vault when one is configured.

### `/forge-wiki <page> [runId or description]`
```
/forge-wiki /Services/Orders 20261210-0930-csv-export
```
Updates an Azure DevOps wiki page from a Forge run (or a description of the changes): changes only the affected
sections, shows you a summary, then publishes. Creates a page only if you ask for a new one.

### `/forge-memory <question>`
```
/forge-memory how do we version public APIs?
```
Answers from the team's Obsidian vault — Confluence notes, past OpenCode sessions and Forge's lessons — and cites the
notes. Read-only. Needs a vault (see [Team memory](#team-memory-your-obsidian-vault)).

### `/forge-models`
```
/forge-models
/forge-models luna
/forge-models <provider/model>
/forge-models planner <provider/model | inherit>
```
Like `/models`, but for Forge's subagents (the **worker** model) and the planner. Without arguments it shows the
current settings and every model OpenCode offers, grouped by provider, and asks. A word filters the list; a model id
sets the worker model directly. It checks the change with OpenCode (rolled back on any problem); restart OpenCode
afterwards. The `forge` agent itself follows `/models` — see [Models](#models).

### Skills
OpenCode skills that any agent can use — including your own agents, not just Forge's:

| Skill | Use it by | What it does |
|---|---|---|
| `forge-sync` | `/forge-sync`, or asking any agent to sync your branch with main | Stash → fetch → merge main/master → unstash, with approved conflict proposals |
| `forge-memory` | `/forge-memory`, or asking any agent about team knowledge | Read-only search of the Obsidian vault, answers with citations |

Forge's agents also read three **guides** that are not OpenCode skills, so your own agents never see them:
`debugging`, `tdd` and `verification` (`forge guide <name>`).

### From the terminal and headless
Everything runs through Forge's CLI, which you can call yourself from the repository:
```bash
node .opencode/forge/bin/forge.mjs help                 # every command
node .opencode/forge/bin/forge.mjs run status           # the current run
node .opencode/forge/bin/forge.mjs models --list        # Forge's models and the ones OpenCode offers
node .opencode/forge/bin/forge.mjs ado                  # how Forge reaches Azure DevOps (mcp or skills)
```
Headless: `opencode run --agent forge "Add CSV export to the orders page"` (on OpenCode 1.x also
`opencode run --command forge-review 1234`). A headless `/forge` run that needs your decision ends with its questions;
set `plan.askUser: false` to have it decide on its own.

## Speed

Most of a run's time is model round trips, so Forge keeps them to a minimum:

* **The orchestrator only launches agents.** `forge advance` runs every mechanical step in one call, then returns
  the agents to launch and their prompts. Those steps are validation, critique rounds, accepting the plan,
  verify/commit, starting tasks, run checks, review set-up, ranking, fix tasks and the report. A 2-task run costs the
  orchestrator 12 model calls: one advance per batch of agents, plus the final reply.

* **One step per task after the builder.** `task finish` verifies, records the verdict and commits. The verifier
  agent is only launched for criteria that need judgement (`review` checks); machine checks never need it.
* **No double test runs.** The builder's self-check result is reused when the code hasn't changed since
  (`run.reuseSelfCheck`).
* **Start-and-brief in one call.** `task next --start` starts the next task(s) and returns the builder prompts.
* **No integrator unless there's something to deliver.** The orchestrator runs the run-level checks itself. The
  integrator is launched only to push a PR branch or find/create the Azure DevOps pull request.
* **The plan critic always runs** (`plan.critique: "always"`). It costs about 15–30 s per run and catches checks that
  would pass on wrong code; `auto` skips it for plans under 3 tasks.
* **Parallel reviewers.** The review lenses run at the same time. Builders can too (`run.maxParallelBuilders`);
  see the caveat in [CONFIG](docs/CONFIG.md).

**What a run cost.** When a run finishes, Forge reads OpenCode's own session records for it and adds a **Cost by
agent** table to `report.md` (messages, input/output/cache tokens and cost per agent, as your provider reports them;
also in `.forge/runs/<id>/usage.json`). `node .opencode/forge/bin/forge.mjs run usage <runId>` collects it on demand.
If OpenCode can't be read, the report says so and the run is unaffected.

To measure a real run on your own model, use `test/bench/real-run.mjs` (see the header of that file).

## Team memory: your Obsidian vault

Forge treats your local Obsidian vault as the team's memory. That vault holds the company's Confluence notes and your
OpenCode sessions.

* **Finding the vault:** `$FORGE_VAULT`, then `memory.vault` in `forge.json`, then Obsidian's own vault registry (the
  open vault, or the most recently used one; pick a specific one with `memory.vaultName`). Check it with
  `node .opencode/forge/bin/forge.mjs memory status`.
* **Reading** works across the whole vault: a cached BM25 search over titles, headings, tags, aliases, folder names
  and text. Folders whose names look like OpenCode session folders are auto-detected, or you can set them with
  `memory.sessionFolders`.
  * **The planner** reads a briefing before planning: relevant company notes, related past sessions, lessons from
    earlier Forge runs in the repo, and review findings that keep recurring. It applies them as conventions and
    instructions.
  * **Reviewers** get the same briefing in their context and can search and read notes. Findings based on a note cite it.
  * **Any agent** can use the `forge-memory` skill (or `/forge-memory`) to answer questions from the vault.
* **Writing** happens only inside `<vault>/Forge/<repo>/`. Nothing else in the vault is ever modified.
  * a note for every run, linked from a repo hub note;
  * `Lessons.md`, which records failures that builders later fixed;
  * `Review patterns.md`, which counts findings that recur across reviews;
  * agent notes (`Notes/`) and release notes.

  Set `memory.write: false` for read-only use, or `FORGE_MEMORY=off` to disable memory entirely.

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
| `forge-review-tests` | New or changed behaviour that no test would catch if it broke, and weak tests (no real assertion, skipped, timing-dependent) |
| `forge-review-migrations` *(only when migrations/SQL change)* | Data loss, table-locking operations, missing rollback, deploy-order (expand/contract) problems, EF Core snapshot drift |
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

## Other agents and skills

* **`forge-plan-critic`** checks every plan before it's accepted. It asks whether the checks would still pass if the
  implementation were wrong, and whether any part of the goal, ticket or PR thread is uncovered. A `revise` verdict
  blocks `plan accept` until the plan changes (at most 2 rounds).
* **`forge-conflict-resolver`** is used by `forge-sync` on merge conflicts. It proposes a merged file per conflict
  under `.forge/sync/proposals/`. You approve each one, then `forge sync --accept` applies it (it refuses proposals
  that still contain conflict markers) and `--continue` finishes.
* **Skills:** see [Skills](#skills).
* **Guides used only by Forge's agents:** `debugging` (systematic root-cause procedure, used by builders after
  repeated failures), `tdd` and `verification` (evidence before claiming done). They are not OpenCode skills, so your
  own agents never see them; Forge's agents read them with `forge guide <name>`. The text is original, written in the
  spirit of obra/superpowers' skills.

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
npm test                                   # 97 unit/integration tests (real git repos, real processes)
OPENCODE_BIN=$(which opencode) npm run test:e2e
```
The e2e suite runs the **real OpenCode binary** against a mock OpenAI-compatible API gateway and a mock Azure DevOps MCP server. It proves that:

* the orchestrator spawns Forge subagents through OpenCode's own `task` tool;
* every non-planner agent's requests go to the Luna model, while the planner uses its own;
* the whole pipeline (plan → build → verify → commit → integrate → parallel reviewers → rank → finish) runs with no permission refusals;
* `/forge-review 42` posts correctly anchored comments and a summary through the MCP tools;
* builders' `git commit` is denied;
* `/forge-sync` makes OpenCode's default agent load the `forge-sync` skill and sync a dirty feature branch with an updated main;
* `/forge-address-review` runs the same `advance` loop: it fetches the PR and threads through the MCP tools, plans a fix and a reply, passes the plan critic, builds and pushes on the PR branch, and replies Fixed/Closed on the threads.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design.
