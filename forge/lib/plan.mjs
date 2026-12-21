// Plan schema + granularity rules. A plan that passes here is one where every task is a single,
// small, verifiable unit of work that one subagent can finish without needing to make design calls.
import path from "node:path";
import { isPlainObject, matchesAny } from "./util.mjs";

export const TASK_KINDS = ["code", "test", "config", "docs", "migration", "refactor", "fix"];
export const CHECK_TYPES = [
  "command",
  "file_exists",
  "file_absent",
  "file_contains",
  "file_not_contains",
  "http",
  "review",
];
const ID_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,23}$/;
const DANGEROUS_COMMANDS = [
  { re: /\brm\s+-[a-z]*r[a-z]*f?\s+(\/|~|\$HOME)(\s|$)/i, why: "deletes outside the repository" },
  { re: /\bgit\s+push\b/i, why: "pushes to a remote" },
  { re: /\bgit\s+reset\s+--hard\b/i, why: "discards work" },
  { re: /\b(curl|wget)\b[^|]*\|\s*(ba|z)?sh\b/i, why: "pipes a download into a shell" },
  { re: /\bsudo\b/i, why: "escalates privileges" },
  { re: /\bmkfs\b|\bdd\s+if=/i, why: "writes to devices" },
];

/** Fill optional fields with defaults so later code never has to guess. Does not validate. */
export function normalizePlan(plan) {
  if (!isPlainObject(plan)) return plan;
  const p = structuredClone(plan);
  p.version ??= 1;
  p.context = isPlainObject(p.context) ? p.context : {};
  p.context.commands = isPlainObject(p.context.commands) ? p.context.commands : {};
  p.context.conventions = Array.isArray(p.context.conventions) ? p.context.conventions : [];
  p.acceptance = Array.isArray(p.acceptance) ? p.acceptance : [];
  p.tasks = Array.isArray(p.tasks) ? p.tasks : [];
  p.contracts = Array.isArray(p.contracts) ? p.contracts : [];
  for (const t of p.tasks) {
    if (!isPlainObject(t)) continue;
    t.kind ??= "code";
    t.uses = Array.isArray(t.uses) ? t.uses : [];
    t.files = isPlainObject(t.files) ? t.files : {};
    for (const k of ["create", "modify", "read", "generated"]) t.files[k] = Array.isArray(t.files[k]) ? t.files[k] : [];
    t.dependsOn = Array.isArray(t.dependsOn) ? t.dependsOn : [];
    t.instructions = Array.isArray(t.instructions) ? t.instructions : [];
    t.acceptance = Array.isArray(t.acceptance) ? t.acceptance : [];
    t.outOfScope = Array.isArray(t.outOfScope) ? t.outOfScope : [];
    for (const c of t.acceptance) normalizeCriterion(c);
  }
  for (const c of p.acceptance) normalizeCriterion(c);
  return p;
}

function normalizeCriterion(c) {
  if (!isPlainObject(c) || !isPlainObject(c.check)) return;
  if (c.check.type === "command") c.check.expectExit ??= 0;
  if (c.check.type === "http") {
    c.check.method ??= "GET";
    c.check.expectStatus ??= 200;
  }
}

/**
 * Contracts: the names, signatures, constants and formats tasks share, defined once and
 * owned by the task that creates them. A task that `uses` one must run after its owner.
 */
