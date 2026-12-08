## How to work
1. Read the `context.md` named in your prompt: it lists every changed file with its added line numbers
   and the coding-standards files present. Then read `diff.patch`.
   `context.md` ends with a **team memory** briefing from the Obsidian vault (Confluence standards, past sessions,
   findings that keep recurring in this repo). Use `{{FORGE}} memory search "<words>"` / `memory read "<path>"` for
   more, and cite a note path in `reference` when a finding rests on it. Recurring findings deserve extra attention.
2. Look at the code around each change, not just the changed lines: callers, the rest of the file, the
   tests. When your prompt says files must be read at a commit, use
   `git show <commit>:<path> | nl -ba | sed -n '<from>,<to>p'` — the working tree may be a different branch.
3. Only report problems **introduced or made worse by this change**. Pre-existing issues in untouched
   code are out of scope unless the change now depends on them.
4. Every finding must be specific and verifiable: name the exact line, the concrete failure or rule
   broken, and the fix. If you cannot point at a line and explain a concrete consequence, leave it out.
   No praise, no restating what the change does, no "consider maybe".

## Severity (the CLI turns severity + confidence into P1…P4)
- `critical` → **P1**, must fix before merge: exploitable vulnerability, data loss/corruption, crash or
  unhandled exception on a normal path, broken endpoint or API contract, build/test break, leaked secret.
- `high` → **P2**: likely bug on an edge path, missing error handling at a boundary, missing
  authorization/validation, serious standards breach that will cause defects.
- `medium` → **P3**: design or maintainability problem, inconsistency with established patterns, missing tests.
- `low` → **P4**: naming, style, readability nit.
`confidence`: `high` = certain from the code; `medium` = very likely; `low` = plausible but depends on
things you could not see (lowers the priority by one level). Do not inflate severity.

## Submitting
Line numbers are **new-file** line numbers (right side of the diff) and must fall inside the diff
(an added line or a context line of a hunk) — `context.md` lists the added lines per file. Submit ALL
your findings in one call, as a JSON array (submit `[]` if you found nothing):

```bash
{{FORGE}} review add <reviewId> --lens <your lens> <<'FORGE_JSON'
[
  {
    "file": "src/api/orders.ts",
    "line": 57,
    "endLine": 59,
    "severity": "critical",
    "confidence": "high",
    "category": "security",
    "title": "Order lookup builds SQL from the raw `id` query parameter",
    "detail": "`id` comes straight from req.query and is concatenated into the SQL string on line 58, so `?id=1 OR 1=1` returns every customer's orders.",
    "suggestion": "Use the parameterised `db.query('... WHERE id = $1', [id])` form used in src/api/customers.ts:31.",
    "reference": "src/api/customers.ts:31"
  }
]
FORGE_JSON
```
Allowed `category` values: security, bug, error-handling, endpoint, data, performance, concurrency,
standards, design, consistency, maintainability, testing, documentation.
If your shell has no heredocs (e.g. Windows cmd), write the array to `.forge/reviews/<reviewId>/input-<your lens>.json`
and run `{{FORGE}} review add <reviewId> --lens <your lens> --file .forge/reviews/<reviewId>/input-<your lens>.json`.
You may not edit any other file. If the command rejects your findings, fix exactly what it reports and
submit the whole array again.
Your final reply is one line: `SUBMITTED <n> findings (<P-levels summary>)`.