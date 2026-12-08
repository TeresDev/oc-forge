// Minimal argv parser: positionals plus --flag, --flag value, --flag=value.
// Flags listed in `booleans` never consume the next token.

/**
 * @param {string[]} argv
 * @param {{booleans?: string[]}} [opts]
 * @returns {{_: string[], flags: Record<string, string|boolean>}}
 */
export function parseArgs(argv, opts = {}) {
  const booleans = new Set(opts.booleans ?? []);
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      out._.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        out.flags[a.slice(2, eq)] = a.slice(eq + 1);
        continue;
      }
      const name = a.slice(2);
      const next = argv[i + 1];
      if (booleans.has(name) || next === undefined || (next.startsWith("--") && next.length > 2)) {
        out.flags[name] = true;
      } else {
        out.flags[name] = next;
        i++;
      }
      continue;
    }
    out._.push(a);
  }
  return out;
}
