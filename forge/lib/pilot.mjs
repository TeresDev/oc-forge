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
import { collectRunUsage } from "./usage.mjs";
import * as R from "./run.mjs";
import * as V from "./review.mjs";
import { ForgeError, readJson, readJsonIfExists, writeJson } from "./util.mjs";
import { formatValidation } from "./plan.mjs";
import * as A from "./address.mjs";

const MAX_PLAN_ROUNDS = 3;
const MAX_CRITIQUE_ROUNDS = 2;
const MAX_VERIFIER_LAUNCHES = 2;
const MAX_PLAN_QUESTION_ROUNDS = 2;

// ------------------------------------------------------------------ questions for the user
// The plan is what everything else runs off, so a decision only the user can make is asked, not guessed: questions the
// planner raises, plan-critic issues it marks `needsUser` or that stay open after the revision rounds, and tasks that
// end blocked. `advance` returns {phase: "question"}; the orchestrator asks, the user answers, `forge answer` stores the
// answer and the next `advance` hands it to the planner. With plan.askUser=false nothing is asked.

const askOn = (cfg) => cfg.plan?.askUser !== false;

function relRunDir(root, runId) {
  return path.relative(root, runDir(root, runId)).split(path.sep).join("/");
}

function askUser(root, runId, F, source, items) {
  const question = { source, items: items.map((q, i) => ({ id: `Q${i + 1}`, ...q })), askedAt: new Date().toISOString() };
  setPilot(root, runId, { question });
  return questionResponse(runId, F, question);
}

function questionResponse(runId, F, question) {
  return {
    phase: "question",
    questions: question.items,
    then:
      `Ask the user these questions now, in your reply: number them, and give each one's \`context\` and \`default\` (if any) ` +
      `in plain words. Then END YOUR TURN and wait for the answer — do not launch agents or run more commands. ` +
      `When the user answers, run ONE shell command: \`${F} answer ${runId} <<'FORGE_TEXT'\` + a new line + the user's answer ` +
      `verbatim + a new line + \`FORGE_TEXT\` + \` ; ${F} advance ${runId}\`, and carry on with what advance returns. ` +
      `If the user says to go with the defaults, answer \`Use the suggested defaults.\``,
  };
}

/** Store the user's answer to the pending question; the next `advance` gives it to the planner. */
export function answerQuestion(root, runId, text) {
  const answer = String(text ?? "").trim();
  if (!answer) throw new ForgeError("The answer is empty. Pass the user's answer on stdin or with --text.");
  const state = R.loadState(root, runId);
  const q = state.pilot?.question;
  if (!q) throw new ForgeError(`Run ${runId} has no open question for the user.`);
  const at = new Date().toISOString();
  const file = path.join(runDir(root, runId), "answers.md");
  const block =
    `## ${at} — ${q.source === "blocked" ? "blocked tasks" : q.source === "critic" ? "plan-critic issues" : "planner questions"}\n\n` +
    q.items.map((i) => `- **${i.id}${i.taskId ? ` (${i.taskId})` : ""}:** ${i.question}${i.default ? `\n  - Suggested default: ${i.default}` : ""}`).join("\n") +
    `\n\n**User's answer:**\n\n${answer}\n\n`;
  fs.appendFileSync(file, (fs.existsSync(file) ? "" : `# Answers from the user — Forge run ${runId}\n\n`) + block);
  R.mutateState(root, runId, (s) => {
    const p = s.pilot ?? {};
    s.pilot = { ...p, question: null, pendingAnswer: { source: q.source, items: q.items, answer }, answers: [...(p.answers ?? []), { source: q.source, at }] };
  });
  return { runId, recorded: q.items.length, answers: path.relative(root, file).split(path.sep).join("/"), next: `Run \`${forgeInvocation(root)} advance ${runId}\`.` };
}

