<!--forge
{ "description": "Forge: resume an interrupted run (default: the current run)", "agent": "forge", "subtask": false }
-->
Resume the Forge run `$ARGUMENTS` (if empty, the current run). First run `{{FORGE}} run resume $ARGUMENTS`
to requeue any task an interrupted session left in flight, then continue the pipeline from the build loop
(step 3) through integrate, review and finish.
