import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan, ancestorMap, formatValidation } from "../forge/lib/plan.mjs";
import { cfg, samplePlan } from "./helpers.mjs";

const C = cfg();
const errorsOf = (plan, opts) => validatePlan(plan, C, opts).errors.map((e) => `${e.path}: ${e.message}`);
const hasError = (plan, re, opts) => {
  const errs = errorsOf(plan, opts);
  assert.ok(errs.some((e) => re.test(e)), `expected an error matching ${re}, got:\n${errs.join("\n") || "(none)"}`);
};

test("the sample plan is valid", () => {
  const r = validatePlan(samplePlan(), C);
  assert.deepEqual(r.errors, []);
  assert.match(formatValidation(r), /^PLAN VALID/);
});

test("normalisation fills defaults without mutating the input", () => {
  const p = samplePlan();
  delete p.tasks[0].dependsOn;
  const r = validatePlan(p, C);
  assert.deepEqual(r.plan.tasks[0].dependsOn, []);
  assert.equal(p.tasks[0].dependsOn, undefined);
  assert.equal(r.plan.tasks[1].acceptance[0].check.expectExit, 0);
});

test("file limit: a few extra files only warn, past the hard limit is rejected", () => {
  const p = samplePlan();
  p.tasks[0].files.create = ["a.js", "b.js", "c.js", "d.js", "e.js", "f.js", "g.js"];
  const r = validatePlan(p, C);
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some((w) => /writes 7 files \(more than 6\)/.test(w.message)));
  p.tasks[0].files.create = Array.from({ length: 13 }, (_, i) => `f${i}.js`);
  hasError(p, /writes 13 files; the limit is 12/);
});

test("files.generated: folder globs that don't count toward the limit, and must be ordered when they overlap", () => {
  const p = samplePlan();
  p.tasks[0].files.generated = ["assets/sprites/**"];
  p.tasks[0].instructions.push("Run `sh tools/render.sh` to render the sprites.");
  assert.deepEqual(errorsOf(p), []);
  for (const bad of ["**/*.png", "*.png", "../out/**"]) {
    const q = samplePlan();
    q.tasks[0].files.generated = [bad];
    hasError(q, /generated\[0\]/);
  }
  const q = samplePlan();
  q.tasks[0].files.generated = [".git/**"];
  hasError(q, /protected path/);
  // Two independent tasks generating into the same folder, or writing a file inside the other's generated folder.
  const o = samplePlan();
  o.tasks[1].dependsOn = [];
  o.tasks[0].files.generated = ["assets/**"];
  o.tasks[1].files.generated = ["assets/sprites/**"];
  hasError(o, /tasks \(T1, T2\).*neither depends on the other/);
  o.tasks[1].files.generated = [];
  o.tasks[1].files.create = ["assets/manifest.json"];
  hasError(o, /tasks \(T1, T2\).*Both write "assets\/manifest\.json"/);
  o.tasks[1].dependsOn = ["T1"];
  assert.deepEqual(errorsOf(o), []);
});

test("a plan with open questions for the user is flagged", () => {
  const p = samplePlan();
  p.questions = [{ question: "Bounce or knock the helmet off?" }];
  assert.ok(validatePlan(p, C).warnings.some((w) => w.path === "questions"));
});

test("objectives must be a single sentence", () => {
  const p = samplePlan();
  p.tasks[0].objective = "Create the helper. Then wire it into the app.";
  hasError(p, /more than one sentence/);
});

test("objective with e.g. abbreviation is not treated as two sentences", () => {
  const p = samplePlan();
  p.tasks[0].objective = "Create helpers, e.g. sum, in src/sum.js.";
  assert.deepEqual(errorsOf(p), []);
});

test("vague acceptance language is rejected", () => {
  const p = samplePlan();
  p.tasks[0].acceptance[0].description = "The function works correctly";
  hasError(p, /vague term "correctly"/);
});

test("every task needs a machine-checkable criterion", () => {
  const p = samplePlan();
  p.tasks[0].acceptance = [{ id: "T1-AC1", description: "The helper reads like the rest of the code", check: { type: "review" } }];
  hasError(p, /machine-checkable/);
});

