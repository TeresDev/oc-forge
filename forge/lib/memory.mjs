// Forge memory on a local Obsidian vault.
//
// READ: the whole vault is searchable (Confluence exports, OpenCode session notes, anything else),
//       with a BM25 ranking over title / headings / tags / path / body, cached by file mtime.
// WRITE: Forge only ever writes inside `<vault>/<memory.forgeFolder>/` (default "Forge"):
//       run notes, per-repo lessons (failures that were later fixed) and recurring review findings.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseAdoRemote } from "./ado.mjs";
import * as G from "./git.mjs";
import { ForgeError, matchesAny, nowIso, readJsonIfExists, shortHash, writeJson, writeText } from "./util.mjs";

const INDEX_VERSION = 2;
const MAX_INDEX_CHARS = 40_000;
const STOP = new Set(
  "a an and are as at be but by for from has have how i if in into is it its of on or that the this to was were what when where which who why will with you your we our can should would not no do does did use using".split(" "),
);

// ---------------------------------------------------------------- vault discovery

export function obsidianRegistryPaths() {
  const home = os.homedir();
  const out = [];
  if (process.env.APPDATA) out.push(path.join(process.env.APPDATA, "obsidian", "obsidian.json"));
  out.push(
    path.join(home, "Library", "Application Support", "obsidian", "obsidian.json"),
    path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "obsidian", "obsidian.json"),
    path.join(home, ".var", "app", "md.obsidian.Obsidian", "config", "obsidian", "obsidian.json"),
    path.join(home, "snap", "obsidian", "current", ".config", "obsidian", "obsidian.json"),
  );
  return out;
}

const expandHome = (p) => (p && p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p);

/**
 * Find the vault: $FORGE_VAULT → memory.vault → Obsidian's own vault registry (memory.vaultName,
 * else the open vault, else the most recently used one).
 * @returns {{path: string, source: string} | null}
 */
export function resolveVault(cfg, { registryPaths = obsidianRegistryPaths() } = {}) {
  const m = cfg.memory ?? {};
  const explicit = process.env.FORGE_VAULT || m.vault;
  if (explicit) {
    const p = path.resolve(expandHome(explicit));
    if (!fs.existsSync(p)) throw new ForgeError(`Obsidian vault not found at ${p} (from ${process.env.FORGE_VAULT ? "$FORGE_VAULT" : "memory.vault"}).`);
    return { path: p, source: process.env.FORGE_VAULT ? "FORGE_VAULT" : "memory.vault" };
  }
  for (const reg of registryPaths) {
    const data = readJsonIfExists(reg);
    const vaults = Object.values(data?.vaults ?? {}).filter((v) => v?.path && fs.existsSync(v.path));
    if (!vaults.length) continue;
    let pick = m.vaultName ? vaults.find((v) => path.basename(v.path).toLowerCase() === String(m.vaultName).toLowerCase()) : null;
    if (m.vaultName && !pick) throw new ForgeError(`No Obsidian vault named "${m.vaultName}" in ${reg}. Known: ${vaults.map((v) => path.basename(v.path)).join(", ")}.`);
    pick ??= vaults.find((v) => v.open) ?? vaults.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))[0];
    return { path: pick.path, source: reg };
  }
  return null;
}

export function requireVault(cfg) {
  if (cfg.memory?.enabled === false) throw new ForgeError("Memory is disabled (memory.enabled = false).");
  const v = resolveVault(cfg);
  if (!v) {
    throw new ForgeError(
      "No Obsidian vault found. Set memory.vault in forge.json (or $FORGE_VAULT) to the vault folder, or open the vault in Obsidian once so it appears in Obsidian's vault registry.",
    );
  }
  return v.path;
}

// ---------------------------------------------------------------- markdown parsing

