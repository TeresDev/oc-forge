<!--forge
{ "description": "Forge: triage a failed Azure DevOps pipeline build and, if it is a code problem, fix it", "agent": "forge", "subtask": false }
-->
Handle failed Azure DevOps build `$ARGUMENTS` with entry point C (failed CI build). If no build id was given, find the
most recent failed build for the current branch with the pipelines `list` tool first.
