// Preloaded into a gskills mine save by mine.test.mjs. It kills the process with
// SIGKILL, as a crash or a closed terminal would, at the step
// GSKILLS_TEST_KILL_AT names: <git subcommand>:<before|after> for the first git
// call with that subcommand, or rename-mine:before and rename-held:before for the
// rename that puts a new repository or a held copy in place.
import cp from 'node:child_process';
import fs from 'node:fs';

const [what, when] = (process.env.GSKILLS_TEST_KILL_AT ?? '').split(':');
const kill = () => process.kill(process.pid, 'SIGKILL');

const spawnSync = cp.spawnSync;
cp.spawnSync = function (cmd, args, ...rest) {
  const hit = what && !what.startsWith('rename-') && args.includes(what);
  if (hit && when === 'before') kill();
  const result = spawnSync.call(this, cmd, args, ...rest);
  if (hit && when === 'after') kill();
  return result;
};

const renameSync = fs.renameSync;
fs.renameSync = function (from, to, ...rest) {
  if ((what === 'rename-mine' && String(to).endsWith('/mine')) || (what === 'rename-held' && String(to).includes('/held/'))) kill();
  return renameSync.call(this, from, to, ...rest);
};
