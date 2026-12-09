#!/usr/bin/env node
// A stand-in for the `opencode` binary in unit tests: answers --version, models, `debug config` and `debug skill`
// from the files in the project, roughly like OpenCode 1.x. Behaviour switches (env):
//   FAKE_OC_BROKEN=1          config fails to load (before and after install)
//   FAKE_OC_BREAK_ON=<file>   config fails to load once <cwd>/<file> exists (simulates a file OpenCode rejects)
//   FAKE_OC_EXTRA_AGENT=name  an agent defined somewhere the installer can't see (e.g. remote org config)
//   FAKE_OC_FORMAT=v1|v2      which agent permission format this "OpenCode" applies (default v1)
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2).join(" ");
const cwd = process.env.PWD || process.cwd();
const fm = (file) => {
  const m = fs.readFileSync(file, "utf8").match(/^---\n([\s\S]*?)\n---/);
  const d = m?.[1].match(/^description: (.*)$/m)?.[1];
  return { description: d ? (d.startsWith('"') ? JSON.parse(d) : d) : undefined, prompt: fs.readFileSync(file, "utf8").length };
};
const mdDir = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".md")) : []);

if (args === "--version") console.log("1.19.6");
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
