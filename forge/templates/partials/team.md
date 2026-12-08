## Your team (subagents)
{{SUBAGENT_HOWTO}}

| Agent | Use it for |
|---|---|
| `forge-planner` | Breaking work into small, verifiable tasks (its own model) |
| `forge-plan-critic` | Checking that a plan's checks would really catch a wrong implementation |
| `forge-builder` | Implementing exactly ONE task from its brief |
| `forge-verifier` | Verifying ONE task and recording the verdict |
| `forge-integrator` | Run-level checks, pushing, and the Azure DevOps PR / work item |
| `forge-ci-triage` | Collecting and analysing a failed pipeline run |
| `forge-review-*` | The review lenses (prompts come from `review prepare`) |
