import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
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
  for (const dest of unfinishedInstall(paths)?.cut ?? []) if (lst(dest)?.isDirectory()) log(editNote(dest, moveToKept(paths, dest, dest)));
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

// The lines of an install about what may be someone's edit, which a gskills sync
// prints.
export const tellsOfEdit = (line) => /gskills' own (is called|has that name again)|It may hold an edit of yours|changed while the install ran|^(Kept edit|Kept locally modified |Backed up |Copied what --force replaces |gskills has no record of what)/.test(line);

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

// The same, or where to is on another disk or mount, by a copy next to it. Calls
// placed once to is whole, before what is left at from is deleted.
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
  fs.rmSync(from, { recursive: true, force: true });
}

function moveToKept(paths, dest, from) {
  const kept = path.join(keptEditsFolder(paths, path.basename(dest)), 'copy');
  move(from, kept);
  return kept;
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

// Where a swap puts what was at dest: in its work folder, or next to dest when
// that is on another disk. The end of the work folder's name says whose it is.
const swapId = (work) => work.slice(-6);
const besideDest = (dest, kind, work) => path.join(path.dirname(dest), '.' + path.basename(dest) + '.' + kind + '-' + swapId(work));
const movedAside = (dest, work) => [path.join(work, 'old'), besideDest(dest, 'old', work)].find(lst);

// Puts back at p what is missing there of copy, each file whole by way of next.
// What is at p stays.
function putMissing(copy, p, next) {
  const st = lst(copy);
  if (st.isDirectory()) {
    const made = !lst(p);
    if (made) fs.mkdirSync(p, { mode: st.mode | 0o700 });
    if (lst(p).isDirectory()) for (const n of fs.readdirSync(copy)) putMissing(path.join(copy, n), path.join(p, n), next);
    if (made) fs.chmodSync(p, st.mode & 0o7777);
  } else if (!lst(p)) {
    fs.rmSync(next, { force: true });
    fs.cpSync(copy, next, { verbatimSymlinks: true, preserveTimestamps: true });
    try { move(next, p); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    fs.rmSync(next, { force: true });
  }
}

// For an old copy that nothing complete has replaced. If something is at dest,
// part of the old folder or a file someone saved since, only what is missing goes
// back, and the old copy is kept too unless dest is then the same.
function putBack(paths, old, dest, work, seen, log) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!lst(dest)) return move(old, dest, swapId(work));
  putMissing(old, dest, besideDest(dest, 'new', work));
  if (digestAt(old) === seen && digestAt(dest) === seen) fs.rmSync(old, { recursive: true, force: true });
  else log(editNote(dest, moveToKept(paths, dest, old)));
}

