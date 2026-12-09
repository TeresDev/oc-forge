// `forge advance`: the orchestrator's autopilot. One call runs every deterministic step of a Forge run — memory
// briefing, plan validation, critique bookkeeping, accepting the plan, finishing tasks (verify + verdict + commit),
// starting the next ones, run-level checks, review set-up, ranking, fix tasks, the report — and stops only where an
// agent is needed, returning exactly which agents to launch and with which prompts. The orchestrator's loop is then:
// advance → launch what it says (all at once) → advance → … → reply with the summary.
import fs from "node:fs";
import path from "node:path";
import * as G from "./git.mjs";
import * as M from "./memory.mjs";
import { forgeInvocation, runDir } from "./paths.mjs";
import { writeReport } from "./report.mjs";
import * as R from "./run.mjs";
import * as V from "./review.mjs";
import { ForgeError, readJson, readJsonIfExists } from "./util.mjs";
import { formatValidation } from "./plan.mjs";

const MAX_PLAN_ROUNDS = 3;
const MAX_CRITIQUE_ROUNDS = 2;
const MAX_VERIFIER_LAUNCHES = 2;

/** Run a vault operation if memory is on and a vault is configured; never fails the run. */
function vault(cfg, fn, { write = false } = {}) {
  if (!cfg.memory?.enabled || (write && !cfg.memory?.write)) return { skipped: "memory disabled" };
  try {
    const v = M.resolveVault(cfg);
    if (!v) return { skipped: "no Obsidian vault configured" };
    return fn(v.path);
  } catch (e) {
    return { error: e.message };
  }
}

function setPilot(root, runId, patch) {
  R.mutateState(root, runId, (s) => {
    s.pilot = { ...(s.pilot ?? {}), ...patch };
  });
}

/**
 * @returns {Promise<object>} one of
 *   { runId, phase, launch: [{agent, prompt, taskId?}], then }  — launch these agents, then advance again
 *   { runId, phase: "post", post, then }                         — post review comments to the PR, then advance
 *   { runId, stop: true, reason }                                — cannot continue; report the reason
 *   { runId, done: true, summary, then }                         — finished; reply with the summary
 */
export async function advance(root, runId, cfg) {
  const F = forgeInvocation(root);
  const notes = [];
  for (let guard = 0; guard < 60; guard++) {
    const state = R.loadState(root, runId);
    const wrap = (r) => {
      // Keep every note for the final summary, not just the ones from the last advance call.
      if (notes.length) {
        R.mutateState(root, runId, (s) => {
          const kept = s.pilot?.notes ?? [];
          s.pilot = { ...(s.pilot ?? {}), notes: [...kept, ...notes.filter((n) => !kept.includes(n))] };
        });
      }
      return { runId, ...r, ...(notes.length ? { notes } : {}) };
    };
    if (state.status === "planning") {
      const r = planning(root, runId, cfg, state, F, notes);
      if (r) return wrap(r);
      continue;
    }
    if (state.status === "complete" || state.status === "partial") return wrap(finished(root, runId, cfg, notes));

    const b = await building(root, runId, cfg, F, notes);
    if (b === "again") continue;
    if (b) return wrap(b);
    const i = await integrating(root, runId, cfg, F, notes);
    if (i === "again") continue;
    if (i) return wrap(i);
    const v = reviewing(root, runId, cfg, notes);
    if (v === "again") continue;
    if (v) return wrap(v);
    return wrap(finish(root, runId, cfg, notes));
  }
  throw new ForgeError("forge advance made no progress after 60 steps — check `forge run status`.");
}

const thenLaunch = (runId, F) =>
  `Launch every agent in \`launch\` now, all in ONE message, each with exactly its \`prompt\`; wait for all replies. ` +
  `Then run \`${F} advance ${runId}\`. If a builder replied \`BLOCKED: <reason>\`, run ` +
  `\`${F} task fail ${runId} <taskId> --reason '<reason>'\` first, in the same shell command (\`… ; ${F} advance ${runId}\`).`;

// ------------------------------------------------------------------ planning

