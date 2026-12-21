# Lean plans: cut planner tokens, record cost per agent — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The planner writes a short, contract-level plan instead of pre-writing the code. Fixes are targeted patches instead of file rewrites. Every run records tokens and cost per agent. Every agent's model can be chosen.

**Why (evidence, Pocket Peaks runs in ~/Repos/platform-game/.forge/runs):**
- Plans were 94–188 KB per phase. `instructions` was ~70% of each task (2,300–3,500 chars per task).
- The planner (the only paid model there: Sonnet; every other agent is Haiku) spelled out signatures, constants, file contents and test values. It repeated contracts in every task that used them (forge-planner.md "Put contracts in both places").
- The critic then found errors in values the planner made up, which caused revision rounds.
- Raising the file limit from 3 to 6 cut tasks (40 → 18) but grew each task (3.0k → 4.7k chars), so plan size stayed about the same.

**Architecture:**
- A plan gains a `contracts` list: names, signatures and constants that tasks share. Each is defined once, by the task that owns it. Tasks list the contracts they `use`, and `forge task start` puts the owned and used contracts into the brief.
- The validator caps instruction text per task, so detail moves to contracts or is left to the builder, who already reads the code.
- `forge plan patch` edits single tasks and contracts; `plan show --task` reads one.
- `forge run usage` reads OpenCode's own session exports (provider-neutral tokens and cost), groups them by agent, and the report shows them.
- `models.agents` overrides the model of any single agent.

**Tech Stack:** Node ESM, `node:test`, OpenCode CLI (`opencode session list`, `opencode export`).

**Product constraint (user, 2026-12-21):** Forge must be pluggable and model-agnostic: any provider, any model per agent, customer-specific additions through config. Nothing here may assume a provider.