function validateContracts(plan, taskIds, ancestors, limits, err, rawUses = new Map()) {
  if (plan.contracts.length > limits.maxContracts) {
    err("contracts", `${plan.contracts.length} contracts; the limit is ${limits.maxContracts}.`);
  }
  const byId = new Map();
  plan.contracts.forEach((c, i) => {
    const label = `contracts[${i}]${isPlainObject(c) && typeof c.id === "string" ? ` (${c.id})` : ""}`;
    if (!isPlainObject(c)) return err(label, "Each contract must be an object: { id, name, owner, definition }.");
    if (typeof c.id !== "string" || !ID_RE.test(c.id)) err(label, "`id` must start with a letter and use only letters, digits, `_`, `.`, `-` (max 24 chars), e.g. \"C1\".");
    else if (byId.has(c.id) || taskIds.has(c.id)) err(label, `Duplicate id "${c.id}": contract ids must differ from each other and from task ids.`);
    else byId.set(c.id, c);
    if (!nonEmptyString(c.name) || c.name.length > 120) err(`${label}.name`, "`name` is required (at most 120 chars).");
    if (!nonEmptyString(c.owner) || !taskIds.has(c.owner)) err(`${label}.owner`, `no task ${c.owner ?? "(missing)"}`);
    if (!nonEmptyString(c.definition)) err(`${label}.definition`, "`definition` is required: the exact signature, shape or value tasks rely on.");
    else if (c.definition.length > limits.maxContractChars) err(`${label}.definition`, `${c.definition.length} chars; the limit is ${limits.maxContractChars}`);
  });
  plan.tasks.forEach((t, i) => {
    if (!isPlainObject(t)) return;
    const label = `tasks[${i}] (${t.id})`;
    const raw = rawUses.get(t);
    if (raw !== undefined && !Array.isArray(raw)) err(`${label}.uses`, "must be a list of contract ids, e.g. [\"C1\"]");
    t.uses.forEach((id, j) => {
      const c = byId.get(id);
      if (!c) return err(`${label}.uses[${j}]`, `no contract ${id}`);
      if (!ancestors || c.owner === t.id || !taskIds.has(c.owner)) return;
      if (!ancestors.get(t.id)?.has(c.owner)) err(`${label}.uses[${j}]`, `${t.id} uses ${id} from ${c.owner} but does not depend on ${c.owner}`);
    });
  });
}

/** Tasks that write a file (create or modify). */
export function writesOf(task) {
  return [...(task.files?.create ?? []), ...(task.files?.modify ?? [])];
}

/** Globs of files the task's scripts generate (e.g. rendered images); exempt from the file limit, committed with the task. */
export function generatedOf(task) {
  return task.files?.generated ?? [];
}

