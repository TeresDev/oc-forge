// Executes acceptance checks. Every check is deterministic: the verdict comes from exit codes,
// file contents and HTTP status codes — never from an agent's say-so. Only `review` checks are
// left for the verifier agent to judge, and they are reported as "pending" here.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { tail } from "./util.mjs";

const IS_WIN = process.platform === "win32";

/**
 * @param {object} criterion {id, description, check}
 * @param {{root: string, defaultTimeoutSec?: number}} ctx
 * @returns {Promise<{id: string, type: string, status: "pass"|"fail"|"pending", detail: string, output?: string, ms: number}>}
 */
export async function runCheck(criterion, ctx) {
  const started = Date.now();
  const ch = criterion.check;
  const base = { id: criterion.id, type: ch.type, description: criterion.description };
  try {
    const r = await dispatch(ch, ctx);
    return { ...base, ...r, ms: Date.now() - started };
  } catch (e) {
    return { ...base, status: "fail", detail: `check crashed: ${e.message}`, ms: Date.now() - started };
  }
}

export async function runChecks(criteria, ctx) {
  const results = [];
  // Sequential on purpose: checks often share ports, build outputs and databases.
  for (const c of criteria) results.push(await runCheck(c, ctx));
  return results;
}

async function dispatch(ch, ctx) {
  const resolve = (p) => path.resolve(ctx.root, p);
  switch (ch.type) {
    case "command":
      return commandCheck(ch, ctx);
    case "file_exists":
      return fs.existsSync(resolve(ch.path))
        ? { status: "pass", detail: `${ch.path} exists` }
        : { status: "fail", detail: `${ch.path} does not exist` };
    case "file_absent":
      return fs.existsSync(resolve(ch.path))
        ? { status: "fail", detail: `${ch.path} exists but must not` }
        : { status: "pass", detail: `${ch.path} is absent` };
    case "file_contains":
    case "file_not_contains": {
      const file = resolve(ch.path);
      if (!fs.existsSync(file)) return { status: "fail", detail: `${ch.path} does not exist` };
      const text = fs.readFileSync(file, "utf8");
      const found = new RegExp(ch.pattern, ch.flags ?? "m").test(text);
      const want = ch.type === "file_contains";
      return found === want
        ? { status: "pass", detail: `${ch.path} ${want ? "matches" : "does not match"} /${ch.pattern}/` }
        : { status: "fail", detail: `${ch.path} ${want ? "does not match" : "matches"} /${ch.pattern}/` };
    }
    case "http":
      return httpCheck(ch, ctx);
    case "review":
      return { status: "pending", detail: "needs the verifier agent's judgement against the diff" };
    default:
      return { status: "fail", detail: `unknown check type "${ch.type}"` };
  }
}

function spawnShell(command, cwd, env = {}) {
  return spawn(IS_WIN ? "cmd.exe" : "sh", IS_WIN ? ["/d", "/s", "/c", command] : ["-c", command], {
    cwd,
    env: { ...process.env, CI: "1", FORCE_COLOR: "0", ...env },
    detached: !IS_WIN, // own process group so we can kill the whole tree
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function killTree(child, signal = "SIGTERM") {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (IS_WIN) spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
    else process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }
}

async function stopTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  killTree(child, "SIGTERM");
  const exited = await Promise.race([
    new Promise((r) => child.once("exit", () => r(true))),
    new Promise((r) => setTimeout(() => r(false), 3000)),
  ]);
  if (!exited) killTree(child, "SIGKILL");
}

function commandCheck(ch, ctx) {
  const timeoutMs = (ch.timeoutSec ?? ctx.defaultTimeoutSec ?? 300) * 1000;
  return new Promise((resolve) => {
    const child = spawnShell(ch.run, path.resolve(ctx.root, ch.cwd ?? "."), ch.env);
    let out = "";
    const collect = (d) => {
      out += d.toString();
      if (out.length > 200_000) out = out.slice(-100_000);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stopTree(child);
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ status: "fail", detail: `could not start \`${ch.run}\`: ${e.message}`, output: "" });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        return resolve({ status: "fail", detail: `\`${ch.run}\` timed out after ${timeoutMs / 1000}s`, output: tail(out) });
      }
      if (code !== ch.expectExit) {
        return resolve({ status: "fail", detail: `\`${ch.run}\` exited ${code}, expected ${ch.expectExit}`, output: tail(out) });
      }
      if (ch.expectOutput !== undefined && !new RegExp(ch.expectOutput, "m").test(out)) {
        return resolve({ status: "fail", detail: `\`${ch.run}\` output does not match /${ch.expectOutput}/`, output: tail(out) });
      }
      if (ch.rejectOutput !== undefined && new RegExp(ch.rejectOutput, "m").test(out)) {
        return resolve({ status: "fail", detail: `\`${ch.run}\` output matches /${ch.rejectOutput}/, which must not appear`, output: tail(out) });
      }
      resolve({ status: "pass", detail: `\`${ch.run}\` exited ${code}`, output: tail(out, 1500) });
    });
  });
}

async function httpCheck(ch, ctx) {
  let server = null;
  let serverOut = "";
  try {
    if (ch.start) {
      server = spawnShell(ch.start, path.resolve(ctx.root, ch.cwd ?? "."), ch.env);
      server.stdout.on("data", (d) => (serverOut = (serverOut + d).slice(-20_000)));
      server.stderr.on("data", (d) => (serverOut = (serverOut + d).slice(-20_000)));
      const readyUrl = ch.readyUrl ?? ch.url;
      const deadline = Date.now() + (ch.readyTimeoutSec ?? 60) * 1000;
      let ready = false;
      while (Date.now() < deadline) {
        if (server.exitCode !== null) {
          return { status: "fail", detail: `server \`${ch.start}\` exited (${server.exitCode}) before becoming ready`, output: tail(serverOut) };
        }
        try {
          await fetch(readyUrl, { signal: AbortSignal.timeout(2000) });
          ready = true;
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      if (!ready) return { status: "fail", detail: `server never answered at ${readyUrl}`, output: tail(serverOut) };
    }
    let res;
    try {
      res = await fetch(ch.url, {
        method: ch.method ?? "GET",
        headers: ch.headers,
        body: ch.body === undefined ? undefined : typeof ch.body === "string" ? ch.body : JSON.stringify(ch.body),
        signal: AbortSignal.timeout((ch.timeoutSec ?? 15) * 1000),
        redirect: "manual",
      });
    } catch (e) {
      return { status: "fail", detail: `${ch.method ?? "GET"} ${ch.url} failed: ${e.cause?.code ?? e.message}`, output: tail(serverOut) };
    }
    const body = await res.text();
    if (res.status !== ch.expectStatus) {
      return { status: "fail", detail: `${ch.method ?? "GET"} ${ch.url} returned ${res.status}, expected ${ch.expectStatus}`, output: tail(body, 1500) };
    }
    if (ch.bodyContains !== undefined && !body.includes(ch.bodyContains)) {
      return { status: "fail", detail: `response body does not contain ${JSON.stringify(ch.bodyContains)}`, output: tail(body, 1500) };
    }
    if (ch.bodyMatches !== undefined && !new RegExp(ch.bodyMatches, "m").test(body)) {
      return { status: "fail", detail: `response body does not match /${ch.bodyMatches}/`, output: tail(body, 1500) };
    }
    return { status: "pass", detail: `${ch.method ?? "GET"} ${ch.url} returned ${res.status}` };
  } finally {
    if (server) await stopTree(server);
  }
}
