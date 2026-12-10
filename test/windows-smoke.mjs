// CI smoke test for Windows: Forge starts OpenCode (an npm .cmd shim) and git the way the installer does.
import { run, findOnWindowsPath } from "../forge/lib/util.mjs";

console.log("opencode resolves to", findOnWindowsPath("opencode"));
let failed = false;
for (const [cmd, args] of [["opencode", ["--version"]], ["opencode", ["models"]], ["opencode", ["debug", "config"]], ["git", ["--version"]]]) {
  const r = run(cmd, args, { timeout: 120_000 });
  console.log(`${cmd} ${args.join(" ")} -> exit ${r.code}\n${(r.stdout || r.stderr).trim().split("\n").slice(0, 3).join("\n")}`);
  if (r.code !== 0) failed = true;
}
process.exit(failed ? 1 : 0);