/** The literal directory a generated glob is confined to ("assets/sprites/**" -> "assets/sprites/"). */
export function globDir(glob) {
  const lit = normPath(glob).split(/[*?[{]/)[0];
  return lit.slice(0, lit.lastIndexOf("/") + 1);
}

/** Could two tasks write the same file? Explicit files, plus anything under either task's generated globs. */
export function writeOverlap(a, b) {
  const wa = writesOf(a).map(normPath);
  const wb = writesOf(b).map(normPath);
  const shared = wa.filter((f) => wb.includes(f));
  const ga = generatedOf(a);
  const gb = generatedOf(b);
  for (const f of wb) if (ga.length && matchesAny(f, ga)) shared.push(f);
  for (const f of wa) if (gb.length && matchesAny(f, gb)) shared.push(f);
  for (const x of ga.map(globDir)) for (const y of gb.map(globDir)) if (x.startsWith(y) || y.startsWith(x)) shared.push(x.length > y.length ? x : y);
  return [...new Set(shared)];
}

/**
 * Validate a plan against the schema and the granularity limits in `cfg.plan`.
 * `settled`: ids of tasks that are already done — later tasks may write their files without
 * declaring a dependency, because a finished task can no longer run in parallel with anything.
 * @returns {{errors: {path: string, message: string}[], warnings: {path: string, message: string}[], plan: object}}
 */
export function validatePlan(rawPlan, cfg, { settled = new Set(), ticket = null, threads = null, budgetFor = null } = {}) {
  const limits = cfg.plan;
  const errors = [];
  const warnings = [];
  const err = (p, m) => errors.push({ path: p, message: m });
  const warn = (p, m) => warnings.push({ path: p, message: m });

  if (!isPlainObject(rawPlan)) {
    err("$", "The plan must be a JSON object.");
    return { errors, warnings, plan: rawPlan };
  }
  const plan = normalizePlan(rawPlan);

  if (Array.isArray(rawPlan.questions) && rawPlan.questions.length) {
    warn("questions", `${rawPlan.questions.length} open question(s) for the user. Forge asks them before the plan is accepted; tasks may wait until they are answered.`);
  }
  if (!nonEmptyString(plan.goal)) err("goal", "Missing `goal`: one sentence describing what the whole run delivers.");
  if (!Array.isArray(rawPlan.tasks) || plan.tasks.length === 0) {
    err("tasks", "The plan needs at least one task.");
  } else if (plan.tasks.length > limits.maxTasks) {
    err("tasks", `The plan has ${plan.tasks.length} tasks; the limit is ${limits.maxTasks}. Split the goal into separate runs.`);
  }
  for (const [k, v] of Object.entries(plan.context.commands)) {
    if (v != null && typeof v !== "string") err(`context.commands.${k}`, "Commands must be strings.");
  }
  if (!nonEmptyString(plan.context.commands.test) && !nonEmptyString(plan.context.commands.build)) {
    warn("context.commands", "No `test` or `build` command recorded. Review fix tasks and run-level checks are much weaker without one.");
  }

  // Run-level acceptance.
  if (plan.acceptance.length === 0) {
    err("acceptance", "Add at least one run-level acceptance criterion (e.g. the full test suite passes).");
  }
  const criterionIds = new Set();
  plan.acceptance.forEach((c, i) => validateCriterion(c, `acceptance[${i}]`, criterionIds, limits, err, warn, null));

  // Tasks.
  const ids = new Map();
  plan.tasks.forEach((t, i) => {
    const at = `tasks[${i}]`;
    if (!isPlainObject(t)) return err(at, "Each task must be an object.");
    const label = `${at}${typeof t.id === "string" ? ` (${t.id})` : ""}`;
    if (typeof t.id !== "string" || !ID_RE.test(t.id)) {
      err(label, "`id` must start with a letter and use only letters, digits, `_`, `.`, `-` (max 24 chars), e.g. \"T1\".");
    } else if (ids.has(t.id)) {
      err(label, `Duplicate task id "${t.id}" (also tasks[${ids.get(t.id)}]).`);
    } else {
      ids.set(t.id, i);
    }
    if (!nonEmptyString(t.title)) err(label, "Missing `title`.");
    else if (t.title.length > 80) err(label, `\`title\` is ${t.title.length} chars; keep it under 80.`);
    if (!TASK_KINDS.includes(t.kind)) err(label, `\`kind\` must be one of: ${TASK_KINDS.join(", ")}.`);

    validateObjective(t, label, limits, err, warn);
    validateFiles(t, label, limits, err, warn);

    if (t.instructions.length === 0) {
      err(label, "Add `instructions`: the concrete steps, in order, a builder with no other context should follow.");
    } else if (t.instructions.length > limits.maxInstructionsPerTask) {
      err(label, `${t.instructions.length} instructions; the limit is ${limits.maxInstructionsPerTask}. The task is doing too much — split it.`);
    }
    t.instructions.forEach((s, j) => {
      if (!nonEmptyString(s)) err(`${label}.instructions[${j}]`, "Instructions must be non-empty strings.");
    });
    const instructionChars = t.instructions.reduce((n, s) => n + (typeof s === "string" ? s.length : 0), 0);
    // Finished tasks of an accepted plan are history: an amendment must not fail on them.
    // The budget is for what the planner writes now: amend/revise pass the ids they add or change (`budgetFor`),
    // so tasks of a plan accepted before the budget existed, and generated fix tasks, are not held to it.
    const budgeted = budgetFor ? budgetFor.has(t.id) : !settled.has(t.id);
    if (limits.maxInstructionChars && instructionChars > limits.maxInstructionChars && budgeted) {
      err(`${label}.instructions`, `${instructionChars} chars; the limit is ${limits.maxInstructionChars} — put shared names and signatures in contracts and leave the details to the builder.`);
    }

    if (t.acceptance.length === 0) {
      err(label, "Add `acceptance` criteria — the task cannot be verified without them.");
    } else if (t.acceptance.length > limits.maxCriteriaPerTask) {
      err(label, `${t.acceptance.length} acceptance criteria; the limit is ${limits.maxCriteriaPerTask}. That many criteria means the task does more than one thing — split it.`);
    }
    t.acceptance.forEach((c, j) => validateCriterion(c, `${label}.acceptance[${j}]`, criterionIds, limits, err, warn, t));
    if (limits.requireMachineCheck && t.acceptance.length > 0 && !t.acceptance.some((c) => c?.check?.type && c.check.type !== "review")) {
      err(label, "Every task needs at least one machine-checkable criterion (command, file_*, or http), not only `review` checks.");
    }
  });

  // Dependencies: existence, self-reference, cycles.
  plan.tasks.forEach((t, i) => {
    if (!isPlainObject(t)) return;
    for (const d of t.dependsOn) {
      if (d === t.id) err(`tasks[${i}] (${t.id})`, "A task cannot depend on itself.");
      else if (!ids.has(d)) err(`tasks[${i}] (${t.id})`, `dependsOn references unknown task "${d}".`);
    }
  });
  const cycle = findCycle(plan.tasks.filter(isPlainObject));
  if (cycle) err("tasks", `Dependency cycle: ${cycle.join(" -> ")}.`);

  const rawUses = new Map(plan.tasks.map((t, i) => [t, isPlainObject(rawPlan.tasks?.[i]) ? rawPlan.tasks[i].uses : undefined]));
  validateContracts(plan, ids, cycle ? null : ancestorMap(plan.tasks.filter(isPlainObject)), limits, err, rawUses);

  // Two tasks writing the same file must be ordered, otherwise parallel builders collide and
  // the scope check cannot attribute the change.
  if (!cycle) {
    const ancestors = ancestorMap(plan.tasks.filter(isPlainObject));
    const list = plan.tasks.filter((t) => isPlainObject(t) && isPlainObject(t.files));
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const [other, t] = [list[i], list[j]];
        const shared = writeOverlap(other, t);
        if (!shared.length) continue;
        const ordered = settled.has(other.id) || settled.has(t.id) || ancestors.get(t.id)?.has(other.id) || ancestors.get(other.id)?.has(t.id);
        if (!ordered) {
          err(`tasks (${other.id}, ${t.id})`, `Both write "${shared[0]}" but neither depends on the other. Add dependsOn so they run in order.`);
        }
        const createdBoth = (other.files.create ?? []).map(normPath).filter((f) => (t.files.create ?? []).map(normPath).includes(f));
        for (const f of createdBoth) err(`tasks (${other.id}, ${t.id})`, `Both create "${f}". Only one task can create a file; the other should modify it.`);
      }
    }
  }

  // Work-item traceability: every acceptance criterion of the ticket is covered by ≥1 check.
  if (ticket?.criteria?.length) {
    const known = new Set(ticket.criteria.map((c) => c.id));
    const covered = new Set();
    const allCriteria = [...plan.acceptance, ...plan.tasks.filter(isPlainObject).flatMap((t) => t.acceptance)];
    for (const c of allCriteria) {
      if (!isPlainObject(c)) continue;
      if (c.traces !== undefined && !Array.isArray(c.traces)) err(`criterion ${c.id}`, "`traces` must be an array of ticket criterion ids, e.g. [\"AC1\"].");
      for (const t of c.traces ?? []) {
        if (!known.has(t)) err(`criterion ${c.id}`, `traces unknown ticket criterion "${t}". Ticket criteria: ${[...known].join(", ")}.`);
        else covered.add(t);
      }
    }
    const missing = [...known].filter((k) => !covered.has(k));
    if (missing.length) {
      err("acceptance", `Ticket #${ticket.id} acceptance criteria not covered by any check: ${missing.map((m) => `${m} ("${ticket.criteria.find((c) => c.id === m).text.slice(0, 80)}")`).join("; ")}. Add \`traces\` to the criteria that verify them.`);
    }
  }

  // PR review threads (address mode): each active thread is fixed by a task or answered by a reply.
  if (threads) {
    const ids = new Set(threads.map((t) => t.threadId));
    const handled = new Set();
    for (const t of plan.tasks.filter(isPlainObject)) {
      const tid = t.source?.threadId;
      if (tid === undefined) continue;
      if (!ids.has(tid)) err(`task ${t.id}`, `source.threadId ${tid} is not an active thread of this PR.`);
      handled.add(tid);
    }
    const replies = Array.isArray(rawPlan.replies) ? rawPlan.replies : [];
    replies.forEach((r, i) => {
      if (!isPlainObject(r) || !ids.has(r.threadId)) return err(`replies[${i}]`, `threadId ${r?.threadId} is not an active thread of this PR.`);
      if (!nonEmptyString(r.answer)) err(`replies[${i}]`, "A reply needs `answer` text.");
      if (r.status !== undefined && !THREAD_STATUSES.includes(r.status)) err(`replies[${i}]`, `status must be one of ${THREAD_STATUSES.join(", ")}.`);
      handled.add(r.threadId);
    });
    const open = [...ids].filter((id) => !handled.has(id));
    if (open.length) err("tasks/replies", `Active PR thread(s) ${open.join(", ")} have neither a fix task (source.threadId) nor an entry in \`replies\`.`);
  }

  return { errors, warnings, plan };
}

