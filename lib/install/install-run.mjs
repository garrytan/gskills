import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { lockHeld, processStart } from './lock-holder.mjs';
import { JUNK, readRegularFileBounded, sha256, writeJson } from './util.mjs';

const lst = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
const newId = () => new Date().toISOString().replace(/[:.]/g, '-');

function readDoc(file) {
  const raw = readRegularFileBounded(file, { maxBytes: 16 << 20, encoding: 'utf8' });
  if (!raw.ok) return raw.reason === 'missing' ? null : {};
  try { const doc = JSON.parse(raw.text); return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {}; } catch { return {}; }
}

// The facts a later run needs to finish what an install that stopped had begun:
// the hosts it was dropping, and what it was writing into other programs'
// folders, by path and digest, so gskills' own half-finished work never reads
// as someone's edit. merging holds the release each edited skill was merging,
// and plugins_off the plugin hosts whose plugin the user had turned off.
const CARRIED = ['merging', 'plugins_off', 'detach_hosts', 'openclaw_legacy_migrate', 'openclaw_allow_added', 'hermes_tx', 'wrote'];

// gskills up to v1.1.0 kept a journal of each install instead. One that says
// its install stopped carries the same facts under other names.
function fromJournal(j) {
  if (['complete', 'done', 'rolled_back'].includes(j.status) && j.rollback_incomplete !== true) return null;
  const wrote = {};
  for (const i of Object.values(j.folder_host_intents ?? {})) if (i?.dest && i.desired_digest) wrote[i.dest] = [i.desired_digest];
  const last = (kind) => (Array.isArray(j.ops) ? j.ops : []).findLast((o) => o?.kind === kind && o.status === 'pending');
  const op = last('openclaw_plugin');
  const skill = last('workspace_meta_skill');
  if (skill?.target && skill.meta?.intended_digest) wrote[skill.target] = [skill.meta.intended_digest];
  for (const [name, digest] of Object.entries(op?.meta?.intended_file_digests ?? {})) wrote[path.join(op.target, name)] = [digest];
  const cut = [];
  for (const [name, digest] of j.openclaw_standalone_workspace ? Object.entries(j.openclaw_workspace_written ?? {}) : []) {
    const dest = path.join(j.openclaw_standalone_workspace, 'skills', name);
    if (digest) wrote[dest] = [digest];
    else cut.push(dest);
  }
  return {
    id: j.id, step: j.failed_step ?? j.current_step, error: j.error, from_journal: true,
    detach_hosts: j.detach_hosts, openclaw_legacy_migrate: j.openclaw_legacy_migrate, hermes_tx: j.hermes_tx, wrote, cut,
    merging: Object.fromEntries((j.mine?.merges ?? []).filter((m) => m?.skill && m.digest).map((m) => [m.skill, m.digest])),
    plugins_off: Object.fromEntries(Object.values(j.plugin_hosts ?? {}).filter((h) => h?.enabled_before === false).map((h) => [h.harness, true])),
    ...(op?.meta?.allow_entry_added ? { openclaw_allow_added: true } : {}),
  };
}

// The install that stopped before it finished in this home, or null. A note
// that cannot be read counts as one. An older gskills that finished an install
// afterwards leaves this file behind, so a newer receipt settles it.
export function unfinishedInstall(paths) {
  const own = readDoc(paths.unfinished);
  const receipt = readDoc(paths.receipt)?.id;
  if (own && !(own.id && receipt > own.id)) return { ...own, id: own.id ?? 'unknown', step: own.step ?? 'unknown' };
  const old = readDoc(paths.journal);
  const j = old && fromJournal(old);
  return j ? { ...j, id: j.id ?? 'unknown', step: j.step ?? 'unknown' } : null;
}

export const FINISH_INSTALL = 'Run the installer again; it starts over and finishes the job: install.mjs   (or: gskills sync)';

