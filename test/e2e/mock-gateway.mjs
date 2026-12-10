// A scripted OpenAI-compatible "API gateway" for end-to-end tests. It records every request
// (model, which Forge agent is speaking, tools offered, tool results) and replies with canned
// tool calls so a real OpenCode process walks through orchestrator → subagent → tools.
import http from "node:http";

// Scripts are written against OpenCode 1.x tool names and arguments. With { v2: true } the gateway translates
// for OpenCode 2.x, so the same script drives both:
//   - tool names/args: bash↔shell, task↔subagent, apply_patch↔patch, write/edit filePath↔path, skill name↔id;
//   - 2.x subagents run in the background: the `subagent` call returns a "working in the background" notice and
//     the child's reply arrives later as a `<background-result>` user message. The gateway substitutes each reply for
//     its notice (so toolResults look like 1.x), and while any launched child has not replied it answers the
//     orchestrator with a neutral "waiting" turn without asking the script (recorded in `waits`, not `log`).
const V2_TOOL = { bash: "shell", task: "subagent", apply_patch: "patch" };
const V1_TOOL = Object.fromEntries(Object.entries(V2_TOOL).map(([a, b]) => [b, a]));

function toV2Call({ name, args }) {
  const a = { ...args };
  if (name === "bash") return { name: "shell", args: { command: a.command } };
  if (name === "task") return { name: "subagent", args: { agent: a.subagent_type, description: a.description, prompt: a.prompt } };
  if (name === "apply_patch") return { name: "patch", args: a };
  if ((name === "write" || name === "edit" || name === "read") && "filePath" in a) {
    a.path = a.filePath;
    delete a.filePath;
  }
  if (name === "skill" && "name" in a) return { name, args: { id: a.name } };
  return { name, args: a };
}

const NOTICE = /working in the background \(sessionID: (ses_\w+)\)/;
const BG = /<background-result kind="subagent" sessionID="(ses_\w+)"[^>]*>\n?([\s\S]*?)\n?<\/background-result>/g;

/** 2.x → 1.x view of the conversation: tool results with background replies filled in; null while any is pending. */
function v2View(messages) {
  const replies = new Map();
  for (const m of messages) {
    if (m.role !== "user") continue;
    const text = typeof m.content === "string" ? m.content : (m.content ?? []).map((p) => p.text ?? "").join("\n");
    for (const [, id, body] of text.matchAll(BG)) replies.set(id, body);
  }
  const results = [];
  let pending = 0;
  for (const m of messages) {
    if (m.role !== "tool") continue;
    const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    const id = text.match(NOTICE)?.[1];
    if (!id) results.push(text);
    else if (replies.has(id)) results.push(replies.get(id));
    else pending++;
  }
  return { results, pending };
}

/**
 * @param {(req: {model: string, agent: string, system: string, prompt: string, messages: any[], tools: string[], toolResults: string[]}) => ({text?: string, toolCall?: {name: string, args: object}, toolCalls?: {name: string, args: object}[]})} script
 * @param {{v2?: boolean}} [opts]
 */
export function startMockGateway(script, { v2 = false } = {}) {
  const log = [];
  const waits = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method === "GET" && req.url.endsWith("/models")) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ data: [] }));
    }
    if (!req.url.endsWith("/chat/completions")) {
      res.statusCode = 404;
      return res.end("not found");
    }
    const json = JSON.parse(body || "{}");
    const messages = json.messages ?? [];
    const system = messages.filter((m) => m.role === "system").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
    const agent = identify(system);
    let toolResults = messages.filter((m) => m.role === "tool").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
    const rawTools = (json.tools ?? []).map((t) => t.function?.name);
    if (v2) {
      const view = v2View(messages);
      if (view.pending) {
        waits.push({ model: json.model, agent, pending: view.pending });
        return respond(res, json, { text: "Waiting for the subagents to finish." });
      }
      toolResults = view.results;
    }
    const tools = v2 ? rawTools.map((t) => V1_TOOL[t] ?? t) : rawTools;
    const entry = { model: json.model, agent, tools, rawTools, toolDefs: json.tools ?? [], toolResults, stream: Boolean(json.stream) };
    log.push(entry);
    const prompt = messages
      .filter((m) => m.role === "user")
      .map((m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((p) => p.text ?? "").join("\n")))
      .filter((t) => !(v2 && t.startsWith("<background-result")))
      .map((t) => (v2 ? t.replace(/^You are a subagent spawned by another session\.\n/, "") : t))
      .join("\n");
    let reply;
    try {
      reply = script({ ...entry, system, messages, prompt }) ?? { text: "ok" };
    } catch (e) {
      reply = { text: `MOCK SCRIPT ERROR: ${e.message}` };
    }
    entry.reply = reply;
    if (v2) {
      if (reply.toolCall) reply = { ...reply, toolCall: toV2Call(reply.toolCall) };
      if (reply.toolCalls) reply = { ...reply, toolCalls: reply.toolCalls.map(toV2Call) };
    }
    respond(res, json, reply);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, log, waits, close: () => new Promise((r) => server.close(r)) }));
  });
}

function identify(system) {
  const m = system.match(/You are (?:the |a )?\*\*(Forge[^*]*)\*\*/);
  if (m) return m[1];
  if (/title/i.test(system.slice(0, 400))) return "title";
  return "other";
}

let seq = 0;
function respond(res, reqJson, reply) {
  const id = `chatcmpl-${++seq}`;
  const model = reqJson.model;
  const created = Math.floor(Date.now() / 1000);
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  if (!reqJson.stream) {
    const message = reply.toolCall
      ? { role: "assistant", content: null, tool_calls: [{ id: `call_${seq}`, type: "function", function: { name: reply.toolCall.name, arguments: JSON.stringify(reply.toolCall.args) } }] }
      : { role: "assistant", content: reply.text };
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ id, object: "chat.completion", created, model, choices: [{ index: 0, message, finish_reason: reply.toolCall ? "tool_calls" : "stop" }], usage }));
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const send = (delta, finish = null, extra = {}) =>
    res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
  send({ role: "assistant", content: "" });
  const calls = reply.toolCalls ?? (reply.toolCall ? [reply.toolCall] : []);
  if (calls.length) {
    calls.forEach((c, i) =>
      send({ tool_calls: [{ index: i, id: `call_${seq}_${i}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }] }),
    );
    send({}, "tool_calls");
  } else {
    send({ content: reply.text });
    send({}, "stop");
  }
  res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage })}\n\n`);
  res.end("data: [DONE]\n\n");
}