function plannerContext(root, runId, state, cfg) {
  const dir = path.relative(root, runDir(root, runId)).split(path.sep).join("/");
  const parts = [];
  if (state.mode === "ticket" && state.ticketId) {
    parts.push(
      `This run implements work item #${state.ticketId}. Read \`${dir}/ticket.md\`. Every ticket acceptance criterion must be ` +
        'traced by at least one plan check (`traces: ["AC1"]`).',
    );
  }
  if (state.mode === "address") {
    parts.push(
      `This is an address-review run for PR ${state.prId}. Every open thread in \`${dir}/threads.md\` must get either a fix ` +
        "task (`source.threadId`) or an entry in `replies`.",
    );
  }
  if (state.context) parts.push(state.context);
  if (state.pilot?.memory && state.pilot.memory !== "none") parts.push(`Team memory briefing: \`${state.pilot.memory}\`.`);
  return parts.join("\n");
}

function planning(root, runId, cfg, state, F, notes) {
  const pilot = state.pilot ?? {};
  const planFile = R.planPath(root, runId);
  const relPlan = path.relative(root, planFile).split(path.sep).join("/");
  if (!pilot.memory) {
    const file = path.join(runDir(root, runId), "memory.md");
    const r = vault(cfg, (v) => {
      fs.writeFileSync(file, M.buildContext(v, cfg, { repo: M.repoName(root), query: state.goal, kind: "plan" }));
      return { file: path.relative(root, file).split(path.sep).join("/") };
    });
    setPilot(root, runId, { memory: r.file ?? "none" });
    state = R.loadState(root, runId);
  }
  const rounds = pilot.planRounds ?? 0;
  const planner = (prompt) => {
    setPilot(root, runId, { planRounds: rounds + 1 });
    return { phase: "plan", launch: [{ agent: "forge-planner", prompt }], then: thenLaunch(runId, F) };
  };
  if (!fs.existsSync(planFile)) {
    if (rounds >= MAX_PLAN_ROUNDS) return { stop: true, reason: `The planner did not write ${relPlan} after ${rounds} attempts.` };
    const ctx = plannerContext(root, runId, state, cfg);
    if (rounds > 0) {
      // The last attempt saved nothing — typically the model spent its whole output budget thinking about the
      // entire plan. Make it write early and design batch by batch.
      return planner(
        `Plan Forge run \`${runId}\`. Goal: ${state.goal}\n${ctx ? `${ctx}\n` : ""}` +
          `IMPORTANT: the previous planning attempt ran out of output before saving anything. Do not design the whole plan ` +
          `before writing. Right after reading the repository, write \`${relPlan}\` with the goal, context and acceptance and ` +
          `\`"tasks": []\`. Then design and add the tasks a few at a time (at most 8 per batch) with ` +
          `\`${F} plan append ${runId}\` (JSON array on stdin), in dependency order, and finish with \`${F} plan validate ${runId}\`.`,
      );
    }
    return planner(
      `Plan Forge run \`${runId}\`. Goal: ${state.goal}\n${ctx ? `${ctx}\n` : ""}` +
        `Write the plan JSON to \`${relPlan}\` and make \`${F} plan validate ${runId}\` pass. ` +
        `For more than 8 tasks, write the file with \`"tasks": []\` first and add tasks in batches of at most 8 with ` +
        `\`${F} plan append ${runId}\` (JSON array on stdin) — a single very long output gets cut off.`,
    );
  }
  const v = R.validateRunPlan(root, runId, cfg);
  if (v.errors.length) {
    if (rounds >= MAX_PLAN_ROUNDS) return { stop: true, reason: `The plan is still invalid after ${rounds} planning rounds:\n${formatValidation(v)}` };
    return planner(`Fix these validation errors in \`${relPlan}\` (Forge run \`${runId}\`), then make \`${F} plan validate ${runId}\` pass:\n${formatValidation(v)}`);
  }
  let acceptOpenCritique = false;
  if (R.critiqueNeeded(R.loadPlan(root, runId), cfg)) {
    const c = R.latestCritique(root, runId);
    const fresh = c && Date.parse(c.at) >= fs.statSync(planFile).mtimeMs;
    const cr = pilot.critiqueRounds ?? 0;
    if (!fresh) {
      if (cr < MAX_CRITIQUE_ROUNDS) {
        setPilot(root, runId, { critiqueRounds: cr + 1 });
        return { phase: "critique", launch: [{ agent: "forge-plan-critic", prompt: `Critique the plan of Forge run ${runId}` }], then: thenLaunch(runId, F) };
      }
      notes.push("The plan critic did not record a verdict for the latest plan; accepted without it.");
    } else if (c.verdict === "revise") {
      const blocking = c.issues.filter((i) => i.severity === "blocking");
      if (cr < MAX_CRITIQUE_ROUNDS && rounds < MAX_PLAN_ROUNDS + MAX_CRITIQUE_ROUNDS) {
        return planner(
          `Revise \`${relPlan}\` (Forge run \`${runId}\`) to resolve these plan-critic issues, keeping \`${F} plan validate ${runId}\` passing:\n` +
            blocking.map((i) => `- ${i.taskId ? `${i.taskId}: ` : ""}${i.problem ?? i.issue ?? ""}${i.suggestion ? ` (suggestion: ${i.suggestion})` : ""}`).join("\n"),
        );
      }
      acceptOpenCritique = true;
      notes.push(`Accepted with ${blocking.length} open plan-critic issue(s) after ${cr} critique rounds: ${blocking.map((i) => i.problem ?? i.issue).join(" | ")}`);
    }
  }
  try {
    R.acceptPlan(root, runId, cfg, { acceptOpenCritique });
  } catch (e) {
    return { stop: true, reason: e.message };
  }
  return null;
}

