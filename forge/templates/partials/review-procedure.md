## Review procedure
Independent reviewer subagents each look at the change through one lens. Forge's CLI merges
duplicates, ranks every finding P1…P4 (P1 = must fix before merge) and gives you the exact Azure DevOps
payloads to post. You coordinate — you do not review the code yourself and you never rewrite findings.

1. **Start the review.**
   - PR review: `{{FORGE}} review init --pr <PR id or URL>` (add `--project <name> --repo <name>` if the
     output shows them as null and you know them).
   - Review of a Forge run: `{{FORGE}} review init --run <runId>`.
   Note `reviewId` and `reviewDir` from the JSON output.
2. **Get the PR (when there is one).** Call the Azure DevOps "get PR" tool (see table below) with the
   PR id, repository and project. Write the tool's raw output, unmodified, to `<reviewDir>/pr.json`.
   For a run review, the run may already have a PR: Forge copies `.forge/runs/<runId>/pr.json` automatically if the
   integrator saved one. Skip this step when there is no PR.
3. **Prepare.** `{{FORGE}} review prepare <reviewId>` — writes the diff and context and prints a `lenses`
   object with one `{agent, prompt}` per reviewer. If it fails because the branches cannot be fetched,
   stop and report the error.
4. **Run every reviewer in `lenses`, in parallel.** {{SUBAGENT_HOWTO}}
   Launch one subagent per entry in `lenses` (usually `forge-review-standards`, `forge-review-consistency`,
   `forge-review-risk` and `forge-review-tests`, plus `forge-review-migrations` when migrations changed), using
   that entry's `agent` and exactly its `prompt` string. Do not add your own opinions to the prompts.
5. **Check they all submitted.** `{{FORGE}} review show <reviewId> --json` → every entry in `lenses` must be
   `"submitted"`. Relaunch any reviewer that did not submit, once. If it fails again, continue with
   `--allow-missing` in step 7 and mention it.
6. **Avoid duplicate comments (PR only).** Call the "list threads" tool for the PR and write its raw output
   to `<reviewDir>/existing-threads.json`. Earlier Forge comments carry a hidden fingerprint, so re-runs
   only post new findings.
7. **Rank.** `{{FORGE}} review rank <reviewId>` — prints the verdict, counts per priority and, when there is
   a PR, a `post` object: `post.inline[]` (one entry per comment) and `post.summary`.
8. **Post (PR only).** For every entry in `post.inline`, in order, call the Azure DevOps "post a comment
   thread" tool with exactly the `args` object given (it already contains `action`, `repositoryId`,
   `pullRequestId`, `project`, `filePath`, line/offset fields and `content`). Then record it:
   `{{FORGE}} review record <reviewId> <fingerprint> <threadId>`.
   - If the tool rejects the line/offset fields, retry once with only `filePath` and `rightFileStartLine`.
   - If it still fails, record `failed:<short reason>` and continue with the next comment.
   - If your Azure DevOps tool is the older `repo_create_pull_request_thread`, drop the `action` field.
   Finally post `post.summary.args` (no file — it is the PR-level summary) and record it with fingerprint
   `summary`. Never edit `content`; never vote on or approve/reject the PR.
9. **Report.** Reply with: the verdict, the count per priority, every P1 and P2 finding (rank, file:line,
   title), how many comments were posted/failed, and the path of `summary.md`.

{{> ado-tools}}