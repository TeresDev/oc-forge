<!--forge
{
  "name": "forge-sync",
  "description": "Use when the user wants to update or sync their feature branch with the latest main/master before committing, pushing or creating a pull request — e.g. \"sync with main\", \"merge latest master into my branch\", \"update my branch\", \"get main's changes\", \"rebase on main\" (this merges, it does not rebase). Stashes uncommitted work, pulls the latest main/master, merges it into the feature branch and restores the stashed work, stopping safely on conflicts."
}
-->
# Sync the feature branch with main/master

This replaces the manual routine: stash → checkout main/master → pull → checkout feature → merge main/master → stash pop.
One command does all of it, safely. Run it from the repository root with your shell tool:

```bash
{{FORGE}} sync
```

Options: `--base <branch>` if the base is not main/master (it is auto-detected from the remote's default branch,
then `main`, then `master`); `--remote <name>` if the remote is not `origin`.

The command prints JSON. Act on `status`:

- **`synced`** — done. Tell the user, in one or two lines: which base was merged (`base`), how many new commits came
  in (`mergedCommits`; `merge` is `already-up-to-date`, `fast-forward` or `merge-commit`), and whether uncommitted
  work was stashed and restored (`stash: "restored"` or `"none"`). If the user asked to sync *before* committing,
  pushing or creating a PR, carry on with that next step now.
- **`merge-conflict`** — the merge of main/master into the branch conflicts in the files listed in `conflicts`. The
  merge is left in progress and the user's uncommitted work is still safely stashed. Show the conflicting files and
  ask the user whether to resolve them together or abort. If resolving:
  1. Offer the conflict resolver: launch the `forge-conflict-resolver` subagent with "Propose resolutions for the
     current merge conflicts". It writes a merged proposal per file under `.forge/sync/proposals/` without touching
     the user's files. Show the user its explanation per file (and the proposal itself if they want to see it).
  2. For each file the user approves: `{{FORGE}} sync --accept <file>` (or `--accept` alone for all) — it refuses
     proposals that still contain conflict markers and `git add`s the rest. Files the user prefers to resolve by
     hand: resolve every `<<<<<<< / ======= / >>>>>>>` block so both sides' intent is kept, then `git add <file>`.
  3. Run `{{FORGE}} sync --continue` — it commits the merge and re-applies the stash.
  To abort instead: `{{FORGE}} sync --abort` — undoes the merge and restores the stashed work.
- **`stash-conflict`** — the branch is synced, but re-applying the user's uncommitted work conflicts in `conflicts`.
  The stash is kept. Help resolve the markers in those files (the `forge-conflict-resolver` can propose them too),
  then run the `git stash drop` command given in `next`.
- **error (non-zero exit, message on stderr)** — read it to the user. Common ones: on main/master itself, detached
  HEAD, another merge/rebase already in progress, local main/master has unpushed commits (cannot fast-forward), or a
  previous sync is unfinished (`{{FORGE}} sync --status`, then `--continue` or `--abort`). Every error that happens
  before the merge puts the branch and the uncommitted work back as they were.

Rules:
- Never use `git reset --hard`, `git checkout -- .`, `git clean`, `git stash drop` (except the one `next` tells you
  after a resolved stash conflict) or force pushes while syncing. Never discard the user's changes.
- Do not push unless the user asked for it.
