### Azure DevOps: through your CLI skills (no MCP server)
This setup reaches Azure DevOps through **CLI skills already installed in OpenCode**, not an MCP server — do not
look for or wait on Azure DevOps MCP tools. {{ADO_SKILLS}} Load the skill with the `skill` tool before your first
Azure DevOps step and follow its instructions for every operation below.

Where these instructions name an Azure DevOps MCP tool or its arguments (for example `repo_pull_request_thread_write`
with `action: "create"`), do that same operation with the skill instead — the tool name says which operation, and the
arguments are the values to pass:

| Operation | MCP tool named in these instructions |
|---|---|
| Get one PR / find active PRs for a branch | `repo_pull_request` (`get` / `list`) |
| List a PR's comment threads | `repo_pull_request_thread` (`list`) |
| Post a comment thread (optionally on a file and line) | `repo_pull_request_thread_write` (`create`) |
| Reply on a thread and set its status | `repo_pull_request_thread_write` (`reply`) |
| Create a PR | `repo_pull_request_write` (`create`) |
| Get work items / comment on one / link one to a PR | `wit_work_item`, `wit_work_item_comment_write`, `wit_work_item_link_write` |
| Builds and their logs | `pipelines_build`, `pipelines_build_log` |
| Read / write wiki pages | `wiki`, `wiki_upsert_page` |

Rules:
- When asked to save an operation's output to a file, save the **raw JSON** the command prints, unmodified — ask the
  CLI for JSON (for `az`: `--output json`) and redirect it straight to the file (`… --output json > <file>`).
- Post comment and reply text exactly as given: never edit `content`. Never vote on, approve or complete a PR.
- Use the skill's commands exactly as it shows them — `az …`, or its own scripts. Run a script by its **full path**
  inside the skill's folder (the skill's base directory + the script's relative path), through the interpreter the
  skill uses (e.g. `pwsh -File <base>/scripts/Get-Pr.ps1 …`); scripts from anywhere else are refused.
- Run only the commands the skill tells you to. If a command is refused by a permission rule, or the skill cannot do
  an operation, do not improvise another route: skip that Azure DevOps step, say so clearly in your final reply, and
  point to the files Forge wrote so a human can post them.
