// Preloaded into an install run by resume.test.mjs. It kills the installer with
// SIGKILL, as a crash or a closed terminal would, the moment the install journal
// records that GSKILLS_TEST_INTERRUPT_STEP has started (GSKILLS_TEST_INTERRUPT_AT=start)
// or has recorded its first path before changing it (=touch).
import fs from 'node:fs';

const step = process.env.GSKILLS_TEST_INTERRUPT_STEP;
const at = process.env.GSKILLS_TEST_INTERRUPT_AT;
const rename = fs.renameSync;
let touchedAtStart = null;

fs.renameSync = function renameSync(from, to, ...rest) {
  const result = rename.call(this, from, to, ...rest);
  if (step && String(to).endsWith('install-journal.json')) {
    const j = JSON.parse(fs.readFileSync(to, 'utf8'));
    if (j.current_step === step && !j.steps.includes(step)) {
      touchedAtStart ??= j.touched.length;
      if (at === 'start' || j.touched.length > touchedAtStart) process.kill(process.pid, 'SIGKILL');
    }
  }
  return result;
};
