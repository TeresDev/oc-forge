#!/usr/bin/env node
// oc-forge — installs Forge into OpenCode (per project or globally) and manages models.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "../forge/lib/args.mjs";
import { FORGE_HOME } from "../forge/lib/config.mjs";
import { findRepoRoot } from "../forge/lib/git.mjs";
import { doctor, install, parseTemplate, readManifest, reconfigureModels, renderAgent, renderCommand, renderSkill, uninstall } from "../forge/lib/install.mjs";
import { ForgeError } from "../forge/lib/util.mjs";

const HELP = `oc-forge — Forge for OpenCode

  oc-forge install [--global | --dir <project>] [--model <provider/model>] [--planner <provider/model|inherit>]
                   [--target auto|v1|v2] [--force]
      Install Forge's agents, commands and runtime.
      --model    model for every Forge agent except the planner (default: auto:luna → the first
                 model in \`opencode models\` whose id contains "luna", i.e. GPT-6 Luna on your gateway)
      --planner  planner model (default: inherit → pick it in the TUI with /models)
      --target   OpenCode file format; auto detects from \`opencode --version\` (1.x → v1, 2.x → v2)

  oc-forge models [--global | --dir <project>] [--model …] [--planner …]   change models and re-render
  oc-forge doctor [--global | --dir <project>]                             check the installation
  oc-forge uninstall [--global | --dir <project>]                          remove generated files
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
  const { _: pos, flags } = parseArgs(argv, { booleans: ["global", "force", "help"] });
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
        force: Boolean(flags.force),
      });
      console.log(`Forge ${m.version} installed (${m.scope}, OpenCode ${m.target}${m.opencodeVersion ? ` — detected ${m.opencodeVersion}` : ""}) in ${m.configRoot}`);
      console.log(`  worker model (all agents except planner): ${m.models.default}`);
      console.log(`  planner model: ${m.models.planner === "inherit" ? "inherit — choose it in the TUI with /models" : m.models.planner}`);
      console.log(`  ${m.files.length} files: ${m.files.join(", ")}`);
      console.log("\nRestart OpenCode, then use /forge <idea>, /forge-plan, /forge-build, /forge-review <PR>, /forge-status, /forge-sync\n(or just ask to “sync my branch with main” — the forge-sync skill handles it).");
      if (m.scope === "project") console.log("Tip: commit .opencode/ so your team gets the same agents (Forge state lives in .forge/, which is git-excluded).");
      return 0;
    }
    case "models": {
      const r = reconfigureModels({ home: homeFor(flags), model: str(flags.model), planner: str(flags.planner) });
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
      console.log(`Removed ${r.removed.length} generated files.${r.configBackup ? ` Your forge.json was saved to ${r.configBackup}.` : ""}`);
      return 0;
    }
    case "render-check":
      return renderCheck();
    default:
      throw new ForgeError(`Unknown command "${cmd}". Run \`oc-forge help\`.`);
  }
}

/** Render every template for both targets; fails on unresolved placeholders or bad headers. */
function renderCheck() {
  const tdir = path.join(FORGE_HOME, "templates");
  const partials = Object.fromEntries(
    fs.readdirSync(path.join(tdir, "partials")).map((f) => [f.slice(0, -3), fs.readFileSync(path.join(tdir, "partials", f), "utf8").trim()]),
  );
  let n = 0;
  for (const target of ["v1", "v2"]) {
    const vars = { FORGE: "node .opencode/forge/bin/forge.mjs", SUBAGENT_TOOL: "x", SUBAGENT_HOWTO: "x", WORKER_MODEL: "gw/luna", PLANNER_MODEL: "inherit" };
    const models = { default: "gw/luna", planner: "inherit" };
    for (const f of fs.readdirSync(path.join(tdir, "agents"))) {
      renderAgent(parseTemplate(fs.readFileSync(path.join(tdir, "agents", f), "utf8"), f), { target, vars, partials, models });
      n++;
    }
    for (const f of fs.readdirSync(path.join(tdir, "commands"))) {
      renderCommand(parseTemplate(fs.readFileSync(path.join(tdir, "commands", f), "utf8"), f), { target, vars, partials });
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
