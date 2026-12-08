<!--forge
{ "description": "Forge: accept and build an already planned run (default: the current run)", "agent": "forge", "subtask": false }
-->
Build the Forge run `$ARGUMENTS` (if empty, use the run printed by `{{FORGE}} run current`).
Its plan is already written: start the pipeline at step 2 (accept) if the run is still "planning",
otherwise at step 3 (build loop), and continue through integrate, review and finish.
