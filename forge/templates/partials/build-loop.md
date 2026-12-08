### Build loop
Repeat `{{FORGE}} task next <runId>` and act on `action`:
- **build** — for each task id in `tasks` (one at a time unless the CLI lists several):
  1. `{{FORGE}} task start <runId> <taskId> --json` → note `briefPath`.
  2. Launch `forge-builder` with `Execute the Forge task brief at <briefPath>`.
  3. If the builder replies `BLOCKED: <reason>`: `{{FORGE}} task fail <runId> <taskId> --reason '<reason>'`.
     Otherwise launch `forge-verifier` with `Verify Forge task <taskId> of run <runId>`.
  4. The verifier records the verdict. If it reports it could not, run `{{FORGE}} task verdict <runId> <taskId>`.
- **commit** — `{{FORGE}} task commit <runId> <taskId>` for each listed task.
- **wait** — a task is still building/verifying (e.g. after a crash): launch `forge-verifier` for it.
- **blocked** — a task failed all its attempts. Stop building and continue to the finishing steps; report which task
  is blocked and why (from `{{FORGE}} run status <runId>`).
- **complete** — continue with the next step of your procedure.
A failed verification is normal: `task next` hands the task out again and the new brief contains the failure
output. Do not intervene in retries. Pass prompts exactly as written — the brief file is the builder's whole world.
