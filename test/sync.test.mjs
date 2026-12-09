// `forge sync`: stash → checkout base → pull → checkout feature → merge base → unstash, against a
// real bare "origin" that a teammate pushes to.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { forge, git, makeRepo, tmpDir, writeFiles } from "./helpers.mjs";

/** me: clone on feature/x (from main). mate: another clone that pushes to main. */
function fixture({ base = "main", files = { "app.txt": "line1\nline2\nline3\n" } } = {}) {
  const seed = makeRepo(files);
  if (base !== "main") git(seed, "branch", "-m", "main", base);
  const origin = path.join(tmpDir(), "origin.git");
  git(seed, "init", "-q", "--bare", "-b", base, origin);
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "-q", "origin", base);
  const clone = (name) => {
    const d = path.join(tmpDir(), name);
    git(tmpDir(), "clone", "-q", origin, d);
    git(d, "config", "user.email", `${name}@test`);
    git(d, "config", "user.name", name);
    return d;
  };
  const me = clone("me");
  git(me, "checkout", "-q", "-b", "feature/x");
  const mate = clone("mate");
  const pushToBase = (changes, msg = "teammate change") => {
    writeFiles(mate, changes);
    git(mate, "add", "-A");
    git(mate, "commit", "-qm", msg);
    git(mate, "push", "-q", "origin", base);
  };
  return { me, mate, origin, pushToBase };
}

const read = (dir, f) => fs.readFileSync(path.join(dir, f), "utf8");
const head = (dir) => git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim();
const stashCount = (dir) => git(dir, "stash", "list").split("\n").filter(Boolean).length;

test("syncs a dirty feature branch: stash → pull main → merge → unstash", () => {
  const { me, pushToBase } = fixture();
  writeFiles(me, { "feature.txt": "mine\n" });
  git(me, "add", "feature.txt");
  git(me, "commit", "-qm", "feature work");
  pushToBase({ "upstream.txt": "from main\n" });
  pushToBase({ "upstream2.txt": "more from main\n" }, "second");
  // Uncommitted work: a tracked edit and an untracked file.
  writeFiles(me, { "app.txt": "line1\nline2 edited locally\nline3\n", "notes.md": "untracked\n" });

  const r = forge(me, ["sync"]);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.equal(r.json.status, "synced");
  assert.equal(r.json.base, "main");
  assert.equal(r.json.merge, "merge-commit");
  assert.equal(r.json.mergedCommits, 2);
  assert.equal(r.json.stash, "restored");
  assert.deepEqual(r.json.baseUpdated && r.json.baseUpdated.commits, 2, "local main was fast-forwarded");
  assert.equal(head(me), "feature/x");
  assert.equal(read(me, "upstream2.txt"), "more from main\n", "main's changes are in");
  assert.match(read(me, "app.txt"), /edited locally/, "tracked edit restored");
  assert.equal(read(me, "notes.md"), "untracked\n", "untracked file restored");
  assert.equal(stashCount(me), 0, "our stash was popped, not left behind");
  assert.equal(git(me, "rev-parse", "main").trim(), git(me, "rev-parse", "origin/main").trim());
  assert.ok(!fs.existsSync(path.join(me, ".forge/sync.json")));
});

test("clean branch already up to date: nothing stashed, nothing merged", () => {
  const { me } = fixture();
  const r = forge(me, ["sync"]);
  assert.equal(r.json.status, "synced");
  assert.equal(r.json.merge, "already-up-to-date");
  assert.equal(r.json.stash, "none");
});

