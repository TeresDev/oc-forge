// Pipeline failure triage: logs saved by the agent from the Azure DevOps pipelines tools are
// scanned deterministically for errors, failed tests and the repo files they point at, then
// classified as build / test / lint / infrastructure / flaky.
import fs from "node:fs";
import path from "node:path";
import { forgeDir } from "./paths.mjs";
import * as G from "./git.mjs";
import { ForgeError, writeJson } from "./util.mjs";

export function ciDir(root, buildId) {
  if (!/^\d+$/.test(String(buildId))) throw new ForgeError(`Build id must be a number, got "${buildId}".`);
  return path.join(forgeDir(root), "ci", String(buildId));
}

export function initCi(root, buildId) {
  G.ensureExcluded(root);
  const dir = ciDir(root, buildId);
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  const rel = path.relative(root, dir).split(path.sep).join("/");
  return { buildId: Number(buildId), dir: rel, buildFile: `${rel}/build.json`, logsDir: `${rel}/logs` };
}

const RULES = [
  { kind: "infrastructure", re: /(agent (?:was|has been) (?:lost|disconnected)|ran longer than the maximum time|The operation was canceled|No space left on device|Could not resolve host|remote name could not be resolved|ECONNRESET|ETIMEDOUT|Service Unavailable|\b(?:502|503|504)\b.*(?:Bad Gateway|Service|Gateway)|TooManyRequests|\b429\b|Unable to load the service index|NU1301|rate limit)/i },
  { kind: "build", re: /(error CS\d{4}|error MSB\d{4}|error NU1\d{3}|error TS\d{4}|Build FAILED|Compilation failed|cannot find symbol|SyntaxError|ModuleNotFoundError|go: .* (?:undefined|cannot)|error\[E\d{4}\])/i },
  { kind: "lint", re: /(eslint|prettier --check|dotnet format|stylecop|SA\d{4}|IDE\d{4}|ruff|flake8|warning(?:s)? treated as error)/i },
  { kind: "test", re: /(Failed\s+[\w.]+\s*\[|Test Run Failed|Total tests:.*Failed: [1-9]|\d+ failing|FAILED (?:tests\/|test_)|AssertionError|Assert\.\w+\(\) Failure|Expected:.*\n?.*Actual:|✕|● .+ › )/i },
];
const ERROR_LINE = /(##\[error\]|\berror\b[: ]|\bFAILED\b|\bFailed\b|Exception|npm ERR!|fatal:|✕|● )/;
const TIMEOUT_IN_TEST = /(timed? ?out|Timeout of \d+ms exceeded|TaskCanceledException|deadlock)/i;

/** Analyse the saved logs of one build. */
export function analyzeCi(root, buildId) {
  const dir = ciDir(root, buildId);
  const logsDir = path.join(dir, "logs");
  if (!fs.existsSync(logsDir)) throw new ForgeError(`Run \`forge ci init ${buildId}\` and save the build logs into ${path.relative(root, logsDir)} first.`);
  const files = fs.readdirSync(logsDir).filter((f) => !f.startsWith("."));
  if (!files.length) throw new ForgeError(`No logs in ${path.relative(root, logsDir)}. Save the content of each failed task's log there (one file per log).`);
  const tracked = new Set(G.git(root, ["ls-files"], { allowFail: true }).stdout.split("\n").filter(Boolean));
  const counts = { infrastructure: 0, build: 0, lint: 0, test: 0 };
  const errors = [];
  const tests = new Set();
  const suspects = new Map();
  let timeouts = 0;
  for (const f of files) {
    const text = fs.readFileSync(path.join(logsDir, f), "utf8");
    for (const raw of text.split("\n")) {
      const line = raw.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s*/, "").trim();
      if (!line) continue;
      let hit = false;
      for (const r of RULES) {
        if (r.re.test(line)) {
          counts[r.kind]++;
          hit = true;
        }
      }
      if ((hit || ERROR_LINE.test(line)) && errors.length < 400) errors.push(line.slice(0, 400));
      const t = line.match(/^\s*Failed\s+([\w.<>`]+)\s*\[/) ?? line.match(/FAILED (tests?\/[\w/.-]+::[\w\[\]-]+)/) ?? line.match(/●\s+(.+?)\s+›\s+(.+)$/);
      if (t) tests.add(t[2] ? `${t[1]} › ${t[2]}` : t[1]);
      if (TIMEOUT_IN_TEST.test(line)) timeouts++;
      for (const m of line.matchAll(/([\w./\\-]+\.(?:cs|ts|tsx|js|jsx|mjs|py|go|java|kt|razor|cshtml|csproj|json|yml|yaml|sql))(?:[(:](\d+))?/g)) {
        let p = m[1].replace(/\\/g, "/");
        // Build agents print absolute paths: map back to a tracked repo path by suffix.
        const match = tracked.has(p) ? p : [...tracked].find((tp) => p.endsWith(`/${tp}`));
        if (!match) continue;
        const s = suspects.get(match) ?? { path: match, lines: new Set(), hits: 0 };
        s.hits++;
        if (m[2]) s.lines.add(Number(m[2]));
        suspects.set(match, s);
      }
    }
  }
  const uniqueErrors = [...new Set(errors)].slice(0, 30);
  let classification = "unknown";
  if (counts.infrastructure && !counts.build && !counts.test) classification = "infrastructure";
  else if (counts.build) classification = "build";
  else if (counts.test) classification = tests.size && timeouts >= tests.size ? "flaky" : "test";
  else if (counts.lint) classification = "lint";
  const fixable = ["build", "test", "lint"].includes(classification);
  const files2 = [...suspects.values()].sort((a, b) => b.hits - a.hits).slice(0, 10).map((s) => ({ path: s.path, lines: [...s.lines].sort((a, b) => a - b).slice(0, 10), hits: s.hits }));
  const goal = fixable
    ? `Fix the ${classification} failure in CI build ${buildId}${tests.size ? ` (failing: ${[...tests].slice(0, 3).join(", ")}${tests.size > 3 ? ", …" : ""})` : ""}${files2.length ? ` around ${files2.slice(0, 3).map((f) => f.path).join(", ")}` : ""}`
    : null;
  const result = {
    buildId: Number(buildId),
    classification,
    fixable,
    signals: counts,
    failedTests: [...tests].slice(0, 50),
    suspectFiles: files2,
    errors: uniqueErrors,
    goal,
    advice: {
      infrastructure: "Not a code problem: re-run the pipeline. If it repeats, check the agent pool / service connection.",
      flaky: "Failures look timing-related. Re-run once; if it passes, record the test as flaky (forge memory note) rather than changing code.",
      unknown: "No recognisable error pattern. Read the errors list and the full logs.",
    }[classification] ?? `Create a Forge run with the suggested goal and plan the fix from the evidence in ${path.relative(root, dir)}.`,
  };
  writeJson(path.join(dir, "analysis.json"), result);
  return result;
}
