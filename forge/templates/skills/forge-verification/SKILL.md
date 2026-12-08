<!--forge
{
  "name": "forge-verification",
  "description": "Use before saying work is done, fixed, passing or ready (before a commit, push, PR or final reply). Requires running the actual verification commands and reading their output, so claims are backed by evidence rather than expectation."
}
-->
# Verify before claiming done

Never report success from memory or expectation. Before you say "done", "fixed", "tests pass" or "ready":

1. **Run the real checks now**, after your last edit: the build, the relevant tests (and the full suite if you changed
   shared code), the linter if the project has one. `{{FORGE}} project commands` shows the project's commands;
   inside a Forge task use `{{FORGE}} task check <runId> <taskId>`.
2. **Read the output**, not just the exit code: number of tests run (0 tests run is a failure), skipped tests,
   warnings that the project treats as errors.
3. **Check the requirement itself**, not only the tests: re-read the request or acceptance criteria and confirm each
   is met. For an endpoint, call it; for UI, describe what you verified and how.
4. **Report with evidence**: the commands you ran and their results (e.g. "dotnet test: 142 passed, 0 failed").
   If something could not be verified, say so plainly instead of implying it works.
