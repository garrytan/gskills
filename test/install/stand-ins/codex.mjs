// A stand-in for the codex command, enough for the guard's tests: it answers
// --version and loads $CODEX_HOME/config.toml for "codex features list" the
// way Codex 0.172.0 does for what the guard writes, with no network. A server
// with neither command nor url is refused as "invalid transport", an
// approval_mode outside Codex's four values as "unknown variant".
// FAKE_CODEX_VERSION sets the version it reports. FAKE_CODEX_MODE=hang waits
// past any timeout, signal stops itself with SIGKILL, garbage fails with a
// message Codex never prints, and missing-output exits 0 printing nothing.
// FAKE_CODEX_REFUSE=<server> refuses any tools entry under that server, and
// FAKE_CODEX_LOG=<file> appends one JSON line per check: the files in
// CODEX_HOME and the working folder.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const fail = (lines) => { process.stderr.write('Error: failed to load bootstrap configuration\n\nCaused by:\n    ' + lines.join('\n    ') + '\n'); process.exit(1); };
if (args[0] === '--version') { console.log('codex-cli ' + (process.env.FAKE_CODEX_VERSION || '0.172.0')); process.exit(0); }
if (args[0] !== 'features' || args[1] !== 'list') { process.stderr.write('stand-in codex: unknown ' + args.join(' ') + '\n'); process.exit(2); }
const home = process.env.CODEX_HOME;
if (process.env.FAKE_CODEX_LOG) fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ home, files: fs.readdirSync(home), cwd: process.cwd(), mode: (fs.statSync(home).mode & 0o777).toString(8) }) + '\n');
const mode = process.env.FAKE_CODEX_MODE;
if (mode === 'hang') { await new Promise((r) => setTimeout(r, 120_000)); process.exit(0); }
if (mode === 'signal') process.kill(process.pid, 'SIGKILL');
if (mode === 'garbage') { process.stderr.write('something unexpected happened\n'); process.exit(1); }
if (mode === 'missing-output') process.exit(0);
let doc = {};
const file = path.join(home, 'config.toml');
if (fs.existsSync(file)) {
  try { doc = Bun.TOML.parse(fs.readFileSync(file, 'utf8')); } catch { fail([file + ':1:1: invalid TOML', 'TOML parse error at line 1, column 1']); }
}
const servers = doc.mcp_servers ?? {};
for (const [id, s] of Object.entries(servers)) {
  if (typeof s?.command !== 'string' && typeof s?.url !== 'string') fail(['invalid transport', 'in `mcp_servers.' + id + '`']);
  for (const [tool, t] of Object.entries(s.tools ?? {})) {
    if (process.env.FAKE_CODEX_REFUSE === id) fail(['unknown field `tools`', 'in `mcp_servers.' + id + '`']);
    if (t?.approval_mode !== undefined && !['auto', 'prompt', 'writes', 'approve'].includes(t.approval_mode)) fail(['unknown variant `' + t.approval_mode + '`, expected one of `auto`, `prompt`, `writes`, `approve`', 'in `mcp_servers.' + id + '.tools.' + tool + '.approval_mode`']);
  }
}
console.log(['apps', 'multi_agent'].map((f) => f.padEnd(41) + 'stable             true').join('\n'));