export const THREAD_STATUSES = ["Active", "Fixed", "WontFix", "Closed", "ByDesign", "Pending"];

function validateObjective(t, label, limits, err, warn) {
  if (!nonEmptyString(t.objective)) {
    err(label, "Missing `objective`: ONE sentence saying the single thing this task achieves.");
    return;
  }
  const o = t.objective.trim();
  if (o.length > limits.maxObjectiveLength) {
    err(label, `\`objective\` is ${o.length} chars (limit ${limits.maxObjectiveLength}). One task, one short sentence.`);
  }
  const withoutAbbrev = o.replace(/\b(e\.g|i\.e|etc|vs|approx|incl|resp)\./gi, "$1");
  if (/[.!?;]\s+\S/.test(withoutAbbrev)) {
    err(label, "`objective` has more than one sentence/clause. A task does one thing — split it into separate tasks.");
  }
  if (/\b(and then|and also|as well as|plus)\b/i.test(o) || (o.match(/\band\b/gi) ?? []).length >= 2) {
    warn(label, "`objective` joins several actions with \"and\". If they are separate changes, split the task.");
  }
}

function validateFiles(t, label, limits, err, warn) {
  const create = t.files.create;
  const modify = t.files.modify;
  const all = [...create, ...modify];
  const hard = limits.hardMaxFilesPerTask ?? limits.maxFilesPerTask;
  if (all.length === 0 && t.files.generated.length === 0) {
    err(label, "`files.create` and `files.modify` are both empty. List every file the task will write.");
  } else if (all.length > hard) {
    err(label, `The task writes ${all.length} files; the limit is ${hard}. Split it so each task touches fewer files.`);
  } else if (all.length > limits.maxFilesPerTask) {
    warn(label, `The task writes ${all.length} files (more than ${limits.maxFilesPerTask}). Fine for one change that spans files (a model, its serializer and their test); split it if it is really several jobs.`);
  }
  const seen = new Set();
  for (const [kind, list] of [["create", create], ["modify", modify], ["read", t.files.read]]) {
    list.forEach((f, j) => {
      const at = `${label}.files.${kind}[${j}]`;
      if (!nonEmptyString(f)) return err(at, "File paths must be non-empty strings.");
      const problem = pathProblem(f);
      if (problem) return err(at, `"${f}" ${problem}`);
      if (kind !== "read") {
        if (/[*?]/.test(f)) return err(at, `"${f}" is a glob. Name each file explicitly (only \`files.generated\` takes globs).`);
        if (matchesAny(normPath(f), limits_denied(limits))) err(at, `"${f}" is a protected path (see plan.deniedPaths) and cannot be written by a task.`);
        if (seen.has(normPath(f))) err(at, `"${f}" is listed twice.`);
        seen.add(normPath(f));
      }
    });
  }
  t.files.generated.forEach((g, j) => {
    const at = `${label}.files.generated[${j}]`;
    if (!nonEmptyString(g)) return err(at, "Generated-file globs must be non-empty strings.");
    const problem = pathProblem(g);
    if (problem) return err(at, `"${g}" ${problem}`);
    const dir = globDir(g);
    if (!dir) return err(at, `"${g}" must be confined to a folder (e.g. "assets/sprites/**"), not the whole repository.`);
    if (matchesAny(dir, limits_denied(limits)) || matchesAny(`${dir}x`, limits_denied(limits))) err(at, `"${g}" covers a protected path (see plan.deniedPaths).`);
  });
  if (t.files.generated.length && !(t.instructions ?? []).some((s) => typeof s === "string" && /\b(run|generat|render|export|build)/i.test(s))) {
    warn(label, "`files.generated` is set but no instruction says which command produces those files.");
  }
  if (t.files.read.length > 15) warn(label, `${t.files.read.length} files to read. A builder with that much context is more likely to drift.`);
}

