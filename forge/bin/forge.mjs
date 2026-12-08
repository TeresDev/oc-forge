#!/usr/bin/env node
// Forge runtime CLI — the deterministic half of Forge. OpenCode agents call this through their
// shell tool; every state change, check and ranking decision happens here, not in a prompt.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "../lib/args.mjs";
import { FORGE_HOME, loadConfig } from "../lib/config.mjs";
import { findRepoRoot } from "../lib/git.mjs";
import { formatValidation, validatePlan } from "../lib/plan.mjs";
import * as R from "../lib/run.mjs";
import * as V from "../lib/review.mjs";
import { writeReport } from "../lib/report.mjs";
import { sync, syncAbort, syncContinue, syncStatus } from "../lib/sync.mjs";
import { ForgeError, getPath, readJson } from "../lib/util.mjs";

const HELP = `forge — Forge for OpenCode runtime

RUNS
  forge run new --goal "<idea>"            create a run; prints runId and where the plan goes
  forge run list | status [runId] | current
  forge run resume [runId]                 requeue tasks a crashed session left in flight
  forge run verify [runId]                 run the plan's run-level acceptance checks
  forge run finish [runId]                 compute final status and write the report
  forge run report [runId]                 (re)write .forge/runs/<id>/report.md

PLANS
  forge plan validate <runId|file>         schema + granularity rules (exit 1 when invalid)
  forge plan accept [runId] [--allow-dirty] lock the plan, create the run branch
  forge plan amend <runId> <tasks.json> [--dry-run]   append tasks to an accepted plan
  forge plan show [runId]

TASKS
  forge task next [runId]                  what to do next: build | commit | wait | complete | blocked
  forge task start <runId> <taskId>        mark building, write the builder brief, print it
  forge task brief <runId> <taskId>        print the current brief
  forge task check <runId> <taskId>        dry-run verification (for builders; records nothing)
  forge task verify <runId> <taskId>       official verification (machine checks + scope)
  forge task judge <runId> <taskId> <criterionId> pass|fail --reason "..."
  forge task verdict <runId> <taskId>      close verification → commit | retry | blocked
  forge task commit <runId> <taskId>       commit the task's in-scope changes
  forge task fail <runId> <taskId> --reason "..."
  forge task reset <runId> <taskId>

REVIEWS
  forge review init --pr <id|url> [--project P] [--repo R]   review an Azure DevOps PR
  forge review init --run <runId>                            review a Forge run's changes
  forge review prepare <reviewId> [--source-ref R --target-ref R --source-commit S --target-commit S] [--no-fetch]
  forge review add <reviewId> --lens standards|consistency|risk [--file f.json]  (else JSON on stdin)
  forge review rank <reviewId> [--existing threads.json] [--allow-missing]
  forge review record <reviewId> <fingerprint|summary> <threadId|failed:reason>
  forge review to-tasks <reviewId> [--max-priority P1]
  forge review show <reviewId> | list

BRANCH SYNC
  forge sync [--base main|master] [--remote origin]
      stash (incl. untracked) → checkout base → pull (fast-forward) → checkout feature
      → merge base → unstash. Stops safely on conflicts.
  forge sync --continue | --abort | --status

CONFIG
  forge config show | get <key> | path
  forge doctor
  forge models [--model provider/model] [--planner provider/model|inherit]   re-render agents

Add --json to most commands for machine-readable output.`;

const out = (v) => process.stdout.write((typeof v === "string" ? v : JSON.stringify(v, null, 2)) + "\n");

function projectRoot(flags) {
  const start = path.resolve(flags.cwd ? String(flags.cwd) : process.cwd());
  return findRepoRoot(start) ?? start;
}

function readStdin() {
  if (process.stdin.isTTY) throw new ForgeError("Expected JSON on stdin (pipe it, or use a heredoc), or pass --file.");
  return fs.readFileSync(0, "utf8");
}

