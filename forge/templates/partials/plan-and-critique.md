### Plan, critique, accept
1. **Plan.** Launch `forge-planner` with:
   > Plan Forge run `<runId>`. <the goal or idea, verbatim, plus any constraints and the extra context for this mode>.
   > Write the plan JSON to `<planPath>` and make `{{FORGE}} plan validate <runId>` pass.

   Then run `{{FORGE}} plan validate <runId>` yourself. If it reports errors, relaunch `forge-planner` with the full
   error list and "Fix these validation errors in <planPath>". Give up after 3 rounds and report the errors.
2. **Critique.** If the last `plan validate` printed `critique: skip` (small plans), skip this step. Otherwise launch
   `forge-plan-critic` with `Critique the plan of Forge run <runId>`. If its verdict is `revise`,
   relaunch `forge-planner` with the critic's blocking issues ("Revise <planPath> to resolve these critic issues: …"),
   re-validate, and critique again. At most 2 critique rounds; after that, continue and mention the open issues.
3. **Accept.** `{{FORGE}} plan accept <runId>` locks the plan and (except on an existing PR branch) creates the
   run branch. If it refuses because of a dirty working tree, stop and tell the user to commit or stash first. Do not
   pass `--allow-dirty` unless the user explicitly asked for it.
