#!/usr/bin/env node
// A stand-in for the `opencode` binary in unit tests: answers --version, models, `debug config` and `debug skill`
// from the files in the project, roughly like OpenCode 1.x. Behaviour switches (env):
//   FAKE_OC_BROKEN=1          config fails to load (before and after install)
//   FAKE_OC_BREAK_ON=<file>   config fails to load once <cwd>/<file> exists (simulates a file OpenCode rejects)
//   FAKE_OC_EXTRA_AGENT=name  an agent defined somewhere the installer can't see (e.g. remote org config)
//   FAKE_OC_FORMAT=v1|v2      which agent permission format this "OpenCode" applies (default v1)
import fs from "node:fs";
import path from "node:path";

//   FAKE_OC_VERSION=2         behave like OpenCode 2.x: `opencode v2.5.1`, `debug config` lists config sources,
//                             `debug agents` lists agents, no `debug skill`; every command needs --standalone here
let args = process.argv.slice(2).join(" ");
const V2 = process.env.FAKE_OC_VERSION === "2";
if (V2 && args !== "--version") {
  if (!/ --standalone$/.test(args)) {
    console.error("Error: Server process exited with code 1");
    process.exit(1);
  }
  args = args.replace(/ --standalone$/, "");
}
const cwd = process.env.PWD || process.cwd();
const fm = (file) => {
  const m = fs.readFileSync(file, "utf8").match(/^---\n([\s\S]*?)\n---/);
  const d = m?.[1].match(/^description: (.*)$/m)?.[1];
  return { description: d ? (d.startsWith('"') ? JSON.parse(d) : d) : undefined, prompt: fs.readFileSync(file, "utf8").length };
};
const mdDir = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".md")) : []);

const broken = () => process.env.FAKE_OC_BROKEN || (process.env.FAKE_OC_BREAK_ON && fs.existsSync(path.join(cwd, process.env.FAKE_OC_BREAK_ON)));
const v2Rules = (text) => [...text.matchAll(/- \{ action: "([^"]+)", resource: ("(?:[^"\\]|\\.)*"), effect: "([^"]+)" \}/g)].map((m) => ({ action: m[1], resource: JSON.parse(m[2]), effect: m[3] }));