test("too many instructions or criteria means the task does too much", () => {
  const p = samplePlan();
  p.tasks[0].instructions = Array.from({ length: 9 }, (_, i) => `step ${i}`);
  hasError(p, /9 instructions; the limit is 8/);
});

test("dependency problems: unknown, self, cycle", () => {
  let p = samplePlan();
  p.tasks[1].dependsOn = ["T9"];
  hasError(p, /unknown task "T9"/);
  p = samplePlan();
  p.tasks[0].dependsOn = ["T1"];
  hasError(p, /cannot depend on itself/);
  p = samplePlan();
  p.tasks[0].dependsOn = ["T2"];
  hasError(p, /Dependency cycle: T1 -> T2 -> T1/);
});

test("two tasks writing the same file must be ordered", () => {
  const p = samplePlan();
  p.tasks.push({
    id: "T3",
    title: "Tweak sum",
    objective: "Make sum coerce its inputs to numbers.",
    files: { create: [], modify: ["src/sum.js"], read: [] },
    instructions: ["Wrap a and b in Number()."],
    acceptance: [{ id: "T3-AC1", description: "sum converts both arguments with Number()", check: { type: "file_contains", path: "src/sum.js", pattern: "Number\\(a\\)" } }],
  });
  hasError(p, /Both write "src\/sum.js" but neither depends on the other/);
  // Allowed once ordered (directly or transitively)...
  p.tasks[2].dependsOn = ["T2"];
  assert.deepEqual(errorsOf(p), []);
  // ...or when the other writer is already done (amendments / fix tasks).
  p.tasks[2].dependsOn = [];
  assert.deepEqual(errorsOf(p, { settled: new Set(["T1"]) }), []);
});

test("only one task may create a file", () => {
  const p = samplePlan();
  p.tasks[1].files.create = ["src/sum.js"];
  hasError(p, /Both create "src\/sum.js"/);
});

test("protected, absolute, parent and glob paths are rejected", () => {
  for (const [bad, re] of [
    [".env", /protected path/],
    ["config/.env.local", /protected path/],
    ["/etc/passwd", /relative to the repository root/],
    ["../outside.js", /must not contain `\.\.`/],
    ["src/*.js", /is a glob/],
  ]) {
    const p = samplePlan();
    p.tasks[0].files.create = [bad];
    hasError(p, re);
  }
});

test("dangerous or malformed checks are rejected", () => {
  let p = samplePlan();
  p.tasks[1].acceptance[0].check.run = "npm test && git push origin main";
  hasError(p, /pushes to a remote/);
  p = samplePlan();
  p.tasks[0].acceptance[0].check.pattern = "(unclosed";
  hasError(p, /not a valid regular expression/);
  p = samplePlan();
  p.tasks[0].acceptance[0].check = { type: "teleport" };
  hasError(p, /not one of/);
  p = samplePlan();
  p.tasks[1].acceptance[0].check.timeoutSec = 99999;
  hasError(p, /timeoutSec must be between/);
});

test("criterion ids must be unique across the plan", () => {
  const p = samplePlan();
  p.tasks[1].acceptance[0].id = "T1-AC1";
  hasError(p, /Duplicate criterion id "T1-AC1"/);
});

test("plan-level requirements: goal, tasks, run acceptance", () => {
  hasError({ tasks: [] }, /Missing `goal`/);
  hasError({ goal: "x", tasks: [], acceptance: [] }, /at least one task/);
  const p = samplePlan();
  p.acceptance = [];
  hasError(p, /run-level acceptance/);
});

test("non-local http checks only warn", () => {
  const p = samplePlan();
  p.acceptance.push({ id: "RUN-2", description: "The public status page answers with 200", check: { type: "http", url: "https://example.com/health" } });
  const r = validatePlan(p, C);
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some((w) => /not local/.test(w.message)));
});

test("ancestorMap is transitive", () => {
  const m = ancestorMap([
    { id: "A", dependsOn: [] },
    { id: "B", dependsOn: ["A"] },
    { id: "C", dependsOn: ["B"] },
  ]);
  assert.deepEqual([...m.get("C")].sort(), ["A", "B"]);
});