// Deletes at p what copy has the same, so a file saved a moment ago stays.
function deleteCopied(p, copy) {
  if (!lst(p)?.isDirectory() || !lst(copy)?.isDirectory()) {
    if (digestAt(p) === digestAt(copy)) fs.rmSync(p, { force: true });
    return;
  }
  for (const n of fs.readdirSync(p)) deleteCopied(path.join(p, n), path.join(copy, n));
  try { fs.rmdirSync(p); } catch (e) { if (!['ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e; }
}

// Moves dest aside, where it is checked to be still what the caller saw. A
// folder that can't be moved at all, such as one from a container image, is
// copied and checked in place.
function moveAside(dest, work, seen) {
  for (const old of [path.join(work, 'old'), besideDest(dest, 'old', work)]) {
    try { fs.renameSync(dest, old); return digestAt(old) === seen; } catch (e) {
      if (e.code !== 'EXDEV') throw e;
    }
  }
  const copy = path.join(work, 'old-copy');
  fs.cpSync(dest, copy, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
  if (digestAt(copy) !== seen || digestAt(dest) !== seen) return false;
  const old = path.join(work, 'old');
  fs.renameSync(copy, old);
  deleteCopied(dest, old);
  return !lst(dest);
}

// Puts what fill writes in place of dest, or with no fill takes dest away, only
// while dest is still what the caller saw (its digest, null for nothing there).
// The old copy is moved aside and checked there, so an edit made while the
// install ran is put back instead of replaced. Returns whether it changed dest.
// With keepIn, the old copy goes there instead of being removed. With sameFile,
// a file that is there gets the new bytes and goes back, so it keeps its
// permissions, and a program that has it open still writes to the live file.
// With unchanged, the old copy must pass that check too.
export function swapFolder(paths, dest, seen, fill = null, { keepIn = null, sameFile = false, unchanged = () => true, log = () => {} } = {}) {
  const dir = swapDir(paths);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const work = fs.mkdtempSync(path.join(dir, path.basename(dest) + '-'));
  const next = path.join(work, 'new');
  // Whether the old copy may hold something that is nowhere else.
  let holdsEdit = true;
  // Whether dest is what it should be now, which recoverSwaps sees by a file.
  let done = false;
  const setDone = () => { done = true; fs.writeFileSync(path.join(work, 'done'), ''); };
  try {
    writeJson(path.join(work, 'from.json'), { swap: swapId(work), path: dest, ...(keepIn ? {} : { seen }) });
    if (fill) { fill(next); fs.writeFileSync(path.join(work, 'next'), digestAt(next)); }
    if (lst(dest) && (seen === null || !moveAside(dest, work, seen) || !unchanged(movedAside(dest, work)))) return false;
    if (fill) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const same = sameFile && movedAside(dest, work);
      if (same) fs.writeFileSync(same, fs.readFileSync(next));
      if (lst(dest)) return false;
      move(same || next, dest, swapId(work), setDone);
    }
    const old = movedAside(dest, work);
    if (keepIn && old) { fs.mkdirSync(path.dirname(keepIn), { recursive: true }); move(old, keepIn, process.pid, setDone); }
    else if (!done) setDone();
    // A program that had the old copy open may have saved into it since.
    if (!keepIn) holdsEdit = Boolean(old) && !(digestAt(old) === seen && unchanged(old));
    return true;
  } catch (e) {
    if (['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'].includes(e.code) && lst(dest)) return false;
    throw e;
  } finally {
    const old = movedAside(dest, work);
    if (old && !done) putBack(paths, old, dest, work, seen, log);
    else if (old && holdsEdit) log(editNote(dest, moveToKept(paths, dest, old)));
    else if (old) fs.rmSync(old, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
    try { fs.rmdirSync(dir); } catch {}
  }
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

const keepsChanging = (dest) => new GskillsError('GSKILLS_PARTIAL_INSTALL', dest + ' keeps changing while gskills tries to replace it.', { fix: 'Close the program that is writing there, then run the same command again.' });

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

// What a stop in the middle of a swap left. The old copy is only thrown away when
// the swap was done and the old copy is still what the swap was removing. It was
// done when it left a file that says so, or when the new folder was moved to dest
// or is the same as what is there. Otherwise the old copy goes back, or into
// kept-edits when the swap was done. Nothing that swapFolder didn't make is
// removed.
export function recoverSwaps(paths, log = () => {}) {
  const dir = swapDir(paths);
  for (const n of lst(dir)?.isDirectory() ? fs.readdirSync(dir) : []) {
    const work = path.join(dir, n);
    if (!lst(work).isDirectory()) continue;
    const { swap, path: from, seen } = readDoc(path.join(work, 'from.json')) ?? {};
    if (swap !== swapId(work) || !from || fs.readdirSync(work).some((f) => !['new', 'old', 'old-copy', 'next', 'done', 'from.json'].includes(f))) continue;
    fs.rmSync(besideDest(from, 'new', work), { recursive: true, force: true });
    const old = movedAside(from, work);
    const next = path.join(work, 'next');
    const done = lst(path.join(work, 'done')) || (lst(next) && (!lst(path.join(work, 'new')) || digestAt(from) === fs.readFileSync(next, 'utf8')));
    if (old && !done) putBack(paths, old, from, work, seen, log);
    else if (old && digestAt(old) !== seen) log(editNote(from, moveToKept(paths, from, old)));
    else if (old) fs.rmSync(old, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
  try { fs.rmdirSync(dir); } catch {}
}
