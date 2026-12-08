import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildContext, detectSessionFolders, parseNote, readNote, recordReviewPatterns, recordRun, resolveVault, searchVault } from "../forge/lib/memory.mjs";
import { cfg, forge, git, makeRepo, samplePlan, tmpDir, writeFiles } from "./helpers.mjs";

/** A vault shaped like the team's: Confluence export + OpenCode sessions + misc. */
function makeVault() {
  const vault = tmpDir("vault-");
  writeFiles(vault, {
    ".obsidian/app.json": "{}",
    "Confluence/Engineering/API Guidelines.md":
      "---\ntitle: API Guidelines\ntags: [engineering, api]\naliases: [REST standards]\n---\n# API Guidelines\n\nAll endpoints return problem+json errors.\n\n## Pagination\nUse cursor pagination with `pageToken` for every list endpoint.\n",
    "Confluence/Engineering/Logging.md": "# Logging\n\nUse structured logging via ILogger<T>. Never log PII such as email addresses.\n",
    "Confluence/HR/Leave Policy.md": "# Leave policy\n\nAnnual leave is 20 days.\n",
    "OpenCode Sessions/2026-11-02 orders pagination.md": "# Session: orders pagination\n\nWe switched OrdersController to cursor pagination; offset paging broke on large tables. #orders\n",
    "Inbox/random.md": "Some unrelated scribbles about pagination of books.\n",
    "Confluence/attachments/diagram.md": "pagination pagination pagination",
  });
  return vault;
}
const C = (over = {}) => ({ ...cfg(), memory: { ...cfg().memory, ...over } });

test("frontmatter, headings, tags and aliases are parsed", () => {
  const n = parseNote("---\ntitle: X\ntags:\n  - a\n  - b\naliases: [Y, \"Z\"]\n---\n# Head\ntext #inline-tag\n");
  assert.equal(n.fm.title, "X");
  assert.deepEqual(n.tags, ["a", "b", "inline-tag"]);
  assert.deepEqual(n.aliases, ["Y", "Z"]);
  assert.deepEqual(n.headings, ["Head"]);
});

test("vault discovery: FORGE_VAULT, config, Obsidian registry (open vault, by name)", () => {
  const v1 = makeVault();
  const v2 = makeVault();
  assert.equal(resolveVault(C({ vault: v1 }), { registryPaths: [] }).path, v1);
  const reg = path.join(tmpDir(), "obsidian.json");
  fs.writeFileSync(reg, JSON.stringify({ vaults: { a: { path: v1, ts: 1 }, b: { path: v2, ts: 5 }, c: { path: "/nope", ts: 9, open: true } } }));
  assert.equal(resolveVault(C(), { registryPaths: [reg] }).path, v2, "most recent existing vault");
  fs.writeFileSync(reg, JSON.stringify({ vaults: { a: { path: v1, ts: 1, open: true }, b: { path: v2, ts: 5 } } }));
  assert.equal(resolveVault(C(), { registryPaths: [reg] }).path, v1, "the open vault wins");
  assert.equal(resolveVault(C({ vaultName: path.basename(v2) }), { registryPaths: [reg] }).path, v2);
  assert.throws(() => resolveVault(C({ vaultName: "missing" }), { registryPaths: [reg] }), /No Obsidian vault named "missing"/);
  assert.equal(resolveVault(C(), { registryPaths: [] }), null);
  assert.throws(() => resolveVault(C({ vault: "/definitely/not/here" })), /not found/);
});

test("search ranks by relevance, honours folders and excludes, and caches the index", () => {
  const vault = makeVault();
  process.env.XDG_CACHE_HOME = tmpDir("cache-");
  const c = C();
  const hits = searchVault(vault, c, "pagination list endpoints");
  assert.equal(hits[0].title, "API Guidelines");
  assert.match(hits[0].snippet, /cursor pagination/);
  assert.ok(!hits.some((h) => h.path.includes("attachments")), "excluded folder");
  assert.ok(!hits.some((h) => h.path.startsWith(".obsidian")));
  assert.deepEqual(searchVault(vault, c, "pagination", { folders: ["OpenCode Sessions"] }).map((h) => h.path), ["OpenCode Sessions/2026-11-02 orders pagination.md"]);
  assert.equal(searchVault(vault, c, "the and of").length, 0, "stop words only");
  // Index refresh picks up edits.
  fs.writeFileSync(path.join(vault, "Inbox/new.md"), "# Kafka\nUse the outbox pattern for kafka events.\n");
  assert.equal(searchVault(vault, c, "kafka outbox")[0].path, "Inbox/new.md");
});

