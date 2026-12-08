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

test("a task writing more files than allowed is rejected", () => {
  const p = samplePlan();
  p.tasks[0].files.create = ["a.js", "b.js", "c.js", "d.js"];
  hasError(p, /writes 4 files; the limit is 3/);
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
