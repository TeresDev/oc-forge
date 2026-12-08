// Vulnerable dependency scan (dotnet + npm) and a deterministic plan: one small task per package.
import fs from "node:fs";
import path from "node:path";
import { detectCommands } from "./ship.mjs";
import { lenientJson } from "./ado.mjs";
import { planPath } from "./run.mjs";
import { forgeDir } from "./paths.mjs";
import { ForgeError, run, writeJson } from "./util.mjs";

const SEV = ["critical", "high", "moderate", "medium", "low", "info"];
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function find(root, test, depth = 4, rel = "") {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith(".") || ["node_modules", "bin", "obj", "dist", "packages"].includes(e.name)) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory() && depth > 0) out.push(...find(root, test, depth - 1, r));
    else if (e.isFile() && test(e.name)) out.push(r);
  }
  return out;
}

/** Parse `dotnet list package --vulnerable --include-transitive --format json`. */
export function parseDotnetVulnerable(json, root) {
  const out = [];
  for (const p of json?.projects ?? []) {
    const project = path.relative(root, p.path ?? "").split(path.sep).join("/") || p.path;
    for (const fw of p.frameworks ?? []) {
      for (const [list, direct] of [[fw.topLevelPackages, true], [fw.transitivePackages, false]]) {
        for (const pkg of list ?? []) {
          if (!pkg.vulnerabilities?.length) continue;
          const worst = pkg.vulnerabilities.map((v) => String(v.severity).toLowerCase()).sort((a, b) => SEV.indexOf(a) - SEV.indexOf(b))[0];
          out.push({ ecosystem: "nuget", project, package: pkg.id, version: pkg.resolvedVersion, direct, severity: worst, advisories: pkg.vulnerabilities.map((v) => v.advisoryurl), fix: null });
        }
      }
    }
  }
  return dedupe(out);
}

/** Parse `npm audit --json` (npm 7+). */
export function parseNpmAudit(json, dir) {
  const out = [];
  for (const [name, v] of Object.entries(json?.vulnerabilities ?? {})) {
    const fix = typeof v.fixAvailable === "object" ? v.fixAvailable : null;
    out.push({ ecosystem: "npm", project: dir ? `${dir}/package.json` : "package.json", package: name, version: v.range, direct: Boolean(v.isDirect), severity: v.severity, advisories: (v.via ?? []).filter((x) => typeof x === "object").map((x) => x.url).filter(Boolean), fix: fix ? { name: fix.name, version: fix.version, major: Boolean(fix.isSemVerMajor) } : null, fixable: Boolean(v.fixAvailable) });
  }
  return out;
}

function dedupe(list) {
  const seen = new Map();
  for (const v of list) seen.set(`${v.ecosystem}|${v.project}|${v.package}`, v);
  return [...seen.values()];
}

export function scanDeps(root) {
  const results = [];
  const notes = [];
  const targets = find(root, (n) => n.endsWith(".sln"), 1);
  const dotnetTargets = targets.length ? targets : find(root, (n) => n.endsWith(".csproj"));
  for (const t of dotnetTargets) {
    const r = run("dotnet", ["list", t, "package", "--vulnerable", "--include-transitive", "--format", "json"], { cwd: root, timeout: 600_000 });
    if (r.code === 127) {
      notes.push("dotnet SDK not found — skipped .NET projects");
      break;
    }
    const json = lenientJson(r.stdout);
    if (!json) notes.push(`could not read dotnet output for ${t}: ${(r.stderr || r.stdout).trim().split("\n")[0]}`);
    else results.push(...parseDotnetVulnerable(json, root));
  }
  for (const lock of find(root, (n) => n === "package-lock.json")) {
    const dir = path.dirname(lock) === "." ? "" : path.dirname(lock);
    const r = run("npm", ["audit", "--json"], { cwd: path.join(root, dir), timeout: 300_000 });
    const json = lenientJson(r.stdout);
    if (!json) notes.push(`npm audit failed in ${dir || "."}: ${(r.stderr || "").trim().split("\n")[0]}`);
    else results.push(...parseNpmAudit(json, dir));
  }
  const vulns = dedupe(results).sort((a, b) => SEV.indexOf(a.severity) - SEV.indexOf(b.severity));
  writeJson(path.join(forgeDir(root), "deps", "scan.json"), { vulns, notes });
  return { vulnerabilities: vulns, notes };
}