// ── Lean plans: contracts defined once, a budget on instruction text ─────────
function withContracts() {
  const p = samplePlan();
  p.tasks.push({
    id: "T3", title: "Use sum in a CLI", objective: "Create src/cli.js printing sum of two argv numbers.", kind: "code",
    files: { create: ["src/cli.js"], modify: [], read: [] }, dependsOn: ["T2"],
    instructions: ["Create src/cli.js that prints the sum of process.argv[2] and process.argv[3]."],
    acceptance: [{ id: "T3-AC1", description: "src/cli.js prints 5 for the inputs 2 and 3", check: { type: "command", run: "node src/cli.js 2 3", expectOutput: "5" } }],
  });
  p.contracts = [{ id: "C1", name: "sum", owner: "T1", definition: "export function sum(a: number, b: number): number in src/sum.js" }];
  p.tasks[1].uses = ["C1"];
  p.tasks[2].uses = ["C1"];
  return p;
}

test("a plan without contracts is still valid", () => {
  const r = validatePlan(samplePlan(), C);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.plan.contracts, []);
  assert.deepEqual(r.plan.tasks[0].uses, []);
});

test("contracts used by tasks that depend on their owner, directly or through others, are valid", () => {
  assert.deepEqual(validatePlan(withContracts(), C).errors, []);
});

test("a contract's owner must be a task", () => {
  const p = withContracts();
  p.contracts[0].owner = "T9";
  hasError(p, /contracts\[0\] \(C1\)\.owner: no task T9/);
});

test("a contract definition has a size limit", () => {
  const p = withContracts();
  p.contracts[0].definition = "x".repeat(812);
  hasError(p, /contracts\[0\] \(C1\)\.definition: 812 chars; the limit is 600/);
});

test("a plan has a contract limit", () => {
  const p = withContracts();
  p.contracts = Array.from({ length: 61 }, (_, i) => ({ id: `C${i + 1}`, name: `n${i}`, owner: "T1", definition: "d" }));
  hasError(p, /contracts: 61 contracts; the limit is 60/);
});

test("a task can only use a contract that exists", () => {
  const p = withContracts();
  p.tasks[1].uses = ["C9"];
  hasError(p, /tasks\[1\] \(T2\)\.uses\[0\]: no contract C9/);
});

test("a task using a contract must depend on its owner", () => {
  const p = withContracts();
  p.tasks[2].dependsOn = [];
  hasError(p, /tasks\[2\] \(T3\)\.uses\[0\]: T3 uses C1 from T1 but does not depend on T1/);
});

test("contract ids may not clash with task ids", () => {
  const p = withContracts();
  p.contracts[0].id = "T2";
  hasError(p, /contracts\[0\] \(T2\)/);
});

test("instruction text has a budget per task", () => {
  const p = samplePlan();
  p.tasks[0].instructions = ["a".repeat(700), "b".repeat(750)];
  hasError(p, /tasks\[0\] \(T1\)\.instructions: 1450 chars; the limit is 1200 — put shared names and signatures in contracts and leave the details to the builder/);
});

test("the instruction budget skips finished tasks, so amending an older plan still works", () => {
  const p = samplePlan();
  p.tasks[0].instructions = ["a".repeat(1500)];
  assert.deepEqual(errorsOf(p, { settled: new Set(["T1"]) }), []);
});

test("budgetFor limits the instruction budget to the tasks being added or revised", () => {
  const p = samplePlan();
  p.tasks[1].instructions = ["b".repeat(1500)]; // an old pending task written before the budget existed
  assert.deepEqual(errorsOf(p, { budgetFor: new Set(["T1"]) }), []);
  hasError(p, /tasks\[1\] \(T2\)\.instructions: 1500 chars/, { budgetFor: new Set(["T2"]) });
  hasError(p, /tasks\[1\] \(T2\)\.instructions: 1500 chars/); // full validation still applies everywhere
});

test("uses must be a list of contract ids", () => {
  const p = samplePlan();
  p.tasks[1].uses = "C1";
  hasError(p, /tasks\[1\] \(T2\)\.uses: must be a list of contract ids/);
});