export function parseNote(text) {
  let body = text;
  const fm = {};
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (m) {
    body = text.slice(m[0].length);
    let key = null;
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (kv) {
        key = kv[1];
        const v = kv[2].trim();
        if (v.startsWith("[") && v.endsWith("]")) fm[key] = v.slice(1, -1).split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
        else fm[key] = v.replace(/^["']|["']$/g, "");
      } else if (key && /^\s*-\s+/.test(line)) {
        fm[key] = [...(Array.isArray(fm[key]) ? fm[key] : fm[key] ? [fm[key]] : []), line.replace(/^\s*-\s+/, "").trim().replace(/^["']|["']$/g, "")];
      }
    }
  }
  const headings = [...body.matchAll(/^#{1,6}\s+(.+)$/gm)].map((x) => x[1].trim());
  const inlineTags = [...body.matchAll(/(?:^|\s)#([A-Za-z][\w/-]*)/g)].map((x) => x[1]);
  const fmTags = Array.isArray(fm.tags) ? fm.tags : fm.tags ? String(fm.tags).split(/[\s,]+/) : [];
  const aliases = Array.isArray(fm.aliases) ? fm.aliases : fm.aliases ? [fm.aliases] : [];
  return { fm, body, headings, tags: [...new Set([...fmTags, ...inlineTags].map((t) => t.replace(/^#/, "")).filter(Boolean))], aliases };
}

export function tokenize(text) {
  return String(text)
    .toLowerCase()
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !STOP.has(w));
}

/** Tiny suffix stemmer: "logged"/"logs"/"logging" → "log". Good enough for grouping findings. */
export function stem(w) {
  let s = w.replace(/(ing|ed|es|s)$/, "");
  if (s.length < 3) return w;
  if (/([b-df-hj-np-tv-z])\1$/.test(s)) s = s.slice(0, -1);
  return s;
}

function counts(tokens) {
  const c = {};
  for (const t of tokens) c[t] = (c[t] ?? 0) + 1;
  return c;
}

// ---------------------------------------------------------------- index

function cacheFile(vault) {
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(base, "oc-forge", `vault-${shortHash(path.resolve(vault), 16)}.json`);
}

function walk(dir, root, exclude, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    const rel = path.relative(root, full).split(path.sep).join("/");
    if (e.name.startsWith(".") || matchesAny(rel, exclude) || matchesAny(`${rel}/`, exclude)) continue;
    if (e.isDirectory()) walk(full, root, exclude, out);
    else if (e.isFile() && e.name.toLowerCase().endsWith(".md")) out.push(rel);
  }
  return out;
}

/** Build or refresh the vault index (only changed files are re-read). */
export function loadIndex(vault, cfg) {
  const exclude = cfg.memory?.exclude ?? [];
  const file = cacheFile(vault);
  const cached = readJsonIfExists(file);
  const old = cached?.version === INDEX_VERSION && cached.vault === vault ? cached.docs : {};
  const docs = {};
  let changed = false;
  for (const rel of walk(vault, vault, exclude, [])) {
    let st;
    try {
      st = fs.statSync(path.join(vault, rel));
    } catch {
      continue;
    }
    const prev = old[rel];
    if (prev && prev.mtime === st.mtimeMs && prev.size === st.size) {
      docs[rel] = prev;
      continue;
    }
    changed = true;
    const text = fs.readFileSync(path.join(vault, rel), "utf8").slice(0, MAX_INDEX_CHARS);
    const n = parseNote(text);
    const title = String(n.fm.title || path.basename(rel, ".md"));
    const bodyTokens = tokenize(n.body);
    docs[rel] = {
      mtime: st.mtimeMs,
      size: st.size,
      title,
      aliases: n.aliases,
      tags: n.tags,
      len: bodyTokens.length,
      f: {
        title: counts(tokenize([title, ...n.aliases].join(" "))),
        head: counts(tokenize(n.headings.join(" "))),
        tags: counts(tokenize(n.tags.join(" "))),
        path: counts(tokenize(path.dirname(rel))),
        body: counts(bodyTokens),
      },
    };
  }
  if (changed || Object.keys(old).length !== Object.keys(docs).length) {
    try {
      writeJson(file, { version: INDEX_VERSION, vault, builtAt: nowIso(), docs });
    } catch {
      /* cache is best-effort */
    }
  }
  return docs;
}

const BOOST = { title: 4, head: 2, tags: 2.5, path: 1.5, body: 1 };

/**
 * BM25 search across the vault.
 * @returns {{path: string, title: string, score: number, tags: string[], snippet: string, link: string}[]}
 */
export function searchVault(vault, cfg, query, { limit = cfg.memory?.maxResults ?? 8, folders = [], excludeFolders = [] } = {}) {
  const docs = loadIndex(vault, cfg);
  const terms = [...new Set(tokenize(query))];
  if (!terms.length) return [];
  const entries = Object.entries(docs).filter(
    ([rel]) => (!folders.length || folders.some((f) => rel.startsWith(f.replace(/\/?$/, "/")))) && !excludeFolders.some((f) => rel.startsWith(f.replace(/\/?$/, "/"))),
  );
  const N = entries.length || 1;
  const avg = entries.reduce((a, [, d]) => a + d.len, 0) / N || 1;
  const df = {};
  for (const t of terms) df[t] = entries.filter(([, d]) => Object.values(d.f).some((c) => c[t])).length;
  const k1 = 1.2;
  const b = 0.75;
  const scored = [];
  for (const [rel, d] of entries) {
    let score = 0;
    let matched = 0;
    for (const t of terms) {
      if (!df[t]) continue;
      const idf = Math.log(1 + (N - df[t] + 0.5) / (df[t] + 0.5));
      let tf = 0;
      for (const [field, w] of Object.entries(BOOST)) tf += (d.f[field][t] ?? 0) * w;
      if (!tf) continue;
      matched++;
      score += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * d.len) / avg));
    }
    if (score > 0) scored.push({ rel, d, score: score * (0.5 + matched / terms.length) });
  }
  scored.sort((a, b2) => b2.score - a.score);
  return scored.slice(0, limit).map(({ rel, d, score }) => ({
    path: rel,
    title: d.title,
    score: Math.round(score * 100) / 100,
    tags: d.tags,
    snippet: snippet(path.join(vault, rel), terms),
    link: `[[${rel.replace(/\.md$/, "")}|${d.title}]]`,
  }));
}

function snippet(file, terms, width = 420) {
  let text;
  try {
    text = parseNote(fs.readFileSync(file, "utf8")).body;
  } catch {
    return "";
  }
  const paras = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  let best = paras[0] ?? "";
  let bestScore = -1;
  for (const p of paras) {
    const tk = new Set(tokenize(p));
    const s = terms.filter((t) => tk.has(t)).length;
    if (s > bestScore) {
      best = p;
      bestScore = s;
    }
  }
  const flat = best.replace(/\s+/g, " ");
  return flat.length > width ? `${flat.slice(0, width)}…` : flat;
}

/** Read a note by vault-relative path, file name, title or alias. */
export function readNote(vault, cfg, ref, { full = false } = {}) {
  const docs = loadIndex(vault, cfg);
  const clean = String(ref).replace(/^\[\[|\]\]$/g, "").split("|")[0].trim();
  const want = clean.toLowerCase().replace(/\.md$/, "");
  const rel =
    Object.keys(docs).find((r) => r.toLowerCase().replace(/\.md$/, "") === want) ??
    Object.keys(docs).find((r) => path.basename(r, ".md").toLowerCase() === want) ??
    Object.keys(docs).find((r) => docs[r].title.toLowerCase() === want || docs[r].aliases.some((a) => a.toLowerCase() === want));
  if (!rel) throw new ForgeError(`No note "${ref}" in the vault. Use \`forge memory search\` to find it.`);
  const text = fs.readFileSync(path.join(vault, rel), "utf8");
  const max = cfg.memory?.maxNoteChars ?? 6000;
  return { path: rel, title: docs[rel].title, content: full || text.length <= max ? text : `${text.slice(0, max)}\n\n…(truncated — ${text.length} chars; use --full)` };
}

// ---------------------------------------------------------------- Forge's own notes

/** Short repository name used for the Forge/<repo>/ folder. */
export function repoName(root) {
  const ado = parseAdoRemote(G.remoteUrl(root) ?? "");
  if (ado) return ado.repo;
  const url = G.remoteUrl(root);
  if (url) return path.basename(url).replace(/\.git$/, "");
  return path.basename(root);
}

function safeSegment(s) {
  return String(s).replace(/[\\/:*?"<>|#^[\]]+/g, "-").replace(/\s+/g, " ").trim().slice(0, 80) || "untitled";
}

export function forgeFolder(vault, cfg, repo) {
  const base = path.join(vault, safeSegment(cfg.memory?.forgeFolder ?? "Forge"));
  const dir = repo ? path.join(base, safeSegment(repo)) : base;
  const rel = path.relative(vault, dir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new ForgeError("memory.forgeFolder must be inside the vault.");
  return dir;
}

function ensureHub(vault, cfg, repo) {
  const dir = forgeFolder(vault, cfg, repo);
  const hub = path.join(dir, `${safeSegment(repo)}.md`);
  if (!fs.existsSync(hub)) {
    writeText(
      hub,
      `---\ntype: forge-repo\nrepo: ${repo}\ntags: [forge, forge/repo]\n---\n# ${repo}\n\nForge memory for the **${repo}** repository.\n\n- [[Lessons]] — mistakes Forge builders made here and how they were fixed\n- [[Review patterns]] — findings that keep coming back in reviews\n\n## Runs\n`,
    );
  }
  return { dir, hub };
}

function appendLine(file, line) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (text.includes(line)) return false;
  fs.writeFileSync(file, text + (text.endsWith("\n") || !text ? "" : "\n") + line + "\n");
  return true;
}

/** Write a run note, link it from the repo hub, and turn fixed failures into lessons. */
export function recordRun(vault, cfg, { repo, state, plan, reviews = [] }) {
  const { dir, hub } = ensureHub(vault, cfg, repo);
  const day = (state.finishedAt ?? state.updatedAt ?? nowIso()).slice(0, 10);
  const name = `${day} ${safeSegment(state.goal).slice(0, 60)}`;
  const file = path.join(dir, "Runs", `${name}.md`);
  const tasks = plan?.tasks ?? [];
  const lines = [
    "---",
    "type: forge-run",
    `repo: ${repo}`,
    `run: ${state.runId}`,
    `status: ${state.status}`,
    `branch: ${state.branch ?? ""}`,
    `date: ${day}`,
    "tags: [forge, forge/run]",
    "---",
    `# ${state.goal}`,
    "",
    `Repo: [[${safeSegment(repo)}]] · status **${state.status}** · branch \`${state.branch ?? "-"}\``,
    "",
    "## Tasks",
    ...tasks.map((t) => `- ${state.tasks[t.id]?.status === "done" ? "✅" : "❌"} **${t.id}** ${t.title} (${state.tasks[t.id]?.attempts ?? 0} attempt(s))`),
  ];
  const lessons = [];
  for (const t of tasks) {
    const hist = state.tasks[t.id]?.history ?? [];
    const failed = hist.filter((h) => h.failures?.length);
    if (failed.length && state.tasks[t.id]?.status === "done") {
      const first = failed[0].failures[0].split("\n")[0].slice(0, 220);
      lessons.push(`- ${day} · ${t.kind} task "${t.title}" first failed with: \`${first.replace(/`/g, "'")}\` — fixed on attempt ${state.tasks[t.id].attempts}. ([[${name}]])`);
    }
  }
  if (lessons.length) lines.push("", "## Lessons", ...lessons);
  if (reviews.length) lines.push("", "## Reviews", ...reviews.map((r) => `- ${r.reviewId}: ${r.verdict ?? r.status}${r.counts ? ` (${Object.entries(r.counts).map(([k, v]) => `${k}:${v}`).join(" ")})` : ""}`));
  writeText(file, lines.join("\n") + "\n");
  appendLine(hub, `- [[${name}]] — ${state.status}`);
  const lessonsFile = path.join(dir, "Lessons.md");
  if (!fs.existsSync(lessonsFile)) writeText(lessonsFile, `---\ntype: forge-lessons\nrepo: ${repo}\ntags: [forge, forge/lessons]\n---\n# Lessons — ${repo}\n\nWhat went wrong for Forge builders in this repo, and was then fixed. The planner reads this before planning.\n\n`);
  let added = 0;
  for (const l of lessons) if (appendLine(lessonsFile, l)) added++;
  return { note: path.relative(vault, file), lessonsAdded: added };
}

/** Count findings by pattern across reviews; regenerate "Review patterns.md". */
export function recordReviewPatterns(vault, cfg, { repo, reviewId, ranked }) {
  const { dir } = ensureHub(vault, cfg, repo);
  const dataFile = path.join(dir, ".forge-patterns.json");
  const data = readJsonIfExists(dataFile, { reviews: [], patterns: {} });
  if (data.reviews.includes(reviewId)) return { recorded: false, patterns: Object.keys(data.patterns).length };
  data.reviews.push(reviewId);
  for (const f of ranked) {
    const stems = [...new Set(tokenize(f.title).map(stem))];
    // Same category + mostly the same words = the same recurring problem, however it was phrased.
    let key = Object.keys(data.patterns).find((k) => {
      const p = data.patterns[k];
      if (p.category !== f.category) return false;
      const other = new Set(p.stems ?? []);
      const inter = stems.filter((w) => other.has(w)).length;
      return inter / Math.max(1, Math.min(stems.length, other.size)) >= 0.6;
    });
    key ??= `${f.category}|${[...stems].sort().slice(0, 6).join(" ")}`;
    const p = (data.patterns[key] ??= { category: f.category, title: f.title, stems, count: 0, priorities: {}, files: [], lastSeen: null });
    p.count++;
    p.priorities[f.priority] = (p.priorities[f.priority] ?? 0) + 1;
    if (f.file && !p.files.includes(f.file)) p.files = [...p.files, f.file].slice(-5);
    p.lastSeen = nowIso().slice(0, 10);
  }
  writeJson(dataFile, data);
  const top = Object.values(data.patterns).sort((a, b) => b.count - a.count).slice(0, 40);
  writeText(
    path.join(dir, "Review patterns.md"),
    [
      "---",
      "type: forge-review-patterns",
      `repo: ${repo}`,
      "tags: [forge, forge/review]",
      "---",
      `# Review patterns — ${repo}`,
      "",
      `Findings Forge reviewers raised across ${data.reviews.length} review(s), most frequent first. Reviewers and the planner read this.`,
      "",
      "| Seen | Category | Pattern | Priorities | Last seen | Example files |",
      "|---|---|---|---|---|---|",
      ...top.map((p) => `| ${p.count} | ${p.category} | ${p.title.replace(/\|/g, "\\|")} | ${Object.entries(p.priorities).map(([k, v]) => `${k}×${v}`).join(" ")} | ${p.lastSeen} | ${p.files.map((f) => `\`${f}\``).join(", ")} |`),
    ].join("\n") + "\n",
  );
  return { recorded: true, patterns: Object.keys(data.patterns).length };
}

/** Free-form note written by an agent (decisions, gotchas). Always inside Forge/<repo>/Notes/. */
export function writeAgentNote(vault, cfg, { repo, title, body, tags = [] }) {
  if (!title || !body) throw new ForgeError("A memory note needs --title and a body (stdin or --body).");
  const { dir } = ensureHub(vault, cfg, repo);
  const file = path.join(dir, "Notes", `${safeSegment(title)}.md`);
  const fm = ["---", "type: forge-note", `repo: ${repo}`, `date: ${nowIso().slice(0, 10)}`, `tags: [${["forge", "forge/note", ...tags].join(", ")}]`, "---"];
  const exists = fs.existsSync(file);
  if (exists) fs.appendFileSync(file, `\n## ${nowIso().slice(0, 16).replace("T", " ")}\n${body.trim()}\n`);
  else writeText(file, `${fm.join("\n")}\n# ${title}\n\n${body.trim()}\n\nRepo: [[${safeSegment(repo)}]]\n`);
  return { note: path.relative(vault, file), appended: exists };
}

/**
 * A compact briefing for an agent: relevant company knowledge, past sessions, this repo's
 * lessons and recurring review findings.
 */
export function detectSessionFolders(vault, cfg) {
  if ((cfg.memory?.sessionFolders ?? []).length) return cfg.memory.sessionFolders;
  const found = [];
  const scan = (dir, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(vault, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (/open\s*-?code|sessions?\b/i.test(e.name)) found.push(rel);
      else if (depth < 1) scan(rel, depth + 1);
    }
  };
  scan("", 0);
  return found;
}

export function buildContext(vault, cfg, { repo, query, kind = "plan" }) {
  const m = { ...(cfg.memory ?? {}), sessionFolders: detectSessionFolders(vault, cfg) };
  const forgeDirRel = path.relative(vault, forgeFolder(vault, cfg)).split(path.sep).join("/");
  const out = [`# Team memory — ${kind === "plan" ? "planning" : "review"} briefing`, "", `_From the Obsidian vault. Query: "${query.slice(0, 200)}"._`, ""];
  const knowledge = searchVault(vault, cfg, query, { limit: m.maxResults ?? 8, folders: m.knowledgeFolders ?? [], excludeFolders: [forgeDirRel, ...(m.sessionFolders ?? [])] });
  out.push("## Company knowledge (most relevant notes)");
  out.push(...(knowledge.length ? knowledge.map((r) => `- **${r.title}** (\`${r.path}\`) — ${r.snippet}`) : ["- nothing relevant found"]));
  if ((m.sessionFolders ?? []).length) {
    const sessions = searchVault(vault, cfg, query, { limit: 5, folders: m.sessionFolders });
    out.push("", "## Related past OpenCode sessions");
    out.push(...(sessions.length ? sessions.map((r) => `- **${r.title}** (\`${r.path}\`) — ${r.snippet}`) : ["- none"]));
  }
  const dir = forgeFolder(vault, cfg, repo);
  const lessons = path.join(dir, "Lessons.md");
  if (fs.existsSync(lessons)) {
    const items = fs.readFileSync(lessons, "utf8").split("\n").filter((l) => l.startsWith("- ")).slice(-15);
    if (items.length) out.push("", `## Lessons from earlier Forge runs in ${repo}`, ...items);
  }
  const patterns = readJsonIfExists(path.join(dir, ".forge-patterns.json"));
  if (patterns) {
    const top = Object.values(patterns.patterns).filter((p) => p.count >= 2).sort((a, b) => b.count - a.count).slice(0, 10);
    if (top.length) out.push("", `## Review findings that keep recurring in ${repo}`, ...top.map((p) => `- (${p.count}×, ${p.category}) ${p.title}`));
  }
  out.push("", "Read a full note with `forge memory read \"<path or title>\"`; search more with `forge memory search \"<words>\"`.");
  return out.join("\n") + "\n";
}
