#!/usr/bin/env node
// Stand-in for the hermes CLI used by offline install tests.
// Supports --version, hooks list, skills list, and traps accidental hooks doctor calls.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const home = process.env.HERMES_HOME || path.join(process.env.HOME || '', '.hermes');

if (args[0] === '--version' || args[0] === '-V') {
  console.log(process.env.FAKE_HERMES_VERSION || 'Hermes Agent v0.21.5 (2026.9.24)');
  process.exit(0);
}

if (args[0] === 'hooks' && args[1] === 'doctor') {
  if (process.env.FAKE_HERMES_DOCTOR_SENTINEL) {
    fs.writeFileSync(process.env.FAKE_HERMES_DOCTOR_SENTINEL, 'DOCTOR_INVOKED\n');
  }
  console.log('hermes hooks doctor ran');
  process.exit(0);
}

if (args[0] === 'hooks' && args[1] === 'list') {
  const cfgPath = path.join(home, 'config.yaml');
  const alPath = path.join(home, 'shell-hooks-allowlist.json');
  let al = { approvals: [] };
  try { al = JSON.parse(fs.readFileSync(alPath, 'utf8')); } catch {}
  const approved = new Set((al.approvals || []).map((a) => a.event + '\0' + a.command));
  let text = '';
  try { text = fs.readFileSync(cfgPath, 'utf8'); } catch {}
  const lines = text.split(/\r?\n/);
  let inHooks = false;
  let curEv = null;
  let found = 0;
  for (const l of lines) {
    if (/^hooks\s*:/.test(l)) { inHooks = true; curEv = null; continue; }
    if (inHooks && /^\S/.test(l) && !/^#/.test(l)) { inHooks = false; curEv = null; }
    if (!inHooks) continue;
    const evM = /^  (pre_llm_call|post_tool_call|pre_tool_call):/.exec(l);
    if (evM) { curEv = evM[1]; continue; }
    const cmdM = /^\s+-\s+command:\s*(.+)$/.exec(l);
    if (cmdM && curEv) {
      let cmd = cmdM[1].trim();
      if ((cmd.startsWith('"') && cmd.endsWith('"')) || (cmd.startsWith("'") && cmd.endsWith("'"))) {
        try { cmd = JSON.parse(cmd); } catch { cmd = cmd.slice(1, -1); }
      }
      if (found === 0 || true) {
        console.log('[' + curEv + ']');
        console.log('  - ' + cmd + ' (timeout=10s, ' + (approved.has(curEv + '\0' + cmd) ? '✓ allowed' : '✗ not allowlisted') + ')');
        found++;
      }
    }
  }
  if (!found) console.log('No shell hooks configured.');
  process.exit(0);
}

process.stderr.write('stand-in hermes: unknown ' + args.join(' ') + '\n');
process.exit(2);
