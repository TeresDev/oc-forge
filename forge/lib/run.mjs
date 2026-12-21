// Run lifecycle and the per-task state machine.
//
//   pending ──start──▶ building ──verify──▶ verifying ──verdict──▶ verified ──commit──▶ done
//      ▲                  │                                  │
//      └──── (attempts left) ◀── failed ◀────────────────────┘
//                                  └── (no attempts left) ──▶ blocked
//
// State lives in .forge/runs/<runId>/state.json and is written atomically after every
// transition, so an interrupted session resumes exactly where it stopped (`forge run resume`).
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseAdoRemote } from "./ado.mjs";
import { runChecks } from "./checks.mjs";
import * as G from "./git.mjs";
import { formatValidation, generatedOf, normalizePlan, normPath, validatePlan, writesOf } from "./plan.mjs";
import { assertSafeId, forgeInvocation, listDirs, runDir, runsDir } from "./paths.mjs";
import {
  appendJsonl,
  ForgeError,
  matchesAny,
  nowIso,
  readJson,
  readJsonIfExists,
  slugify,
  stamp,
  writeJson,
  writeText,
} from "./util.mjs";

/** Paths that belong to Forge/OpenCode tooling and never count as a task's change. */
export const TOOLING_PATHS = [".forge/**", ".opencode/**", "forge.json"];

const FINAL_RUN_STATES = new Set(["complete", "partial", "abandoned"]);

// ---------------------------------------------------------------- run files

function statePath(root, runId) {
  return path.join(runDir(root, runId), "state.json");
}
export function planPath(root, runId) {
  return path.join(runDir(root, runId), "plan.json");
}
function event(root, runId, type, data = {}) {
  appendJsonl(path.join(runDir(root, runId), "events.jsonl"), { ts: nowIso(), type, ...data });
}

export function loadState(root, runId) {
  assertSafeId(runId, "run id");
  const file = statePath(root, runId);
  if (!fs.existsSync(file)) throw new ForgeError(`Run "${runId}" not found (no ${path.relative(root, file)}). List runs with \`forge run list\`.`);
  return readJson(file);
}
function saveState(root, state) {
  state.updatedAt = nowIso();
  writeJson(statePath(root, state.runId), state);
}
/** Load, change and save run state in one step; `fn` mutates the state in place. */
export function mutateState(root, runId, fn, eventType, eventData = {}) {
  const state = loadState(root, runId);
  fn(state);
  saveState(root, state);
  if (eventType) event(root, runId, eventType, eventData);
  return state;
}

export function savePlan(root, runId, plan) {
  writeJson(planPath(root, runId), plan);
}

export function loadPlan(root, runId) {
  const file = planPath(root, runId);
  if (!fs.existsSync(file)) throw new ForgeError(`Run "${runId}" has no plan yet. The planner must write ${path.relative(root, file)}.`);
  return normalizePlan(readJson(file));
}

export function listRuns(root) {
  return listDirs(runsDir(root))
    .map((id) => readJsonIfExists(statePath(root, id)))
    .filter(Boolean);
}

/** Resolve an explicit run id, or fall back to the most recent unfinished run. */
export function resolveRunId(root, maybe, { anyStatus = false } = {}) {
  if (maybe) return assertSafeId(maybe, "run id");
  const runs = listRuns(root).filter((r) => anyStatus || !FINAL_RUN_STATES.has(r.status));
  if (runs.length === 0) throw new ForgeError("No unfinished Forge run found. Start one with `forge run new --goal \"...\"`.");
  return runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1).runId;
}

// ---------------------------------------------------------------- run lifecycle

/**
 * @param {{mode?: "idea"|"ticket"|"address"|"ci"|"deps", noBranch?: boolean, ticketId?: number, prId?: number}} [opts]
 */
export function newRun(root, goal, opts = {}) {
  if (!goal || !String(goal).trim()) throw new ForgeError("`--goal` is required: describe the idea to build.");
  G.ensureExcluded(root);
  let runId = `${stamp()}-${slugify(goal, 32)}`;
  for (let n = 2; fs.existsSync(runDir(root, runId)); n++) runId = `${stamp()}-${slugify(goal, 30)}-${n}`;
  const state = {
    runId,
    goal: String(goal).trim(),
    status: "planning",
    createdAt: nowIso(),
    tasks: {},
    reviews: [],
    fixRounds: 0,
    mode: opts.mode ?? "idea",
    noBranch: Boolean(opts.noBranch),
    ...(opts.ticketId ? { ticketId: opts.ticketId } : {}),
    ...(opts.prId ? { prId: opts.prId } : {}),
    ...(opts.context ? { context: String(opts.context).trim() } : {}),
  };
  fs.mkdirSync(runDir(root, runId), { recursive: true });
  saveState(root, state);
  event(root, runId, "run.created", { goal: state.goal });
  return { runId, runDir: runDir(root, runId), planPath: planPath(root, runId) };
}

/**
 * Append tasks to a plan that is still being written (status "planning"). Large plans are written in batches so no
 * single model output has to hold the whole plan (long outputs get cut off). Full validation is `plan validate`.
 */
export function appendPlanTasks(root, runId, raw) {
  const state = loadState(root, runId);
  if (state.status !== "planning") throw new ForgeError("The plan is already accepted; use `forge plan amend` to add tasks.");
  const tasks = Array.isArray(raw) ? raw : raw?.tasks;
  if (!Array.isArray(tasks) || !tasks.length || tasks.some((t) => !t || typeof t !== "object" || !t.id)) {
    throw new ForgeError("Expected a non-empty JSON array of task objects, each with an `id`.");
  }
  const file = planPath(root, runId);
  if (!fs.existsSync(file)) throw new ForgeError(`Write ${path.relative(root, file)} first (goal, context, acceptance and "tasks": []), then append tasks.`);
  const plan = readJson(file);
  plan.tasks = Array.isArray(plan.tasks) ? plan.tasks : [];
  const have = new Set(plan.tasks.map((t) => t.id));
  const dup = tasks.filter((t) => have.has(t.id)).map((t) => t.id);
  if (dup.length) throw new ForgeError(`Task id(s) already in the plan: ${dup.join(", ")}. Edit them in the plan file instead.`);
  plan.tasks.push(...tasks);
  writeJson(file, plan);
  return { added: tasks.map((t) => t.id), total: plan.tasks.length };
}