async function main(argv) {
  const { _: pos, flags } = parseArgs(argv, { booleans: ["json", "allow-dirty", "allow-missing", "no-fetch", "help", "dry-run", "continue", "abort", "status"] });
  const [group, cmd, ...rest] = pos;
  if (!group || flags.help || group === "help") return out(HELP);
  const root = projectRoot(flags);
  const cfg = loadConfig(root);
  const json = Boolean(flags.json);

  switch (`${group} ${cmd ?? ""}`.trim()) {
    // ------------------------------------------------------------ run
    case "run new": {
      const goal = flags.goal ?? rest.join(" ");
      const r = R.newRun(root, goal);
      const rel = (p) => path.relative(root, p).split(path.sep).join("/");
      return out({ runId: r.runId, runDir: rel(r.runDir), planPath: rel(r.planPath), next: "Have forge-planner write the plan to planPath, then `forge plan accept`." });
    }
    case "run list": {
      const runs = R.listRuns(root);
      if (json) return out(runs.map(({ runId, status, goal, createdAt }) => ({ runId, status, goal, createdAt })));
      return out(runs.length ? runs.map((r) => `${r.runId}  ${r.status.padEnd(9)}  ${r.goal}`).join("\n") : "No runs yet.");
    }
    case "run current":
      return out(R.resolveRunId(root));
    case "run status": {
      const id = R.resolveRunId(root, rest[0], { anyStatus: true });
      return out(json ? R.loadState(root, id) : R.statusText(root, id));
    }
    case "run resume": {
      const id = R.resolveRunId(root, rest[0]);
      const { reset } = R.resumeRun(root, id);
      return out({ runId: id, requeued: reset, next: R.nextAction(root, id, cfg) });
    }
    case "run verify": {
      const id = R.resolveRunId(root, rest[0]);
      const results = await R.verifyRun(root, id, cfg);
      const failed = results.filter((r) => r.status === "fail");
      out({ runId: id, status: failed.length ? "fail" : "pass", results });
      return failed.length ? 1 : 0;
    }
    case "run finish": {
      const id = R.resolveRunId(root, rest[0]);
      const state = R.finishRun(root, id);
      return out({ runId: id, status: state.status, report: writeReport(root, id) });
    }
    case "run report": {
      const id = R.resolveRunId(root, rest[0], { anyStatus: true });
      return out({ report: writeReport(root, id) });
    }
    case "run set-status": {
      const id = R.resolveRunId(root, rest[0]);
      const status = String(flags.status ?? "");
      if (!["building", "reviewing", "fixing", "abandoned"].includes(status)) throw new ForgeError("--status must be building|reviewing|fixing|abandoned");
      R.setRunStatus(root, id, status);
      return out({ runId: id, status });
    }

    // ------------------------------------------------------------ plan
    case "plan validate": {
      const target = rest[0] ?? R.resolveRunId(root);
      const file = fs.existsSync(path.resolve(root, target)) && target.endsWith(".json") ? path.resolve(root, target) : R.planPath(root, target);
      const result = validatePlan(readJson(file), cfg);
      if (json) out({ valid: result.errors.length === 0, errors: result.errors, warnings: result.warnings });
      else out(formatValidation(result));
      return result.errors.length ? 1 : 0;
    }
    case "plan accept": {
      const id = R.resolveRunId(root, rest[0]);
      const { state, warnings } = R.acceptPlan(root, id, cfg, { allowDirty: Boolean(flags["allow-dirty"]) });
      return out({ runId: id, status: state.status, branch: state.branch, baseSha: state.baseSha, tasks: Object.keys(state.tasks), warnings, next: R.nextAction(root, id, cfg) });
    }
    case "plan amend": {
      const [id, file] = need(rest, 2, "forge plan amend <runId> <tasks.json> [--dry-run]");
      const r = R.amendPlan(root, id, readJson(path.resolve(root, file)), cfg, { dryRun: Boolean(flags["dry-run"]) });
      return out({ runId: id, ...r, ...(flags["dry-run"] ? {} : { next: R.nextAction(root, id, cfg) }) });
    }
    case "plan show": {
      const id = R.resolveRunId(root, rest[0]);
      return out(R.loadPlan(root, id));
    }

    // ------------------------------------------------------------ task
    case "task next": {
      const id = R.resolveRunId(root, rest[0]);
      return out({ runId: id, ...R.nextAction(root, id, cfg) });
    }
    case "task start": {
      const [id, taskId] = need(rest, 2, "forge task start <runId> <taskId>");
      const r = R.startTask(root, id, taskId, cfg);
      if (json) return out(r);
      return out(`BRIEF: ${r.briefPath} (attempt ${r.attempt})\n\nGive forge-builder this exact prompt: "Execute the Forge task brief at ${r.briefPath}"\n\n${r.brief}`);
    }
    case "task brief": {
      const [id, taskId] = need(rest, 2, "forge task brief <runId> <taskId>");
      const ts = R.loadState(root, id).tasks[taskId];
      if (!ts?.brief) throw new ForgeError(`Task ${taskId} has no brief yet; start it first.`);
      return out(fs.readFileSync(path.join(root, ts.brief), "utf8"));
    }
    case "task check":
    case "task verify": {
      const [id, taskId] = need(rest, 2, `forge ${group} ${cmd} <runId> <taskId>`);
      const r = await R.verifyTask(root, id, taskId, cfg, { record: cmd === "verify" });
      const results = r.verification.results.map(({ id: cid, type, status, detail, output }) => ({ id: cid, type, status, detail, ...(status === "fail" && output ? { output } : {}) }));
      const summary = { task: taskId, mechanical: r.mechanical, failedChecks: r.failedChecks, scopeProblems: r.scopeProblems, pendingReview: r.pendingReview, results, changedFiles: r.verification.scope.changed };
      if (cmd === "verify") {
        summary.next = r.pendingReview.length
          ? `Judge each pending review criterion with \`forge task judge ${id} ${taskId} <criterionId> pass|fail --reason "..."\`, then \`forge task verdict ${id} ${taskId}\`.`
          : `Run \`forge task verdict ${id} ${taskId}\`.`;
      }
      out(summary);
      return r.mechanical === "pass" ? 0 : 1;
    }
    case "task judge": {
      const [id, taskId, criterionId, verdict] = need(rest, 4, "forge task judge <runId> <taskId> <criterionId> pass|fail --reason \"...\"");
      if (!["pass", "fail"].includes(verdict)) throw new ForgeError("Verdict must be `pass` or `fail`.");
      return out(R.judgeCriterion(root, id, taskId, criterionId, verdict === "pass", flags.reason));
    }
    case "task verdict": {
      const [id, taskId] = need(rest, 2, "forge task verdict <runId> <taskId>");
      return out({ task: taskId, ...R.verdictTask(root, id, taskId, cfg) });
    }
    case "task commit": {
      const [id, taskId] = need(rest, 2, "forge task commit <runId> <taskId>");
      return out({ task: taskId, ...R.commitTask(root, id, taskId, cfg), next: R.nextAction(root, id, cfg) });
    }
    case "task fail": {
      const [id, taskId] = need(rest, 2, "forge task fail <runId> <taskId> --reason \"...\"");
      return out({ task: taskId, ...R.failTask(root, id, taskId, flags.reason, cfg) });
    }
    case "task reset": {
      const [id, taskId] = need(rest, 2, "forge task reset <runId> <taskId>");
      return out({ task: taskId, ...R.resetTask(root, id, taskId) });
    }

    // ------------------------------------------------------------ review
    case "review init": {
      const r = V.initReview(root, {
        pr: flags.pr === true ? undefined : flags.pr,
        runId: flags.run === true ? undefined : flags.run,
        project: flags.project,
        repo: flags.repo,
        org: flags.org,
      });
      const m = r.meta;
      return out({
        reviewId: m.reviewId,
        reviewDir: r.reviewDir,
        mode: m.mode,
        pr: m.pr,
        next:
          m.mode === "pr"
            ? `Fetch PR ${m.pr.id} with the Azure DevOps MCP tool (repo_pull_request action=get), save its raw output to ${r.reviewDir}/pr.json, then \`forge review prepare ${m.reviewId}\`.`
            : `If an Azure DevOps PR exists for the run branch, save its get-pull-request output to ${r.reviewDir}/pr.json. Then \`forge review prepare ${m.reviewId}\`.`,
      });
    }
    case "review prepare": {
      const [id] = need(rest, 1, "forge review prepare <reviewId>");
      return out(
        V.prepareReview(root, id, cfg, {
          sourceRef: str(flags["source-ref"]),
          targetRef: str(flags["target-ref"]),
          sourceCommit: str(flags["source-commit"]),
          targetCommit: str(flags["target-commit"]),
          base: str(flags.base),
          noFetch: Boolean(flags["no-fetch"]),
        }),
      );
    }
    case "review add": {
      const [id] = need(rest, 1, "forge review add <reviewId> --lens <lens>");
      const text = flags.file ? fs.readFileSync(path.resolve(root, String(flags.file)), "utf8") : readStdin();
      return out(V.addFindings(root, id, String(flags.lens ?? ""), text));
    }
    case "review rank": {
      const [id] = need(rest, 1, "forge review rank <reviewId>");
      const existingFile = flags.existing ? path.resolve(root, String(flags.existing)) : path.join(root, ".forge", "reviews", id, "existing-threads.json");
      const existingText = fs.existsSync(existingFile) ? fs.readFileSync(existingFile, "utf8") : "";
      return out(V.rankReview(root, id, cfg, { existingText, allowMissing: Boolean(flags["allow-missing"]) }));
    }
    case "review record": {
      const [id, fp, result] = need(rest, 3, "forge review record <reviewId> <fingerprint|summary> <threadId|failed:reason>");
      return out(V.recordPost(root, id, fp, result));
    }
    case "review to-tasks": {
      const [id] = need(rest, 1, "forge review to-tasks <reviewId>");
      return out(V.findingsToTasks(root, id, cfg, { maxPriority: str(flags["max-priority"]) ?? cfg.review.autoFixUpTo }));
    }
    case "review show": {
      const id = rest[0] ?? V.latestReviewId(root);
      const meta = V.loadMeta(root, id);
      if (json) return out(meta);
      const summary = path.join(root, ".forge", "reviews", id, "summary.md");
      return out(fs.existsSync(summary) ? fs.readFileSync(summary, "utf8") : JSON.stringify(meta, null, 2));
    }
    case "review list":
      return out(V.listReviews(root).map(({ reviewId, mode, status, verdict, counts }) => ({ reviewId, mode, status, verdict, counts })));

    // ------------------------------------------------------------ branch sync
    case "sync": {
      const r = flags.continue ? syncContinue(root) : flags.abort ? syncAbort(root) : flags.status ? syncStatus(root) : sync(root, { base: str(flags.base), remote: str(flags.remote) });
      out(r);
      return ["merge-conflict", "stash-conflict"].includes(r.status) ? 1 : 0;
    }

    // ------------------------------------------------------------ config & install
    case "config show":
      return out({ sources: cfg.__sources, config: cfg });
    case "config get":
      return out(JSON.stringify(getPath(cfg, need(rest, 1, "forge config get <key>")[0]) ?? null));
    case "config path":
      return out({ install: path.join(FORGE_HOME, "forge.json"), project: path.join(root, "forge.json") });
    case "doctor": {
      const { doctor } = await import("../lib/install.mjs");
      const report = doctor({ root, home: FORGE_HOME });
      out(report.text);
      return report.ok ? 0 : 1;
    }
    case "models": {
      const { reconfigureModels } = await import("../lib/install.mjs");
      return out(reconfigureModels({ home: FORGE_HOME, model: str(flags.model), planner: str(flags.planner) }));
    }
    default:
      throw new ForgeError(`Unknown command "${pos.join(" ")}". Run \`forge help\`.`);
  }
}

function need(list, n, usage) {
  if (list.length < n || list.slice(0, n).some((x) => !x)) throw new ForgeError(`Usage: ${usage}`);
  return list;
}
function str(v) {
  return typeof v === "string" && v ? v : undefined;
}

main(process.argv.slice(2))
  // exitCode (not process.exit) so piped stdout is fully flushed before the process ends.
  .then((code) => (process.exitCode = typeof code === "number" ? code : 0))
  .catch((e) => {
    if (e instanceof ForgeError) {
      process.stderr.write(`forge: ${e.message}\n`);
      process.exitCode = e.exitCode ?? 1;
      return;
    }
    process.stderr.write(`forge: internal error: ${e.stack ?? e}\n`);
    process.exitCode = 2;
  });
