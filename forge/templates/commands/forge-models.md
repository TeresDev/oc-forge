<!--forge
{ "description": "Forge: choose the models Forge's agents use (like /models, for Forge's subagents)", "agent": "forge", "subtask": false }
-->
Change which models Forge's agents use — like `/models`, but for Forge. Arguments: `$ARGUMENTS`

Forge has two model settings:
- **worker** — the `forge` agent and every Forge subagent (builder, verifier, critic, reviewers, integrator, …)
  except the planner;
- **planner** — `forge-planner`; `inherit` means it uses the model selected in OpenCode (`/models`).

1. Run `{{FORGE}} models --list` (add `--filter <text>` when the arguments are a provider or model name, e.g.
   `luna`). It prints JSON: `current` (worker and planner) and `providers` (model ids grouped by provider).
2. Work out the change:
   - Arguments are a model id (`provider/model`) → that becomes the worker model.
   - Arguments start with `planner` → the rest (a model id or `inherit`) becomes the planner model.
   - Otherwise ask the user — with the question tool if you have it, else as a short numbered list. First show the
     current worker and planner models. Ask which model the worker should use; if there are more than 10 ids, ask
     for the provider first, then the model. Then ask whether the planner should stay as it is, use the same model,
     use `inherit`, or use another model.
   Only offer ids that appear in `providers`; never invent one.
3. Apply it in ONE command: `{{FORGE}} models --model <id>` and/or `--planner <id|inherit>`. This rewrites Forge's
   agent files and checks the result with OpenCode (rolled back on any problem). If it fails, show the error
   verbatim and stop.
4. Reply with old → new for each setting, and tell the user to restart OpenCode so the agents pick up the new model
   (on OpenCode 2.x, also `opencode service restart` if the old model is still used).

Do nothing else: no other commands, no file edits, no Forge run.
