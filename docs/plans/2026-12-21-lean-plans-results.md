# Lean plans — measured effect (offline)

Date: 2026-12-21. These are the four Pocket Peaks plans (`~/Repos/platform-game/.forge/runs`, built 2026-12-09 with a Sonnet planner and Haiku for every other agent), re-validated under the new rules (`plan.maxInstructionChars` 1200).

| Run | Tasks | Tasks over the budget | Instruction chars | Capped at 1,200/task | Plan size | Instructions share |
|---|---|---|---|---|---|---|
| Phase 1 | 42 | 39 | 93,449 | ≤ 48,659 (−48%) | 149 KB | 61% |
| Phase 2 | 40 | 40 | 100,399 | ≤ 48,000 (−52%) | 183 KB | 53% |
| Phase 3 | 18 | 17 | 62,079 | ≤ 21,497 (−65%) | 101 KB | 60% |
| Phase 4 | 18 | 18 | 50,057 | ≤ 21,600 (−57%) | 92 KB | 53% |

114 of 118 tasks would be rejected as too long. The cap alone puts an upper limit on instruction text 48–65% below what the planner wrote. Instructions were 53–61% of every plan, so plan output falls by at least about a third from the cap alone. On top of the cap, the planner now:
- defines shared signatures once as contracts instead of repeating them in every task that uses them;
- stops inventing values (the critic flagged several of these as wrong in every phase, e.g. a spring height the planner's own constants could not reach);
- fixes problems with `plan patch` instead of rewriting or re-reading a 90–190 KB file.

Those effects can't be measured offline.

The plans above came from before the 3 → 6 file-limit change (phases 1–2) and after it (phases 3–4). The change halved the task count but made each task 50% longer, so it did not reduce the size of the plan.

## Still to measure (needs the user's OpenCode setup and paid planner model)

Run one comparable phase with the new version and compare the planner's tokens and cost. Since this change, they appear in `report.md`'s **Cost by agent** table automatically. Check the critique rounds too (`critiques/`).

One open point to confirm on that run: Forge selects a run's sessions by `directory` and `time` from `opencode session list --format json`. Those fields could not be inspected on this machine, because its session store was empty, so check that the table covers only that run.