export const unfinishedMessage = (u) => 'The last install (' + u.id + ') stopped before it finished, at step "' + u.step + '".';

// What a command that builds on a finished install says when the last one stopped.
export function unfinishedError(paths, what = 'Nothing was changed.') {
  const u = unfinishedInstall(paths);
  return u && new GskillsError('GSKILLS_PARTIAL_INSTALL', unfinishedMessage(u) + ' ' + what, { side: 'none', fix: FINISH_INSTALL });
}

// An older gskills would refuse to install over its journal, and its rollback
// would put back files from before. The journal goes beside the copies it saved,
// which stay.
export function retireJournal(paths) {
  if (!lst(paths.journal)) return;
  fs.mkdirSync(paths.journalDir, { recursive: true, mode: 0o700 });
  fs.renameSync(paths.journal, path.join(paths.journalDir, 'install-journal-' + newId() + '.json'));
}

// One install while it runs: its steps, the paths a dry run names, and the note
// in install-unfinished.json that says it has not finished.
export class InstallRun {
  constructor(paths, { dryRun = false, log = () => {} } = {}) {
    const before = unfinishedInstall(paths);
    Object.assign(this, { paths, dryRun, log, named: new Set() });
    this.data = { schema_version: 1, id: newId(), started_at: new Date().toISOString(), ...Object.fromEntries(CARRIED.filter((k) => before?.[k]).map((k) => [k, before[k]])) };
    if (dryRun) return;
    this.save();
    retireJournal(paths);
  }

  save() { if (!this.dryRun) writeJson(this.paths.unfinished, this.data, 0o600); }

  willChange(p) {
    // A linked catalog, or a linked folder around it, is somebody else's.
    if (path.basename(path.dirname(p)) === 'skill-index') for (const at of [path.dirname(p), p]) {
      const st = lst(at);
      if (st && !st.isDirectory()) throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', at + ' is ' + (st.isSymbolicLink() ? 'a symbolic link' : 'not a folder') + '; refusing to modify it.', { side: 'none', retries: 0, fix: 'Move ' + at + ' away, then run the same command again.' });
    }
    if (!this.dryRun || this.named.has(p)) return;
    this.named.add(p);
    this.log('  would change ' + p);
  }

  // Notes what this install is about to put at each path, next to what an
  // install that stopped before it may have put there.
  willWrite(digests) {
    const wrote = this.data.wrote ??= {};
    for (const [p, digest] of Object.entries(digests)) wrote[path.resolve(p)] = [...new Set([...(wrote[path.resolve(p)] ?? []), digest])];
    this.save();
  }

  wrote(p, digest) { return Boolean(digest) && this.wroteAt(p).includes(digest); }

  wroteAt(p) { return this.data.wrote?.[path.resolve(p)] ?? []; }

  async step(name, fn) {
    this.data.step = name;
    this.save();
    await fn();
  }

  fail(e) {
    if (this.finished) return;
    this.data.error = e?.code ?? 'GSKILLS_UNEXPECTED';
    this.save();
  }

  finish() {
    this.finished = true;
    if (!this.dryRun) fs.rmSync(this.paths.unfinished, { force: true });
  }
}

// Skills v1.1.0 was still copying into an OpenClaw workspace when it stopped.
// Half a skill must not be saved as an edit, so it goes to kept-edits.
export function setCutAside(paths, log) {
  for (const dest of unfinishedInstall(paths)?.cut ?? []) if (lst(dest)?.isDirectory()) {
    const kept = path.join(keptEditsFolder(paths, path.basename(dest)), 'copy');
    moveFolder(paths, dest, kept, log);
    log(editNote(dest, kept));
  }
}

// A new folder that no install replaces, for copies of what may hold an edit.
export function keptEditsFolder(paths, name) {
  const kept = path.join(paths.gskills, 'kept-edits');
  fs.mkdirSync(kept, { recursive: true, mode: 0o700 });
  if (fs.realpathSync(kept) !== path.join(fs.realpathSync(paths.gskills), 'kept-edits')) throw new Error(kept + ' is a link to another folder');
  return fs.mkdtempSync(path.join(kept, name.replaceAll('/', '-') + '-'));
}