// ------------------------------------------------------------------ building

async function building(root, runId, cfg, F, notes) {
  const state = R.loadState(root, runId);
  const pilot = state.pilot ?? {};
  const verifiers = [];
  const launches = { ...(pilot.verifierLaunches ?? {}) };
  // 1. Close out every task whose builder (or verifier) has come back.
  for (const [id, ts] of Object.entries(state.tasks)) {
    if (!["building", "verifying", "verified"].includes(ts.status)) continue;
    const r = await R.finishTask(root, runId, id, cfg);
    if (r.status !== "needs-review") continue;
    const key = `${id}#${ts.attempts}`;
    if ((launches[key] ?? 0) >= MAX_VERIFIER_LAUNCHES) {
      R.failTask(root, runId, id, `review criteria ${r.pendingReview.join(", ")} were not judged by the verifier`, cfg);
      continue;
    }
    launches[key] = (launches[key] ?? 0) + 1;
    verifiers.push(id);
  }
  if (verifiers.length) {
    setPilot(root, runId, { verifierLaunches: launches });
    return {
      phase: "verify",
      launch: verifiers.map((id) => ({ agent: "forge-verifier", taskId: id, prompt: `Verify Forge task ${id} of run ${runId}` })),
      then: thenLaunch(runId, F),
    };
  }
  // 2. Hand out the next tasks.
  const n = R.nextAction(root, runId, cfg);
  if (n.action === "build") {
    const launch = n.tasks.map((id) => {
      const s = R.startTask(root, runId, id, cfg);
      return { agent: "forge-builder", taskId: id, prompt: `Execute the Forge task brief at ${s.briefPath}` };
    });
    return { phase: "build", launch, then: thenLaunch(runId, F) };
  }
  if (n.action === "commit" || n.action === "wait") return "again";
  if (n.action === "blocked") {
    const msg = `Blocked: ${n.message}`;
    if (!notes.includes(msg)) notes.push(msg);
  }
  return null; // complete or blocked → integrate
}

// ------------------------------------------------------------------ integrating

