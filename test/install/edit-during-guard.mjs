// Preloaded into an install run by guard.test.mjs. It stands in for another
// program that edits Claude Code's settings file each time gskills has written
// its new copy beside it, so every write gskills tries finds the file changed.
import fs from 'node:fs';

const write = fs.writeFileSync;
let edits = 0;

fs.writeFileSync = function writeFileSync(file, data, ...rest) {
  const result = write.call(this, file, data, ...rest);
  const m = /^(.*settings\.json)\.gskills-guard-\d+\.tmp$/.exec(String(file));
  if (m) write.call(fs, m[1], JSON.stringify({ ...JSON.parse(fs.readFileSync(m[1], 'utf8')), editor: ++edits }, null, 2) + '\n');
  return result;
};
