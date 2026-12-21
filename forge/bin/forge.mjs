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
import { sync, syncAbort, syncAccept, syncContinue, syncPropose, syncStatus } from "../lib/sync.mjs";
import * as M from "../lib/memory.mjs";
import { importTicket } from "../lib/ticket.mjs";
import * as A from "../lib/address.mjs";
import { describePr, detectCommands, shipCheck } from "../lib/ship.mjs";
import { analyzeCi, initCi } from "../lib/ci.mjs";
import { depsPlan, scanDeps } from "../lib/deps.mjs";
import { releaseNotes } from "../lib/notes.mjs";
import { forgeInvocation, runDir } from "../lib/paths.mjs";
import { collectRunUsage, usageTable } from "../lib/usage.mjs";
import { ForgeError, getPath, readJson, writeJson } from "../lib/util.mjs";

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
  forge plan append <runId>                append a batch of tasks (JSON array on stdin) to a plan being written
  forge plan patch <runId> [--dry-run]     change single tasks/contracts of a plan being written (JSON on stdin), then validate
  forge plan amend <runId> <tasks.json> [--dry-run]   append tasks to an accepted plan
  forge plan revise <runId> <tasks.json> [--dry-run]  rewrite unfinished (pending/failed/blocked) tasks of an accepted plan
  forge plan show [runId] [--task T3 | --contracts]   the plan, one task with its contracts, or the contracts
  forge run usage [runId]                  tokens and cost per agent (from OpenCode's sessions); saved for the report

TASKS
  forge advance [runId] | --goal '<idea>' [--context '…'] | --address <PR id or URL>
  forge answer <runId> [--text '…']        record the user's answer to the questions advance asked (text on stdin)
                                           run every deterministic step and print which agents to launch next
  forge task next [runId] [--start]        what to do next: build | commit | wait | complete | blocked
                                           (--start also starts the tasks it hands out and prints their briefs)
  forge task start <runId> <taskId>        mark building, write the builder brief, print it
  forge task brief <runId> <taskId>        print the current brief
  forge task check <runId> <taskId>        dry-run verification (for builders; remembered so verify can reuse it)
  forge task verify <runId> <taskId>       official verification (machine checks + scope)
  forge task judge <runId> <taskId> <criterionId> pass|fail --reason "..."
  forge task verdict <runId> <taskId>      close verification → commit | retry | blocked
  forge task finish <runId> <taskId>       verify + verdict + commit in one step (needs-review → forge-verifier)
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

WORKFLOWS
  forge run new --goal "…" [--mode idea|ticket|address|ci|deps] [--ticket <id>] [--pr <id>] [--no-branch]
  forge plan critique <runId>                 record the plan critic's verdict (JSON on stdin)
  forge ticket import <runId> [--file f]      work item → ticket.json/ticket.md (ACs to trace)
  forge address start --pr <id|url> · checkout <runId> · threads <runId> · replies <runId> · record <runId> <threadId> <result>
  forge project commands                      detected build/test/lint commands
  forge ship check [--base main] [--skip lint,secrets]   build + test + lint + secret scan
  forge pr describe [--base main]             PR title/description/work items from the branch
  forge ci init <buildId> · ci analyze <buildId>          triage saved pipeline logs
  forge deps scan · deps plan [--run id] [--min-severity high]
  forge notes [--from tag] [--to HEAD]        release notes from history

MEMORY (local Obsidian vault)
  forge memory status                                 which vault, how many notes
  forge memory search "<words>" [--folder F] [--limit N]
  forge memory read "<path | title | [[link]]>" [--full]
  forge memory context --run <runId> | --query "<text>" [--for plan|review]
  forge memory note --title "<t>" [--tags a,b] [--body "..."]  (else body on stdin; writes Forge/<repo>/Notes/)

BRANCH SYNC
  forge sync [--base main|master] [--remote origin]
      stash (incl. untracked) → checkout base → pull (fast-forward) → checkout feature
      → merge base → unstash. Stops safely on conflicts.
  forge sync --continue | --abort | --status
  forge sync --propose                 write base/ours/theirs of each conflicted file for a resolver
  forge sync --accept [file ...]       apply proposals from .forge/sync/proposals/ and git add them

CONFIG
  forge config show | get <key> | path
  forge guide [debugging|tdd|verification]   Forge's working guides (for Forge's agents; list them with no name)
  forge doctor
  forge models [--model provider/model] [--planner provider/model|inherit] [--main provider/model|inherit] [--agent name=model,...]   re-render agents
  forge models --list [--filter text]   current Forge models + the models OpenCode offers, by provider
  forge ado [--via mcp|skills] [--skill name[,name]]   show / change how Forge reaches Azure DevOps (re-renders agents)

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
  const { _: pos, flags } = parseArgs(argv, { booleans: ["json", "allow-dirty", "allow-missing", "no-fetch", "help", "dry-run", "continue", "abort", "status", "full", "propose", "accept", "no-branch", "start"] });
  const [group, cmd, ...rest] = pos;
  if (!group || flags.help || group === "help") return out(HELP);
  const root = projectRoot(flags);
  const cfg = loadConfig(root);
  const json = Boolean(flags.json);

  if (group === "advance") {
    // `forge advance [runId]` or `forge advance --goal '<idea>' [--context '…']` (creates the run first).
    const { advance } = await import("../lib/pilot.mjs");
    let id = cmd;
    if (!id && flags.goal) id = R.newRun(root, String(flags.goal), { context: str(flags.context) }).runId;
    if (!id && flags.address) id = A.startAddress(root, String(flags.address)).runId;
    id = R.resolveRunId(root, id);
    const r = await advance(root, id, cfg);
    out(r);
    return r.stop ? 1 : 0;
  }
  if (group === "answer") {
    const { answerQuestion } = await import("../lib/pilot.mjs");
    const id = R.resolveRunId(root, cmd);
    const text = flags.text !== undefined ? String(flags.text) : flags.file ? fs.readFileSync(path.resolve(root, String(flags.file)), "utf8") : readStdin();
    return out(answerQuestion(root, id, text));
  }
  if (group === "guide") {
    const { parseTemplate, renderGuide } = await import("../lib/install.mjs");
    const dir = path.join(FORGE_HOME, "templates", "guides");
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    if (!cmd) {
      return out(files.map((f) => `${f.slice(0, -3)} — ${parseTemplate(fs.readFileSync(path.join(dir, f), "utf8"), f).meta.description}`).join("\n"));
    }
    const want = `${cmd.replace(/^forge-/, "")}.md`;
    if (!files.includes(want)) throw new ForgeError(`Unknown guide "${cmd}". Guides: ${files.map((f) => f.slice(0, -3)).join(", ")}.`);
    return out(renderGuide(path.join(dir, want), { FORGE: forgeInvocation(root) }).trimEnd());
  }

  if (group === "sync") {
    if (flags.propose) return out(syncPropose(root));
    if (flags.accept) {
      const r = syncAccept(root, pos.slice(1));
      out(r);
      return r.problems.length ? 1 : 0;
    }
    const r = flags.continue ? syncContinue(root) : flags.abort ? syncAbort(root) : flags.status ? syncStatus(root) : sync(root, { base: str(flags.base), remote: str(flags.remote) });
    out(r);
    return ["merge-conflict", "stash-conflict"].includes(r.status) ? 1 : 0;
  }

  switch (`${group} ${cmd ?? ""}`.trim()) {
    // ------------------------------------------------------------ run
    case "run new": {
      const goal = flags.goal ?? rest.join(" ");
      const r = R.newRun(root, goal, {
        mode: str(flags.mode),
        noBranch: Boolean(flags["no-branch"]),
        ticketId: flags.ticket ? Number(flags.ticket) : undefined,
        prId: flags.pr ? Number(flags.pr) : undefined,
        context: str(flags.context),
      });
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
      out({ runId: id, status: failed.length ? "fail" : "pass", results, integration: R.integrationNeeded(root, id, cfg) });
      return failed.length ? 1 : 0;
    }
    case "run finish": {
      const id = R.resolveRunId(root, rest[0]);
      const state = R.finishRun(root, id);
      const report = writeReport(root, id);
      const memory = withVault(cfg, (vault) => {
        const reviews = (state.reviews ?? []).map((r) => {
          try {
            return V.loadMeta(root, r);
          } catch {
            return { reviewId: r, status: "missing" };
          }
        });
        return M.recordRun(vault, cfg, { repo: M.repoName(root), state, plan: R.loadPlan(root, id), reviews });
      });
      return out({ runId: id, status: state.status, report, memory });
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
      const isFile = target.endsWith(".json") && fs.existsSync(path.resolve(root, target));
      // A run id validates with the run's context (work-item criteria, PR threads); a file on its own.
      const result = isFile ? validatePlan(readJson(path.resolve(root, target)), cfg) : R.validateRunPlan(root, target, cfg);
      const critique = !isFile && result.errors.length === 0 ? (R.critiqueNeeded(R.loadPlan(root, target), cfg) ? "required" : "skip") : undefined;
      if (json) out({ valid: result.errors.length === 0, errors: result.errors, warnings: result.warnings, ...(critique ? { critique } : {}) });
      else out(formatValidation(result) + (critique ? `\ncritique: ${critique}` : ""));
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
    case "plan revise": {
      const [id, file] = need(rest, 2, "forge plan revise <runId> <tasks.json> [--dry-run]");
      const r = R.revisePlanTasks(root, id, readJson(path.resolve(root, file)), cfg, { dryRun: Boolean(flags["dry-run"]) });
      return out({ runId: id, ...r });
    }
    case "plan append": {
      const [id] = need(rest, 1, "forge plan append <runId> (JSON array of tasks on stdin or --file)");
      const text = flags.file ? fs.readFileSync(path.resolve(root, String(flags.file)), "utf8") : readStdin();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        throw new ForgeError(`Tasks must be a JSON array: ${e.message}`);
      }
      return out({ runId: id, ...R.appendPlanTasks(root, id, parsed), next: `Append more, or run \`forge plan validate ${id}\`.` });
    }
    case "plan critique": {
      const [id] = need(rest, 1, "forge plan critique <runId> (JSON {verdict, issues} on stdin or --file)");
      const text = flags.file ? fs.readFileSync(path.resolve(root, String(flags.file)), "utf8") : readStdin();
      const parsed = (() => {
        try {
          return JSON.parse(text);
        } catch {
          throw new ForgeError("Critique must be JSON: {\"verdict\": \"approve\"|\"revise\", \"issues\": [...]}");
        }
      })();
      return out(R.recordCritique(root, id, parsed));
    }
    case "run usage": {
      const id = R.resolveRunId(root, rest[0]);
      const state = R.loadState(root, id);
      const r = collectRunUsage({ root, since: state.createdAt, until: state.finishedAt ?? new Date().toISOString() });
      writeJson(path.join(runDir(root, id), "usage.json"), r.ok ? r.usage : { ok: false, reason: r.reason });
      if (json) return out(r.ok ? { runId: id, ...r.usage } : { runId: id, ok: false, reason: r.reason });
      out(r.ok ? usageTable(r.usage) : `Usage not available: ${r.reason}`);
      return r.ok ? 0 : 1;
    }
    case "plan show": {
      const id = R.resolveRunId(root, rest[0]);
      if (flags.task) return out(R.showPlanTask(root, id, String(flags.task)));
      if (flags.contracts) return out({ contracts: R.loadPlan(root, id).contracts ?? [] });
      return out(R.loadPlan(root, id));
    }
    case "plan patch": {
      const [id] = need(rest, 1, "forge plan patch <runId> [--dry-run] (JSON {tasks:{id:{...}|null}, contracts:{id:{...}|null}} on stdin or --file)");
      const text = flags.file ? fs.readFileSync(path.resolve(root, String(flags.file)), "utf8") : readStdin();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        throw new ForgeError(`The patch must be JSON: ${e.message}`);
      }
      const result = R.patchPlan(root, id, parsed, cfg, { dryRun: Boolean(flags["dry-run"]) });
      if (json) out({ valid: result.errors.length === 0, errors: result.errors, warnings: result.warnings, saved: !flags["dry-run"] });
      else out(formatValidation(result) + (flags["dry-run"] ? "\n(dry run: nothing saved)" : ""));
      return result.errors.length ? 1 : 0;
    }

    // ------------------------------------------------------------ task
    case "task next": {
      const id = R.resolveRunId(root, rest[0]);
      const n = R.nextAction(root, id, cfg);
      // --start: start every task handed out, so the orchestrator can launch builders straight away.
      if (flags.start && n.action === "build") {
        n.started = n.tasks.map((t) => {
          const r = R.startTask(root, id, t, cfg);
          return { id: t, briefPath: r.briefPath, attempt: r.attempt, builderPrompt: `Execute the Forge task brief at ${r.briefPath}` };
        });
        n.message = `Started ${n.tasks.join(", ")}. Launch one forge-builder per task with its builderPrompt, then \`forge task finish ${id} <taskId>\` for each.`;
      }
      return out({ runId: id, ...n });
    }
    case "task finish": {
      const [id, taskId] = need(rest, 2, "forge task finish <runId> <taskId>");
      const r = await R.finishTask(root, id, taskId, cfg);
      out({ task: taskId, ...r });
      return r.status === "done" || r.status === "needs-review" ? 0 : 1;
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
      const ranked = V.rankReview(root, id, cfg, { existingText, allowMissing: Boolean(flags["allow-missing"]) });
      ranked.memory = withVault(cfg, (vault) =>
        M.recordReviewPatterns(vault, cfg, { repo: M.repoName(root), reviewId: id, ranked: readJson(path.join(root, ranked.files.ranked)) }),
      );
      return out(ranked);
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

    // ------------------------------------------------------------ work items
    case "ticket import": {
      const [id] = need(rest, 1, "forge ticket import <runId> [--file workitem.json]");
      const r = importTicket(root, id, flags.file ? path.resolve(root, String(flags.file)) : undefined);
      return out({ runId: id, ticketId: r.ticket.id, title: r.ticket.title, criteria: r.ticket.criteria, ticketPath: r.ticketPath });
    }

    // ------------------------------------------------------------ address PR comments
    case "address start": {
      const pr = str(flags.pr) ?? rest[0];
      if (!pr) throw new ForgeError("Usage: forge address start --pr <id|url>");
      const r = A.startAddress(root, pr);
      const rel = (p) => path.relative(root, p).split(path.sep).join("/");
      return out({ runId: r.runId, prId: r.prId, runDir: rel(r.runDir), planPath: rel(r.planPath), next: `Save the get-PR output to ${rel(r.runDir)}/pr.json and the list-threads output to ${rel(r.runDir)}/threads-raw.json, then \`forge address checkout ${r.runId}\`.` });
    }
    case "address checkout": {
      const [id] = need(rest, 1, "forge address checkout <runId>");
      return out(A.checkoutPrBranch(root, id));
    }
    case "address threads": {
      const [id] = need(rest, 1, "forge address threads <runId>");
      return out(A.importThreads(root, id));
    }
    case "address replies": {
      const [id] = need(rest, 1, "forge address replies <runId>");
      return out(A.replyPayloads(root, id));
    }
    case "address record": {
      const [id, threadId, result] = need(rest, 3, "forge address record <runId> <threadId> <ok|failed:reason>");
      return out(A.recordReply(root, id, threadId, result));
    }

    // ------------------------------------------------------------ ship / PR
    case "project commands":
      return out(detectCommands(root, cfg));
    case "ship check": {
      const r = await shipCheck(root, cfg, { base: str(flags.base), skip: str(flags.skip) ? String(flags.skip).split(",") : [] });
      out(r);
      return r.status === "pass" ? 0 : 1;
    }
    case "pr describe":
      return out(describePr(root, { base: str(flags.base) }));

    // ------------------------------------------------------------ CI triage
    case "ci init": {
      const [b] = need(rest, 1, "forge ci init <buildId>");
      return out(initCi(root, b));
    }
    case "ci analyze": {
      const [b] = need(rest, 1, "forge ci analyze <buildId>");
      return out(analyzeCi(root, b));
    }

    // ------------------------------------------------------------ dependencies
    case "deps scan":
      return out(scanDeps(root));
    case "deps plan": {
      const scan = readJson(path.join(root, ".forge", "deps", "scan.json"));
      let id = str(flags.run);
      if (!id) id = R.newRun(root, "Patch vulnerable dependencies", { mode: "deps" }).runId;
      const r = depsPlan(root, id, cfg, { vulnerabilities: scan.vulns }, { minSeverity: str(flags["min-severity"]) ?? "low" });
      return out({ runId: id, ...r, next: `Validate with \`forge plan validate ${id}\`, then continue the Forge pipeline at accept.` });
    }

    // ------------------------------------------------------------ release notes
    case "notes": {
      const r = releaseNotes(root, { from: str(flags.from), to: str(flags.to) ?? "HEAD" });
      if (json) return out(r);
      return out(`${r.markdown}\n\n(written to ${r.path})`);
    }

    // ------------------------------------------------------------ memory (Obsidian vault)
    case "memory status": {
      const v = M.resolveVault(cfg);
      if (!v) return out({ enabled: cfg.memory.enabled, vault: null, hint: "Set memory.vault in forge.json or $FORGE_VAULT." });
      const docs = M.loadIndex(v.path, cfg);
      return out({ enabled: cfg.memory.enabled, vault: v.path, source: v.source, notes: Object.keys(docs).length, forgeFolder: path.relative(v.path, M.forgeFolder(v.path, cfg)), sessionFolders: M.detectSessionFolders(v.path, cfg), write: cfg.memory.write });
    }
    case "memory search": {
      const q = rest.join(" ") || str(flags.query);
      if (!q) throw new ForgeError('Usage: forge memory search "<words>" [--folder F] [--limit N]');
      const vault = M.requireVault(cfg);
      const hits = M.searchVault(vault, cfg, q, { limit: Number(flags.limit) || undefined, folders: flags.folder ? [String(flags.folder)] : [] });
      if (json) return out(hits);
      return out(hits.length ? hits.map((h, i) => `${i + 1}. ${h.title}  (${h.path}, score ${h.score})\n   ${h.snippet}`).join("\n") : "No matching notes.");
    }
    case "memory read": {
      const ref = rest.join(" ");
      if (!ref) throw new ForgeError('Usage: forge memory read "<path, title or [[link]]>" [--full]');
      const n = M.readNote(M.requireVault(cfg), cfg, ref, { full: Boolean(flags.full) });
      return out(json ? n : `# ${n.path}\n\n${n.content}`);
    }
    case "memory context": {
      const vault = M.requireVault(cfg);
      const kind = str(flags.for) ?? "plan";
      let query = str(flags.query);
      let file = null;
      if (flags.run) {
        const state = R.loadState(root, String(flags.run));
        query ??= state.goal;
        file = path.join(root, ".forge", "runs", state.runId, "memory.md");
      }
      if (!query) throw new ForgeError("Give --run <runId> or --query \"<text>\".");
      const text = M.buildContext(vault, cfg, { repo: M.repoName(root), query, kind });
      if (file) fs.writeFileSync(file, text);
      return out(text);
    }
    case "memory note": {
      if (!cfg.memory.write) throw new ForgeError("memory.write is false.");
      const body = str(flags.body) ?? readStdin();
      const tags = str(flags.tags) ? String(flags.tags).split(",").map((t) => t.trim()).filter(Boolean) : [];
      return out(M.writeAgentNote(M.requireVault(cfg), cfg, { repo: M.repoName(root), title: str(flags.title), body, tags }));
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
      const { reconfigureModels, listModels, readManifest, parseAgentModels } = await import("../lib/install.mjs");
      if (flags.list) {
        const m = readManifest(FORGE_HOME);
        const filter = str(flags.filter)?.toLowerCase();
        let providers = listModels({ cwd: m?.projectDir ?? root });
        if (filter) {
          providers = Object.fromEntries(
            Object.entries(providers)
              .map(([p, ids]) => [p, p.toLowerCase().includes(filter) ? ids : ids.filter((id) => id.toLowerCase().includes(filter))])
              .filter(([, ids]) => ids.length),
          );
        }
        return out({
          current: { main: m?.models?.main ?? "inherit", worker: m?.models?.default ?? null, planner: m?.models?.planner ?? null, agents: m?.models?.agents ?? {} },
          note: "main = forge and the agents you talk to (inherit = your /models choice); worker = every Forge subagent except the planner",
          providers,
        });
      }
      const agents = str(flags.agent) ? parseAgentModels(str(flags.agent)) : undefined;
      return out(reconfigureModels({ home: FORGE_HOME, model: str(flags.model), planner: str(flags.planner), main: str(flags.main), agents }));
    }
    case "ado": {
      const { reconfigureModels, adoSettings, adoCommands, findAdoSkills, readManifest } = await import("../lib/install.mjs");
      const { readJsonIfExists } = await import("../lib/util.mjs");
      const skills = str(flags.skill)?.split(",").map((x) => x.trim()).filter(Boolean);
      if (str(flags.via) || skills) {
        return out(reconfigureModels({ home: FORGE_HOME, ado: { ...(str(flags.via) ? { via: str(flags.via) } : {}), ...(skills ? { skills } : {}) } }));
      }
      const projectDir = readManifest(FORGE_HOME)?.projectDir ?? root;
      const ado = adoSettings(readJsonIfExists(path.join(FORGE_HOME, "forge.json"), {}), projectDir);
      return out({
        ...ado,
        detectedSkills: findAdoSkills(projectDir).map((k) => ({ name: k.name, description: k.description, file: k.file })),
        allowedCommands: ado.via === "skills" ? adoCommands(ado, projectDir) : [],
      });
    }
    default:
      throw new ForgeError(`Unknown command "${pos.join(" ")}". Run \`forge help\`.`);
  }
}

/** Run a memory write if a vault is configured; never fails the surrounding command. */
function withVault(cfg, fn) {
  if (!cfg.memory?.enabled || !cfg.memory?.write) return { skipped: "memory disabled" };
  try {
    const v = M.resolveVault(cfg);
    if (!v) return { skipped: "no Obsidian vault configured" };
    return fn(v.path);
  } catch (e) {
    return { error: e.message };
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