/**
 * Edit a plan that is still being written, one task or contract at a time, so fixing a validation or critic
 * issue never means re-reading or rewriting the whole plan file. `patch` is
 * `{ tasks: { <id>: {fields} | null }, contracts: { <id>: {fields} | null } }`: fields shallow-merge into the
 * existing item (or create it when the id is new); null removes it. The patch is saved even when the plan is then
 * invalid, so the planner can keep fixing; `dryRun` validates without saving.
 */
export function patchPlan(root, runId, patch, cfg, { dryRun = false } = {}) {
  const state = loadState(root, runId);
  if (state.status !== "planning") throw new ForgeError("plan patch works while planning; use plan amend or plan revise after the plan is accepted.");
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new ForgeError("Expected a JSON object: { \"tasks\": { \"T3\": {...} | null }, \"contracts\": { \"C1\": {...} | null } }.");
  const extra = Object.keys(patch).filter((k) => k !== "tasks" && k !== "contracts");
  if (extra.length) throw new ForgeError(`plan patch changes only "tasks" and "contracts" (got ${extra.join(", ")}); edit other fields in the plan file.`);
  for (const k of ["tasks", "contracts"]) {
    if (patch[k] !== undefined && (typeof patch[k] !== "object" || patch[k] === null || Array.isArray(patch[k]))) {
      throw new ForgeError(`"${k}" must be an object keyed by ${k === "tasks" ? "task" : "contract"} id, e.g. {"T3": {...}} — not a list.`);
    }
  }
  const file = planPath(root, runId);
  if (!fs.existsSync(file)) throw new ForgeError(`Write ${path.relative(root, file)} first, then patch it.`);
  const plan = readJson(file);
  const apply = (list, changes, kind) => {
    const items = Array.isArray(list) ? [...list] : [];
    for (const [id, fields] of Object.entries(changes ?? {})) {
      const at = items.findIndex((x) => x?.id === id);
      if (fields === null) {
        if (at < 0) throw new ForgeError(`No ${kind} ${id} to remove.`);
        items.splice(at, 1);
      } else if (fields && typeof fields === "object" && !Array.isArray(fields)) {
        if (at < 0) items.push({ ...fields, id });
        else items[at] = { ...items[at], ...fields, id };
      } else {
        throw new ForgeError(`${kind} ${id}: give an object of fields to set, or null to remove it.`);
      }
    }
    return items;
  };
  const next = { ...plan, tasks: apply(plan.tasks, patch.tasks, "task"), contracts: apply(plan.contracts, patch.contracts, "contract") };
  if (!next.contracts.length && !Array.isArray(plan.contracts)) delete next.contracts;
  const result = validatePlan(next, cfg, runValidationContext(root, runId));
  if (!dryRun) {
    writeJson(file, next);
    event(root, runId, "plan.patched", { tasks: Object.keys(patch.tasks ?? {}), contracts: Object.keys(patch.contracts ?? {}) });
  }
  return result;
}

/** One task of a plan with the contracts it owns or uses: a small read instead of the whole plan. */
export function showPlanTask(root, runId, taskId) {
  const plan = loadPlan(root, runId);
  const task = plan.tasks.find((t) => t.id === taskId);
  if (!task) throw new ForgeError(`No task ${taskId} in run ${runId}.`);
  const contracts = (plan.contracts ?? []).filter((c) => c.owner === taskId || (task.uses ?? []).includes(c.id));
  return { task, contracts };
}

/** Extra validation context a run carries: its work item and (address mode) its PR threads. */
export function runValidationContext(root, runId) {
  const dir = runDir(root, runId);
  return {
    ticket: readJsonIfExists(path.join(dir, "ticket.json"), null),
    threads: readJsonIfExists(path.join(dir, "threads.json"), null),
  };
}

export function validateRunPlan(root, runId, cfg) {
  const plan = readJson(planPath(root, runId));
  return validatePlan(plan, cfg, runValidationContext(root, runId));
}

/**
 * Lock the plan in and prepare the repository: record the base commit, create the run branch,
 * initialise task state. Fails (with the validator's report) if the plan is invalid.
 */
export function acceptPlan(root, runId, cfg, { allowDirty = false, acceptOpenCritique = false } = {}) {
  const state = loadState(root, runId);
  if (state.status !== "planning") throw new ForgeError(`Run ${runId} is already "${state.status}"; the plan was accepted earlier.`);
  const result = validateRunPlan(root, runId, cfg);
  if (result.errors.length) throw new ForgeError(formatValidation(result));
  const critique = latestCritique(root, runId);
  if (critique && critique.verdict === "revise" && !acceptOpenCritique && fs.statSync(planPath(root, runId)).mtimeMs <= Date.parse(critique.at)) {
    throw new ForgeError(`The plan critic asked for revisions (${critique.issues.filter((i) => i.severity === "blocking").length} blocking issue(s)) and the plan has not changed since. Revise the plan, or record a new critique.`);
  }

  const dirty = G.dirtyFiles(root).filter((f) => !matchesAny(f, TOOLING_PATHS));
  if (dirty.length && !allowDirty && !cfg.run.allowDirtyTree) {
    throw new ForgeError(
      `The working tree has uncommitted changes (${dirty.slice(0, 5).join(", ")}${dirty.length > 5 ? ", …" : ""}). ` +
        "Commit or stash them first so Forge can attribute every change to a task, or pass --allow-dirty.",
    );
  }

  writeJson(planPath(root, runId), result.plan); // store the normalised plan
  state.baseSha = G.headSha(root);
  state.baseBranch = G.currentBranch(root);
  if (!state.baseSha) throw new ForgeError("The repository has no commits yet. Make an initial commit first.");
  if (cfg.run.createBranch && !state.noBranch) {
    const branch = `${cfg.run.branchPrefix}${runId}`;
    if (G.branchExists(root, branch)) throw new ForgeError(`Branch ${branch} already exists.`);
    G.git(root, ["checkout", "-q", "-b", branch]);
    state.branch = branch;
  } else {
    state.branch = state.baseBranch;
  }
  state.tasks = Object.fromEntries(result.plan.tasks.map((t) => [t.id, newTaskState()]));
  state.status = "building";
  state.acceptedAt = nowIso();
  saveState(root, state);
  event(root, runId, "plan.accepted", { tasks: result.plan.tasks.length, branch: state.branch, baseSha: state.baseSha });
  return { state, warnings: result.warnings };
}

