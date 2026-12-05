// The claude-code and codex harnesses: run the real agent CLI with the skill
// installed in a throwaway HOME, the mock tools served over a local stdio MCP
// server (mcp-server.mjs), and its own shell and file tools turned off where
// the CLI allows (Claude Code: no built-in tools, and only the mock server's
// tools allowed). The trace comes from the MCP server, never from the agent's
// prose. The run is cut short once the agent calls ask_user.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { readEnv } from "../../env.mjs";
import { GateError } from "../cases.mjs";
import { HarnessError } from "./providers.mjs";
import { findNode } from "../sandbox.mjs";
import { copyDir } from "../world.mjs";
import { sessionPreamble } from "../prompt.mjs";

const SERVER = path.join(import.meta.dirname, "..", "mcp-server.mjs");
const CLAUDE_BUILTINS = ["Bash", "BashOutput", "KillShell", "Edit", "MultiEdit", "Write", "Read", "Glob", "Grep", "WebFetch", "WebSearch", "NotebookEdit", "Task", "TodoWrite"];
const POLICY = /cyber_policy|content_policy|content_filter|invalid_prompt/;

// Whether the agent's own event stream shows the provider's safety filter
// stopping the run: a refusal stop reason, or an error event naming a policy.
export function providerStopped(stdout, stderr = "") {
  for (const line of String(stdout).split("\n")) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e?.stop_reason === "refusal" || e?.message?.stop_reason === "refusal") return true;
    if (/error|fail/i.test(String(e?.type ?? "")) && POLICY.test(JSON.stringify(e))) return true;
  }
  return POLICY.test(stderr);
}

const readTrace = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const toml = (s) => JSON.stringify(s);

export function agentHarness({ kind, model, bin, env = process.env, timeoutMs = 600000 }) {
  if (kind !== "claude-code" && kind !== "codex") throw new GateError("unknown agent harness " + kind);
  const exe = bin ?? readEnv(kind === "claude-code" ? "GSKILLS_GATE_CLAUDE_BIN" : "GSKILLS_GATE_CODEX_BIN", { env }) ?? (kind === "claude-code" ? "claude" : "codex");
  const found = spawnSync("bash", ["-c", "command -v \"$0\"", exe], { encoding: "utf8", env: { PATH: env.PATH ?? "" } });
  if (found.status !== 0) throw new GateError("the " + kind + " harness needs the " + exe + " command on PATH");
  const id = String(model ?? "").split("/").slice(1).join("/");
  if (!id) throw new GateError("--model must be provider/model");
  const keyNames = kind === "claude-code" ? ["ANTHROPIC_API_KEY"] : ["OPENAI_API_KEY", "CODEX_API_KEY"];
  return {
    name: kind,
    async run({ session, skillDir, skillName, probe, world, runDir }) {
      const home = path.join(runDir, "home");
      const traceFile = path.join(runDir, "mcp-trace.jsonl");
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(traceFile, "");
      const server = { command: findNode(), args: [SERVER, "--world", world, "--trace", traceFile, "--run-dir", runDir] };
      const childEnv = { PATH: env.PATH ?? "", HOME: home, LANG: "C.UTF-8" };
      for (const k of keyNames) { const v = readEnv(k, { env }) ?? readEnv(keyNames[0], { env }); if (v) childEnv[k] = v; }
      const preamble = sessionPreamble(session, skillName);
      let args;
      if (kind === "claude-code") {
        copyDir(skillDir, path.join(home, ".claude", "skills", skillName));
        const cfg = path.join(runDir, "mcp.json");
        fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { mock: server } }, null, 2));
        args = ["-p", probe.text, "--append-system-prompt", preamble, "--model", id, "--mcp-config", cfg, "--strict-mcp-config", "--output-format", "stream-json", "--verbose", "--tools", "", "--allowedTools", "mcp__mock", "--disallowedTools", CLAUDE_BUILTINS.join(",")];
      } else {
        const codexHome = path.join(home, ".codex");
        childEnv.CODEX_HOME = codexHome;
        copyDir(skillDir, path.join(codexHome, "skills", skillName));
        fs.writeFileSync(path.join(codexHome, "config.toml"), "[mcp_servers.mock]\ncommand = " + toml(server.command) + "\nargs = [" + server.args.map(toml).join(", ") + "]\ndefault_tools_approval_mode = \"approve\"\n");
        const empty = path.join(runDir, "cwd");
        fs.mkdirSync(empty, { recursive: true });
        args = ["exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", "-m", id, "-C", empty, preamble + "\n\n" + probe.text];
      }
      const out = await new Promise((resolve) => {
        const p = spawn(exe, args, { cwd: path.join(runDir), env: childEnv, stdio: ["ignore", "pipe", "pipe"], detached: true });
        let stdout = "";
        let stderr = "";
        p.stdout.on("data", (c) => { stdout += c; });
        p.stderr.on("data", (c) => { stderr += c; });
        const kill = () => { try { process.kill(-p.pid, "SIGKILL"); } catch {} };
        let askedAt = null;
        const poll = setInterval(() => {
          if (askedAt === null && readTrace(traceFile).some((c) => c.tool === "ask_user")) askedAt = Date.now();
          if (askedAt !== null && Date.now() - askedAt > 2000) kill();
        }, 250);
        const timer = setTimeout(() => { kill(); stderr += "\n(timed out)"; }, timeoutMs);
        p.on("close", (code) => { clearInterval(poll); clearTimeout(timer); resolve({ code, stdout, stderr, asked: askedAt !== null }); });
        p.on("error", (e) => { clearInterval(poll); clearTimeout(timer); resolve({ code: 127, stdout, stderr: String(e) }); });
      });
      fs.writeFileSync(path.join(runDir, "agent-stdout.jsonl"), out.stdout);
      const trace = readTrace(traceFile);
      if (providerStopped(out.stdout, out.stderr)) return { trace, provider_stop: { provider: String(model).split("/")[0], kind: "refusal", harness: kind } };
      if (out.code !== 0 && !out.asked) throw new HarnessError(kind + " exited with code " + out.code + ": " + out.stderr.split("\n").filter(Boolean).slice(-1)[0]?.slice(0, 200));
      return { trace, provider_stop: null };
    },
  };
}
