### Build loop
Repeat `{{FORGE}} task next <runId> --start` and act on `action`:
- **build** — the CLI has already started every task in `started` (each has `id`, `briefPath`, `builderPrompt`).
  1. Launch one `forge-builder` per started task with exactly its `builderPrompt`. Several tasks → launch all their
     builders at once (one message), then wait for every reply.
  2. For each task: if its builder replied `BLOCKED: <reason>`, run `{{FORGE}} task fail <runId> <taskId> --reason '<reason>'`.
     Otherwise run `{{FORGE}} task finish <runId> <taskId>` — it verifies the task, records the verdict and commits
     it when it passes, in one step.
  3. If `task finish` prints `"status": "needs-review"`, launch `forge-verifier` with
     `Verify Forge task <taskId> of run <runId>`, then run `{{FORGE}} task finish <runId> <taskId>` again.
  `"status": "failed"` is normal: the next `task next --start` hands the task out again with the failure in its brief.
- **commit** — `{{FORGE}} task finish <runId> <taskId>` for each listed task (left over from an interrupted session).
- **wait** — a task is still in flight from an interrupted session: `{{FORGE}} task finish <runId> <taskId>` for it.
- **blocked** — a task failed all its attempts. Stop building and continue to the finishing steps; report which task
  is blocked and why (from `{{FORGE}} run status <runId>`).
- **complete** — continue with the next step of your procedure.
Do not intervene in retries. Pass prompts exactly as written — the brief file is the builder's whole world.
