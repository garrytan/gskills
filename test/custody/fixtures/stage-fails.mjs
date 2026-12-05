// Preloaded into a run.mjs child by one test: writing into the verdict outbox
// fails, as if that folder's disk were full, so the test can see that no
// decision is logged without its verdict.
import fs from 'node:fs';

const openSync = fs.openSync;
fs.openSync = (file, ...rest) => {
  if (String(file).includes('/outbox/verdicts/')) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
  return openSync(file, ...rest);
};