const qaText = (items, answer) =>
  items.map((i) => `- ${i.id}${i.taskId ? ` (${i.taskId})` : ""}: ${i.question}${i.default ? ` [suggested default: ${i.default}]` : ""}`).join("\n") +
  `\nThe user's answer (follow it exactly; it overrides your earlier assumptions):\n${answer}`;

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
    if (state.pilot?.question) {
      if (askOn(cfg)) return wrap(questionResponse(runId, F, state.pilot.question));
      setPilot(root, runId, { question: null }); // asking was switched off since: carry on without an answer
      continue;
    }
    if (state.status === "planning" && state.mode === "address" && !state.pilot?.addressReady) {
      const a = addressSetup(root, runId, cfg, state, F, notes);
      if (a) return wrap(a);
      continue;
    }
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
    const v = state.mode === "address" ? null : reviewing(root, runId, cfg, notes);
    if (v === "again") continue;
    if (v) return wrap(v);
    const p = state.mode === "address" ? replying(root, runId, cfg, F, notes) : null;
    if (p) return wrap(p);
    return wrap(finish(root, runId, cfg, notes));
  }
  throw new ForgeError("forge advance made no progress after 60 steps — check `forge run status`.");
}

/** Azure DevOps through the user's CLI skills instead of an MCP server (azureDevOps.via = "skills"). */
const viaSkills = (cfg) => cfg?.azureDevOps?.via === "skills";
const SKILL_INTRO =
  "Use your Azure DevOps CLI skill (load it with the `skill` tool first if you haven't) — there is no Azure DevOps MCP server here. ";