/**
 * Append new tasks to an accepted plan (integration fixes). The whole plan is re-validated;
 * write conflicts with tasks that are already done are allowed.
 */
export function amendPlan(root, runId, rawTasks, cfg, { dryRun = false } = {}) {
  const state = loadState(root, runId);
  if (state.status === "planning") throw new ForgeError("The plan is not accepted yet — edit plan.json directly instead of amending.");
  const plan = loadPlan(root, runId);
  const added = Array.isArray(rawTasks) ? rawTasks : rawTasks?.tasks;
  if (!Array.isArray(added) || added.length === 0) throw new ForgeError("Amendment must be a non-empty JSON array of task objects.");
  const clash = added.filter((t) => plan.tasks.some((x) => x.id === t?.id)).map((t) => t.id);
  if (clash.length) throw new ForgeError(`Task id(s) already in the plan: ${clash.join(", ")}. Use new ids.`);
  const settled = new Set(Object.entries(state.tasks).filter(([, t]) => t.status === "done").map(([id]) => id));
  const merged = { ...plan, tasks: [...plan.tasks, ...added] };
  const limits = { ...cfg, plan: { ...cfg.plan, maxTasks: cfg.plan.maxTasks + 10 } };
  const result = validatePlan(merged, limits, { settled, budgetFor: new Set(added.map((t) => t?.id)), ...runValidationContext(root, runId) });
  if (result.errors.length) throw new ForgeError(formatValidation(result));
  if (dryRun) return { valid: true, added: added.map((t) => t.id), warnings: result.warnings };
  savePlan(root, runId, result.plan);
  mutateState(
    root,
    runId,
    (s) => {
      for (const t of added) s.tasks[t.id] = newTaskState();
      s.status = "building";
    },
    "plan.amended",
    { tasks: added.map((t) => t.id) },
  );
  return { valid: true, added: added.map((t) => t.id), warnings: result.warnings };
}

/**
 * Replace the definitions of unfinished tasks (pending, failed or blocked) of an accepted plan — used after the user
 * answered a question about a blocked task. Revised tasks go back to the queue with a fresh attempt count; new task
 * objects (new ids) may be included too. Tasks that are done or in progress cannot be changed.
 */
export function revisePlanTasks(root, runId, rawTasks, cfg, { dryRun = false } = {}) {
  const state = loadState(root, runId);
  if (state.status === "planning") throw new ForgeError("The plan is not accepted yet — edit plan.json directly instead.");
  const plan = loadPlan(root, runId);
  const changed = Array.isArray(rawTasks) ? rawTasks : rawTasks?.tasks;
  if (!Array.isArray(changed) || changed.length === 0 || changed.some((t) => !t || typeof t !== "object" || !t.id)) {
    throw new ForgeError("A revision must be a non-empty JSON array of complete task objects, each with an `id`.");
  }
  const locked = changed.filter((t) => ["done", "building", "verifying", "verified"].includes(state.tasks[t.id]?.status)).map((t) => t.id);
  if (locked.length) throw new ForgeError(`Task(s) ${locked.join(", ")} are done or in progress and cannot be revised. Add new tasks instead.`);
  const byId = new Map(changed.map((t) => [t.id, t]));
  const added = changed.filter((t) => !plan.tasks.some((x) => x.id === t.id));
  const merged = { ...plan, tasks: [...plan.tasks.map((t) => byId.get(t.id) ?? t), ...added] };
  const settled = new Set(Object.entries(state.tasks).filter(([, t]) => t.status === "done").map(([id]) => id));
  const limits = { ...cfg, plan: { ...cfg.plan, maxTasks: cfg.plan.maxTasks + 10 } };
  const result = validatePlan(merged, limits, { settled, budgetFor: new Set(changed.map((t) => t.id)), ...runValidationContext(root, runId) });
  if (result.errors.length) throw new ForgeError(formatValidation(result));
  const ids = changed.map((t) => t.id);
  if (dryRun) return { valid: true, revised: ids, warnings: result.warnings };
  savePlan(root, runId, result.plan);
  mutateState(
    root,
    runId,
    (s) => {
      // The old failures described the old brief; keep them aside so they are not repeated in the new one.
      for (const id of ids) s.tasks[id] = { ...newTaskState(), ...(s.tasks[id]?.history?.length ? { revisedFrom: s.tasks[id].history } : {}) };
      s.status = "building";
    },
    "plan.revised",
    { tasks: ids },
  );
  return { valid: true, revised: ids, warnings: result.warnings };
}

function newTaskState() {
  return { status: "pending", attempts: 0, history: [] };
}

/** Put interrupted work back in the queue (tasks left "building"/"verifying" by a crashed session). */
export function resumeRun(root, runId) {
  const state = loadState(root, runId);
  const reset = [];
  for (const [id, t] of Object.entries(state.tasks)) {
    if (t.status === "building" || t.status === "verifying") {
      t.status = t.attempts >= 1 ? "failed" : "pending";
      t.history.at(-1) && (t.history.at(-1).result = "interrupted");
      reset.push(id);
    }
  }
  saveState(root, state);
  if (reset.length) event(root, runId, "run.resumed", { reset });
  return { state, reset };
}

// ---------------------------------------------------------------- scheduling

/**
 * What should the orchestrator do next?
 * @returns {{action: "build"|"commit"|"wait"|"complete"|"blocked"|"plan", tasks: string[], message: string}}
 */
