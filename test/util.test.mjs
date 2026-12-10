import { test } from "node:test";
import assert from "node:assert/strict";
import { findOnWindowsPath, spawnPlan } from "../forge/lib/util.mjs";

const NPM = "C:\\Users\\me\\AppData\\Roaming\\npm";
const env = { PATH: `C:\\Windows\\system32;"${NPM}"`, PATHEXT: ".COM;.EXE;.BAT;.CMD", ComSpec: "C:\\Windows\\system32\\cmd.exe" };
const files = new Set([`${NPM}\\opencode.cmd`, "C:\\Windows\\system32\\git.exe", "C:\\tools\\oc\\opencode.exe"]);
const exists = (p) => files.has(p);

test("Windows: finds npm .cmd shims and .exe files through PATH and PATHEXT", () => {
  assert.equal(findOnWindowsPath("opencode", { env, exists }), `${NPM}\\opencode.cmd`);
  assert.equal(findOnWindowsPath("git", { env, exists }), "C:\\Windows\\system32\\git.exe");
  assert.equal(findOnWindowsPath("C:\\tools\\oc\\opencode", { env, exists }), "C:\\tools\\oc\\opencode.exe");
  assert.equal(findOnWindowsPath("C:\\tools\\oc\\opencode.exe", { env, exists }), "C:\\tools\\oc\\opencode.exe");
  assert.equal(findOnWindowsPath("missing", { env, exists }), null);
});

test("Windows: .cmd shims run through cmd.exe, .exe files run directly", () => {
  const shim = spawnPlan("opencode", ["debug", "agent", "forge-builder"], { platform: "win32", env, exists });
  assert.equal(shim.file, env.ComSpec);
  assert.deepEqual(shim.args, ["/d", "/s", "/c", `"${NPM}\\opencode.cmd debug agent forge-builder"`]);
  assert.equal(shim.extra.windowsVerbatimArguments, true);
  const spaced = spawnPlan("opencode", ["run", "a b \"c\""], { platform: "win32", env, exists });
  assert.equal(spaced.args[3], `"${NPM}\\opencode.cmd run "a b ""c""""`);
  assert.deepEqual(spawnPlan("git", ["--version"], { platform: "win32", env, exists }),
    { file: "C:\\Windows\\system32\\git.exe", args: ["--version"], extra: {} });
  // Not found: left to spawnSync, which reports ENOENT as before.
  assert.equal(spawnPlan("missing", [], { platform: "win32", env, exists }).file, "missing");
});

test("other platforms are unchanged", () => {
  assert.deepEqual(spawnPlan("opencode", ["models"], { platform: "linux", env, exists }), { file: "opencode", args: ["models"], extra: {} });
});