test("read a note by path, title, file name, alias or wikilink", () => {
  const vault = makeVault();
  const c = C();
  for (const ref of ["Confluence/Engineering/API Guidelines.md", "API Guidelines", "api guidelines", "REST standards", "[[API Guidelines|x]]"]) {
    assert.equal(readNote(vault, c, ref).path, "Confluence/Engineering/API Guidelines.md", ref);
  }
  assert.throws(() => readNote(vault, c, "nothing like this"), /No note/);
  const long = readNote(vault, C({ maxNoteChars: 20 }), "API Guidelines");
  assert.match(long.content, /truncated/);
});

test("session folders are auto-detected; context briefing combines knowledge, sessions, lessons, patterns", () => {
  const vault = makeVault();
  const c = C();
  assert.deepEqual(detectSessionFolders(vault, c), ["OpenCode Sessions"]);
  const state = {
    runId: "r1",
    goal: "Add pagination to orders",
    status: "complete",
    branch: "forge/r1",
    finishedAt: "2026-12-08T10:00:00Z",
    tasks: { T1: { status: "done", attempts: 2, history: [{ attempt: 1, failures: ["T1-AC1 (command) failed: `dotnet test` exited 1\nmore"] }, { attempt: 2 }] }, T2: { status: "done", attempts: 1, history: [] } },
  };
  const plan = { tasks: [{ id: "T1", title: "Cursor pagination", kind: "code" }, { id: "T2", title: "Docs", kind: "docs" }] };
  const r = recordRun(vault, c, { repo: "orders-api", state, plan, reviews: [{ reviewId: "rv1", verdict: "🟠 Changes recommended", counts: { P1: 0, P2: 1 } }] });
  assert.equal(r.note, "Forge/orders-api/Runs/2026-12-08 Add pagination to orders.md");
  assert.equal(r.lessonsAdded, 1);
  assert.equal(recordRun(vault, c, { repo: "orders-api", state, plan }).lessonsAdded, 0, "lessons are not duplicated");
  const hub = fs.readFileSync(path.join(vault, "Forge/orders-api/orders-api.md"), "utf8");
  assert.equal(hub.match(/\[\[2026-12-08 Add pagination to orders\]\]/g).length, 1);

  const finding = { category: "security", title: "Logs customer email address", priority: "P2", file: "src/Orders.cs" };
  recordReviewPatterns(vault, c, { repo: "orders-api", reviewId: "rv1", ranked: [finding] });
  assert.equal(recordReviewPatterns(vault, c, { repo: "orders-api", reviewId: "rv1", ranked: [finding] }).recorded, false, "same review counted once");
  recordReviewPatterns(vault, c, { repo: "orders-api", reviewId: "rv2", ranked: [{ ...finding, title: "Customer email address logged" }] });
  assert.match(fs.readFileSync(path.join(vault, "Forge/orders-api/Review patterns.md"), "utf8"), /\| 2 \| security \|/);

  const ctx = buildContext(vault, c, { repo: "orders-api", query: "Add cursor pagination to the orders list endpoint", kind: "plan" });
  assert.match(ctx, /## Company knowledge[\s\S]*API Guidelines/);
  assert.match(ctx, /## Related past OpenCode sessions[\s\S]*orders pagination/);
  assert.match(ctx, /## Lessons from earlier Forge runs in orders-api[\s\S]*dotnet test/);
  assert.match(ctx, /## Review findings that keep recurring[\s\S]*\(2×, security\)/);
  assert.doesNotMatch(ctx.split("## Related")[0], /Forge\/orders-api/, "Forge's own notes are not 'company knowledge'");
});

test("CLI: memory commands, plus run finish and review rank write to the vault", () => {
  const vault = makeVault();
  const env = { FORGE_VAULT: vault, FORGE_MEMORY: "", XDG_CACHE_HOME: tmpDir("cache-") };
  const dir = makeRepo();
  const status = forge(dir, ["memory", "status"], undefined, env).json;
  assert.equal(status.vault, vault);
  assert.equal(status.notes, 5, "attachments folder excluded");
  assert.match(forge(dir, ["memory", "search", "structured", "logging"], undefined, env).stdout, /1\. Logging/);
  assert.match(forge(dir, ["memory", "read", "REST standards"], undefined, env).stdout, /cursor pagination/);
  const note = forge(dir, ["memory", "note", "--title", "Orders gotcha", "--tags", "orders"], "Order ids are strings, not ints.", env);
  assert.equal(note.code, 0, note.stderr);
  assert.match(fs.readFileSync(path.join(vault, note.json.note), "utf8"), /Order ids are strings/);
  assert.match(note.json.note, new RegExp(`^Forge/${path.basename(dir)}/Notes/Orders gotcha\\.md$`));

  // A full run with memory on records itself.
  const created = forge(dir, ["run", "new", "--goal", "Sum helper"], undefined, env).json;
  fs.writeFileSync(path.join(dir, created.planPath), JSON.stringify({ ...samplePlan(), tasks: samplePlan().tasks.slice(0, 1) }));
  const ctx = forge(dir, ["memory", "context", "--run", created.runId], undefined, env);
  assert.equal(ctx.code, 0, ctx.stderr);
  assert.ok(fs.existsSync(path.join(dir, ".forge/runs", created.runId, "memory.md")));
  forge(dir, ["plan", "accept", created.runId], undefined, env);
  forge(dir, ["task", "start", created.runId, "T1"], undefined, env);
  writeFiles(dir, { "src/sum.js": "export function sum(a, b) { return a + b; }\n" });
  forge(dir, ["task", "verify", created.runId, "T1"], undefined, env);
  forge(dir, ["task", "verdict", created.runId, "T1"], undefined, env);
  forge(dir, ["task", "commit", created.runId, "T1"], undefined, env);
  const fin = forge(dir, ["run", "finish", created.runId], undefined, env).json;
  assert.match(fin.memory.note, /^Forge\/.*\/Runs\/\d{4}-\d{2}-\d{2} Sum helper\.md$/);

  // Review prepare pulls team memory into the reviewers' context; rank records patterns.
  const rv = forge(dir, ["review", "init", "--run", created.runId], undefined, env).json;
  assert.equal(forge(dir, ["review", "prepare", rv.reviewId], undefined, env).code, 0);
  assert.match(fs.readFileSync(path.join(dir, rv.reviewDir, "context.md"), "utf8"), /# Team memory — review briefing/);
  for (const lens of ["standards", "consistency", "risk", "tests"]) forge(dir, ["review", "add", rv.reviewId, "--lens", lens], lens === "risk" ? JSON.stringify([{ file: "src/sum.js", line: 1, endLine: 1, severity: "low", confidence: "high", category: "maintainability", title: "sum lacks JSDoc", detail: "The exported function has no documentation comment for its contract." }]) : "[]", env);
  const ranked = forge(dir, ["review", "rank", rv.reviewId], undefined, env).json;
  assert.equal(ranked.memory.recorded, true);
  assert.ok(fs.existsSync(path.join(vault, `Forge/${path.basename(dir)}/Review patterns.md`)));
  // Nothing outside the Forge folder was written.
  const outside = fs.readdirSync(vault).filter((f) => !["Confluence", "OpenCode Sessions", "Inbox", ".obsidian", "Forge"].includes(f));
  assert.deepEqual(outside, []);
});

test("memory is skipped cleanly without a vault, and FORGE_MEMORY=off disables it", () => {
  const dir = makeRepo();
  const s = forge(dir, ["memory", "search", "x"], undefined, { FORGE_MEMORY: "off" });
  assert.notEqual(s.code, 0);
  assert.match(s.stderr, /Memory is disabled/);
  git(dir, "status");
});
