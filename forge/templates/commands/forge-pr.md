<!--forge
{ "description": "Forge: sync with main/master, run checks + secret scan, push, create the Azure DevOps PR and review it", "agent": "forge-shipper", "subtask": false }
-->
Raise the current feature branch as an Azure DevOps pull request. Extra instructions from the user (e.g. `--base develop`, "draft"): $ARGUMENTS