if (V2 && args === "--version") console.log("opencode v2.5.1");
else if (V2 && args === "debug config") {
  if (broken()) {
    console.error("Error: Configuration is invalid at somewhere");
    process.exit(1);
  }
  const out = [{ type: "document", path: path.join(process.env.HOME || "/home/t", ".config/opencode/opencode.jsonc"), info: { $schema: "https://opencode.ai/config.json" } }];
  for (const f of ["opencode.json", "opencode.jsonc"]) {
    const file = path.join(cwd, f);
    if (fs.existsSync(file)) out.push({ type: "document", path: file, info: JSON.parse(fs.readFileSync(file, "utf8").replace(/^\s*\/\/.*$/gm, "")) });
  }
  if (fs.existsSync(path.join(cwd, ".opencode"))) out.push({ type: "directory", path: path.join(cwd, ".opencode") });
  console.log(JSON.stringify(out, null, 2));
} else if (V2 && args === "debug agents") {
  if (broken()) process.exit(1);
  const base = [{ action: "*", resource: "*", effect: "allow" }];
  const list = [{ id: "build", name: "Build", description: "The default agent.", mode: "primary", hidden: false, permissions: base }];
  const json = path.join(cwd, "opencode.json");
  if (fs.existsSync(json)) for (const [id, a] of Object.entries(JSON.parse(fs.readFileSync(json, "utf8")).agent ?? {})) list.push({ id, name: id, description: a.description, mode: "all", permissions: base });
  for (const f of mdDir(path.join(cwd, ".opencode/agents"))) {
    const text = fs.readFileSync(path.join(cwd, ".opencode/agents", f), "utf8");
    // 2.x reads both formats; FAKE_OC_FORMAT=v1 simulates a build that ignores `permissions:` arrays.
    const rules = (process.env.FAKE_OC_FORMAT || "v2") === "v2" ? v2Rules(text) : [];
    list.push({ id: f.slice(0, -3), name: f.slice(0, -3), description: fm(path.join(cwd, ".opencode/agents", f)).description, mode: "subagent", permissions: [...base, ...rules] });
  }
  if (process.env.FAKE_OC_EXTRA_AGENT) list.push({ id: process.env.FAKE_OC_EXTRA_AGENT, description: "org agent", permissions: base });
  console.log(JSON.stringify(list, null, 2));
} else if (args === "--version") console.log("1.19.6");
else if (args === "models") console.log("gateway/gpt-6-luna\nanthropic/claude-opus-5-5");
else if (args === "debug config") {
  if (process.env.FAKE_OC_BROKEN || (process.env.FAKE_OC_BREAK_ON && fs.existsSync(path.join(cwd, process.env.FAKE_OC_BREAK_ON)))) {
    console.error("\x1b[91mError: \x1b[0mConfiguration is invalid at somewhere\n↳ Expected number, got \"x\" steps");
    process.exit(1);
  }
  const cfg = { $schema: "https://opencode.ai/config.json", agent: {}, mode: {}, plugin: [], command: {}, username: "t" };
  const json = path.join(cwd, "opencode.json");
  if (fs.existsSync(json)) {
    const j = JSON.parse(fs.readFileSync(json, "utf8"));
    Object.assign(cfg.agent, j.agent ?? {});
    Object.assign(cfg.command, j.command ?? {});
    if (j.mcp) cfg.mcp = j.mcp;
  }
  for (const f of mdDir(path.join(cwd, ".opencode/agents"))) cfg.agent[f.slice(0, -3)] = fm(path.join(cwd, ".opencode/agents", f));
  for (const f of mdDir(path.join(cwd, ".opencode/commands"))) cfg.command[f.slice(0, -3)] = fm(path.join(cwd, ".opencode/commands", f));
  if (process.env.FAKE_OC_EXTRA_AGENT) cfg.agent[process.env.FAKE_OC_EXTRA_AGENT] = { description: "org agent" };
  console.log(JSON.stringify(cfg, null, 2));
} else if (args === "debug skill") {
  const out = [{ name: "customize-opencode", description: "built in", location: "<built-in>" }];
  for (const base of [".claude/skills", ".opencode/skills"]) {
    const dir = path.join(cwd, base);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name, "SKILL.md");
      if (!fs.existsSync(file)) continue;
      const i = out.findIndex((s) => s.name === name);
      const entry = { name, description: fm(file).description, location: file };
      i === -1 ? out.push(entry) : (out[i] = entry);
    }
  }
  console.log(JSON.stringify(out, null, 2));
} else if (args.startsWith("debug agent ")) {
  // Only one agent format is understood (FAKE_OC_FORMAT, default v1); rules in the other format are ignored.
  const name = args.slice("debug agent ".length).trim();
  const file = path.join(cwd, ".opencode/agents", `${name}.md`);
  if (!fs.existsSync(file)) {
    console.error(`agent ${name} not found`);
    process.exit(1);
  }
  const text = fs.readFileSync(file, "utf8");
  const v1 = /\npermission:\n/.test(text) && /"git push\*": deny/.test(text);
  const v2 = /\npermissions:\n/.test(text) && /resource: "git push\*", effect: "deny"/.test(text);
  const understood = (process.env.FAKE_OC_FORMAT || "v1") === "v1" ? v1 : v2;
  const permission = [{ permission: "*", action: "allow", pattern: "*" }];
  if (understood) permission.push({ permission: "bash", pattern: "git push*", action: "deny" });
  console.log(JSON.stringify({ name, ...fm(file), permission }, null, 2));
} else if (args.startsWith("mcp list")) console.log("ado  connected");
else {
  console.error(`fake opencode: unsupported ${args}`);
  process.exit(2);
}