async function integrating(root, runId, cfg, F, notes) {
  let state = R.loadState(root, runId);
  let pilot = state.pilot ?? {};
  const key = Object.keys(state.tasks).sort().join(",");
  if (pilot.runCheckKey !== key) {
    const results = await R.verifyRun(root, runId, cfg);
    setPilot(root, runId, { runCheckKey: key, runChecksFailed: results.filter((r) => r.status === "fail").map((r) => r.id) });
    state = R.loadState(root, runId);
    pilot = state.pilot;
  }
  const failed = pilot.runChecksFailed ?? [];
  const relDir = path.relative(root, runDir(root, runId)).split(path.sep).join("/");
  const amendFile = path.join(runDir(root, runId), "amend.json");
  if (failed.length && !pilot.amended) {
    if (!pilot.amendLaunched) {
      setPilot(root, runId, { amendLaunched: true });
      const out = (state.runVerification?.results ?? [])
        .filter((r) => r.status === "fail")
        .map((r) => `${r.id}: ${r.detail}${r.output ? `\n${String(r.output).slice(-1500)}` : ""}`)
        .join("\n");
      return {
        phase: "amend",
        launch: [
          {
            agent: "forge-planner",
            prompt:
              `Forge run \`${runId}\` is built but run-level checks fail:\n${out}\n` +
              `Write ONLY the new fix tasks (a JSON array of task objects, ids starting with \`I\`) to \`${relDir}/amend.json\` ` +
              `and make \`${F} plan amend ${runId} ${relDir}/amend.json --dry-run\` pass.`,
          },
        ],
        then: thenLaunch(runId, F),
      };
    }
    setPilot(root, runId, { amended: true });
    if (fs.existsSync(amendFile)) {
      try {
        R.amendPlan(root, runId, readJson(amendFile), cfg);
        return "again";
      } catch (e) {
        notes.push(`The planner's fix tasks for the failing run-level checks were rejected: ${e.message}`);
      }
    } else notes.push("The planner wrote no fix tasks for the failing run-level checks.");
  }
  const integration = R.integrationNeeded(root, runId, cfg);
  if (integration.needed && !failed.length && pilot.deliveredKey !== key) {
    setPilot(root, runId, { deliveredKey: key });
    return {
      phase: "deliver",
      launch: [{ agent: "forge-integrator", prompt: `Deliver Forge run \`${runId}\` — its run-level checks already passed.` }],
      then: thenLaunch(runId, F),
    };
  }
  return null;
}

// ------------------------------------------------------------------ reviewing

function reviewing(root, runId, cfg, notes) {
  if (!cfg.review.afterBuild) return null;
  const F = forgeInvocation(root);
  const state = R.loadState(root, runId);
  const rv = state.pilot?.review ?? {};
  const save = (patch) => setPilot(root, runId, { review: { ...rv, ...patch } });
  if (rv.done) return null;
  if (!rv.id) {
    let init;
    let prep;
    try {
      init = V.initReview(root, { runId });
      prep = V.prepareReview(root, init.meta.reviewId, cfg, {});
    } catch (e) {
      notes.push(`Review skipped: ${e.message}`);
      setPilot(root, runId, { review: { ...rv, done: true } });
      return null;
    }
    save({ id: init.meta.reviewId, launches: 1 });
    const dir = prep.reviewDir;
    const hasPr = fs.existsSync(path.join(root, dir, "pr.json"));
    return {
      phase: "review",
      launch: Object.values(prep.lenses).map((l) => ({ agent: l.agent, prompt: l.prompt })),
      ...(hasPr
        ? {
            also: `In the same message, call the Azure DevOps "list PR threads" tool for PR ${prep.pr?.id} and write its raw output to \`${dir}/existing-threads.json\` (so re-runs don't repeat comments).`,
          }
        : {}),
      then: thenLaunch(runId, F),
    };
  }
  const meta = V.loadMeta(root, rv.id);
  const dir = path.join(root, ".forge", "reviews", rv.id);
  if (meta.status !== "ranked") {
    const prompts = readJsonIfExists(path.join(dir, "lens-prompts.json"), {});
    const missing = Object.keys(prompts).filter((l) => !fs.existsSync(path.join(dir, `findings-${l}.json`)));
    if (missing.length && (rv.launches ?? 1) < 2) {
      save({ launches: 2 });
      return { phase: "review", launch: missing.map((l) => ({ agent: prompts[l].agent, prompt: prompts[l].prompt })), then: thenLaunch(runId, F) };
    }
    if (missing.length) notes.push(`Ranked without findings from: ${missing.join(", ")} (they did not submit twice).`);
    const existingFile = path.join(dir, "existing-threads.json");
    const ranked = V.rankReview(root, rv.id, cfg, { existingText: fs.existsSync(existingFile) ? fs.readFileSync(existingFile, "utf8") : "", allowMissing: true });
    vault(cfg, (v) => M.recordReviewPatterns(v, cfg, { repo: M.repoName(root), reviewId: rv.id, ranked: readJson(path.join(root, ranked.files.ranked)) }), { write: true });
    if (ranked.post && (ranked.post.inline.length || ranked.post.summary)) {
      save({ posting: true });
      return {
        phase: "post",
        reviewId: rv.id,
        post: ranked.post,
        then:
          `For every entry in \`post.inline\` and then \`post.summary\`, call the Azure DevOps thread-write tool with exactly its \`args\` ` +
          `(all calls may go in one message). Then record each result in ONE shell command: ` +
          `\`${F} review record ${rv.id} <fingerprint> <threadId> ; …\` (use \`failed:<short reason>\` when a call failed; if a call rejects the ` +
          `line/offset fields, retry once with only \`filePath\` and \`rightFileStartLine\`; older servers: drop \`action\`). ` +
          `Never edit \`content\`; never vote on the PR. Then run \`${F} advance ${runId}\`.`,
      };
    }
  }
  // Ranked (and posted): turn qualifying findings into fix tasks, once per review round.
  let t;
  try {
    t = V.findingsToTasks(root, rv.id, cfg, { maxPriority: cfg.review.autoFixUpTo });
  } catch (e) {
    notes.push(`Review findings could not become fix tasks: ${e.message}`);
    t = { created: [] };
  }
  if (t.created?.length) {
    setPilot(root, runId, { review: {} }); // the next round gets a fresh review after the fixes
    notes.push(`Review ${rv.id}: ${t.created.length} finding(s) became fix tasks (${t.created.map((c) => c.id ?? c).join(", ")}).`);
    return "again";
  }
  save({ done: true });
  return null;
}

