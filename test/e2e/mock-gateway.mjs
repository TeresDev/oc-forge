// A scripted OpenAI-compatible "API gateway" for end-to-end tests. It records every request
// (model, which Forge agent is speaking, tools offered, tool results) and replies with canned
// tool calls so a real OpenCode process walks through orchestrator → subagent → tools.
import http from "node:http";

/**
 * @param {(req: {model: string, agent: string, system: string, prompt: string, messages: any[], tools: string[], toolResults: string[]}) => ({text?: string, toolCall?: {name: string, args: object}, toolCalls?: {name: string, args: object}[]})} script
 */
export function startMockGateway(script) {
  const log = [];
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
    const toolResults = messages.filter((m) => m.role === "tool").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
    const entry = { model: json.model, agent, tools: (json.tools ?? []).map((t) => t.function?.name), toolDefs: json.tools ?? [], toolResults, stream: Boolean(json.stream) };
    log.push(entry);
    const prompt = messages
      .filter((m) => m.role === "user")
      .map((m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((p) => p.text ?? "").join("\n")))
      .join("\n");
    let reply;
    try {
      reply = script({ ...entry, system, messages, prompt }) ?? { text: "ok" };
    } catch (e) {
      reply = { text: `MOCK SCRIPT ERROR: ${e.message}` };
    }
    entry.reply = reply;
    respond(res, json, reply);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, log, close: () => new Promise((r) => server.close(r)) }));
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