function limits_denied(limits) {
  return limits.deniedPaths ?? [];
}

function validateCriterion(c, at, ids, limits, err, warn, task) {
  if (!isPlainObject(c)) return err(at, "Each acceptance criterion must be an object with id, description, check.");
  const label = `${at}${typeof c.id === "string" ? ` (${c.id})` : ""}`;
  if (typeof c.id !== "string" || !ID_RE.test(c.id)) err(label, "`id` must be a short identifier, e.g. \"T1-AC1\".");
  else if (ids.has(c.id)) err(label, `Duplicate criterion id "${c.id}". Criterion ids must be unique across the plan.`);
  else ids.add(c.id);

  if (!nonEmptyString(c.description) || c.description.trim().length < 10) {
    err(label, "`description` must state the observable outcome in at least a short sentence.");
  } else {
    const vague = (limits.vagueTerms ?? []).find((v) => new RegExp(`\\b${escapeRe(v)}\\b`, "i").test(c.description));
    if (vague) err(label, `\`description\` uses the vague term "${vague}". Say exactly what is observable (values, status codes, file contents, test names).`);
  }

  const ch = c.check;
  if (!isPlainObject(ch)) return err(label, `Missing \`check\` object. Types: ${CHECK_TYPES.join(", ")}.`);
  if (!CHECK_TYPES.includes(ch.type)) return err(label, `check.type "${ch.type}" is not one of: ${CHECK_TYPES.join(", ")}.`);
  const timeout = ch.timeoutSec;
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout > limits.maxCheckTimeoutSec)) {
    err(label, `check.timeoutSec must be between 1 and ${limits.maxCheckTimeoutSec}.`);
  }
  switch (ch.type) {
    case "command": {
      if (!nonEmptyString(ch.run)) return err(label, "command check needs `run` (the shell command).");
      for (const d of DANGEROUS_COMMANDS) if (d.re.test(ch.run)) err(label, `command "${ch.run}" ${d.why}; checks must be read-only.`);
      if (!Number.isInteger(ch.expectExit)) err(label, "command check `expectExit` must be an integer.");
      if (ch.expectOutput !== undefined) regexOk(ch.expectOutput, label, "expectOutput", err);
      if (ch.rejectOutput !== undefined) regexOk(ch.rejectOutput, label, "rejectOutput", err);
      break;
    }
    case "file_exists":
    case "file_absent":
      filePathOk(ch.path, label, err);
      break;
    case "file_contains":
    case "file_not_contains":
      filePathOk(ch.path, label, err);
      if (!nonEmptyString(ch.pattern)) err(label, `${ch.type} check needs \`pattern\` (a regular expression).`);
      else regexOk(ch.pattern, label, "pattern", err, ch.flags);
      if (task && nonEmptyString(ch.path)) {
        const known = [...writesOf(task), ...task.files.read].map(normPath);
        if (!known.includes(normPath(ch.path))) warn(label, `checks "${ch.path}", which this task neither writes nor reads.`);
      }
      break;
    case "http": {
      if (!nonEmptyString(ch.url) || !/^https?:\/\//.test(ch.url)) err(label, "http check needs an absolute `url` (http:// or https://).");
      else if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/.test(ch.url)) {
        warn(label, `http check targets "${ch.url}", which is not local. Prefer starting the service with \`start\` and checking localhost.`);
      }
      if (!Number.isInteger(ch.expectStatus)) err(label, "http check `expectStatus` must be an integer.");
      if (ch.start !== undefined && !nonEmptyString(ch.start)) err(label, "http check `start` must be a command string.");
      break;
    }
    case "review":
      // Judged by the verifier agent against the diff; the description IS the check.
      break;
  }
}

