import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { runCheck } from "../forge/lib/checks.mjs";
import { tmpDir } from "./helpers.mjs";

const run = (check, root) => runCheck({ id: "C1", description: "d", check }, { root, defaultTimeoutSec: 30 });

test("command checks: exit code, expected output, timeout", async () => {
  const root = tmpDir();
  assert.equal((await run({ type: "command", run: "exit 0", expectExit: 0 }, root)).status, "pass");
  const bad = await run({ type: "command", run: "echo boom >&2; exit 3", expectExit: 0 }, root);
  assert.equal(bad.status, "fail");
  assert.match(bad.detail, /exited 3, expected 0/);
  assert.match(bad.output, /boom/);
  assert.equal((await run({ type: "command", run: "exit 2", expectExit: 2 }, root)).status, "pass");
  assert.equal((await run({ type: "command", run: "echo 'Passed: 4'", expectExit: 0, expectOutput: "Passed: \\d+" }, root)).status, "pass");
  assert.equal((await run({ type: "command", run: "echo nope", expectExit: 0, expectOutput: "Passed" }, root)).status, "fail");
  const t0 = Date.now();
  const slow = await run({ type: "command", run: "sleep 30", expectExit: 0, timeoutSec: 1 }, root);
  assert.equal(slow.status, "fail");
  assert.match(slow.detail, /timed out/);
  assert.ok(Date.now() - t0 < 10_000, "the process tree is killed promptly");
});

test("file checks", async () => {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/a.ts"), "export const answer = 42;\n");
  assert.equal((await run({ type: "file_exists", path: "src/a.ts" }, root)).status, "pass");
  assert.equal((await run({ type: "file_exists", path: "src/b.ts" }, root)).status, "fail");
  assert.equal((await run({ type: "file_absent", path: "src/b.ts" }, root)).status, "pass");
  assert.equal((await run({ type: "file_contains", path: "src/a.ts", pattern: "answer = \\d+" }, root)).status, "pass");
  assert.equal((await run({ type: "file_contains", path: "src/a.ts", pattern: "question" }, root)).status, "fail");
  assert.equal((await run({ type: "file_not_contains", path: "src/a.ts", pattern: "console\\.log" }, root)).status, "pass");
  assert.equal((await run({ type: "file_contains", path: "missing.ts", pattern: "x" }, root)).status, "fail");
});

test("review checks are left pending for the verifier", async () => {
  assert.equal((await run({ type: "review" }, tmpDir())).status, "pending");
});

async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

test("http check starts the server, asserts status/body, then stops the server", async () => {
  const root = tmpDir();
  const port = await freePort();
  fs.writeFileSync(
    path.join(root, "server.cjs"),
    `require("http").createServer((q, r) => { if (q.url === "/health") { r.end('{"ok":true}'); } else { r.statusCode = 404; r.end("nope"); } }).listen(${port});`,
  );
  const start = `node server.cjs`;
  const ok = await run({ type: "http", url: `http://127.0.0.1:${port}/health`, method: "GET", expectStatus: 200, bodyContains: '"ok":true', start, readyTimeoutSec: 15 }, root);
  assert.equal(ok.status, "pass", ok.detail);
  const missing = await run({ type: "http", url: `http://127.0.0.1:${port}/missing`, method: "GET", expectStatus: 200, start, readyUrl: `http://127.0.0.1:${port}/health`, readyTimeoutSec: 15 }, root);
  assert.equal(missing.status, "fail");
  assert.match(missing.detail, /returned 404, expected 200/);
  // The server from the previous checks is gone: nothing answers any more.
  const down = await run({ type: "http", url: `http://127.0.0.1:${port}/health`, method: "GET", expectStatus: 200 }, root);
  assert.equal(down.status, "fail");
});

test("http check fails fast when the server process dies", async () => {
  const port = await freePort();
  const r = await run({ type: "http", url: `http://127.0.0.1:${port}/`, method: "GET", expectStatus: 200, start: "echo crashing; exit 1", readyTimeoutSec: 20 }, tmpDir());
  assert.equal(r.status, "fail");
  assert.match(r.detail, /exited \(1\) before becoming ready/);
});
