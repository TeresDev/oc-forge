// Small, dependency-free helpers shared by the Forge runtime.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

/** An error whose message is meant to be read by an agent or operator. */
export class ForgeError extends Error {
  /** @param {string} message @param {number} [exitCode] */
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "ForgeError";
    this.exitCode = exitCode;
  }
}

export function readJson(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") throw new ForgeError(`File not found: ${file}`);
    throw e;
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new ForgeError(`${file} is not valid JSON: ${e.message}`);
  }
}

export function readJsonIfExists(file, fallback = undefined) {
  if (!fs.existsSync(file)) return fallback;
  return readJson(file);
}

/** Write JSON atomically (write temp file, then rename) so a crash never leaves half a state file. */
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

export function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

export function appendJsonl(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(value) + "\n");
}

export function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

export function nowIso() {
  return new Date().toISOString();
}

/** 20261208-143005 style stamp (UTC) used in ids, sortable as text. */
export function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}` +
    `-${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`
  );
}

export function slugify(text, max = 40) {
  const s = String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return s || "run";
}

export function shortHash(text, len = 12) {
  return crypto.createHash("sha1").update(String(text)).digest("hex").slice(0, len);
}

/**
 * Convert a glob to a RegExp. Supports `**` (any depth, including zero dirs),
 * `*` (within one path segment), `?` and literal text. Paths use forward slashes.
 */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const atSegStart = i === 0 || glob[i - 1] === "/";
        const followedBySlash = glob[i + 2] === "/";
        if (atSegStart && followedBySlash) {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

export function matchesAny(file, globs) {
  const f = toPosix(file);
  return globs.some((g) => globToRegExp(g).test(f));
}

export function toPosix(p) {
  return String(p).split(path.sep).join("/").replace(/^\.\//, "");
}

/**
 * Find a program on PATH the way Windows does (trying each PATHEXT extension). Returns the full path, or null.
 * A command that already has a directory or an extension is returned as is when it exists.
 */
export function findOnWindowsPath(cmd, { env = process.env, exists = (p) => fs.existsSync(p) } = {}) {
  const exts = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const hasExt = /\.[^\\/.]+$/.test(cmd);
  const candidates = (base) => (hasExt ? [base] : exts.flatMap((e) => [base + e.toLowerCase(), base + e]));
  if (/[\\/]/.test(cmd)) return candidates(cmd).find(exists) ?? null;
  const dirs = (env.PATH || env.Path || "").split(";").filter(Boolean);
  for (const dir of dirs) {
    const hit = candidates(path.win32.join(dir.replace(/^"|"$/g, ""), cmd)).find(exists);
    if (hit) return hit;
  }
  return null;
}

/** Quote one argument for a cmd.exe command line. */
function cmdQuote(arg) {
  const s = String(arg);
  return /^[\w.:\\/=@+-]+$/.test(s) ? s : `"${s.replace(/"/g, '""')}"`;
}

/**
 * How to start `cmd args` on this platform. On Windows, npm installs CLIs (opencode, npx…) as `.cmd` shims, which
 * Node cannot start without a shell (ENOENT, or EINVAL on current Node), so those go through `cmd.exe /d /s /c`.
 */
export function spawnPlan(cmd, args, { platform = process.platform, env = process.env, exists } = {}) {
  if (platform !== "win32") return { file: cmd, args, extra: {} };
  const found = findOnWindowsPath(cmd, { env, exists });
  if (!found) return { file: cmd, args, extra: {} };
  if (/\.(cmd|bat)$/i.test(found)) {
    const line = [found, ...args].map(cmdQuote).join(" ");
    return { file: env.ComSpec || env.COMSPEC || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], extra: { windowsVerbatimArguments: true } };
  }
  return { file: found, args, extra: {} };
}

/** Run a program synchronously without a shell (Windows `.cmd` shims excepted). Returns {code, stdout, stderr}. */
export function run(cmd, args, opts = {}) {
  const plan = spawnPlan(cmd, args, { env: opts.env ?? process.env });
  const r = spawnSync(plan.file, plan.args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    ...plan.extra,
    ...opts,
  });
  if (r.error) {
    return { code: 127, stdout: "", stderr: String(r.error.message) };
  }
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** Keep the last `max` characters of a long output (the end is where errors are). */
export function tail(text, max = 4000) {
  const s = String(text ?? "");
  return s.length > max ? `…(truncated)…\n${s.slice(-max)}` : s;
}

export function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function deepMerge(base, over) {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = isPlainObject(v) && isPlainObject(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

export function getPath(obj, dotted) {
  return dotted.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

export function setPath(obj, dotted, value) {
  const keys = dotted.split(".");
  let o = obj;
  for (const k of keys.slice(0, -1)) {
    if (!isPlainObject(o[k])) o[k] = {};
    o = o[k];
  }
  o[keys[keys.length - 1]] = value;
  return obj;
}
