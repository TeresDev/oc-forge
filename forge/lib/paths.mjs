import fs from "node:fs";
import path from "node:path";
import { ForgeError } from "./util.mjs";

export const STATE_DIR = ".forge";

export function forgeDir(root) {
  return path.join(root, STATE_DIR);
}
export function runsDir(root) {
  return path.join(forgeDir(root), "runs");
}
export function runDir(root, runId) {
  return path.join(runsDir(root), runId);
}
export function reviewsDir(root) {
  return path.join(forgeDir(root), "reviews");
}
export function reviewDir(root, reviewId) {
  return path.join(reviewsDir(root), reviewId);
}

export function assertSafeId(id, what) {
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(id) || id.includes("..")) {
    throw new ForgeError(`Invalid ${what} "${id}".`);
  }
  return id;
}

/** `node <path-to-forge.mjs>` as agents should type it (relative to the repo when possible). */
export function forgeInvocation(root) {
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const script = real(process.argv[1] ?? "forge.mjs");
  const rel = path.relative(real(root), script);
  const shown = !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.split(path.sep).join("/") : script;
  return `node ${shown.includes(" ") ? JSON.stringify(shown) : shown}`;
}

export function listDirs(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}