const thenLaunch = (runId, F) =>
  `Launch every agent in \`launch\` now, all in ONE message, each with exactly its \`prompt\`; wait until EVERY one has ` +
  `replied (on OpenCode 2.x a launch returns a "working in the background" notice at once — that is not the reply; ` +
  `wait for each agent's <background-result>). ` +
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
  if (fs.existsSync(path.join(runDir(root, runId), "answers.md"))) {
    parts.push(`The user answered questions about this run: \`${relRunDir(root, runId)}/answers.md\`. Follow those answers.`);
  }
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
  // The user answered planner questions or plan-critic issues: the planner revises the plan with the answers.
  const pending = pilot.pendingAnswer;
  if (pending && pending.source !== "blocked") {
    const critiqueRounds = pending.source === "critic" ? MAX_CRITIQUE_ROUNDS - 1 : 0; // one more critique after the revision
    setPilot(root, runId, { pendingAnswer: null, planRounds: 1, critiqueRounds });
    const ctx = plannerContext(root, runId, R.loadState(root, runId), cfg);
    return {
      phase: "plan",
      launch: [
        {
          agent: "forge-planner",
          prompt:
            `Plan Forge run \`${runId}\`. Goal: ${state.goal}\n${ctx ? `${ctx}\n` : ""}` +
            `The user answered the open ${pending.source === "critic" ? "plan issues" : "questions"}:\n${qaText(pending.items, pending.answer)}\n` +
            `Update \`${relPlan}\` to follow these answers: remove the \`questions\` field, bake each decision into ` +
            `\`context.conventions\` and the instructions of the tasks it affects, and write any missing tasks (for more than 8, ` +
            `in batches of at most 8 with \`${F} plan append ${runId}\`). Make \`${F} plan validate ${runId}\` pass.`,
        },
      ],
      then: thenLaunch(runId, F),
    };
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
  // The planner wrote questions only the user can answer (normally with `"tasks": []`): ask before designing on guesses.
  const raw = readJsonIfExists(planFile, {});
  const questions = Array.isArray(raw?.questions) ? raw.questions.filter(Boolean) : [];
  if (questions.length) {
    const items = questions.slice(0, 8).map((q) =>
      typeof q === "string" ? { question: q } : { question: String(q.question ?? q.q ?? JSON.stringify(q)), ...(q.why ? { context: String(q.why) } : {}), ...(q.options ? { options: q.options } : {}), ...(q.default ? { default: String(q.default) } : {}) },
    );
    const asked = pilot.planQuestionRounds ?? 0;
    if (askOn(cfg) && asked < MAX_PLAN_QUESTION_ROUNDS) {
      setPilot(root, runId, { planQuestionRounds: asked + 1 });
      return askUser(root, runId, F, "planner", items);
    }
    // Cannot ask (asking is off, or the planner keeps asking): the planner decides, using its suggested defaults.
    const decided = pilot.questionsDecided ?? 0;
    if (decided >= 2) return { stop: true, reason: `The planner keeps writing questions into ${relPlan} instead of a plan: ${items.map((q) => q.question).join(" | ")}` };
    setPilot(root, runId, {
      questionsDecided: decided + 1,
      pendingAnswer: { source: "planner", items: items.map((q, i) => ({ id: `Q${i + 1}`, ...q })), answer: "The user is not available. Decide each question yourself — use your suggested default — and list these decisions in your reply." },
    });
    notes.push(`The planner's question(s) were decided without the user: ${items.map((q) => q.question).join(" | ")}`);
    return planning(root, runId, cfg, R.loadState(root, runId), F, notes);
  }
  const v = R.validateRunPlan(root, runId, cfg);
  if (v.errors.length) {
    if (rounds >= MAX_PLAN_ROUNDS) return { stop: true, reason: `The plan is still invalid after ${rounds} planning rounds:\n${formatValidation(v)}` };
    return planner(
      `Fix these validation errors in \`${relPlan}\` (Forge run \`${runId}\`). Fix with \`${F} plan patch ${runId}\` ` +
        `(JSON on stdin: only the tasks or contracts named; \`${F} plan show ${runId} --task <id>\` to read one); do not rewrite the plan file. ` +
        `It validates after each patch; finish when it prints PLAN VALID:\n${formatValidation(v)}`,
    );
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
      const asItem = (i) => ({ ...(i.taskId ? { taskId: i.taskId } : {}), question: i.question ?? i.problem ?? i.issue ?? "", ...(i.question && i.problem ? { context: i.problem } : {}), ...(i.suggestion ? { default: i.suggestion } : {}) });
      const asked = pilot.planQuestionRounds ?? 0;
      const canAsk = askOn(cfg) && asked < MAX_PLAN_QUESTION_ROUNDS;
      const forUser = blocking.filter((i) => i.needsUser);
      // Issues the critic says only the user can decide go to the user straight away, not to another planner guess.
      if (forUser.length && canAsk) {
        setPilot(root, runId, { planQuestionRounds: asked + 1 });
        return askUser(root, runId, F, "critic", forUser.map(asItem));
      }
      if (cr < MAX_CRITIQUE_ROUNDS && rounds < MAX_PLAN_ROUNDS + MAX_CRITIQUE_ROUNDS) {
        return planner(
          `Revise \`${relPlan}\` (Forge run \`${runId}\`) to resolve these plan-critic issues with \`${F} plan patch ${runId}\` ` +
            `(only the tasks or contracts involved; do not rewrite the plan file), keeping it valid:\n` +
            blocking.map((i) => `- ${i.taskId ? `${i.taskId}: ` : ""}${i.problem ?? i.issue ?? ""}${i.suggestion ? ` (suggestion: ${i.suggestion})` : ""}`).join("\n") +
            (forUser.length ? "\nThe user cannot be asked: decide the issues that need a user decision yourself, and list those decisions in your reply." : ""),
        );
      }
      // The planner could not resolve them in the revision rounds: the user decides.
      if (canAsk) {
        setPilot(root, runId, { planQuestionRounds: asked + 1 });
        return askUser(root, runId, F, "critic", blocking.map(asItem));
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
  let state = R.loadState(root, runId);
  let pilot = state.pilot ?? {};
  const relDir = relRunDir(root, runId);
  const reviseFile = path.join(runDir(root, runId), "revise.json");
  // 0a. The planner rewrote blocked tasks after the user's answer: apply the revision.
  if (pilot.revising) {
    setPilot(root, runId, { revising: false });
    if (fs.existsSync(reviseFile)) {
      try {
        const r = R.revisePlanTasks(root, runId, readJson(reviseFile), cfg);
        notes.push(`Revised task(s) ${r.revised.join(", ")} with the user's answer.`);
      } catch (e) {
        notes.push(`The planner's revision of the blocked tasks was rejected: ${e.message}`);
      }
      fs.renameSync(reviseFile, path.join(runDir(root, runId), `revise-${Date.now()}.json`));
    } else notes.push("The planner wrote no revision for the blocked tasks.");
    return "again";
  }
  // 0b. The user answered how to unblock tasks: the planner rewrites them.
  if (pilot.pendingAnswer?.source === "blocked") {
    const pa = pilot.pendingAnswer;
    setPilot(root, runId, { pendingAnswer: null, revising: true });
    return {
      phase: "revise",
      launch: [
        {
          agent: "forge-planner",
          prompt:
            `Tasks of Forge run \`${runId}\` (plan already accepted) ended blocked. Their failures are in \`${F} run status ${runId}\` ` +
            `and the task folders under \`${relDir}/tasks/\`.\n${qaText(pa.items, pa.answer)}\n` +
            `Write the revised tasks — complete task objects with the SAME ids, following the user's answer — as a JSON array to ` +
            `\`${relDir}/revise.json\`. You may add new tasks (new ids, e.g. R1) and you may revise pending tasks that depend on ` +
            `them; never include tasks that are done. If the user said to drop a task, leave it out. Make ` +
            `\`${F} plan revise ${runId} ${relDir}/revise.json --dry-run\` pass.`,
        },
      ],
      then: thenLaunch(runId, F),
    };
  }
  state = R.loadState(root, runId);
  pilot = state.pilot ?? {};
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
    // Nothing else can run. Tasks that failed every attempt usually mean the brief is wrong or ambiguous: ask the user
    // how to proceed (once per task) before giving up on them.
    const plan = R.loadPlan(root, runId);
    const fresh = plan.tasks.filter((t) => state.tasks[t.id]?.status === "blocked" && !(pilot.askedBlocked ?? []).includes(t.id));
    if (fresh.length && askOn(cfg)) {
      setPilot(root, runId, { askedBlocked: [...(pilot.askedBlocked ?? []), ...fresh.map((t) => t.id)] });
      return askUser(
        root,
        runId,
        F,
        "blocked",
        fresh.map((t) => {
          const ts = state.tasks[t.id];
          const why = [...new Set((ts.history ?? []).flatMap((h) => h.failures ?? []))].join("\n").slice(-900);
          const waiting = plan.tasks.filter((x) => x.dependsOn.includes(t.id)).map((x) => x.id);
          return {
            taskId: t.id,
            question: `Task ${t.id} "${t.title}" failed all ${ts.attempts} attempts${waiting.length ? ` (${waiting.join(", ")} wait on it)` : ""}. How should it be done — or should it be dropped?`,
            context: `Objective: ${t.objective}\nWhy it failed:\n${why || "no failure details recorded"}`,
          };
        }),
      );
    }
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
  // Address mode: nothing to push when the PR branch on origin already has every commit (e.g. replies only).
  const nothingToPush = state.mode === "address" && remoteHead(root, state.branch) === G.headSha(root);
  if (integration.needed && !failed.length && !nothingToPush && pilot.deliveredKey !== key) {
    setPilot(root, runId, { deliveredKey: key });
    return {
      phase: "deliver",
      launch: [
        {
          agent: "forge-integrator",
          prompt:
            state.mode === "address"
              ? `Deliver Forge run \`${runId}\` (address mode) — its run-level checks already passed: push the PR branch \`${state.branch}\`.`
              : `Deliver Forge run \`${runId}\` — its run-level checks already passed.`,
        },
      ],
      then: thenLaunch(runId, F),
    };
  }
  return null;
}

// ------------------------------------------------------------------ address review: PR set-up and replies

/** The commit `branch` points at on origin, or null. */
function remoteHead(root, branch) {
  if (!branch) return null;
  const r = G.git(root, ["ls-remote", "origin", `refs/heads/${branch}`], { allowFail: true });
  return r.code === 0 ? (r.stdout.trim().split(/\s+/)[0] || null) : null;
}

/**
 * Before planning an address-review run: get the PR and its threads (agent: Azure DevOps tools), then check out the
 * PR branch and turn the threads into threads.md (CLI). Returns a step for the orchestrator, or null when ready.
 */
function addressSetup(root, runId, cfg, state, F, notes) {
  const pilot = state.pilot ?? {};
  const dir = relRunDir(root, runId);
  const t = state.prTarget ?? { prId: state.prId };
  const prFile = path.join(runDir(root, runId), "pr.json");
  const threadsFile = path.join(runDir(root, runId), "threads-raw.json");
  if (!fs.existsSync(prFile) || !fs.existsSync(threadsFile)) {
    if (!t.repo || !t.project) {
      return { stop: true, reason: `Cannot tell which repository PR ${t.prId} belongs to: origin is not an Azure DevOps remote. Pass the PR's URL instead of its id.` };
    }
    if (pilot.addressFetched) {
      return {
        stop: true,
        reason: `The PR (${dir}/pr.json) and its threads (${dir}/threads-raw.json) were not saved. ${viaSkills(cfg) ? "Could your Azure DevOps skill fetch them (is `az` signed in)?" : "Is the Azure DevOps MCP server connected in OpenCode?"}`,
      };
    }
    setPilot(root, runId, { addressFetched: true });
    const target = { repositoryId: t.repo, pullRequestId: t.prId, project: t.project };
    return {
      phase: "fetch",
      fetch: [
        { op: "get the pull request", tool: "repo_pull_request", args: { action: "get", ...target }, saveTo: `${dir}/pr.json` },
        { op: "list the pull request's comment threads", tool: "repo_pull_request_thread", args: { action: "list", ...target }, saveTo: `${dir}/threads-raw.json` },
      ],
      then: viaSkills(cfg)
        ? SKILL_INTRO +
          `Do both operations in \`fetch\` (\`op\`, with the values in \`args\`) and save each one's raw JSON output, unmodified, ` +
          `to its \`saveTo\` file — redirect the command's JSON output straight to the file. Then run \`${F} advance ${runId}\`.`
        : `Call both Azure DevOps tools in \`fetch\` in ONE message (tool names end with \`tool\`; older servers: ` +
          `\`repo_get_pull_request_by_id\` and \`repo_list_pull_request_threads\` with the same args minus \`action\`). Then write ` +
          `each tool's raw output, unmodified, to its \`saveTo\` file (both writes in one message), and run \`${F} advance ${runId}\`.`,
    };
  }
  try {
    A.checkoutPrBranch(root, runId);
  } catch (e) {
    return { stop: true, reason: e.message };
  }
  const th = A.importThreads(root, runId);
  if (th.threads === 0) {
    R.setRunStatus(root, runId, "complete", { finishedAt: new Date().toISOString() });
    return {
      done: true,
      summary: { status: "nothing to address", pr: t.prId, notes: [`PR ${t.prId} has no open review threads.`] },
      then: "Reply to the user that the PR has no open review threads, so there is nothing to address. Run no more commands.",
    };
  }
  setPilot(root, runId, { addressReady: true });
  notes.push(`PR ${t.prId}: ${th.threads} open thread(s), working on branch ${R.loadState(root, runId).branch}.`);
  return null;
}

/** After an address-review run is built and pushed: reply on every thread (agent: Azure DevOps tool). */
function replying(root, runId, cfg, F, notes) {
  const state = R.loadState(root, runId);
  const rp = state.pilot?.replies ?? {};
  if (rp.done) return null;
  if (rp.posting) {
    const posted = readJsonIfExists(path.join(runDir(root, runId), "replies-posted.json"), {});
    const failed = Object.entries(posted).filter(([, v]) => !String(v.result).startsWith("ok"));
    notes.push(`Replied on ${Object.keys(posted).length - failed.length} of ${rp.count} thread(s)${failed.length ? `; failed: ${failed.map(([id, v]) => `${id} (${v.result})`).join(", ")}` : ""}.`);
    setPilot(root, runId, { replies: { ...rp, posting: false, done: true } });
    return null;
  }
  // Replies must never claim fixes the PR doesn't have: every commit has to be on origin first.
  const committed = Object.values(state.tasks).some((t) => t.commit);
  const head = G.headSha(root);
  if (committed && remoteHead(root, state.branch) !== head) {
    notes.push(`The fixes were not pushed to origin/${state.branch} (run-level checks failing, or the push failed), so no replies were posted. Push the branch, then run \`${F} address replies ${runId}\` and post them.`);
    setPilot(root, runId, { replies: { done: true, skipped: "not pushed" } });
    return null;
  }
  const { replies } = A.replyPayloads(root, runId);
  if (!replies.length) {
    setPilot(root, runId, { replies: { done: true, count: 0 } });
    return null;
  }
  setPilot(root, runId, { replies: { posting: true, count: replies.length } });
  return {
    phase: "reply",
    reply: replies.map((r) => ({ tool: "repo_pull_request_thread_write", threadId: r.threadId, args: r.args })),
    then:
      (viaSkills(cfg)
        ? SKILL_INTRO +
          `For each entry in \`reply\`, reply on thread \`threadId\` of the PR with exactly \`args.content\` and set the thread's ` +
          `status to \`args.status\` when it is given. Never edit \`content\`. `
        : `Call the Azure DevOps tool ending with \`repo_pull_request_thread_write\` once per entry in \`reply\`, with exactly its ` +
          `\`args\` (all calls in ONE message; older servers: \`repo_reply_to_comment\` with the same content). Never edit \`content\`. `) +
      `Then record every result and advance in ONE shell command: \`${F} address record ${runId} <threadId> ok ; … ; ${F} advance ${runId}\` ` +
      `(use \`failed:<short reason>\` for a call that failed).`,
  };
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
            also: viaSkills(cfg)
              ? `In the same message, list the comment threads of PR ${prep.pr?.id} with your Azure DevOps CLI skill and save the raw JSON output to \`${dir}/existing-threads.json\` (so re-runs don't repeat comments).`
              : `In the same message, call the Azure DevOps "list PR threads" tool for PR ${prep.pr?.id} and write its raw output to \`${dir}/existing-threads.json\` (so re-runs don't repeat comments).`,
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
          (viaSkills(cfg)
            ? SKILL_INTRO +
              `For every entry in \`post.inline\` and then \`post.summary\`, create a comment thread on the PR with exactly ` +
              `\`args.content\` — on \`args.filePath\` at \`args.rightFileStartLine\` when those are given (the summary has no file). ` +
              `Note each new thread's id. Then record each result in ONE shell command: `
            : `For every entry in \`post.inline\` and then \`post.summary\`, call the Azure DevOps thread-write tool with exactly its \`args\` ` +
              `(all calls may go in one message). Then record each result in ONE shell command: `) +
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

/** Best-effort: tokens and cost per agent from OpenCode's sessions, for the report. Never fails the run. */
function recordUsage(root, runId, state) {
  try {
    const r = collectRunUsage({ root, since: state.createdAt, until: state.finishedAt ?? new Date().toISOString() });
    writeJson(path.join(runDir(root, runId), "usage.json"), r.ok ? r.usage : { ok: false, reason: r.reason });
  } catch {
    // usage is informational only
  }
}

function finish(root, runId, cfg, notes) {
  const state = R.finishRun(root, runId);
  recordUsage(root, runId, state);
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