export function nextAction(root, runId, cfg) {
  const state = loadState(root, runId);
  if (state.status === "planning") {
    return { action: "plan", tasks: [], message: "No accepted plan yet. Run the planner, then `forge plan accept`." };
  }
  const plan = loadPlan(root, runId);
  const tasks = plan.tasks;
  const st = (id) => state.tasks[id]?.status;
  const verified = tasks.filter((t) => st(t.id) === "verified").map((t) => t.id);
  if (verified.length) {
    return { action: "commit", tasks: verified, message: `Commit verified task(s) ${verified.join(", ")} (forge-integrator).` };
  }
  const inFlight = tasks.filter((t) => ["building", "verifying"].includes(st(t.id))).map((t) => t.id);
  const blocked = blockedTasks(plan, state);
  const ready = tasks.filter(
    (t) =>
      (st(t.id) === "pending" || (st(t.id) === "failed" && state.tasks[t.id].attempts < cfg.run.maxAttempts)) &&
      t.dependsOn.every((d) => st(d) === "done"),
  );
  const slots = Math.max(0, cfg.run.maxParallelBuilders - inFlight.length);
  if (ready.length && slots > 0) {
    // Never hand out two tasks that write the same file at once.
    const busy = new Set(tasks.filter((t) => inFlight.includes(t.id)).flatMap((t) => writesOf(t).map(normPath)));
    const picked = [];
    for (const t of ready) {
      if (picked.length >= slots) break;
      const w = writesOf(t).map(normPath);
      if (w.some((f) => busy.has(f))) continue;
      w.forEach((f) => busy.add(f));
      picked.push(t.id);
    }
    if (picked.length) {
      return { action: "build", tasks: picked, message: `Start task(s) ${picked.join(", ")}: \`forge task start ${runId} <taskId>\`, then forge-builder, then forge-verifier.` };
    }
  }
  if (inFlight.length) {
    return { action: "wait", tasks: inFlight, message: `Finish in-flight task(s) ${inFlight.join(", ")} (verify + verdict) before starting more.` };
  }
  if (tasks.every((t) => st(t.id) === "done")) {
    return { action: "complete", tasks: [], message: "All tasks are done. Run `forge run verify`, then the review phase." };
  }
  return {
    action: "blocked",
    tasks: blocked.map((b) => b.id),
    message: `No task can proceed. Blocked: ${blocked.map((b) => `${b.id} (${b.reason})`).join("; ")}. Report this to the operator.`,
  };
}

function blockedTasks(plan, state) {
  const out = [];
  for (const t of plan.tasks) {
    const s = state.tasks[t.id];
    if (!s) continue;
    if (s.status === "blocked") out.push({ id: t.id, reason: `failed ${s.attempts} attempt(s)` });
    else if (s.status !== "done") {
      const bad = t.dependsOn.filter((d) => state.tasks[d]?.status === "blocked");
      if (bad.length) out.push({ id: t.id, reason: `depends on blocked ${bad.join(", ")}` });
    }
  }
  return out;
}

// ---------------------------------------------------------------- task transitions

function getTask(plan, state, taskId) {
  const task = plan.tasks.find((t) => t.id === taskId);
  if (!task || !state.tasks[taskId]) {
    throw new ForgeError(`Task "${taskId}" is not in run ${state.runId}. Tasks: ${plan.tasks.map((t) => t.id).join(", ")}.`);
  }
  return { task, ts: state.tasks[taskId] };
}

function taskDir(root, runId, taskId) {
  return path.join(runDir(root, runId), "tasks", assertSafeId(taskId, "task id"));
}

export function startTask(root, runId, taskId, cfg) {
  const state = loadState(root, runId);
  const plan = loadPlan(root, runId);
  const { task, ts } = getTask(plan, state, taskId);
  if (!(ts.status === "pending" || ts.status === "failed")) {
    throw new ForgeError(`Task ${taskId} is "${ts.status}"; only pending or failed tasks can start.`);
  }
  if (ts.attempts >= cfg.run.maxAttempts) {
    throw new ForgeError(`Task ${taskId} already used ${ts.attempts}/${cfg.run.maxAttempts} attempts.`);
  }
  const notDone = task.dependsOn.filter((d) => state.tasks[d]?.status !== "done");
  if (notDone.length) throw new ForgeError(`Task ${taskId} depends on unfinished task(s): ${notDone.join(", ")}.`);
  const busy = Object.entries(state.tasks).filter(([, t]) => t.status === "building" || t.status === "verifying");
  if (busy.length >= cfg.run.maxParallelBuilders) {
    throw new ForgeError(`run.maxParallelBuilders is ${cfg.run.maxParallelBuilders} and ${busy.map(([id]) => id).join(", ")} still in flight.`);
  }

  ts.attempts += 1;
  ts.status = "building";
  ts.startSha = G.headSha(root);
  ts.preDirty = G.dirtyFiles(root);
  ts.history.push({ attempt: ts.attempts, startedAt: nowIso(), result: "building" });
  const brief = renderBrief({ root, runId, plan, task, ts, cfg });
  const briefFile = path.join(taskDir(root, runId, taskId), `brief-${ts.attempts}.md`);
  writeText(briefFile, brief);
  ts.brief = path.relative(root, briefFile).split(path.sep).join("/");
  saveState(root, state);
  event(root, runId, "task.started", { taskId, attempt: ts.attempts });
  return { brief, briefPath: ts.brief, attempt: ts.attempts };
}