// What gskills says for each copy.
export const editNote = (what, copy) => what + ' differs from what gskills put there. It may hold an edit of yours, so a copy is in ' + copy + '.';

// What gskills says for an old copy it had replaced that was saved into since.
const lateNote = (dest, copy) => {
  const skill = fs.existsSync(path.join(dest, 'SKILL.md'));
  return 'An edit was saved into the old copy of ' + (skill ? path.basename(dest) : dest) + ' after gskills replaced it. ' + (skill ? 'The skill in use' : 'What is there now') + ' doesn\'t have it. The edit is now in ' + copy + '.';
};

// The lines of an install about what may be someone's edit, which a gskills sync
// prints.
export const tellsOfEdit = (line) => /gskills' own (is called|has that name again)|It may hold an edit of yours|^An edit was saved into the old copy of |changed while the install ran|^(Kept edit|Kept locally modified |Backed up |Copied what --force replaces |gskills has no record of what)/.test(line);

// Copies what is at p aside unless ours() says gskills put it there.
export function keepUnless(paths, p, ours, log) {
  if (!lst(p) || ours()) return;
  const aside = path.join(keptEditsFolder(paths, path.basename(p)), 'copy');
  fs.cpSync(p, aside, { recursive: true, verbatimSymlinks: true });
  log(editNote(p, aside));
}

// Puts from at to, where nothing is. A rename would replace a file that someone
// saved there just now, so a file is linked, or copied where the disk has no
// links, and a link is made again.
function place(from, to) {
  const st = fs.lstatSync(from);
  if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
  else if (!st.isFile()) return fs.renameSync(from, to);
  else try { fs.linkSync(from, to); } catch (e) {
    if (['EEXIST', 'EXDEV'].includes(e.code)) throw e;
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  }
  fs.rmSync(from);
}

