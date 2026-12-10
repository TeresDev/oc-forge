#!/usr/bin/env node
// oc-forge — installs Forge into OpenCode (per project or globally) and manages models.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "../forge/lib/args.mjs";
import { FORGE_HOME } from "../forge/lib/config.mjs";
import { findRepoRoot } from "../forge/lib/git.mjs";
import { doctor, install, parseTemplate, readManifest, reconfigureModels, renderAgent, renderCommand, renderGuide, renderSkill, uninstall } from "../forge/lib/install.mjs";
import { ForgeError } from "../forge/lib/util.mjs";

const HELP = `oc-forge — Forge for OpenCode

  oc-forge install [--global | --dir <project>] [--model <provider/model>] [--planner <provider/model|inherit>]
                   [--target auto|v1|v2] [--dry-run] [--share] [--force] [--no-verify]
      Install Forge's agents, commands, skills and runtime. Safe by design: it only adds forge* files, never edits
      opencode.json/providers/MCP/other agents, refuses if a Forge name is already taken in your setup, and checks
      the result with OpenCode itself — if anything of yours changed or OpenCode can't load, it rolls back.
      --model     model for every Forge agent except the planner (default: auto:luna → the first
                  model in \`opencode models\` whose id contains "luna", i.e. GPT-6 Luna on your gateway)
      --planner   planner model (default: inherit → pick it in the TUI with /models)
      --main      model of forge and the agents you talk to (default: inherit → your /models choice)
      --target    OpenCode file format; auto detects from \`opencode --version\` (1.x → v1, 2.x → v2)
      --dry-run   show exactly what would be added/changed and any name clashes; write nothing
      --share     don't add the generated files to .git/info/exclude (use when the team should commit .opencode/)
      --force     back up and replace files of yours at Forge's exact paths (uninstall restores them)
      --no-verify skip the before/after check with OpenCode (not recommended)
      --ado       how Forge reaches Azure DevOps: mcp (an Azure DevOps MCP server, default) or skills (your own
                  CLI skills in OpenCode, e.g. wrapping \`az\`; Forge's Azure DevOps agents may then run \`az\`)
      --ado-skill comma-separated skill names to use in skills mode (default: any skill mentioning Azure DevOps)

  oc-forge models [--global | --dir <project>] [--model …] [--planner …] [--ado …] [--ado-skill …]
                                                                           change models / Azure DevOps access, re-render
  oc-forge doctor [--global | --dir <project>]                             check the installation
  oc-forge uninstall [--global | --dir <project>]                          remove everything Forge added
  oc-forge render-check                                                    render every template (CI)`;

function homeFor(flags) {
  if (flags.global) {
    const base = process.env.OPENCODE_CONFIG_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode");
    return path.join(path.resolve(base), "forge");
  }
  const dir = path.resolve(String(flags.dir ?? (findRepoRoot(process.cwd()) || process.cwd())));
  return path.join(dir, ".opencode", "forge");
}

function main(argv) {
  const { _: pos, flags } = parseArgs(argv, { booleans: ["global", "force", "help", "dry-run", "share", "no-verify"] });
  const cmd = pos[0];
  const str = (v) => (typeof v === "string" && v ? v : undefined);
  switch (cmd) {
    case undefined:
    case "help":
      console.log(HELP);
      return 0;
    case "install": {
      const dir = flags.global ? undefined : path.resolve(String(flags.dir ?? (findRepoRoot(process.cwd()) || process.cwd())));
      const m = install({
        scope: flags.global ? "global" : "project",
        dir,
        target: str(flags.target) ?? "auto",
        model: str(flags.model),
        planner: str(flags.planner),
        main: str(flags.main),
        force: Boolean(flags.force),
        dryRun: Boolean(flags["dry-run"]),
        share: Boolean(flags.share),
        verify: !flags["no-verify"],
        adoVia: str(flags.ado),
        adoSkills: str(flags["ado-skill"])?.split(",").map((x) => x.trim()).filter(Boolean),
      });
      printInstall(m);
      return m.dryRun && m.plan.clashes.length ? 1 : 0;
    }
    case "models": {
      const skills = str(flags["ado-skill"])?.split(",").map((x) => x.trim()).filter(Boolean);
      const ado = str(flags.ado) || skills ? { ...(str(flags.ado) ? { via: str(flags.ado) } : {}), ...(skills ? { skills } : {}) } : undefined;
      const r = reconfigureModels({ home: homeFor(flags), model: str(flags.model), planner: str(flags.planner), main: str(flags.main), ado });
      console.log(JSON.stringify(r, null, 2));
      return 0;
    }
    case "doctor": {
      const home = homeFor(flags);
      const m = readManifest(home);
      const root = flags.global ? findRepoRoot(process.cwd()) : m?.projectDir ?? findRepoRoot(process.cwd());
      const r = doctor({ root, home });
      console.log(r.text);
      return r.ok ? 0 : 1;
    }
    case "uninstall": {
      const r = uninstall({ scope: flags.global ? "global" : "project", dir: flags.dir ? String(flags.dir) : findRepoRoot(process.cwd()) || process.cwd() });
      console.log(`Removed ${r.removed.length} generated files and Forge's runtime.`);
      if (r.restored.length) console.log(`Restored your own files that --force had replaced: ${r.restored.join(", ")}`);
      if (r.configBackup) console.log(`Your Forge settings were saved to ${r.configBackup} (outside the project); a later install picks them up again.`);
      return 0;
    }
    case "render-check":
      return renderCheck();
    default:
      throw new ForgeError(`Unknown command "${cmd}". Run \`oc-forge help\`.`);
  }
}