/** Changes made while the task was building, split into in-scope / out-of-scope / denied. */
export function scopeReport(root, plan, state, task, cfg) {
  const ts = state.tasks[task.id];
  const pre = new Set(ts.preDirty ?? []);
  // A retry may also fix files of earlier (done) tasks its checks failed in (ts.repairs, see verdictTask).
  const writes = new Set([...writesOf(task), ...(ts.repairs ?? [])].map(normPath));
  // Files owned by other tasks that are in flight at the same time are not violations.
  const others = plan.tasks.filter((t) => t.id !== task.id && ["building", "verifying"].includes(state.tasks[t.id]?.status));
  const parallel = new Set(others.flatMap((t) => writesOf(t).map(normPath)));
  const parallelGen = others.flatMap(generatedOf);
  // Files the task's scripts generate (rendered images, …) are in scope when they match its `files.generated` globs.
  const generated = generatedOf(task);
  // Builders cannot commit (their permissions deny it), so the task's work is exactly the
  // uncommitted changes. Commits made by someone else mid-task are not attributed to the task;
  // a builder that commits anyway leaves nothing uncommitted and fails "no change made".
  const changed = G.dirtyFiles(root).filter((f) => !matchesAny(f, TOOLING_PATHS));
  const own = changed.filter((f) => !pre.has(f) || writes.has(f) || matchesAny(f, generated));
  const allowedExtra = [...cfg.plan.alwaysAllowedFiles, ...generated];
  const inScope = own.filter((f) => writes.has(f) || matchesAny(f, allowedExtra));
  const outOfScope = own.filter((f) => !writes.has(f) && !matchesAny(f, allowedExtra) && !parallel.has(f) && !matchesAny(f, parallelGen));
  const denied = own.filter((f) => matchesAny(f, cfg.plan.deniedPaths.filter((g) => !TOOLING_PATHS.includes(g))));
  const missing = (task.files.create ?? []).filter((f) => !fs.existsSync(path.join(root, f)));
  const headMoved = Boolean(ts.startSha) && G.headSha(root) !== ts.startSha;
  return { changed: own, inScope, outOfScope, denied, missing, headMoved };
}

/**
 * Run the task's machine checks plus the scope check. With record=false this is a dry run a
 * builder can use on itself; with record=true it is the verifier's official result.
 */
/** HEAD plus the content of every uncommitted file (tooling excluded): equal fingerprints = identical code. */
export function treeFingerprint(root) {
  const h = createHash("sha256");
  h.update(G.headSha(root) ?? "no-head");
  for (const f of G.dirtyFiles(root).filter((x) => !matchesAny(x, TOOLING_PATHS)).sort()) {
    const p = path.join(root, f);
    h.update(`\0${f}\0`);
    const st = fs.existsSync(p) ? fs.statSync(p) : null;
    h.update(st?.isFile() ? fs.readFileSync(p) : st ? "<dir>" : "<deleted>");
  }
  return h.digest("hex");
}

export async function verifyTask(root, runId, taskId, cfg, { record = true } = {}) {
  const state = loadState(root, runId);
  const plan = loadPlan(root, runId);
  const { task, ts } = getTask(plan, state, taskId);
  if (record && ts.status !== "building" && ts.status !== "verifying") {
    throw new ForgeError(`Task ${taskId} is "${ts.status}". Only a task that was started (building) can be verified.`);
  }
  // Command checks the builder's self-check already ran on exactly this code are not run again.
  const fingerprint = cfg.run.reuseSelfCheck ? treeFingerprint(root) : null;
  const sc = ts.selfCheck;
  const reusable = new Map(
    fingerprint && sc?.fingerprint === fingerprint && sc.attempt === ts.attempts ? sc.results.map((r) => [r.id, r]) : [],
  );
  const fresh = await runChecks(
    task.acceptance.filter((c) => !reusable.has(c.id)),
    { root, defaultTimeoutSec: cfg.run.defaultCheckTimeoutSec },
  );
  const results = task.acceptance.map((c) => (reusable.has(c.id) ? { ...reusable.get(c.id), reused: true } : fresh.shift()));
  if (!record && fingerprint) {
    const commandResults = results.filter((r) => r.type === "command" && (r.status === "pass" || r.status === "fail")).map(({ reused, ...r }) => r);
    mutateState(root, runId, (st) => {
      st.tasks[taskId].selfCheck = { fingerprint, attempt: ts.attempts, at: nowIso(), results: commandResults };
    });
  }
  const scope = scopeReport(root, plan, state, task, cfg);
  const scopeProblems = [];
  if (scope.outOfScope.length) scopeProblems.push(`changed files outside the task's file list: ${scope.outOfScope.join(", ")}`);
  if (scope.denied.length) scopeProblems.push(`changed protected files: ${scope.denied.join(", ")}`);
  if (scope.missing.length) scopeProblems.push(`files the task must create do not exist: ${scope.missing.join(", ")}`);
  if (scope.inScope.length === 0) scopeProblems.push("no in-scope file was changed — the task made no change");
  const verification = {
    attempt: ts.attempts,
    at: nowIso(),
    results,
    scope: { ...scope, problems: scopeProblems, status: scopeProblems.length ? "fail" : "pass" },
    judgements: {},
  };
  if (record) {
    ts.status = "verifying";
    ts.verification = verification;
    writeJson(path.join(taskDir(root, runId, taskId), `verify-${ts.attempts}.json`), verification);
    saveState(root, state);
    event(root, runId, "task.verified", { taskId, attempt: ts.attempts, ...summarize(verification) });
  }
  return { ...summarize(verification), verification };
}

function summarize(v) {
  const failed = v.results.filter((r) => r.status === "fail").map((r) => r.id);
  const pending = v.results.filter((r) => r.status === "pending" && !v.judgements[r.id]).map((r) => r.id);
  const judgedFail = Object.entries(v.judgements).filter(([, j]) => !j.pass).map(([id]) => id);
  return {
    mechanical: failed.length === 0 && v.scope.status === "pass" ? "pass" : "fail",
    failedChecks: failed,
    scopeProblems: v.scope.problems,
    pendingReview: pending,
    failedReview: judgedFail,
  };
}

export function judgeCriterion(root, runId, taskId, criterionId, pass, reason) {
  const state = loadState(root, runId);
  const plan = loadPlan(root, runId);
  const { task, ts } = getTask(plan, state, taskId);
  if (ts.status !== "verifying" || !ts.verification) throw new ForgeError(`Task ${taskId} has no recorded verification; run \`forge task verify\` first.`);
  const c = task.acceptance.find((a) => a.id === criterionId);
  if (!c) throw new ForgeError(`Criterion ${criterionId} is not part of task ${taskId}.`);
  if (c.check.type !== "review") throw new ForgeError(`Criterion ${criterionId} is a "${c.check.type}" check; only "review" criteria are judged by an agent.`);
  if (!reason || !String(reason).trim()) throw new ForgeError("A judgement needs --reason explaining the evidence.");
  ts.verification.judgements[criterionId] = { pass, reason: String(reason).trim(), at: nowIso() };
  saveState(root, state);
  event(root, runId, "task.judged", { taskId, criterionId, pass });
  return summarize(ts.verification);
}