test("detects master when there is no main", () => {
  const { me, pushToBase } = fixture({ base: "master" });
  pushToBase({ "m.txt": "x\n" });
  const r = forge(me, ["sync"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.base, "master");
  assert.equal(r.json.merge, "fast-forward", "feature had no own commits");
  assert.ok(fs.existsSync(path.join(me, "m.txt")));
});

test("merge conflict stops safely; resolve + --continue finishes and unstashes", () => {
  const { me, pushToBase } = fixture();
  writeFiles(me, { "app.txt": "line1\nFEATURE\nline3\n" });
  git(me, "commit", "-qam", "feature edits line2");
  pushToBase({ "app.txt": "line1\nMAIN\nline3\n" });
  writeFiles(me, { "wip.txt": "work in progress\n" });

  const r = forge(me, ["sync"]);
  assert.equal(r.code, 1);
  assert.equal(r.json.status, "merge-conflict");
  assert.deepEqual(r.json.conflicts, ["app.txt"]);
  assert.equal(r.json.stash, "kept");
  assert.ok(!fs.existsSync(path.join(me, "wip.txt")), "wip is safely stashed during the conflict");
  assert.equal(forge(me, ["sync", "--status"]).json.phase, "merge-conflict");
  assert.match(forge(me, ["sync"]).stderr, /already in progress/);

  const early = forge(me, ["sync", "--continue"]);
  assert.notEqual(early.code, 0);
  assert.match(early.stderr, /Still unresolved: app\.txt/);

  writeFiles(me, { "app.txt": "line1\nFEATURE+MAIN\nline3\n" });
  git(me, "add", "app.txt");
  const done = forge(me, ["sync", "--continue"]);
  assert.equal(done.code, 0, done.stderr);
  assert.equal(done.json.status, "synced");
  assert.equal(done.json.stash, "restored");
  assert.equal(read(me, "wip.txt"), "work in progress\n");
  assert.equal(git(me, "log", "-1", "--format=%P").trim().split(" ").length, 2, "merge commit recorded");
  assert.equal(stashCount(me), 0);
});

test("--abort after a conflict restores the branch and the uncommitted work", () => {
  const { me, pushToBase } = fixture();
  writeFiles(me, { "app.txt": "line1\nFEATURE\nline3\n" });
  git(me, "commit", "-qam", "feature");
  const before = git(me, "rev-parse", "HEAD").trim();
  pushToBase({ "app.txt": "line1\nMAIN\nline3\n" });
  writeFiles(me, { "wip.txt": "wip\n" });
  assert.equal(forge(me, ["sync"]).json.status, "merge-conflict");
  const a = forge(me, ["sync", "--abort"]);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(a.json.status, "aborted");
  assert.equal(git(me, "rev-parse", "HEAD").trim(), before);
  assert.equal(head(me), "feature/x");
  assert.equal(read(me, "wip.txt"), "wip\n");
  assert.equal(git(me, "status", "--porcelain").trim(), "?? wip.txt");
  assert.equal(forge(me, ["sync", "--status"]).json.status, "idle");
});

test("uncommitted work that conflicts with main is kept in the stash after a successful merge", () => {
  const { me, pushToBase } = fixture();
  pushToBase({ "app.txt": "line1\nMAIN\nline3\n" });
  writeFiles(me, { "app.txt": "line1\nLOCAL WIP\nline3\n" });
  const r = forge(me, ["sync"]);
  assert.equal(r.code, 1);
  assert.equal(r.json.status, "stash-conflict");
  assert.deepEqual(r.json.conflicts, ["app.txt"]);
  assert.match(r.json.next, /git stash drop stash@\{0\}/);
  assert.equal(stashCount(me), 1, "nothing lost: the stash is kept");
  assert.match(read(me, "app.txt"), /<<<<<<<[\s\S]*LOCAL WIP/);
  assert.ok(!fs.existsSync(path.join(me, ".forge/sync.json")), "the sync itself is finished");
});

test("local main with unpushed commits is refused and everything is restored", () => {
  const { me, pushToBase } = fixture();
  git(me, "checkout", "-q", "main");
  writeFiles(me, { "local-main.txt": "oops\n" });
  git(me, "add", "-A");
  git(me, "commit", "-qm", "local main commit");
  git(me, "checkout", "-q", "feature/x");
  pushToBase({ "upstream.txt": "x\n" });
  writeFiles(me, { "wip.txt": "wip\n" });
  const r = forge(me, ["sync"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Local main has commits that are not on origin\/main/);
  assert.match(r.stderr, /your uncommitted changes were restored/);
  assert.equal(head(me), "feature/x");
  assert.equal(read(me, "wip.txt"), "wip\n");
  assert.equal(stashCount(me), 0);
  assert.equal(forge(me, ["sync", "--status"]).json.status, "idle");
});

test("refuses unsafe starting points", () => {
  const { me } = fixture();
  git(me, "checkout", "-q", "main");
  assert.match(forge(me, ["sync"]).stderr, /You are on main itself/);
  git(me, "checkout", "-q", "--detach");
  assert.match(forge(me, ["sync"]).stderr, /HEAD is detached/);
  const lonely = makeRepo();
  git(lonely, "checkout", "-q", "-b", "feature/y");
  assert.match(forge(lonely, ["sync"]).stderr, /No git remote named "origin"/);
  assert.match(forge(lonely, ["sync", "--continue"]).stderr, /No forge sync is in progress/);
});

test("--base picks a non-default base branch", () => {
  const { me, mate } = fixture();
  git(mate, "checkout", "-q", "-b", "develop");
  writeFiles(mate, { "dev.txt": "develop work\n" });
  git(mate, "add", "-A");
  git(mate, "commit", "-qm", "develop");
  git(mate, "push", "-q", "origin", "develop");
  const r = forge(me, ["sync", "--base", "develop"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.base, "develop");
  assert.ok(fs.existsSync(path.join(me, "dev.txt")));
  assert.ok(git(me, "branch", "--list", "develop").includes("develop"), "local develop created tracking origin");
});

test("conflict proposals: --propose writes base/ours/theirs; --accept applies marker-free proposals and stages them", () => {
  const { me, pushToBase } = fixture();
  writeFiles(me, { "app.txt": "line1\nFEATURE\nline3\n" });
  git(me, "commit", "-qam", "feature");
  pushToBase({ "app.txt": "line1\nMAIN\nline3\n" });
  assert.equal(forge(me, ["sync"]).json.status, "merge-conflict");
  const p = forge(me, ["sync", "--propose"]).json;
  assert.equal(p.conflicts[0].file, "app.txt");
  assert.equal(read(me, p.conflicts[0].ours), "line1\nFEATURE\nline3\n");
  assert.equal(read(me, p.conflicts[0].theirs), "line1\nMAIN\nline3\n");
  assert.equal(read(me, p.conflicts[0].base), "line1\nline2\nline3\n");
  // A proposal that still has markers is refused.
  writeFiles(me, { [p.conflicts[0].proposal]: "<<<<<<< ours\nx\n=======\ny\n>>>>>>> theirs\n" });
  const bad = forge(me, ["sync", "--accept", "app.txt"]);
  assert.equal(bad.code, 1);
  assert.match(bad.json.problems[0], /still contains conflict markers/);
  writeFiles(me, { [p.conflicts[0].proposal]: "line1\nFEATURE and MAIN\nline3\n" });
  const ok = forge(me, ["sync", "--accept"]);
  assert.equal(ok.code, 0, ok.stdout);
  assert.deepEqual(ok.json.remaining, []);
  assert.equal(forge(me, ["sync", "--continue"]).json.status, "synced");
  assert.equal(read(me, "app.txt"), "line1\nFEATURE and MAIN\nline3\n");
});

test("sync stashes your work when Forge's install is git-excluded (local oc-forge install)", () => {
  const { me, pushToBase } = fixture();
  writeFiles(me, { ".opencode/forge/x.mjs": "tooling\n" });
  fs.appendFileSync(path.join(me, ".git/info/exclude"), "# >>> oc-forge\n/.opencode/\n# <<< oc-forge\n");
  pushToBase({ "upstream.txt": "from main\n" });
  writeFiles(me, { "wip.txt": "wip\n" });
  const r = forge(me, ["sync"]);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.equal(r.json.status, "synced");
  assert.equal(r.json.stash, "restored");
  assert.equal(read(me, "wip.txt"), "wip\n");
  assert.equal(read(me, "upstream.txt"), "from main\n");
  assert.equal(read(me, ".opencode/forge/x.mjs"), "tooling\n");
  assert.equal(stashCount(me), 0);
});