function printInstall(m) {
  const p = m.plan;
  const list = (label, items) => items.length && console.log(`  ${label} (${items.length}): ${items.join(", ")}`);
  if (m.dryRun) console.log(`Dry run — nothing was written. Forge would install into ${m.configRoot} (${m.scope}, OpenCode ${m.target}${m.opencodeVersion ? ` — detected ${m.opencodeVersion}` : ""}):`);
  else console.log(`Forge ${m.version} installed (${m.scope}, OpenCode ${m.target}${m.opencodeVersion ? ` — detected ${m.opencodeVersion}` : ""}) in ${m.configRoot}`);
  list("new files", p.create);
  list("updated Forge files", p.update);
  if (p.unchanged.length) console.log(`  unchanged Forge files: ${p.unchanged.length}`);
  list("YOUR files backed up to forge/backup/ and replaced (--force)", p.replace);
  list("old Forge files removed", p.stale);
  console.log(`  plus Forge's runtime in ${path.join(m.configRoot, "forge")}/`);
  console.log("  not touched: opencode.json, providers, MCP servers, plugins, and every agent/command/skill that isn't Forge's");
  if (m.exclude) console.log(`  kept out of git: ${m.exclude.lines.length === 1 ? m.exclude.lines[0] : `${m.exclude.lines.length} Forge paths`} added to ${m.exclude.file} (not .gitignore) — use --share to commit them instead`);
  if (m.settingsRestoredFrom) console.log(`  your earlier Forge settings were restored from ${m.settingsRestoredFrom}`);
  if (m.azureDevOps?.via === "skills") {
    console.log(`  Azure DevOps: through skills ${m.azureDevOps.skills.join(", ") || "(none found yet — any skill mentioning Azure DevOps)"}`);
    console.log(`  Azure DevOps agents may run: ${m.azureDevOps.commands.join(", ")} (never deletions)`);
  }
  console.log(`  main model (forge and the agents you talk to): ${(m.models.main ?? "inherit") === "inherit" ? "inherit — your /models choice" : m.models.main}`);
  console.log(`  worker model (Forge's subagents except the planner): ${m.models.default}`);
  console.log(`  planner model: ${m.models.planner === "inherit" ? "inherit — choose it in the TUI with /models" : m.models.planner}`);
  if (p.clashes.length) {
    console.log("\nName clashes — a real install would stop here and change nothing:");
    for (const c of p.clashes) console.log(`  - ${c.name}: ${c.where}`);
  }
  if (m.formatNote) console.log(`  note: ${m.formatNote}`);
  if (m.checked === "opencode") console.log(m.dryRun ? "\nOpenCode loads your current setup; the install would be re-checked with it and rolled back on any problem." : "\nChecked with OpenCode: your configuration still loads, Forge's agents/commands/skills are in effect with their permission rules enforced, and nothing of yours changed.");
  else if (m.checked === "opencode-not-found") console.log("\n! OpenCode wasn't found on PATH, so the result couldn't be checked with it. Run `opencode debug config` in the project to confirm it loads.");
  else console.log("\n! The OpenCode check was skipped (--no-verify).");
  if (!m.dryRun) console.log("\nRestart OpenCode, then use /forge <idea>, /forge-review <PR>, /forge-sync … Remove everything with `oc-forge uninstall`.");
}

/** Render every template for both targets; fails on unresolved placeholders or bad headers. */
function renderCheck() {
  const tdir = path.join(FORGE_HOME, "templates");
  const partials = Object.fromEntries(
    fs.readdirSync(path.join(tdir, "partials")).map((f) => [f.slice(0, -3), fs.readFileSync(path.join(tdir, "partials", f), "utf8").trim()]),
  );
  let n = 0;
  for (const [target, via] of [["v1", "mcp"], ["v2", "mcp"], ["v1", "skills"], ["v2", "skills"]]) {
    const vars = { FORGE: "node .opencode/forge/bin/forge.mjs", SUBAGENT_TOOL: "x", SUBAGENT_HOWTO: "x", AWAIT_REPLIES: "x", ADO_SKILLS: "x", WORKER_MODEL: "gw/luna", PLANNER_MODEL: "inherit" };
    const ado = { via, commands: ["az *"] };
    if (via === "skills") partials["ado-tools"] = partials["ado-tools-skills"];
    const models = { default: "gw/luna", planner: "inherit" };
    for (const f of fs.readdirSync(path.join(tdir, "agents"))) {
      renderAgent(parseTemplate(fs.readFileSync(path.join(tdir, "agents", f), "utf8"), f), { target, vars, partials, models, ado });
      n++;
    }
    for (const f of fs.readdirSync(path.join(tdir, "commands"))) {
      renderCommand(parseTemplate(fs.readFileSync(path.join(tdir, "commands", f), "utf8"), f), { target, vars, partials });
      n++;
    }
    for (const f of fs.readdirSync(path.join(tdir, "guides"))) {
      renderGuide(path.join(tdir, "guides", f), vars);
      n++;
    }
    for (const name of fs.readdirSync(path.join(tdir, "skills"))) {
      renderSkill(parseTemplate(fs.readFileSync(path.join(tdir, "skills", name, "SKILL.md"), "utf8"), name), { vars, partials });
      n++;
    }
  }
  console.log(`render-check: ${n} renders OK`);
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  console.error(e instanceof ForgeError ? `oc-forge: ${e.message}` : e.stack);
  process.exitCode = e instanceof ForgeError ? 1 : 2;
}
