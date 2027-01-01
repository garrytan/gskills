#!/usr/bin/env node
// Runs several shell commands at the same time and shows what each of them
// printed once it ends. Every command runs to its end, also after another one
// failed, and one failure fails the whole.
//
//   node tools/ci/side-by-side.mjs "node a.mjs" "node b.mjs && node c.mjs"
import { spawn } from "node:child_process";

const commands = process.argv.slice(2);
if (!commands.length) { console.error("side-by-side: name the commands to run"); process.exit(2); }
const began = Date.now();
const since = () => ((Date.now() - began) / 1000).toFixed(1) + "s";

const failed = (await Promise.all(commands.map((command) => new Promise((resolve) => {
  const child = spawn("bash", ["-eo", "pipefail", "-c", command], { stdio: ["ignore", "pipe", "pipe"] });
  const out = [];
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => out.push(d));
  const end = (said) => {
    const text = Buffer.concat(out).toString("utf8").replace(/^::(?:end)?group::/gm, "-- ");
    const name = command.trim().split("\n")[0];
    console.log("::group::" + (said ? "FAILED (" + said + "), " : "") + since() + ": " + name + "\n" + text.trimEnd() + "\n::endgroup::");
    if (said) console.log("::error::" + name + " failed (" + said + ")");
    resolve(said ? [name] : []);
  };
  child.on("error", (e) => end(e.message));
  child.on("close", (code, signal) => end(code === 0 ? "" : signal ?? "exit " + code));
})))).flat();
if (failed.length) process.exit(1);