function filePathOk(p, label, err) {
  if (!nonEmptyString(p)) return err(label, "check needs `path`.");
  const problem = pathProblem(p);
  if (problem) err(label, `"${p}" ${problem}`);
}

function regexOk(src, label, field, err, flags) {
  try {
    new RegExp(src, flags);
  } catch (e) {
    err(label, `\`${field}\` is not a valid regular expression: ${e.message}`);
  }
}

function pathProblem(p) {
  if (path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p)) return "must be relative to the repository root.";
  if (normPath(p).split("/").includes("..")) return "must not contain `..`.";
  return null;
}

export function normPath(p) {
  return path.posix.normalize(String(p).replace(/\\/g, "/")).replace(/^\.\//, "");
}

function nonEmptyString(v) {
  return typeof v === "string" && v.trim().length > 0;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findCycle(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const state = new Map();
  const stack = [];
  const visit = (id) => {
    state.set(id, 1);
    stack.push(id);
    for (const d of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(d) || d === id) continue;
      if (state.get(d) === 1) return [...stack.slice(stack.indexOf(d)), d];
      if (!state.has(d)) {
        const c = visit(d);
        if (c) return c;
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const t of tasks) {
    if (!state.has(t.id)) {
      const c = visit(t.id);
      if (c) return c;
    }
  }
  return null;
}

/** Map task id -> set of all transitive dependencies. Assumes no cycles. */
export function ancestorMap(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const memo = new Map();
  const get = (id) => {
    if (memo.has(id)) return memo.get(id);
    const set = new Set();
    memo.set(id, set);
    for (const d of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(d)) continue;
      set.add(d);
      for (const a of get(d)) set.add(a);
    }
    return set;
  };
  for (const t of tasks) get(t.id);
  return memo;
}

export function formatValidation({ errors, warnings }) {
  const lines = [];
  if (errors.length === 0) lines.push("PLAN VALID");
  else {
    lines.push(`PLAN INVALID — ${errors.length} error(s). Fix every one, then validate again:`);
    for (const e of errors) lines.push(`  ✗ ${e.path}: ${e.message}`);
  }
  if (warnings.length) {
    lines.push(`${warnings.length} warning(s) (not blocking, but worth fixing):`);
    for (const w of warnings) lines.push(`  ! ${w.path}: ${w.message}`);
  }
  return lines.join("\n");
}
