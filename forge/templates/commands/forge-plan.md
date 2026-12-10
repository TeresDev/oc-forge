<!--forge
{ "description": "Forge: create a run and write a validated plan only (no building)", "agent": "forge-planner", "subtask": false }
-->
Create a new Forge run for the idea below and write its plan. Do not build anything. If the idea leaves open a
decision only I can make, ask me before writing the tasks. Finish when
`plan validate` prints PLAN VALID, then tell me the run id and to run `/forge-build <runId>`.

Idea:
$ARGUMENTS