// ------------------------------------------------------------------ finishing

function finish(root, runId, cfg, notes) {
  const state = R.finishRun(root, runId);
  const report = writeReport(root, runId);
  const memory = vault(
    cfg,
    (v) => {
      const reviews = (state.reviews ?? []).map((r) => {
        try {
          return V.loadMeta(root, r);
        } catch {
          return { reviewId: r, status: "missing" };
        }
      });
      return M.recordRun(v, cfg, { repo: M.repoName(root), state, plan: R.loadPlan(root, runId), reviews });
    },
    { write: true },
  );
  R.mutateState(root, runId, (s) => {
    const kept = s.pilot?.notes ?? [];
    s.pilot = { ...(s.pilot ?? {}), report, memory, notes: [...kept, ...notes.filter((n) => !kept.includes(n))] };
  });
  return finished(root, runId, cfg, []);
}

function finished(root, runId, cfg, notes) {
  const state = R.loadState(root, runId);
  const tasks = Object.entries(state.tasks);
  const reviewId = state.reviews?.at(-1);
  let review = null;
  if (reviewId) {
    try {
      const meta = V.loadMeta(root, reviewId);
      const ranked = readJsonIfExists(path.join(root, ".forge", "reviews", reviewId, "ranked.json"), []);
      review = {
        reviewId,
        verdict: meta.verdict ?? null,
        counts: meta.counts ?? null,
        top: ranked.filter((f) => f.priority === "P1" || f.priority === "P2").map((f) => `${f.priority} ${f.file ?? ""}${f.line ? `:${f.line}` : ""} — ${f.title}`),
        summary: `.forge/reviews/${reviewId}/summary.md`,
      };
    } catch {
      review = { reviewId, status: "missing" };
    }
  }
  const prFile = path.join(runDir(root, runId), "pr.json");
  const pr = fs.existsSync(prFile) ? (readJsonIfExists(prFile, {})?.pullRequestId ?? "see pr.json") : null;
  return {
    done: true,
    summary: {
      status: state.status,
      branch: state.branch,
      commits: state.baseSha ? (G.git(root, ["log", "--format=%h %s", `${state.baseSha}..HEAD`], { allowFail: true }).stdout ?? "").trim().split("\n").filter(Boolean) : [],
      tasks: {
        done: tasks.filter(([, t]) => t.status === "done").length,
        total: tasks.length,
        blocked: tasks.filter(([, t]) => t.status === "blocked").map(([id, t]) => ({ id, why: t.history?.at(-1)?.failures?.[0] ?? null })),
      },
      runChecks: (state.runVerification?.results ?? []).some((r) => r.status === "fail") ? `FAIL: ${state.pilot?.runChecksFailed?.join(", ")}` : "PASS",
      review,
      pr,
      ticketId: state.ticketId ?? null,
      report: state.pilot?.report ?? null,
      vaultNote: state.pilot?.memory?.note ?? null,
      notes: [...new Set([...(state.pilot?.notes ?? []), ...notes])],
    },
    then:
      "The run is finished and this summary has everything you need — do not run any more commands or read any files. " +
      "Reply to the user now with: status, branch and commits, tasks done/total (and why any is blocked), run-level checks, " +
      "the review verdict with every P1/P2 finding, the PR and work item if any, the report path, the vault note if any, and the notes.",
  };
}
