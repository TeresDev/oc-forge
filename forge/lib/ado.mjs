// Azure DevOps identifiers: PR URLs, git remotes, and lenient reading of MCP responses.

const dec = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/**
 * Accepts "123", "!123", "#123", or a PR URL:
 *   https://dev.azure.com/{org}/{project}/_git/{repo}/pullrequest/{id}
 *   https://{org}.visualstudio.com/{project}/_git/{repo}/pullrequest/{id}
 * @returns {{prId: number, org?: string, project?: string, repo?: string} | null}
 */
export function parsePrArg(arg) {
  const s = String(arg ?? "").trim();
  const bare = s.match(/^[!#]?(\d+)$/);
  if (bare) return { prId: Number(bare[1]) };
  let m = s.match(/^https?:\/\/(?:[^@/]+@)?dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/?#]+)\/pullrequest\/(\d+)/i);
  if (m) return { org: dec(m[1]), project: dec(m[2]), repo: dec(m[3]), prId: Number(m[4]) };
  m = s.match(/^https?:\/\/([^./]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_git\/([^/?#]+)\/pullrequest\/(\d+)/i);
  if (m) return { org: dec(m[1]), project: dec(m[2]), repo: dec(m[3]), prId: Number(m[4]) };
  return null;
}

/**
 * Parse an Azure DevOps git remote.
 * @returns {{org: string, project: string, repo: string} | null}
 */
export function parseAdoRemote(url) {
  const s = String(url ?? "").trim();
  let m = s.match(/^https?:\/\/(?:[^@/]+@)?dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/?#]+?)(?:\.git)?\/?$/i);
  if (m) return { org: dec(m[1]), project: dec(m[2]), repo: dec(m[3]) };
  m = s.match(/^https?:\/\/(?:[^@/]+@)?([^./]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_git\/([^/?#]+?)(?:\.git)?\/?$/i);
  if (m) return { org: dec(m[1]), project: dec(m[2]), repo: dec(m[3]) };
  m = s.match(/^(?:ssh:\/\/)?[^@]+@(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com):(?:22\/)?v3\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  if (m) return { org: dec(m[1]), project: dec(m[2]), repo: dec(m[3]) };
  return null;
}

/** Parse JSON, or pull the first JSON object/array out of surrounding text (MCP wrappers). */
export function lenientJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    /* fall through */
  }
  // Try each `{` / `[` in turn: log lines before the JSON may contain brackets of their own.
  for (let from = 0, tries = 0; tries < 50; tries++) {
    const at = text.slice(from).search(/[{[]/);
    if (at === -1) return null;
    const v = balancedJson(text, from + at);
    if (v !== null) return v;
    from += at + 1;
  }
  return null;
}

/** Parse the bracketed JSON value starting at `start`, or null. */
function balancedJson(text, start) {
  // Scan for the matching close bracket, respecting strings.
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inStr = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** Depth-first search for the first value under `key` anywhere in an object tree. */
export function findKey(obj, key, depth = 0) {
  if (obj === null || typeof obj !== "object" || depth > 8) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined && obj[key] !== null) return obj[key];
  for (const v of Object.values(obj)) {
    const r = findKey(v, key, depth + 1);
    if (r !== undefined) return r;
  }
  return undefined;
}

/** Extract the fields Forge needs from an MCP "get pull request" response. */
export function prInfoFromResponse(obj) {
  if (!obj || typeof obj !== "object") return {};
  const repo = findKey(obj, "repository");
  const commit = (k) => {
    const v = findKey(obj, k);
    return typeof v === "string" ? v : v?.commitId;
  };
  return {
    prId: num(findKey(obj, "pullRequestId")),
    title: str(findKey(obj, "title")),
    description: str(findKey(obj, "description")),
    sourceRefName: str(findKey(obj, "sourceRefName")),
    targetRefName: str(findKey(obj, "targetRefName")),
    sourceCommit: commit("lastMergeSourceCommit"),
    targetCommit: commit("lastMergeTargetCommit"),
    repositoryId: str(repo?.id),
    repositoryName: str(repo?.name),
    project: str(repo?.project?.name),
    author: str(findKey(obj, "createdBy")?.displayName),
  };
}

const str = (v) => (typeof v === "string" && v ? v : undefined);
const num = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : undefined);

export function branchFromRef(ref) {
  return String(ref ?? "").replace(/^refs\/heads\//, "");
}
