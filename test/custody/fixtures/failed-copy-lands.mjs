// Preloaded into a run.mjs child by one test: just before this run's OPEN,
// another run's OPEN and a CLOSE whose ledger copy failed land in the log, as
// if that run finished while this one was past its ledger check and waiting
// for the lock.
import fs from 'node:fs';
import { plugin } from 'bun';

plugin({
  name: 'failed-copy-lands',
  setup(build) {
    build.onLoad({ filter: /tools\/custody\/log\.mjs$/ }, ({ path }) => {
      const src = fs.readFileSync(path, 'utf8').replace('export function append(', 'function appendLine(');
      const wrap = "\nlet landed = false;\nexport function append(root, entry, ...rest) {\n  if (entry.kind === 'OPEN' && entry.purpose === 'run' && !landed) {\n    landed = true;\n    const ram = '/dev/shm/gskills-custody-r_other';\n    appendLine(root, { kind: 'OPEN', purpose: 'run', request: 'req-0a1b2c3d', set: entry.set, ram, sends: {} }, rest[0]);\n    appendLine(root, { kind: 'CLOSE', purpose: 'run', request: 'req-0a1b2c3d', set: entry.set, ram, gone: true, ledger: null }, rest[0]);\n  }\n  return appendLine(root, entry, ...rest);\n}\n";
      return { loader: 'js', contents: src + wrap };
    });
  },
});