// The same, or where to is on another disk or mount, by a copy next to it, and
// what is at from stays. Calls placed once to is whole.
function move(from, to, id = process.pid, placed = () => {}) {
  try { place(from, to); return placed(); } catch (e) {
    if (e.code !== 'EXDEV') throw e;
  }
  const next = path.join(path.dirname(to), '.' + path.basename(to) + '.new-' + id);
  try {
    fs.cpSync(from, next, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    place(next, to);
    placed();
  } finally { fs.rmSync(next, { recursive: true, force: true }); }
}

// What is at p, as one digest, or null for nothing. A link counts by where it
// leads, never by what is there, so moving the folder doesn't change it.
export function digestAt(p) {
  const at = (full) => {
    const st = lst(full);
    if (!st) return null;
    if (st.isSymbolicLink()) return ['link', fs.readlinkSync(full)];
    if (!st.isDirectory()) return st.isFile() ? ['file', sha256(fs.readFileSync(full))] : ['other', st.mode];
    return fs.readdirSync(full).sort().filter((n) => !JUNK.has(n) || !lst(path.join(full, n))?.isFile()).map((n) => [n, at(path.join(full, n))]);
  };
  const found = at(p);
  return found && sha256(JSON.stringify(found));
}

const swapDir = (paths) => path.join(paths.gskills, 'swap');

// Where a swap puts what was at dest: in its work folder, or when that is on
// another disk in the folder beside names, or next to dest. The end of the work
// folder's name says whose it is.
const swapId = (work) => work.slice(-6);
const besideDest = (dest, kind, work, dir = path.dirname(dest)) => path.join(dir, '.' + path.basename(dest) + '.' + kind + '-' + swapId(work));
const asidePlaces = (dest, work) => [path.join(work, 'old'), ...[swapNote(work).beside, path.dirname(dest)].filter(Boolean).map((dir) => besideDest(dest, 'old', work, dir))];
const movedAside = (dest, work) => asidePlaces(dest, work).find(lst);

// Where what a swap took away stays for a week. A program that still has a file
// of it open goes on saving into it, and the next run that looks finds that.
const replacedDir = (paths) => path.join(paths.gskills, 'replaced');
const REPLACED_FOR = 7 * 24 * 60 * 60 * 1000;

const swapNote = (work) => readDoc(path.join(work, 'from.json')) ?? {};
const namesIn = (dir) => { try { return fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
const ownWork = (work) => {
  if (!lst(work)?.isDirectory()) return null;
  const from = swapNote(work);
  return from.swap === swapId(work) && from.path && namesIn(work).every((f) => ['new', 'old', 'done', 'gone'].includes(f) || f.startsWith('from.json')) ? from : null;
};

// Whether another gskills command is in the middle of this swap, or just ended
// it: gskills mine swaps skills under a lock of its own.
let started;
const notStopped = (work, { pid, start }) => {
  const at = () => lst(path.join(work, 'from.json'))?.mtimeMs;
  const running = pid > 0 && pid !== process.pid && lockHeld(pid, at() ?? Date.now(), start);
  return running || !at();
};

// Runs act once dir is there. Another command removes it when it finds it empty.
function within(dir, act) {
  for (let i = 0; ; i++) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { return act(); } catch (e) { if (e.code !== 'ENOENT' || i > 4) throw e; }
  }
}

// Puts the old copy of a swap in kept-edits and says so. From another disk that
// is a copy, so the old one stays and is compared with it from then on.
function keepOld(paths, dest, old, work, log, late = false) {
  const kept = path.join(keptEditsFolder(paths, path.basename(dest)), 'copy');
  move(old, kept);
  log((late ? lateNote : editNote)(dest, kept));
  if (lst(old)) writeJson(path.join(work, 'from.json'), { ...swapNote(work), seen: digestAt(kept) });
}

// Ends a swap whose old copy is where it should be. What is left of it was
// replaced: in kept-edits if it changed, else in the folder for that.
function settle(paths, work, log, unchanged = () => true) {
  const { path: dest, seen, fills } = swapNote(work);
  if (!dest && lst(path.join(work, 'old'))) return;
  const next = path.join(work, 'new');
  // Under another name first, so a stop never leaves half of it to compare with.
  if (dest && lst(next)) fs.renameSync(next, path.join(work, 'gone'));
  if (dest) for (const p of [path.join(work, 'gone'), besideDest(dest, 'new', work)]) fs.rmSync(p, { recursive: true, force: true });
  const old = dest && movedAside(dest, work);
  let error = null;
  const same = () => { try { return digestAt(old) === seen && unchanged(old); } catch (e) { error = e; return false; } };
  if (old && !same()) keepOld(paths, dest, old, work, log, fills && seen !== null);
  if (error) throw error;
  if (!old || !lst(old)) return fs.rmSync(work, { recursive: true, force: true });
  within(replacedDir(paths), () => fs.renameSync(work, path.join(replacedDir(paths), path.basename(work))));
}

// Moves back to p what is missing there of old. What is at p stays, and so does
// what of old it is in the way of.
function putMissing(old, p, id) {
  if (!lst(p)) try { return move(old, p, id); } catch (e) { if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR'].includes(e.code)) throw e; }
  const [a, b] = [lst(old), lst(p)];
  if (a.isDirectory() && b?.isDirectory()) {
    for (const n of fs.readdirSync(old)) putMissing(path.join(old, n), path.join(p, n), id);
    dropEmpty(old);
  } else if (a.ino === b?.ino && a.dev === b.dev) fs.rmSync(old); // A stop between the two halves of place.
}

// For an old copy that nothing complete has replaced. If something is at dest,
// part of the old folder or a file someone saved since, only what is missing goes
// back, and the rest is kept too.
function putBack(paths, old, dest, work, log) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  putMissing(old, dest, swapId(work));
  if (lst(old) && digestAt(old) !== digestAt(dest)) keepOld(paths, dest, old, work, log);
}

// Moves a folder that can't be moved itself, such as one from a container image,
// file by file. What someone saves there meanwhile stays, and what they delete is
// gone.
function moveFiles(from, to) {
  const st = lst(from);
  if (!st) return;
  if (!st.isDirectory()) return fs.renameSync(from, to);
  fs.mkdirSync(to, { mode: st.mode | 0o700 });
  for (const n of fs.readdirSync(from)) moveFiles(path.join(from, n), path.join(to, n));
  fs.chmodSync(to, st.mode & 0o7777);
  try { fs.rmdirSync(from); } catch (e) { if (!['ENOTEMPTY', 'EEXIST', 'ENOENT', 'ENOTDIR'].includes(e.code)) throw e; }
}

// Moves dest aside whole, so a program that has a file open there goes on
// writing into the old copy. Nothing of it is deleted. Returns whether dest is
// free now.
function moveAside(dest, work) {
  let error;
  const places = asidePlaces(dest, work);
  for (const act of [fs.renameSync, moveFiles]) for (const old of places) {
    try { act(dest, old); return !lst(dest); } catch (e) {
      error = e;
      // gskills may not be allowed to write in beside.
      if (e.code !== 'EXDEV' && [places[0], places.at(-1)].includes(old)) throw e;
      if (lst(old)) dropEmpty(old);
      if (lst(old)) throw e;
    }
  }
  throw error;
}

function dropEmpty(dir) {
  for (const n of fs.readdirSync(dir)) if (lst(path.join(dir, n)).isDirectory()) dropEmpty(path.join(dir, n));
  try { fs.rmdirSync(dir); } catch (e) { if (!['ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e; }
}

// Puts what fill writes in place of dest, or with no fill takes dest away, only
// while dest is still what the caller saw (its digest, null for nothing there).
// The old copy is moved aside and checked there, so an edit made while the
// install ran is put back instead of replaced. Returns whether it changed dest.
// Nothing that was at dest is deleted here: it stays aside for a week.
// With keepIn, the old copy goes there. With unchanged, the old copy must pass
// that check too. With anyway, a changed dest goes too, into kept-edits. beside
// is where the old copy goes when dest is on another disk, for a dest in a folder
// another program reads.
export function swapFolder(paths, dest, seen, fill = null, { keepIn = null, unchanged = () => true, anyway = false, beside, log = () => {} } = {}) {
  const dir = swapDir(paths);
  const work = within(dir, () => fs.mkdtempSync(path.join(dir, path.basename(dest) + '-')));
  const next = path.join(work, 'new');
  // Whether dest is what it should be now, which recoverSwaps sees by a file.
  let done = false;
  const setDone = () => { done = true; fs.writeFileSync(path.join(work, 'done'), ''); };
  try {
    writeJson(path.join(work, 'from.json'), { swap: swapId(work), path: dest, beside, fills: Boolean(fill), seen, pid: process.pid, start: started ??= processStart(process.pid) });
    if (fill) fill(next);
    if (lst(dest)) {
      if (seen === null || !moveAside(dest, work)) return false;
      const old = movedAside(dest, work);
      if (!(digestAt(old) === seen && unchanged(old))) {
        if (!anyway) return false;
        // After a stop, recoverSwaps has only this to go by.
        writeJson(path.join(work, 'from.json'), { ...swapNote(work), seen: null });
      }
    }
    if (fill) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (lst(dest)) return false;
      move(next, dest, swapId(work), setDone);
    }
    const old = movedAside(dest, work);
    if (keepIn && old) { fs.mkdirSync(path.dirname(keepIn), { recursive: true }); move(old, keepIn, process.pid, setDone); }
    else if (!done) setDone();
    return true;
  } catch (e) {
    if (['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'].includes(e.code) && lst(dest)) return false;
    throw e;
  } finally {
    const old = movedAside(dest, work);
    if (old && !done) try { putBack(paths, old, dest, work, log); } catch (e) {
      throw new Error('Could not replace ' + dest + ' or put it back (' + e.message + '). The next install or sync tries again. It is in ' + old + '.', { cause: e });
    }
    settle(paths, work, log, unchanged);
    try { fs.rmdirSync(dir); } catch {}
  }
}

// Moves a folder of the person's to to, where nothing is, whole: whatever is
// saved there meanwhile, by name or by a program that has it open, moves along.
export function moveFolder(paths, from, to, log) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try { return place(from, to); } catch (e) { if (e.code !== 'EXDEV') throw e; }
  for (let i = 0; i < 5; i++) if (swapFolder(paths, from, digestAt(from), null, { keepIn: to, log })) return;
  throw keepsChanging(from);
}

// The same for a folder gskills replaces whole. keepEdits copies out what in it
// may be someone's edit, once what replaces it is built, and runs again when it
// changes before it is replaced.
export function replaceWhole(paths, dest, keepEdits, fill, log) {
  for (let i = 0; i < 5; i++) {
    const seen = digestAt(dest);
    if (seen && !fill) keepEdits();
    if (swapFolder(paths, dest, seen, fill && ((to) => { fill(to); if (seen) keepEdits(); }), { log })) return;
  }
  throw keepsChanging(dest);
}

export const keepsChanging = (dest) => new GskillsError('GSKILLS_PARTIAL_INSTALL', dest + ' keeps changing while gskills tries to replace it.', { fix: 'Close the program that is writing there, then run the same command again.' });

// The same for a folder another program replaces: keepEdits runs until nothing
// changed there meanwhile.
export function keepBeforeReplaced(dest, keepEdits) {
  for (let i = 0; i < 5; i++) {
    const seen = digestAt(dest);
    keepEdits(dest);
    if (digestAt(dest) === seen) return;
  }
  throw keepsChanging(dest);
}

// What a stop in the middle of a swap left. The swap was done when it left a file
// that says so, or when the new folder was moved to dest or is the same as what is
// there. Otherwise the old copy goes back. Then looks at what earlier swaps took
// away: a copy someone changed since goes to kept-edits, and one that is still the
// same after a week is deleted. Nothing that swapFolder didn't make is removed.
export function recoverSwaps(paths, log = () => {}, { keepFor = REPLACED_FOR } = {}) {
  const works = (dir) => (lst(dir)?.isDirectory() ? namesIn(dir) : []).map((n) => [path.join(dir, n), ownWork(path.join(dir, n))]).filter(([, from]) => from);
  for (const [work, { path: from, fills, ...by }] of works(swapDir(paths))) {
    if (notStopped(work, by)) continue;
    fs.rmSync(besideDest(from, 'new', work), { recursive: true, force: true });
    const old = movedAside(from, work);
    const next = path.join(work, 'new');
    const done = lst(path.join(work, 'done')) || (fills && (!lst(next) || digestAt(from) === digestAt(next)));
    if (old && !done) putBack(paths, old, from, work, log);
    settle(paths, work, log);
  }
  for (const [work, from] of works(replacedDir(paths))) {
    const note = path.join(work, 'from.json');
    const old = movedAside(from.path, work);
    if (old && !from.deleting && digestAt(old) !== from.seen) keepOld(paths, from.path, old, work, log, from.fills);
    else if (old && (from.deleting || !keepFor || Date.now() - lst(note).mtimeMs >= keepFor)) {
      if (!from.deleting) writeJson(note, { ...from, deleting: true });
      fs.rmSync(old, { recursive: true, force: true });
    }
    if (!old || !lst(old)) fs.rmSync(work, { recursive: true, force: true });
  }
  for (const dir of [swapDir(paths), replacedDir(paths)]) try { fs.rmdirSync(dir); } catch {}
}
