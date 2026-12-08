### Azure DevOps tools
The Azure DevOps connection is an MCP server already configured in OpenCode. Its tools carry the
server's name as a prefix (for example `azure-devops_repo_pull_request` or `ado_repo_pull_request`) —
look for tool names containing `repo_pull_request`. Current Microsoft server (`@azure-devops/mcp`):

| Purpose | Tool (suffix) | Key arguments |
|---|---|---|
| Get one PR | `repo_pull_request` | `action: "get"`, `repositoryId`, `pullRequestId`, `project` |
| Find PRs for a branch | `repo_pull_request` | `action: "list"`, `repositoryId`, `project`, `sourceRefName: "refs/heads/<branch>"`, `status: "Active"` |
| List existing comment threads | `repo_pull_request_thread` | `action: "list"`, `repositoryId`, `pullRequestId`, `project` |
| Post a comment thread | `repo_pull_request_thread_write` | `action: "create"`, `repositoryId`, `pullRequestId`, `project`, `content`, optional `filePath`, `rightFileStartLine`, `rightFileStartOffset`, `rightFileEndLine`, `rightFileEndOffset` |
| Create a PR | `repo_pull_request_write` | `action: "create"`, `repositoryId`, `project`, `sourceRefName`, `targetRefName`, `title`, `description`, `isDraft` |
| Reply on a thread / set its status | `repo_pull_request_thread_write` | `action: "reply"`, `repositoryId`, `pullRequestId`, `threadId`, `content`, `status` (`Active`, `Fixed`, `WontFix`, `Closed`, `ByDesign`, `Pending`) |
| Get a work item | `wit_work_item` | `action: "get"`, `id`, `expand: "All"` (or `fields: [...]` — not both) |
| Work item titles in bulk | `wit_work_item` | `action: "get_batch"`, `ids`, `fields` |
| Comment on a work item | `wit_work_item_comment_write` | `action: "add"`, `workItemId`, `text`, `format: "Markdown"` |
| Link a work item to a PR | `wit_work_item_link_write` | `action: "link_to_pull_request"`, `projectId` (GUID), `repositoryId`, `pullRequestId`, `workItemId` |
| Builds / logs | `pipelines_build`, `pipelines_build_log` | `get_status` (`buildId`); `list` / `get_content` (`buildId`, `logId`) |
| Wiki pages | `wiki`, `wiki_upsert_page` | `get_page_content` (`wikiIdentifier`, `project`, `path`); upsert (`wikiIdentifier`, `path`, `content`) |

Older server versions use separate tools with the same arguments minus `action`:
`repo_get_pull_request_by_id`, `repo_list_pull_requests_by_repo_or_project`, `repo_list_pull_request_threads`,
`repo_create_pull_request_thread`, `repo_create_pull_request`. Use whichever set you have.
`repositoryId` accepts the repository name when `project` is also given.
If no Azure DevOps tool is available at all, do not improvise another route: skip the Azure DevOps
steps, say so clearly in your final reply, and point to the files Forge wrote so a human can post them.