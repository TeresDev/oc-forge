// Unified diff parser. We only need the right-hand ("new file") side, because PR comments anchor
// to lines in the source branch version of a file.

/**
 * @typedef {{path: string, oldPath: string|null, status: "added"|"modified"|"deleted"|"renamed", binary: boolean,
 *   hunks: {newStart: number, newLines: number, oldStart: number, oldLines: number}[],
 *   added: number[], context: number[], additions: number, deletions: number}} DiffFile
 */

/** @returns {DiffFile[]} */
export function parseUnifiedDiff(text) {
  const files = [];
  let cur = null;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  const lines = String(text).split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("diff --git ")) {
      const m = line.match(/^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/);
      cur = {
        path: m ? unquote(m[2]) : "",
        oldPath: m ? unquote(m[1]) : null,
        status: "modified",
        binary: false,
        hunks: [],
        added: [],
        context: [],
        additions: 0,
        deletions: 0,
      };
      files.push(cur);
      oldLeft = newLeft = 0;
      continue;
    }
    if (!cur) continue;
    if (oldLeft > 0 || newLeft > 0) {
      const c = line[0];
      if (c === "+") {
        cur.added.push(newLine++);
        cur.additions++;
        newLeft--;
      } else if (c === "-") {
        cur.deletions++;
        oldLeft--;
      } else if (c === " " || line === "") {
        cur.context.push(newLine++);
        oldLeft--;
        newLeft--;
      } else if (c === "\\") {
        /* "\ No newline at end of file" */
      } else {
        oldLeft = newLeft = 0; // malformed; resync on next header
      }
      continue;
    }
    if (line.startsWith("new file mode")) cur.status = "added";
    else if (line.startsWith("deleted file mode")) cur.status = "deleted";
    else if (line.startsWith("rename from ")) {
      cur.status = "renamed";
      cur.oldPath = unquote(line.slice(12));
    } else if (line.startsWith("rename to ")) cur.path = unquote(line.slice(10));
    else if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) cur.binary = true;
    else if (line.startsWith("--- ")) {
      if (line.slice(4) === "/dev/null") cur.status = "added";
    } else if (line.startsWith("+++ ")) {
      const p = line.slice(4);
      if (p === "/dev/null") cur.status = "deleted";
      else cur.path = unquote(p.replace(/^"?b\//, "").replace(/"$/, ""));
    } else if (line.startsWith("@@")) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (m) {
        const h = { oldStart: +m[1], oldLines: m[2] === undefined ? 1 : +m[2], newStart: +m[3], newLines: m[4] === undefined ? 1 : +m[4] };
        cur.hunks.push(h);
        newLine = h.newStart;
        oldLeft = h.oldLines;
        newLeft = h.newLines;
      }
    }
  }
  return files;
}

function unquote(p) {
  let s = String(p).trim();
  if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1).replace(/\\(.)/g, "$1");
  return s;
}

/** Collapse sorted line numbers into "a-b" ranges for compact display. */
export function toRanges(nums) {
  const out = [];
  let start = null;
  let prev = null;
  for (const n of [...nums].sort((a, b) => a - b)) {
    if (start === null) start = prev = n;
    else if (n === prev + 1) prev = n;
    else {
      out.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = prev = n;
    }
  }
  if (start !== null) out.push(start === prev ? `${start}` : `${start}-${prev}`);
  return out;
}

/** Is [line, endLine] inside the diff (an added or context line) of this file? */
export function lineInDiff(file, line, endLine = line) {
  if (!file) return false;
  const visible = new Set([...file.added, ...file.context]);
  for (let l = line; l <= endLine; l++) if (visible.has(l)) return true;
  return false;
}
