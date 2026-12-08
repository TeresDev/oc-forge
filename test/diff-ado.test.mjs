import { test } from "node:test";
import assert from "node:assert/strict";
import { lineInDiff, parseUnifiedDiff, toRanges } from "../forge/lib/diff.mjs";
import { lenientJson, parseAdoRemote, parsePrArg, prInfoFromResponse } from "../forge/lib/ado.mjs";
import { globToRegExp, matchesAny } from "../forge/lib/util.mjs";
import { parseArgs } from "../forge/lib/args.mjs";

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,5 @@
 line1
-line2
+line2 changed
+line2b
 line3
 line4
@@ -10,2 +11,3 @@ function x() {
 ten
+eleven-new
 twelve
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const a = 1;
+export const b = 2;
diff --git a/old.txt b/old.txt
deleted file mode 100644
--- a/old.txt
+++ /dev/null
@@ -1 +0,0 @@
-gone
diff --git a/x/from.ts b/x/to.ts
similarity index 90%
rename from x/from.ts
rename to x/to.ts
--- a/x/from.ts
+++ b/x/to.ts
@@ -1,1 +1,1 @@
-a
+b
diff --git a/img.png b/img.png
Binary files a/img.png and b/img.png differ
`;

test("unified diff parsing maps added lines to new-file line numbers", () => {
  const files = parseUnifiedDiff(DIFF);
  const byPath = Object.fromEntries(files.map((f) => [f.path, f]));
  assert.deepEqual(Object.keys(byPath), ["src/a.ts", "src/new.ts", "old.txt", "x/to.ts", "img.png"]);
  assert.deepEqual(byPath["src/a.ts"].added, [2, 3, 12]);
  assert.deepEqual(byPath["src/a.ts"].context, [1, 4, 5, 11, 13]);
  assert.equal(byPath["src/a.ts"].additions, 3);
  assert.equal(byPath["src/a.ts"].deletions, 1);
  assert.equal(byPath["src/new.ts"].status, "added");
  assert.deepEqual(byPath["src/new.ts"].added, [1, 2]);
  assert.equal(byPath["old.txt"].status, "deleted");
  assert.equal(byPath["x/to.ts"].status, "renamed");
  assert.equal(byPath["x/to.ts"].oldPath, "x/from.ts");
  assert.equal(byPath["img.png"].binary, true);
  assert.equal(lineInDiff(byPath["src/a.ts"], 12), true);
  assert.equal(lineInDiff(byPath["src/a.ts"], 8), false);
  assert.equal(lineInDiff(byPath["src/a.ts"], 7, 11), true);
  assert.deepEqual(toRanges([5, 1, 2, 3, 9]), ["1-3", "5", "9"]);
});

test("PR arguments: ids and Azure DevOps URLs", () => {
  assert.deepEqual(parsePrArg("1234"), { prId: 1234 });
  assert.deepEqual(parsePrArg("!77"), { prId: 77 });
  assert.deepEqual(parsePrArg("https://dev.azure.com/contoso/My%20Project/_git/web-api/pullrequest/42?_a=files"), {
    org: "contoso",
    project: "My Project",
    repo: "web-api",
    prId: 42,
  });
  assert.deepEqual(parsePrArg("https://contoso.visualstudio.com/Shop/_git/orders/pullrequest/9"), { org: "contoso", project: "Shop", repo: "orders", prId: 9 });
  assert.equal(parsePrArg("main"), null);
});

test("Azure DevOps remotes (https, user@https, ssh, visualstudio.com)", () => {
  const want = { org: "contoso", project: "Shop", repo: "orders" };
  assert.deepEqual(parseAdoRemote("https://dev.azure.com/contoso/Shop/_git/orders"), want);
  assert.deepEqual(parseAdoRemote("https://contoso@dev.azure.com/contoso/Shop/_git/orders"), want);
  assert.deepEqual(parseAdoRemote("git@ssh.dev.azure.com:v3/contoso/Shop/orders"), want);
  assert.deepEqual(parseAdoRemote("contoso@vs-ssh.visualstudio.com:v3/contoso/Shop/orders"), want);
  assert.deepEqual(parseAdoRemote("https://contoso.visualstudio.com/DefaultCollection/Shop/_git/orders"), want);
  assert.equal(parseAdoRemote("git@github.com:me/repo.git"), null);
});

test("MCP responses are read leniently (wrapped text, nested objects)", () => {
  const wrapped = `Here is the pull request (external content):\n${JSON.stringify({
    pullRequestId: 42,
    title: "Add orders",
    sourceRefName: "refs/heads/feature/orders",
    targetRefName: "refs/heads/main",
    lastMergeSourceCommit: { commitId: "abc123" },
    lastMergeTargetCommit: { commitId: "def456" },
    repository: { id: "guid-1", name: "orders", project: { name: "Shop" } },
    description: 'Uses "quotes" and {braces}',
  })}\nEnd.`;
  const info = prInfoFromResponse(lenientJson(wrapped));
  assert.equal(info.prId, 42);
  assert.equal(info.sourceCommit, "abc123");
  assert.equal(info.targetCommit, "def456");
  assert.equal(info.repositoryId, "guid-1");
  assert.equal(info.project, "Shop");
  assert.equal(info.description, 'Uses "quotes" and {braces}');
  assert.equal(lenientJson("no json here"), null);
});

test("glob matching", () => {
  assert.ok(globToRegExp("**/.env").test(".env"));
  assert.ok(globToRegExp("**/.env").test("a/b/.env"));
  assert.ok(globToRegExp(".env.*").test(".env.local"));
  assert.ok(!globToRegExp(".env.*").test("x/.env.local"));
  assert.ok(globToRegExp(".forge/**").test(".forge/runs/x/state.json"));
  assert.ok(globToRegExp("src/*.ts").test("src/a.ts"));
  assert.ok(!globToRegExp("src/*.ts").test("src/x/a.ts"));
  assert.ok(matchesAny("./package-lock.json", ["package-lock.json"]));
});

test("argument parsing", () => {
  assert.deepEqual(parseArgs(["a", "--x", "1", "--flag", "--y=2", "b"], { booleans: ["flag"] }), { _: ["a", "b"], flags: { x: "1", flag: true, y: "2" } });
  assert.deepEqual(parseArgs(["--reason", "-n is fine"]).flags, { reason: "-n is fine" });
});
