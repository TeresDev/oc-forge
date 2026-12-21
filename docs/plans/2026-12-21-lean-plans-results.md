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

## Live before/after (2026-12-21, OpenCode 2.6.6, Claude API)

Same task (`test/bench/real-run.mjs` on the sample shop: coupons, checkout with VAT, receipt, tests), same models (Sonnet 5.5 planner; Haiku 5.5 for the orchestrator and every other agent). Before = `e0b850c`, after = `main`. One run each.

| | Before | After |
|---|---|---|
| Outcome | complete, 3/3 tasks, tests pass | complete, 3/3 tasks, tests pass |
| Plan size | 10.9 KB | 7.0 KB (−36%) |
| Instruction chars per task | 1,673 | 418 (−75%) |
| Contracts | 0 | 2 |
| Planner output tokens | 6,796 | 4,351 (−36%) |
| Planner cost | $0.102 | $0.096 (−6%) |
| Whole run cost | $0.150 | $0.162 |
| Time to plan accepted | 81 s | 66 s |

On a 3-task job the planner's cost is mostly fixed: it reads the repository and the prompt, which shows up as cache reads and writes. Output, the part this change shrinks, is a small share of that. Planner output fell 36%. Cost fell only 6%, because the longer planner prompt doubled cache writes. Whole-run cost is within run-to-run noise (the critic ran in one run and not the other). Output is the part that grows with the number of tasks: Pocket Peaks' 18–42-task phases wrote 92–183 KB plans. So the saving should grow with plan size, but that still needs a large-task run to confirm.

Also confirmed on this run: the **Cost by agent** table appears in `report.md` with real numbers under OpenCode 2.6.

## Still to measure (needs a paid planner run)

Run a large job (15–40 tasks) before/after to measure how the savings scale.

One open point to confirm on that run: Forge selects a run's sessions by `directory` and `time` from `opencode session list --format json`. Those fields could not be inspected on this machine, because its session store was empty, so check that the table covers only that run.