/** Write a plan for `runId` with one upgrade task per vulnerable package (same file → chained). */
export function depsPlan(root, runId, cfg, scan, { minSeverity = "low" } = {}) {
  const cutoff = SEV.indexOf(minSeverity);
  const vulns = scan.vulnerabilities.filter((v) => SEV.indexOf(v.severity) <= (cutoff === -1 ? SEV.length : cutoff));
  if (!vulns.length) throw new ForgeError("No vulnerable dependencies at or above the chosen severity.");
  const cmds = detectCommands(root, cfg);
  const tasks = [];
  const lastFor = new Map();
  for (const v of vulns.slice(0, cfg.plan.maxTasks)) {
    if (v.ecosystem === "npm" && !v.fixable) continue;
    const id = `D${tasks.length + 1}`;
    const file = v.project;
    const dir = path.posix.dirname(file) === "." ? "" : path.posix.dirname(file);
    const base = {
      id,
      kind: "config",
      dependsOn: lastFor.has(file) ? [lastFor.get(file)] : [],
      outOfScope: ["Upgrading any other package", "Code changes unrelated to this package's breaking changes"],
    };
    if (v.ecosystem === "nuget") {
      tasks.push({
        ...base,
        title: `Patch ${v.package} in ${path.posix.basename(file)}`.slice(0, 80),
        objective: `Remove the ${v.severity} vulnerability in ${v.package} ${v.version} from ${file}.`,
        files: { create: [], modify: [file], read: [] },
        instructions: [
          v.direct
            ? `In ${file}, raise the PackageReference for ${v.package} (now ${v.version}) to the lowest version without the advisories below — prefer the same major version.`
            : `${v.package} ${v.version} is transitive. In ${file}, add <PackageReference Include="${v.package}" Version="..."/> pinning the lowest patched version (same major as ${v.version} if one exists).`,
          `Advisories: ${v.advisories.join(" ") || "see dotnet list package --vulnerable"}.`,
          `Run \`dotnet list "${file}" package --vulnerable --include-transitive\` and confirm ${v.package} is no longer listed.`,
          "If the new version has breaking API changes, stop and report BLOCKED rather than changing code.",
        ],
        acceptance: [
          { id: `${id}-AC1`, description: `${v.package} is no longer reported as vulnerable for ${file}`, check: { type: "command", run: `dotnet list "${file}" package --vulnerable --include-transitive`, expectExit: 0, rejectOutput: `>\\s+${reEscape(v.package)}\\s` } },
          { id: `${id}-AC2`, description: `${file} still builds with the upgraded package`, check: { type: "command", run: `dotnet build "${file}" --nologo`, expectExit: 0, timeoutSec: 900 } },
        ],
      });
    } else {
      const target = v.fix?.name === v.package ? `${v.package}@${v.fix.version}` : v.fix ? `${v.fix.name}@${v.fix.version}` : `${v.package}@latest`;
      tasks.push({
        ...base,
        title: `Patch ${v.package} (npm${dir ? ` in ${dir}` : ""})`.slice(0, 80),
        objective: `Remove the ${v.severity} npm audit finding for ${v.package} in ${file}.`,
        files: { create: [], modify: [file], read: [] },
        instructions: [
          `In ${dir || "the repository root"}, run \`npm install ${target}\`${v.fix?.major ? " (this is a semver-major upgrade — check its changelog for breaking changes)" : ""}.`,
          `Run \`npm audit --json\` there and confirm "${v.package}" is gone from "vulnerabilities".`,
          "If the upgrade breaks the build or tests in ways that need code changes, stop and report BLOCKED.",
        ],
        acceptance: [
          { id: `${id}-AC1`, description: `npm audit no longer reports ${v.package}`, check: { type: "command", run: "npm audit --json || true", cwd: dir || undefined, expectExit: 0, rejectOutput: `"name":\\s*"${reEscape(v.package)}"` } },
          ...(cmds.test ? [{ id: `${id}-AC2`, description: "The test suite still passes after the upgrade", check: { type: "command", run: cmds.test, expectExit: 0, timeoutSec: 900 } }] : [{ id: `${id}-AC2`, description: `${file} still lists ${v.package} or its replacement`, check: { type: "file_exists", path: file } }]),
        ],
      });
      // (npm audit exits non-zero while ANY vulnerability remains, hence `|| true`: the check is that
      // this package is gone from the report.)
    }
    lastFor.set(file, id);
  }
  if (!tasks.length) throw new ForgeError("No vulnerability has an automatic fix available.");
  const plan = {
    version: 1,
    goal: `Patch ${tasks.length} vulnerable dependenc${tasks.length === 1 ? "y" : "ies"}`,
    context: { stack: "dependency upgrades", commands: cmds, conventions: ["Upgrade one package per task", "Prefer the smallest version bump that removes the advisory"] },
    acceptance: [cmds.test ? { id: "RUN-1", description: "The full test suite passes after all upgrades", check: { type: "command", run: cmds.test, expectExit: 0, timeoutSec: cfg.plan.maxCheckTimeoutSec } } : { id: "RUN-1", description: "The full build passes after all upgrades", check: { type: "command", run: cmds.build ?? "echo no build command", expectExit: 0, timeoutSec: cfg.plan.maxCheckTimeoutSec } }],
    tasks,
  };
  writeJson(planPath(root, runId), plan);
  return { tasks: tasks.length, skipped: vulns.length - tasks.length, planPath: path.relative(root, planPath(root, runId)) };
}
