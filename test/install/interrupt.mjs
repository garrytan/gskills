// Preloaded into an install run. It kills the installer with SIGKILL, as a crash
// or a closed terminal would, the moment it notes that
// GSKILLS_TEST_INTERRUPT_STEP has started (GSKILLS_TEST_INTERRUPT_AT=start), or
// after the first file or folder it puts in place in that step (=touch).
import fs from 'node:fs';

const step = process.env.GSKILLS_TEST_INTERRUPT_STEP;
const at = process.env.GSKILLS_TEST_INTERRUPT_AT;
const rename = fs.renameSync;
let started = false;

fs.renameSync = function renameSync(from, to, ...rest) {
  const result = rename.call(this, from, to, ...rest);
  const note = String(to).endsWith('install-unfinished.json');
  if (step && note) started = JSON.parse(fs.readFileSync(to, 'utf8')).step === step;
  if (started && (at === 'start' || !note)) process.kill(process.pid, 'SIGKILL');
  return result;
};