## Global Constraints
- Tests: `npm test` (node --test test/*.test.mjs); also `npm run check` before each commit. Baseline: 106 passing.
- Existing plans (no `contracts`, no `uses`) stay valid. New limits apply only through config defaults that can be raised.
- New config defaults (docs/CONFIG.md):
  - `plan.maxInstructionChars` 1200 (total characters of a task's instructions)
  - `plan.maxContractChars` 600 (per contract definition)
  - `plan.maxContracts` 60
- No provider names in code paths. Usage comes from OpenCode's per-message `tokens` and `cost`, whatever the provider.
- The usage collection is best-effort: it never fails or blocks a run.
- Commit after each task. Branch `feat/lean-plans`.

## Review Focus
1. **A plan with no contracts** (every existing run): validates and briefs exactly as before, apart from the new goal/stack lines. Test in Task 1 and Task 2.
2. **A task uses a contract owned by a task it doesn't depend on (directly or through others):** validation error naming both tasks. Test in Task 1.
3. **`plan patch` after the plan is accepted:** refused (accepted plans change only through `amend`/`revise`). Test in Task 3.
4. **`opencode` missing or failing while collecting usage:** the run still finishes, the report says usage is unavailable, and there is no crash. Test in Task 5.
5. **A session export over 1 MB** (OpenCode truncates pipes): read from a file, not a pipe. Test in Task 5.

---

### Task 1: Contracts and an instruction budget in the plan schema

**Files:** Modify `forge/lib/plan.mjs`, `forge/lib/config.mjs`. Test `test/plan.test.mjs`.

**Interfaces:**
- Plan gains `contracts: [{ id, name, owner, definition }]`, normalized to `[]`.
  - `id` uses `ID_RE` and is unique among contracts and task ids.
  - `name` is a non-empty string of at most 120 chars.
  - `owner` is a task id.
  - `definition` is a non-empty string of at most `plan.maxContractChars`.
- Task gains `uses: string[]` (contract ids), normalized to `[]`.
- Errors (exact message fragments, used by the tests):
  - `contracts[i] (C1).owner: no task T9`
  - `contracts[i] (C1).definition: 812 chars; the limit is 600`
  - `contracts: 61 contracts; the limit is 60`
  - `tasks[i] (T3).uses[0]: no contract C9`
  - `tasks[i] (T3).uses[0]: T3 uses C1 from T1 but does not depend on T1` (dependency through other tasks counts)
  - `tasks[i] (T3).instructions: 1450 chars; the limit is 1200 — put shared names and signatures in contracts and leave the details to the builder`
- A contract owned by the task itself needs no dependency.

- [ ] Step 1: failing tests in test/plan.test.mjs, one per error above. Also: `samplePlan()` with no contracts is still valid; a valid plan with C1 owned by T1 and used by T2 (T2 dependsOn T1) passes; a dependency through T2 → T1 counts for T3.
- [ ] Step 2: `npm test` — new tests FAIL.
- [ ] Step 3: implement in `normalizePlan`, `validatePlan` (a `transitiveDeps(tasks)` helper) and config defaults.
- [ ] Step 4: `npm test` + `npm run check` — PASS.
- [ ] Step 5: commit `Plans can define contracts once; instructions have a size budget`.

### Task 2: Briefs carry the goal, stack and contracts; the builder works out the details

**Files:** Modify `forge/lib/run.mjs` (`renderBrief`), `forge/templates/agents/forge-builder.md`. Test `test/run.test.mjs`.

**Interfaces:**
- `renderBrief` adds, after "Your one job":
  - `## Why` (the run goal);
  - `## Contracts you must provide` (contracts this task owns: `- **C1 name**: definition`);
  - `## Contracts you can rely on` (contracts it uses).

  `## Project conventions` gains the stack line when `context.stack` is set. Sections with nothing to show are left out.
- forge-builder.md: the steps say what to achieve, not every line. Read the listed files, decide the details in the style of the code, match each contract exactly, and never change another task's contract.

- [ ] Step 1: failing tests: the brief contains the goal, an owned contract under "must provide", a used one under "can rely on", and an unrelated contract nowhere. A plan without contracts has no contract headings.
- [ ] Step 2: FAIL. Step 3: implement. Step 4: `npm test` + `npm run check` PASS. Step 5: commit `Briefs carry the goal and the task's contracts`.

### Task 3: `forge plan patch` and `plan show --task`

**Files:** Modify `forge/lib/run.mjs`, `forge/bin/forge.mjs`. Test `test/run.test.mjs`.

**Interfaces:**
- `forge plan patch <runId>` reads JSON (stdin or `--file`):
  `{ "tasks": { "T3": { ...fields to replace } | null }, "contracts": { "C2": { ...fields } | null } }`.
  - A field object shallow-merges into the existing task or contract, or creates it when the id is new (tasks are appended in order). `null` removes the item.
  - Only while the run is `planning` (not yet accepted); otherwise exit 1 with `plan patch works while planning; use plan amend or plan revise after the plan is accepted`.
  - After patching, it validates and prints `formatValidation`. Exit 1 when invalid; the patch stays applied, so the planner can keep fixing.
  - `--dry-run` validates without saving.
  - It emits a `plan.patched` event `{ tasks: [...ids], contracts: [...ids] }`.
- `forge plan show <runId> --task T3` prints that task plus the contracts it owns or uses, as JSON. `--contracts` prints the contracts list.

- [ ] Step 1: failing CLI tests:
  - a patch replaces T2's instructions only (the other fields are unchanged);
  - `null` removes a task;
  - a new contract is added;
  - an invalid patch is reported and stays applied;
  - `--dry-run` doesn't save;
  - the patch is refused after `plan accept`;
  - `show --task` returns one task with its contracts.
- [ ] Step 2: FAIL. Step 3: implement. Step 4: PASS. Step 5: commit `plan patch and plan show --task: fix one task without rewriting the plan`.

### Task 4: Planner, critic and pilot prompts for lean plans

**Files:** Modify `forge/templates/agents/forge-planner.md`, `forge/templates/agents/forge-plan-critic.md`, `forge/lib/pilot.mjs`. Test `test/pilot.test.mjs`, `test/install.test.mjs` (render).

**Changes:**
- **Planner**
  - Replace "Write instructions a junior could follow…" and "Put contracts in both places" with the contract-level approach. The planner defines shared names, signatures, constants, file formats and endpoints once in `contracts`, owned by the task that creates them; using tasks list them in `uses`.
  - Instructions say *what* and *where*, not every line. Exact values come only from the user's spec; the planner never invents tuning values, test data or file contents. Builders read the code and decide the rest.
  - Budget: about 1,200 characters of instructions per task.
  - Fix problems with `plan patch` (one task at a time) and read single tasks with `plan show --task`; never re-read or rewrite the whole plan file.
  - Remove the stray duplicate line (l.77). Add `contracts` and `uses` to the schema example.
- **Critic** (l.125-126): a task relying on a name that is neither in its instructions nor in a contract it uses is blocking. Missing implementation detail is NOT an issue: the builder reads the code. A planner-invented number or file content that no requirement asks for is an issue (it should be left to the builder).
- **Pilot**
  - The validation-fix prompt (pilot.mjs l.274) and the critique-revise prompt (l.300) say: "fix with `forge plan patch <runId>` (only the tasks named); do not rewrite the plan file".
  - The first-plan prompt keeps batching through `plan append`.

- [ ] Step 1: failing tests:
  - the pilot's fix and revise prompts contain `plan patch`;
  - the rendered planner agent contains `contracts` and `plan patch` and not "Put contracts in both places";
  - the rendered critic contains "a contract it uses".
- [ ] Step 2: FAIL. Step 3: edit. Step 4: PASS (`npm run check` includes render-check). Step 5: commit `Planner writes contract-level plans; fixes are patches`.

### Task 5: Tokens and cost per agent

**Files:** Create `forge/lib/usage.mjs`. Modify `forge/bin/forge.mjs` (`forge run usage`), `forge/lib/report.mjs`, `forge/lib/pilot.mjs` (collect at run end). Test `test/usage.test.mjs`.

**Interfaces:**
- `aggregateUsage(exports: object[]): { byAgent: Record<string, { messages, input, output, cacheRead, cacheWrite, cost }>, total: {...} }` sums assistant messages' `info.tokens` and `info.cost`, grouped by `info.agent ?? info.mode ?? "unknown"`.
- `collectRunUsage({ root, runId, opencode = process.env.FORGE_OPENCODE_BIN || "opencode", since, until }): Promise<{ ok: true, usage } | { ok: false, reason }>`:
  1. Run `opencode session list --format json`.
  2. Keep sessions whose directory is `root` and whose time falls within [since, until].
  3. Export each with `opencode export <id>` to a temp file (never a pipe: OpenCode truncates them).
  4. Recurse into child sessions through the tool parts' `state.metadata.sessionId`, as test/bench/real-run.mjs does.
- `forge run usage <runId>` writes `.forge/runs/<id>/usage.json` and prints a table: agent · messages · input · output · cache read · cost, plus a total.
- Pilot: when a run reaches `run.finished`, collect usage (best-effort, at most 60 s), then write the report.
- Report: a `## Cost by agent` section from usage.json when present, else `Usage: not collected (<reason>)`.

- [ ] Step 1: failing tests:
  - `aggregateUsage` over two fixture exports (planner + 2 builders) gives the expected sums;
  - with a fake `opencode` script (`FORGE_OPENCODE_BIN`) that lists 2 sessions, one with a child, all three are counted and sessions from another directory or time are left out;
  - an export over 1 MB is read in full;
  - a fake `opencode` that exits 1 gives `{ ok: false }` and the report says usage is unavailable;
  - the report shows the cost table.
- [ ] Step 2: FAIL. Step 3: implement. Step 4: PASS. Step 5: commit `Record tokens and cost per agent for every run`.

### Task 6: Any model for any agent

**Files:** Modify `forge/lib/install.mjs` (`renderAgent`, `reconfigureModels`), `forge/lib/config.mjs`, `forge/bin/forge.mjs` (`forge models --agent name=model`). Test `test/install.test.mjs`.

**Interfaces:**
- `models.agents: { "<agent name>": "provider/model" | "auto:<text>" | "inherit" }`, default `{}`. It overrides the role mapping in `renderAgent` for that agent only, and `auto:` resolves as it does today.
- `forge models --agent forge-builder=ollama/qwen3-coder:30b` (repeatable) saves into forge.json and re-renders.
- An unknown agent name → error listing the agent names.

- [ ] Step 1: failing tests:
  - an override renders `model:` for that agent only;
  - `inherit` emits no model line;
  - an unknown name errors;
  - `forge models --agent` persists to forge.json.
- [ ] Step 2: FAIL. Step 3: implement. Step 4: PASS. Step 5: commit `Choose the model of any single agent`.

### Task 7: Docs and a measured before/after

**Files:** Modify `README.md`, `docs/CONFIG.md`, `docs/ARCHITECTURE.md`. Create `docs/plans/2026-12-21-lean-plans-results.md`.

- [ ] Step 1: Docs: contracts and `uses`, the instruction budget, `plan patch`/`show --task`, `forge run usage` and the cost table, `models.agents`, and the new config keys.
- [ ] Step 2: Offline before/after. Re-validate the four Pocket Peaks plans under the new rules (count the tasks over the instruction budget and the instruction chars that would move), and record those numbers. A live before/after planner run needs the user's OpenCode setup and paid model; it is listed as a follow-up in the results doc, not run here.
- [ ] Step 3: `npm test`, `npm run check`. Step 4: commit `Docs for lean plans, usage and per-agent models`.
