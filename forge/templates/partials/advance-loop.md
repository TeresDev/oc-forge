Act on `advance`'s JSON output and nothing else:

- **`launch`** — launch every listed agent NOW, all in ONE message (parallel), each with exactly its `prompt`
  (do not add to it or summarise it). Wait for every reply, then run `{{FORGE}} advance <runId>` again.
  If a `forge-builder` replied `BLOCKED: <reason>`, record it in the same shell command, before advancing:
  `{{FORGE}} task fail <runId> <taskId> --reason '<reason>' ; {{FORGE}} advance <runId>`.
  If the output has an `also` instruction, do it in the same message as the launches.
- **`question`** — the run needs a decision only the user can make (the planner's open questions, plan problems the
  agents could not resolve, or tasks that failed every attempt). Ask the user every item in `questions` in your reply —
  numbered, each with its `context` and suggested `default` — then END YOUR TURN and wait. When the user answers, run
  `{{FORGE}} answer <runId> <<'FORGE_TEXT'` + the answer verbatim + `FORGE_TEXT` + ` ; {{FORGE}} advance <runId>` as one
  shell command and carry on. ("Go with the defaults" is a valid answer: pass it on as is.)
- **`fetch`** — get data from Azure DevOps: call every tool in `fetch` with exactly its `args` (all in one message),
  write each raw output, unmodified, to its `saveTo` file, then advance again. `then` names older tool variants.
- **`post`** — post the review comments to the pull request exactly as `then` describes, then advance again.
- **`reply`** — reply on the PR's threads: call the thread-write tool once per entry with exactly its `args` (all in one
  message), then record the results and advance in one shell command, as `then` describes.
- **`stop`** — the run cannot continue (`reason` says why, e.g. uncommitted changes or a plan that stays invalid).
  Report the reason to the user and stop.
- **`done`** — the run is finished: reply to the user straight away from `summary` as `then` describes. The summary
  already contains the commits, review findings and report path, so run no further commands and read no files.

`notes` in any output are things to mention in your final reply. Never call other `{{FORGE}}` commands to "help"
the loop along: `advance` already did everything that can be done without an agent.
