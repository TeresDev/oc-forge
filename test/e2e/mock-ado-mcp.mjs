#!/usr/bin/env node
// A minimal stdio MCP server that imitates the Repositories tools of Microsoft's Azure DevOps MCP
// server (@azure-devops/mcp). Every call is appended to $MOCK_ADO_LOG as JSON lines.
// PR data comes from $MOCK_ADO_PR (JSON).
import fs from "node:fs";
import readline from "node:readline";

const LOG = process.env.MOCK_ADO_LOG;
const PR = JSON.parse(process.env.MOCK_ADO_PR || "{}");
let nextThread = 1000;
const threads = JSON.parse(process.env.MOCK_ADO_THREADS || "[]");

const TOOLS = [
  {
    name: "repo_pull_request",
    description: "Get or list pull requests.",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string", enum: ["get", "list", "list_by_commits"] }, repositoryId: { type: "string" }, pullRequestId: { type: "number" }, project: { type: "string" }, sourceRefName: { type: "string" }, status: { type: "string" } },
      required: ["action"],
    },
  },
  {
    name: "repo_pull_request_thread",
    description: "List pull request comment threads.",
    inputSchema: { type: "object", properties: { action: { type: "string", enum: ["list", "list_comments"] }, repositoryId: { type: "string" }, pullRequestId: { type: "number" }, project: { type: "string" } }, required: ["action", "repositoryId", "pullRequestId"] },
  },
  {
    name: "repo_pull_request_thread_write",
    description: "Create, reply to or update pull request comment threads.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "reply", "update", "update_status"] },
        repositoryId: { type: "string" },
        pullRequestId: { type: "number" },
        project: { type: "string" },
        content: { type: "string" },
        filePath: { type: "string" },
        rightFileStartLine: { type: "number" },
        rightFileStartOffset: { type: "number" },
        rightFileEndLine: { type: "number" },
        rightFileEndOffset: { type: "number" },
        threadId: { type: "number" },
        status: { type: "string" },
      },
      required: ["action", "repositoryId", "pullRequestId"],
    },
  },
];

function call(name, args) {
  if (LOG) fs.appendFileSync(LOG, JSON.stringify({ name, args }) + "\n");
  if (name === "repo_pull_request" && args.action === "get") {
    if (Number(args.pullRequestId) !== PR.pullRequestId) return { error: `PR ${args.pullRequestId} not found` };
    return PR;
  }
  if (name === "repo_pull_request" && args.action === "list") return [];
  if (name === "repo_pull_request_thread") return threads;
  if (name === "repo_pull_request_thread_write" && args.action === "create") {
    if (!args.content) return { error: "content is required" };
    if (args.rightFileEndLine !== undefined && args.rightFileEndOffset === undefined) return { error: "rightFileEndOffset must be specified if rightFileEndLine is specified." };
    const t = { id: nextThread++, status: "active", comments: [{ id: 1, content: args.content }], threadContext: args.filePath ? { filePath: args.filePath, rightFileStart: { line: args.rightFileStartLine, offset: args.rightFileStartOffset }, rightFileEnd: { line: args.rightFileEndLine, offset: args.rightFileEndOffset } } : null };
    threads.push(t);
    return t;
  }
  if (name === "repo_pull_request_thread_write" && args.action === "reply") {
    const t = threads.find((x) => x.id === Number(args.threadId));
    if (!t) return { error: `thread ${args.threadId} not found` };
    if (!args.content) return { error: "content is required" };
    const c = { id: t.comments.length + 1, content: args.content };
    t.comments.push(c);
    if (args.status) t.status = args.status;
    return { ...c, status: t.status };
  }
  return { error: `unsupported ${name}/${args.action}` };
}

const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return; // notification
  switch (msg.method) {
    case "initialize":
      return send({ id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-azure-devops", version: "1.0.0" } } });
    case "tools/list":
      return send({ id: msg.id, result: { tools: TOOLS } });
    case "tools/call": {
      const r = call(msg.params.name, msg.params.arguments ?? {});
      const isError = Boolean(r && r.error);
      return send({ id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(r, null, 2) }], isError } });
    }
    case "ping":
      return send({ id: msg.id, result: {} });
    default:
      return send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }
});
