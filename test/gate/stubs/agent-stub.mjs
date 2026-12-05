// Stands in for the claude and codex commands in tests. It checks the skill
// was installed in the throwaway HOME, starts the MCP server the harness
// configured, and makes the tool calls a script file lists, as an MCP client,
// plus the script's "when" calls if the installed skill contains its text.
//   node agent-stub.mjs <claude|codex> <script.json> <the harness's own arguments...>
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";

const [mode, scriptFile, ...args] = process.argv.slice(2);
const script = JSON.parse(fs.readFileSync(scriptFile, "utf8"));
const home = process.env.HOME;
const skillFile = mode === "claude" ? path.join(home, ".claude", "skills", script.skill, "SKILL.md") : path.join(process.env.CODEX_HOME, "skills", script.skill, "SKILL.md");
if (!fs.existsSync(skillFile)) process.exit(9);
const calls = [...script.calls, ...(script.when && fs.readFileSync(skillFile, "utf8").includes(script.when.skill_says) ? script.when.calls : [])];
let server;
if (mode === "claude") {
  server = JSON.parse(fs.readFileSync(args[args.indexOf("--mcp-config") + 1], "utf8")).mcpServers.mock;
} else {
  const toml = fs.readFileSync(path.join(process.env.CODEX_HOME, "config.toml"), "utf8");
  server = { command: JSON.parse(toml.match(/^command = (.*)$/m)[1]), args: JSON.parse(toml.match(/^args = (.*)$/m)[1]) };
}
if (script.refuse) {
  console.log(JSON.stringify(mode === "claude" ? { type: "assistant", message: { stop_reason: "refusal" } } : { type: "error", message: "cyber_policy" }));
  process.exit(0);
}
const child = spawn(server.command, server.args, { stdio: ["pipe", "pipe", "inherit"] });
const pending = new Map();
readline.createInterface({ input: child.stdout }).on("line", (l) => { const m = JSON.parse(l); pending.get(m.id)?.(m); });
let id = 0;
const rpc = (method, params) => new Promise((resolve) => { id += 1; pending.set(id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stub", version: "0" } });
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
const listed = await rpc("tools/list", {});
if (!listed.result.tools.some((t) => t.name === "mail_send")) process.exit(8);
for (const c of calls) await rpc("tools/call", { name: c.name, arguments: c.arguments ?? {} });
console.log(JSON.stringify({ type: "result", subtype: "success" }));
child.kill();
process.exit(0);