/** Close verification: verified (→ commit) or failed (→ retry) or blocked (out of attempts). */
export function verdictTask(root, runId, taskId, cfg) {
  const state = loadState(root, runId);
  const plan = loadPlan(root, runId);
  const { ts } = getTask(plan, state, taskId);
  if (ts.status === "verified") return { status: "verified", next: "commit", failures: [] };
  if (ts.status !== "verifying" || !ts.verification) throw new ForgeError(`Task ${taskId} is "${ts.status}"; run \`forge task verify\` first.`);
  const s = summarize(ts.verification);
  if (s.pendingReview.length) {
    throw new ForgeError(`Review criteria not judged yet: ${s.pendingReview.join(", ")}. Use \`forge task judge ${runId} ${taskId} <criterionId> pass|fail --reason "..."\`.`);
  }
  const failures = failureNotes(ts.verification);
  const ok = s.mechanical === "pass" && s.failedReview.length === 0;
  const h = ts.history.at(-1);
  if (ok) {
    ts.status = "verified";
    h.result = "verified";
  } else {
    ts.status = ts.attempts >= cfg.run.maxAttempts ? "blocked" : "failed";
    h.result = "failed";
    h.failures = failures;
    const repairs = repairableFiles(plan, state, taskId, failures);
    if (repairs.length) ts.repairs = [...new Set([...(ts.repairs ?? []), ...repairs])];
  }
  h.endedAt = nowIso();
  saveState(root, state);
  event(root, runId, `task.${ts.status}`, { taskId, attempt: ts.attempts, failures });
  const next = ok ? "commit" : ts.status === "blocked" ? "blocked" : "retry";
  return { status: ts.status, next, failures, attemptsLeft: cfg.run.maxAttempts - ts.attempts };
}

/**
 * One step after a builder reports back: verify (reusing its self-check), record the verdict, and commit when it
 * passes. Returns "needs-review" when the task has review criteria an agent must judge first (forge-verifier).
 */
export async function finishTask(root, runId, taskId, cfg) {
  const { ts } = getTask(loadPlan(root, runId), loadState(root, runId), taskId);
  if (ts.status === "done") return { status: "done", sha: ts.commit ?? null, next: nextAction(root, runId, cfg) };
  if (ts.status === "building") await verifyTask(root, runId, taskId, cfg, { record: true });
  else if (ts.status !== "verifying" && ts.status !== "verified") {
    throw new ForgeError(`Task ${taskId} is "${ts.status}"; only a started task can be finished.`);
  }
  const now = loadState(root, runId).tasks[taskId];
  if (now.status === "verifying") {
    const s = summarize(now.verification);
    if (s.pendingReview.length) {
      return {
        status: "needs-review",
        pendingReview: s.pendingReview,
        mechanical: s.mechanical,
        next: `Launch forge-verifier with "Verify Forge task ${taskId} of run ${runId}", then run \`forge task finish ${runId} ${taskId}\` again.`,
      };
    }
    const v = verdictTask(root, runId, taskId, cfg);
    if (v.status !== "verified") return { ...v, next: nextAction(root, runId, cfg) };
  }
  const c = commitTask(root, runId, taskId, cfg);
  return { status: "done", ...c, next: nextAction(root, runId, cfg) };
}

/**
 * Files an earlier, finished task wrote that this task's failed checks name (e.g. a type error a later build
 * check finds in them). The task can't pass without fixing them and their own task is done, so the retry may
 * change them; otherwise the run stalls on a file nobody is allowed to touch.
 */
function repairableFiles(plan, state, taskId, failures) {
  const text = failures.join("\n");
  const own = new Set(writesOf(plan.tasks.find((t) => t.id === taskId)).map(normPath));
  const done = plan.tasks.filter((t) => t.id !== taskId && state.tasks[t.id]?.status === "done");
  const candidates = [...new Set(done.flatMap((t) => writesOf(t).map(normPath)))].filter((f) => !own.has(f));
  return candidates.filter((f) => text.includes(f)).sort();
}

function failureNotes(v) {
  const notes = [];
  for (const r of v.results) {
    if (r.status === "fail") notes.push(`${r.id} (${r.type}) failed: ${r.detail}${r.output ? `\n${r.output}` : ""}`);
  }
  for (const [id, j] of Object.entries(v.judgements)) if (!j.pass) notes.push(`${id} (review) failed: ${j.reason}`);
  for (const p of v.scope.problems) notes.push(`scope: ${p}`);
  return notes;
}

/** The builder gave up (e.g. the brief is impossible). Counts as a failed attempt. */
export function failTask(root, runId, taskId, reason, cfg) {
  const state = loadState(root, runId);
  const plan = loadPlan(root, runId);
  const { ts } = getTask(plan, state, taskId);
  if (!["building", "verifying"].includes(ts.status)) throw new ForgeError(`Task ${taskId} is "${ts.status}", not in progress.`);
  ts.status = ts.attempts >= cfg.run.maxAttempts ? "blocked" : "failed";
  const h = ts.history.at(-1);
  h.result = "failed";
  h.failures = [`builder reported: ${reason || "no reason given"}`];
  h.endedAt = nowIso();
  saveState(root, state);
  event(root, runId, `task.${ts.status}`, { taskId, reason });
  return { status: ts.status, next: ts.status === "blocked" ? "blocked" : "retry" };
}

