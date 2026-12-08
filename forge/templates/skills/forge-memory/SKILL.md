<!--forge
{
  "name": "forge-memory",
  "description": "Use when a question or task depends on team knowledge — company standards, architecture decisions, how a system works, past OpenCode sessions, runbooks, Confluence pages — or when the user asks to remember/record something for the team. Searches and reads the team's local Obsidian vault (Confluence notes, OpenCode sessions, Forge lessons) and writes notes into its Forge folder."
}
-->
# Team memory (Obsidian vault)

The team's knowledge lives in a local Obsidian vault: the company Confluence notes, past OpenCode sessions, and
Forge's own notes (run history, lessons, recurring review findings). Reach it with the Forge CLI:

| Need | Command |
|---|---|
| Which vault, how many notes | `{{FORGE}} memory status` |
| Find notes | `{{FORGE}} memory search "<specific words>"` (add `--folder "<folder>"` to narrow, `--limit 15` for more) |
| Read a note | `{{FORGE}} memory read "<path or title>"` (`--full` for long notes) |
| Briefing for a task | `{{FORGE}} memory context --query "<what you are about to do>"` |
| Record something for the team | `{{FORGE}} memory note --title "<topic>" --tags a,b` with the text on stdin (heredoc) |

How to use it well:
1. Search with the domain words the notes would use (system names, product terms, error messages), not a
   question sentence. Try 2–3 phrasings before concluding nothing exists.
2. Read the top hits that look relevant before answering; snippets are not enough to rely on.
3. Answer with the source: cite each note's path. If notes disagree with each other or with the code, say so — the
   code is what actually runs, and notes can be stale (check dates in the note).
4. Only record notes when the user asks, or when you discovered something the team would clearly want next time (a
   decision, a gotcha, a fix for a recurring problem). Keep them short, factual, dated, and free of secrets and
   personal data. Forge only ever writes inside the vault's `Forge/` folder; never edit other notes.

If `memory status` reports no vault, tell the user to set `memory.vault` in `forge.json` (or `$FORGE_VAULT`) to the
vault folder.
