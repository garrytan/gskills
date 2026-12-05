import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { replaceLinkCommand } from './skills.mjs';
import { hashTree, sha256 } from './util.mjs';

// Skills' scripts import the shared helpers three folders up, in lib/, and the
// helpers read the model roster in config/, so both sit beside the skills folder:
// ~/.gskills/lib and ~/.gskills/config, and lib/ and config/ at the root of the
// Claude Code plugin. The installer's own code (lib/install) is not a helper.
export function copyLib(srcDir, dest) {
  const from = path.join(srcDir, 'lib');
  const skip = path.join(from, 'install');
  fs.rmSync(dest, { recursive: true, force: true });
  if (!fs.existsSync(from)) return;
  fs.cpSync(from, dest, { recursive: true, dereference: true, filter: (p) => p !== skip });
}

// What to do with each file under config/. A user's edits are found the way
// skills' are: by comparing the installed file with the digest recorded at the
// last install. Items share the shape of skill plan items, so the same
// keep-mine and take-upstream choices resolve them.
export function refuseLinkedConfig(paths) {
  if (!fs.lstatSync(paths.config, { throwIfNoEntry: false })?.isSymbolicLink()) return;
  throw new GskillsError('GSKILLS_USAGE', paths.config + ' is a symbolic link (to ' + fs.readlinkSync(paths.config) + '). The installer will not write into a linked folder, because a rollback could not put back what it replaced there. Nothing was changed.', {
    fix: 'Replace the link with a plain folder: ' + replaceLinkCommand(paths.config) + '   then run the same command again. To keep your own roster elsewhere, point GSKILLS_MODELS_FILE at it instead.',
  });
}

export function planConfig(paths, state, srcDir) {
  refuseLinkedConfig(paths);
  const plan = { add: [], update: [], same: [], keep: [], conflict: [], remove: [], orphan: [] };
  const recorded = state?.config ?? {};
  const source = hashTree(path.join(srcDir, 'config'));
  for (const [rel, digest] of Object.entries(source)) {
    const item = { config: true, rel, name: 'config/' + rel, dir: path.join(srcDir, 'config', rel), dest: path.join(paths.config, rel), digest };
    if (!fs.existsSync(item.dest)) { plan.add.push(item); continue; }
    const installed = sha256(fs.readFileSync(item.dest));
    if (installed === digest) plan.same.push(item);
    else if (recorded[rel] && installed === recorded[rel]) plan.update.push(item);
    else if (recorded[rel] && recorded[rel] === digest) plan.keep.push(item);
    else plan.conflict.push(item);
  }
  for (const [rel, digest] of Object.entries(recorded)) {
    if (rel in source) continue;
    const dest = path.join(paths.config, rel);
    if (!fs.existsSync(dest)) continue;
    if (sha256(fs.readFileSync(dest)) === digest) plan.remove.push(rel);
    else plan.orphan.push(rel);
  }
  return plan;
}

export function applyConfig(paths, plan) {
  for (const s of [...plan.add, ...plan.update]) {
    fs.mkdirSync(path.dirname(s.dest), { recursive: true });
    fs.rmSync(s.dest, { force: true });
    fs.copyFileSync(s.dir, s.dest);
  }
  for (const rel of plan.remove) fs.rmSync(path.join(paths.config, rel), { force: true });
}

export function configRecord(plan, prior = {}) {
  const out = Object.fromEntries([...plan.add, ...plan.update, ...plan.same, ...plan.keep].map((s) => [s.rel, s.digest]));
  for (const rel of plan.orphan) out[rel] = prior[rel];
  return out;
}