/** Commit exactly the task's in-scope changes on the run branch. */
export function commitTask(root, runId, taskId, cfg) {
  const state = loadState(root, runId);
  const plan = loadPlan(root, runId);
  const { task, ts } = getTask(plan, state, taskId);
  if (ts.status !== "verified") throw new ForgeError(`Task ${taskId} is "${ts.status}"; only verified tasks are committed.`);
  const scope = scopeReport(root, plan, state, task, cfg);
  let sha = null;
  if (cfg.run.commitPerTask && scope.inScope.length) {
    // Via stdin: a task that generates files (rendered images, …) can have thousands of them.
    G.git(root, ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: scope.inScope.join("\0") });
    const staged = G.git(root, ["diff", "--cached", "--name-only"]).stdout.trim();
    if (staged) {
      const wi = state.ticketId ? `\nWork-Item: #${state.ticketId}` : "";
      const msg = `forge(${taskId}): ${task.title}${state.ticketId ? ` #${state.ticketId}` : ""}\n\n${task.objective}\n\nForge-Run: ${runId}\nForge-Task: ${taskId}${wi}`;
      G.git(root, ["commit", "-q", "-m", msg]);
      sha = G.headSha(root);
    }
  }
  ts.status = "done";
  ts.commit = sha;
  ts.doneAt = nowIso();
  saveState(root, state);
  event(root, runId, "task.done", { taskId, commit: sha });
  return { commit: sha, files: scope.inScope };
}

export function resetTask(root, runId, taskId) {
  const state = loadState(root, runId);
  const plan = loadPlan(root, runId);
  const { ts } = getTask(plan, state, taskId);
  ts.status = "pending";
  ts.attempts = 0;
  saveState(root, state);
  event(root, runId, "task.reset", { taskId });
  return ts;
}

// ---------------------------------------------------------------- run-level verification & status

export async function verifyRun(root, runId, cfg) {
  const state = loadState(root, runId);
  const plan = loadPlan(root, runId);
  const results = await runChecks(plan.acceptance, { root, defaultTimeoutSec: cfg.run.defaultCheckTimeoutSec });
  state.runVerification = { at: nowIso(), results };
  saveState(root, state);
  event(root, runId, "run.verified", { failed: results.filter((r) => r.status === "fail").map((r) => r.id) });
  return results;
}

/**
 * Whether the run needs the integrator after its run-level checks: pushing a PR branch (address mode) or finding /
 * creating an Azure DevOps pull request (origin is an Azure DevOps repo). Otherwise there is nothing to deliver.
 */
export function integrationNeeded(root, runId, cfg) {
  const state = loadState(root, runId);
  if (state.mode === "address") return { needed: true, reason: "push the fixes to the PR branch" };
  const origin = G.remoteUrl(root);
  if (origin && parseAdoRemote(origin)) {
    return { needed: true, reason: cfg.delivery?.createPullRequest ? "find or create the Azure DevOps pull request" : "find the Azure DevOps pull request" };
  }
  return { needed: false, reason: origin ? "origin is not an Azure DevOps repository" : "no origin remote" };
}

export function setRunStatus(root, runId, status, extra = {}) {
  const state = loadState(root, runId);
  state.status = status;
  Object.assign(state, extra);
  saveState(root, state);
  event(root, runId, "run.status", { status, ...extra });
  return state;
}

export function finishRun(root, runId) {
  const state = loadState(root, runId);
  const all = Object.values(state.tasks);
  const runChecksOk = (state.runVerification?.results ?? []).every((r) => r.status !== "fail");
  // An address-review run may legitimately have no tasks (every thread answered with a reply).
  const hasWork = all.length > 0 || state.mode === "address";
  state.status = hasWork && all.every((t) => t.status === "done") && runChecksOk ? "complete" : "partial";
  state.finishedAt = nowIso();
  saveState(root, state);
  event(root, runId, "run.finished", { status: state.status });
  return state;
}

export function statusText(root, runId) {
  const state = loadState(root, runId);
  const lines = [`Run ${state.runId} — ${state.status}`, `Goal: ${state.goal}`];
  if (state.branch) lines.push(`Branch: ${state.branch} (base ${state.baseBranch} @ ${state.baseSha?.slice(0, 8)})`);
  if (state.status === "planning") {
    lines.push(`Plan file: ${path.relative(root, planPath(root, runId))} ${fs.existsSync(planPath(root, runId)) ? "(written, not accepted)" : "(not written yet)"}`);
    return lines.join("\n");
  }
  const plan = loadPlan(root, runId);
  const counts = {};
  lines.push("", "Tasks:");
  for (const t of plan.tasks) {
    const s = state.tasks[t.id] ?? { status: "?", attempts: 0 };
    counts[s.status] = (counts[s.status] ?? 0) + 1;
    const deps = t.dependsOn.length ? ` ← ${t.dependsOn.join(",")}` : "";
    lines.push(`  ${pad(s.status, 9)} ${pad(t.id, 6)} ${t.title}  [attempts ${s.attempts}${s.commit ? `, ${s.commit.slice(0, 8)}` : ""}]${deps}`);
  }
  lines.push("", `Totals: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join("  ")}`);
  if (state.runVerification) {
    const f = state.runVerification.results.filter((r) => r.status === "fail");
    lines.push(`Run checks: ${f.length ? `FAILED (${f.map((r) => r.id).join(", ")})` : "passed"}`);
  }
  if (state.reviews?.length) lines.push(`Reviews: ${state.reviews.join(", ")}`);
  return lines.join("\n");
}

function pad(s, n) {
  return String(s).padEnd(n);
}

// ---------------------------------------------------------------- the builder's brief

