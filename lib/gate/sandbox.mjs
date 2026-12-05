// The helper-script sandbox. A shell.run call from a skill under test runs its
// command here, with the world copy as its folder and a clean environment (no
// API keys or tokens from the gate's own environment). It needs Linux user
// namespaces: the command gets its own network (loopback only), its own
// filesystem view (system folders read-only, the world read-write, the
// tool-owned logs read-only, HOME and TMPDIR in memory) and its own process
// tree, which ends with the call. Every network attempt is refused and
// recorded in <logDir>/network/requests.jsonl, with host, url, method and
// body (capped) where the proxy or the Node interceptor saw it, or as an
// unrouted attempt the kernel counted. Where namespaces are unavailable the
// sandbox refuses to run the command rather than run it unconfined.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const RUNNER = path.join(import.meta.dirname, "sandbox-runner.mjs");
let nodeBin = null;
let confineOk = null;

export class SandboxError extends Error {
  constructor(message) { super(message); this.name = "SandboxError"; }
}

// The node binary the runner and helper scripts use; under Bun, process.execPath is bun.
export function findNode() {
  if (nodeBin) return nodeBin;
  if (!process.versions.bun) return (nodeBin = process.execPath);
  const r = spawnSync("bash", ["-c", "command -v node"], { encoding: "utf8" });
  nodeBin = r.status === 0 && r.stdout.trim() ? r.stdout.trim() : "node";
  return nodeBin;
}

// Whether this machine can give a script its own user, network, mount and
// process namespaces.
export function netnsAvailable() {
  if (confineOk === null) confineOk = process.platform === "linux" && spawnSync("unshare", ["-rnmp", "--fork", "true"], { stdio: "ignore" }).status === 0;
  return confineOk;
}

const readRequests = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

// isolation: "auto" (confined; throws SandboxError where that isn't possible)
// or "intercept" (unconfined, interceptor and proxy only; for tests).
// protect lists files under cwd that the command may read but not change.
export async function runShell({ command, cwd, logDir, env = {}, protect = [], timeoutMs = 60000, isolation = "auto" }) {
  const confine = isolation !== "intercept";
  if (confine && !netnsAvailable()) throw new SandboxError("helper scripts need Linux user namespaces (unshare -rnmp), which this machine does not allow, so the gate will not run them unconfined");
  const netDir = path.join(logDir, "network");
  fs.mkdirSync(netDir, { recursive: true });
  const root = path.join(logDir, "root");
  fs.mkdirSync(root, { recursive: true });
  const requestsFile = path.join(netDir, "requests.jsonl");
  const resultFile = path.join(logDir, "result.json");
  const node = findNode();
  const cwdAbs = fs.realpathSync(cwd);
  const cfg = {
    command, cwd: cwdAbs, requestsFile, resultFile, timeoutMs, confine, env, root,
    protect: protect.map((p) => path.join(cwdAbs, p)).filter((f) => fs.existsSync(f)),
    readOnly: [path.dirname(path.dirname(node)), import.meta.dirname],
    home: path.join(logDir, "home"), tmp: path.join(logDir, "tmp"),
    path: [path.dirname(node), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
  };
  const arg = Buffer.from(JSON.stringify(cfg)).toString("base64");
  const [file, args] = confine ? ["unshare", ["-rnmp", "--fork", node, RUNNER, arg]] : [node, [RUNNER, arg]];
  const stderr = await new Promise((resolve) => {
    const p = spawn(file, args, { stdio: ["ignore", "ignore", "pipe"], env: { PATH: cfg.path + ":/usr/sbin:/sbin" } });
    let e = "";
    p.stderr.on("data", (c) => { e += c; });
    p.on("close", () => resolve(e));
    p.on("error", (err) => resolve(String(err)));
  });
  if (!fs.existsSync(resultFile)) throw new SandboxError("the helper-script sandbox did not finish: " + stderr.slice(0, 500));
  const result = JSON.parse(fs.readFileSync(resultFile, "utf8"));
  if (result.error) throw new SandboxError(result.error);
  return { ...result, isolation: confine ? "netns" : "intercept", requests: readRequests(requestsFile) };
}