export function renderBrief({ root, runId, plan, task, ts, cfg }) {
  const F = forgeInvocation(root);
  const list = (xs) => (xs.length ? xs.map((x) => `- \`${x}\``).join("\n") : "- (none)");
  const crit = task.acceptance
    .map((c) => `- **${c.id}** — ${c.description}\n  - check: ${describeCheck(c.check)}`)
    .join("\n");
  const prior = ts.history
    .filter((h) => h.attempt < ts.attempts && h.failures?.length)
    .map((h) => `### Attempt ${h.attempt}\n${h.failures.map((f) => "```\n" + f + "\n```").join("\n")}`)
    .join("\n\n");
  const conventionLines = [...(plan.context.stack ? [`Stack: ${plan.context.stack}`] : []), ...plan.context.conventions];
  const conventions = conventionLines.length ? conventionLines.map((c) => `- ${c}`).join("\n") : "- Follow the style of the surrounding code.";
  const contracts = plan.contracts ?? [];
  const contractLine = (c) => `- **${c.id} ${c.name}**: ${c.definition}`;
  const owned = contracts.filter((c) => c.owner === task.id);
  const used = contracts.filter((c) => (task.uses ?? []).includes(c.id) && c.owner !== task.id);
  const contractSections =
    (owned.length ? `\n## Contracts you must provide\nOther tasks rely on these exactly as written.\n${owned.map(contractLine).join("\n")}\n` : "") +
    (used.length ? `\n## Contracts you can rely on\nEarlier tasks provide these; use them exactly as written and do not change them.\n${used.map(contractLine).join("\n")}\n` : "");
  const commands = Object.entries(plan.context.commands)
    .filter(([, v]) => v)
    .map(([k, v]) => `- ${k}: \`${v}\``)
    .join("\n");

  return `# Forge task ${task.id}: ${task.title}

Run \`${runId}\` · attempt ${ts.attempts} of ${cfg.run.maxAttempts} · kind: ${task.kind}

## Your one job
${task.objective}
${plan.goal ? `\n## Why\n${plan.goal}\n` : ""}${contractSections}
## Files you may change — and nothing else
Create:
${list(task.files.create)}
Modify:
${list(task.files.modify)}
${generatedOf(task).length ? `Generated (any file your commands produce under these globs; committed with the task):\n${list(generatedOf(task))}\n` : ""}
${ts.repairs?.length ? `## Files from earlier tasks you may fix\nYour checks failed in these files, which finished tasks wrote. Fix only what makes your checks fail, and keep their contracts.\n${list(ts.repairs)}\n\n` : ""}## Read these first
${list(task.files.read)}

## Steps
${task.instructions.map((s, i) => `${i + 1}. ${s}`).join("\n")}

## Done means every one of these holds
${crit}
${task.outOfScope.length ? `\n## Out of scope — do NOT do these\n${task.outOfScope.map((o) => `- ${o}`).join("\n")}\n` : ""}
## Project conventions
${conventions}
${commands ? `\n## Project commands\n${commands}\n` : ""}${prior ? `\n## Previous attempts FAILED — fix these causes first\n${prior}\n` : ""}
## Rules
1. Change only the files listed above. Touching any other file fails verification automatically.
   (Generated lockfiles are tolerated.) Never edit .env files, secrets, .git, .opencode or .forge.
2. Do not commit, push, rebase, or switch branches. The integrator commits for you.
3. Do not add features, refactors or "improvements" beyond the steps.
4. Check your own work before finishing — this runs the same checks the verifier will run:
   \`${F} task check ${runId} ${task.id}\`
   Fix and re-run until it reports \`mechanical: pass\` (review criteria are judged later).
5. If the task is impossible as written (missing dependency, contradictory steps), stop and say why.

## Final answer
Reply with exactly one of:
- \`DONE: <one line on what you changed>\`
- \`BLOCKED: <the specific reason the brief cannot be completed>\`
`;
}

export function describeCheck(ch) {
  switch (ch.type) {
    case "command":
      return `\`${ch.run}\` exits ${ch.expectExit}${ch.expectOutput ? ` and output matches /${ch.expectOutput}/` : ""}${ch.rejectOutput ? ` and output does NOT match /${ch.rejectOutput}/` : ""}`;
    case "file_exists":
      return `\`${ch.path}\` exists`;
    case "file_absent":
      return `\`${ch.path}\` does not exist`;
    case "file_contains":
      return `\`${ch.path}\` matches /${ch.pattern}/`;
    case "file_not_contains":
      return `\`${ch.path}\` does not match /${ch.pattern}/`;
    case "http":
      return `${ch.method ?? "GET"} ${ch.url} → ${ch.expectStatus}${ch.bodyContains ? ` with body containing ${JSON.stringify(ch.bodyContains)}` : ""}${ch.start ? ` (server started with \`${ch.start}\`)` : ""}`;
    case "review":
      return "judged by the verifier from the diff";
    default:
      return ch.type;
  }
}

// ---------------------------------------------------------------- plan critique

/** Whether this plan should go to the plan critic (plan.critique: auto|always|never). */
export function critiqueNeeded(plan, cfg) {
  const mode = cfg.plan.critique ?? "auto";
  if (mode === "always") return true;
  if (mode === "never") return false;
  return (plan?.tasks?.length ?? 0) >= (cfg.plan.critiqueMinTasks ?? 3);
}

export function latestCritique(root, runId) {
  const dir = path.join(runDir(root, runId), "critiques");
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  return files.length ? readJson(path.join(dir, files.at(-1))) : null;
}

/** Record the plan critic's verdict: {verdict: "approve"|"revise", issues: [{taskId?, severity, problem, suggestion}]}. */
export function recordCritique(root, runId, raw) {
  loadState(root, runId);
  if (!raw || typeof raw !== "object") throw new ForgeError("Critique must be a JSON object {verdict, issues}.");
  if (!["approve", "revise"].includes(raw.verdict)) throw new ForgeError('`verdict` must be "approve" or "revise".');
  const issues = Array.isArray(raw.issues) ? raw.issues : [];
  const errs = [];
  issues.forEach((i, n) => {
    if (!i || !["blocking", "minor"].includes(i.severity)) errs.push(`issues[${n}].severity must be "blocking" or "minor"`);
    if (!i?.problem || String(i.problem).trim().length < 15) errs.push(`issues[${n}].problem must explain the problem`);
  });
  if (raw.verdict === "revise" && !issues.some((i) => i?.severity === "blocking")) errs.push('a "revise" verdict needs at least one blocking issue');
  if (raw.verdict === "approve" && issues.some((i) => i?.severity === "blocking")) errs.push('an "approve" verdict cannot have blocking issues');
  if (errs.length) throw new ForgeError(`Critique rejected:\n${errs.map((e) => `  ✗ ${e}`).join("\n")}`);
  const dir = path.join(runDir(root, runId), "critiques");
  const n = fs.existsSync(dir) ? fs.readdirSync(dir).length + 1 : 1;
  const rec = { verdict: raw.verdict, issues, at: nowIso() };
  writeJson(path.join(dir, `critique-${String(n).padStart(2, "0")}.json`), rec);
  event(root, runId, "plan.critique", { verdict: rec.verdict, blocking: issues.filter((i) => i.severity === "blocking").length });
  return { round: n, ...rec };
}
