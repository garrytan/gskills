import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { cleanVersion, isNonDistributedSkillPath, JUNK, parseFrontmatter, sha256, treeDigest } from './util.mjs';

// A release manifest says exactly what a gskills release holds: its identity,
// the GBrain it needs, its sets, and for each skill a distribution digest (the
// installed folder, excluding non-distributed skills/<slug>/evals/) and an
// evaluated-input digest (the skill's folder, the installer runtime, the GBrain
// version it needs, its own test cases, and any co-located skills/<slug>/evals/;
// not benchmark rows or the other skills in the catalog), plus the included-file
// list with each file's sha256, size and executable bit. It is canonical
// JSON: the same tree always gives the same bytes, so its sha256 identifies it.
export const MANIFEST_SCHEMA = 1;
// The newest installer_min this installer can install:
//   1: base release format
//   2: adds guard.json
//   3: adds brain-modes.json
//   4: excludes co-located skills/<slug>/evals/ from distribution digests,
//      payload_digest, and installed copies while keeping them in files and
//      evaluated_digest. Trees without skills/*/evals/ remain format 3 (or
//      lower) byte for byte.
export const INSTALLER_FORMAT = 4;
export const MANIFEST_NAME = 'gskills-manifest.json';
// The one file a manifest never lists: itself, since it cannot hold its own digest.
export const SELF_EXCLUDED = [MANIFEST_NAME];
// What an install takes from a release (payload) and from the newest installer (runtime).
export const PAYLOAD = ['skills', 'sets.json', 'levels.json', 'gskills.json', 'guard.json', 'brain-modes.json', 'opt-in-sets.json'];
export const RUNTIME = ['install.mjs', 'bin', 'hooks', 'lib', 'config'];
// v1.0.2 and older rebuild payload_digest and refuse a release whose value
// differs, so its inputs never change. A file added to PAYLOAD later is checked
// against its own entry in files instead (payloadMismatch).
export const PAYLOAD_DIGEST_INPUTS = ['skills', 'sets.json', 'levels.json', 'gskills.json', 'guard.json', 'brain-modes.json'];

const under = (p, roots) => roots.some((r) => p === r || p.startsWith(r + '/'));

// Files of a folder as {relative path: bytes}, the way the installer copies them:
// links are followed, and .git and operating-system clutter such as .DS_Store
// are left out. roots narrows the walk. tracked lists only the files git tracks
// and refuses when git cannot list them, so a release never lists ignored files.
export function dirSource(root, { roots = null, tracked = false } = {}) {
  let list = null;
  if (tracked) {
    const r = spawnSync('git', ['-C', root, 'ls-files', '-z', '--stage'], { encoding: 'utf8', timeout: 60_000, maxBuffer: 512 * 1024 * 1024 });
    if (r.status !== 0 || r.error) {
      throw new GskillsError('GSKILLS_RELEASE_NOT_A_CHECKOUT', 'git could not list the files it tracks in ' + root + ', so the release would list files git ignores.', { fix: 'Build from a git checkout of the release commit, with git on your PATH.', cause: new Error((r.stderr || r.error?.message || 'git ls-files failed').trim()) });
    }
    const entries = r.stdout.split('\0').filter(Boolean).map((l) => { const tab = l.indexOf('\t'); return { mode: l.slice(0, 6), file: l.slice(tab + 1) }; });
    const links = [...new Set(entries.filter((e) => e.mode === '120000' || e.mode === '160000').map((e) => e.file))];
    if (links.length) {
      throw new GskillsError('GSKILLS_RELEASE_LINKED_FILE', 'git tracks ' + links.length + ' link' + (links.length > 1 ? 's or submodules' : ' or submodule') + ' in ' + root + ' (' + links.slice(0, 5).join(', ') + '), and the installer refuses a release that holds one.', { fix: 'Replace each with the file or folder it points to, commit, then build again.' });
    }
    list = [...new Set(entries.map((e) => e.file))].filter((f) => !JUNK.has(path.basename(f)) && fs.statSync(path.join(root, f), { throwIfNoEntry: false })?.isFile());
  }
  if (!list) {
    list = [];
    const walk = (dir, rel, seen) => {
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.name === '.git') continue;
        const full = path.join(dir, e.name);
        const r = rel ? rel + '/' + e.name : e.name;
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (st.isFile()) { if (!JUNK.has(e.name)) list.push(r); }
        else if (st.isDirectory()) {
          const real = fs.realpathSync(full);
          if (!seen.has(real)) walk(full, r, new Set([...seen, real]));
        }
      }
    };
    const top = new Set([fs.realpathSync(root)]);
    if (!roots) walk(root, '', top);
    for (const r of roots ?? []) {
      const st = fs.statSync(path.join(root, r), { throwIfNoEntry: false });
      if (st?.isFile()) list.push(r);
      else if (st?.isDirectory()) walk(path.join(root, r), r, top);
    }
  }
  if (roots) list = list.filter((f) => under(f, roots));
  return { list: () => [...list].sort(), read: (rel) => fs.readFileSync(path.join(root, rel)), executable: (rel) => (fs.statSync(path.join(root, rel)).mode & 0o111) !== 0 };
}

const readJsonFrom = (src, rel) => { try { return JSON.parse(src.read(rel).toString('utf8')); } catch { return null; } };

// The manifest of a tree. inventory: list every file (a release); otherwise only
// the payload and runtime an install uses, with no file list and no
// evaluated-input digests, since the test cases they cover are not there. checks: the public checks the
// candidate passed, or null when they were not run.
export function buildManifest(src, { commit = null, tag = null, inventory = true, checks = null } = {}) {
  const rawFiles = src.list().filter((f) => !SELF_EXCLUDED.includes(f));
  const hasSkillEvals = rawFiles.some((f) => isNonDistributedSkillPath(f));
  const files = rawFiles.filter((f) => inventory || (under(f, [...PAYLOAD, ...RUNTIME]) && !isNonDistributedSkillPath(f)));
  const digests = Object.fromEntries(files.map((f) => { const b = src.read(f); return [f, { sha256: sha256(b), bytes: b.length, executable: src.executable(f) }]; }));
  const treeOf = (prefix, { distributedOnly = false } = {}) => Object.fromEntries(
    files
      .filter((f) => f.startsWith(prefix) && (!distributedOnly || !isNonDistributedSkillPath(f)))
      .map((f) => [f.slice(prefix.length), digests[f].sha256]),
  );
  const partDigest = (roots, { distributedOnly = false } = {}) => treeDigest(Object.fromEntries(
    files
      .filter((f) => under(f, roots) && (!distributedOnly || !isNonDistributedSkillPath(f)))
      .map((f) => [f, digests[f].sha256]),
  ));

  const contract = readJsonFrom(src, 'gskills.json') ?? {};
  const req = contract.requires?.gbrain;
  const floor = cleanVersion(typeof req === 'object' && req !== null ? req.version : req);
  const setsDoc = readJsonFrom(src, 'sets.json')?.sets ?? { default: { description: 'The skills every install gets.', skills: [] } };
  const skillNames = [...new Set(files.filter((f) => /^skills\/[^/]+\/SKILL\.md$/.test(f)).map((f) => f.split('/')[1]))].sort();
  const setOf = (name) => Object.entries(setsDoc).find(([set, s]) => set !== 'default' && (s.skills ?? []).includes(name))?.[0] ?? 'default';
  const runtimeDigest = partDigest(RUNTIME);
  const skills = skillNames.map((name) => {
    const distribution = treeDigest(treeOf('skills/' + name + '/', { distributedOnly: true }));
    const cases = treeDigest(treeOf('test/skills/' + name + '/'));
    const skillEvals = treeOf('skills/' + name + '/evals/');
    const evals = Object.keys(skillEvals).length ? treeDigest(skillEvals) : null;
    const meta = parseFrontmatter(src.read('skills/' + name + '/SKILL.md').toString('utf8'));
    return {
      name,
      set: setOf(name),
      version: meta.version || null,
      distribution_digest: distribution,
      evaluated_digest: inventory ? sha256(JSON.stringify(evals ? { distribution, runtime: runtimeDigest, resolver: floor, cases, evals } : { distribution, runtime: runtimeDigest, resolver: floor, cases })) : null,
    };
  });
  const out = {
    schema_version: MANIFEST_SCHEMA,
    name: 'gskills',
    version: cleanVersion(contract.version) ?? null,
    commit,
    tag,
    requires: { gbrain: { version: floor, tag: (typeof req === 'object' && req?.tag) || (floor ? 'v' + floor : null) } },
    installer_min: hasSkillEvals ? 4 : files.includes('brain-modes.json') ? 3 : files.includes('guard.json') ? 2 : MANIFEST_SCHEMA,
    payload_digest: partDigest(PAYLOAD_DIGEST_INPUTS, { distributedOnly: true }),
    runtime_digest: runtimeDigest,
    sets: Object.entries(setsDoc).map(([name, s]) => ({ name, description: s.description ?? '', skills: skills.filter((k) => k.set === name).map((k) => k.name) })),
    skills,
    files: inventory ? files.map((f) => ({ path: f, ...digests[f] })) : null,
    checks,
  };
  return out;
}

// The first payload file payload_digest leaves out that differs from the
// release's file list, or null. A manifest with no file list names no file.
export function payloadMismatch(manifest, root) {
  if (!Array.isArray(manifest?.files)) return null;
  for (const rel of PAYLOAD.filter((p) => !PAYLOAD_DIGEST_INPUTS.includes(p))) {
    const want = manifest.files.find((f) => f.path === rel)?.sha256 ?? null;
    const file = path.join(root, rel);
    const have = fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null;
    if (want !== have) return { path: rel, want, have };
  }
  return null;
}

export const manifestText = (m) => JSON.stringify(m, null, 2) + '\n';
export const manifestDigest = (m) => sha256(manifestText(m));

// The Markdown page for one release, generated from its manifest. It carries
// public identifiers only: paths, names and digests.
export function renderManifest(m) {
  const lines = ['# gskills ' + (m.version ?? '(no version)') + (m.tag ? ' (' + m.tag + ')' : '') + ': what this release holds', ''];
  lines.push('Generated from the release manifest (`' + MANIFEST_NAME + '`, sha256 `' + manifestDigest(m) + '`). Do not edit by hand.', '');
  lines.push('| | |', '| --- | --- |');
  lines.push('| Commit | ' + (m.commit ? '`' + m.commit + '`' : 'not recorded') + ' |');
  lines.push('| GBrain it needs | ' + (m.requires.gbrain.version ?? 'unknown') + ' or newer |');
  lines.push('| Payload digest | `' + m.payload_digest + '` |');
  lines.push('| Runtime digest | `' + m.runtime_digest + '` |');
  lines.push('| Skills | ' + m.skills.length + ' in ' + m.sets.length + ' sets |');
  if (m.files) lines.push('| Included files | ' + m.files.length + ' |');
  lines.push('');
  if (m.checks) {
    lines.push('## Checks this release passed', '');
    for (const c of m.checks) lines.push('- `' + c.id + '`: ' + c.result);
    lines.push('');
  }
  lines.push('## Sets', '', '| Set | Skills | What it is for |', '| --- | --- | --- |');
  for (const s of m.sets) lines.push('| ' + s.name + ' | ' + s.skills.length + ' | ' + s.description.replace(/\|/g, '\\|') + ' |');
  lines.push('', '## Skills', '', 'The distribution digest is what `gskills doctor` compares an installed skill with. The evaluated-input digest covers the skill folder, the installer runtime, the GBrain version the release needs and the test cases of that skill. It does not cover benchmark rows or the other skills in the catalog, so a result that depends on those can go stale while this digest stays the same.', '');
  lines.push('| Skill | Set | Version | Distribution digest | Evaluated-input digest |', '| --- | --- | --- | --- | --- |');
  for (const k of m.skills) lines.push('| ' + k.name + ' | ' + k.set + ' | ' + (k.version ?? '') + ' | `' + k.distribution_digest + '` | `' + k.evaluated_digest + '` |');
  if (m.files) {
    lines.push('', '## Included files', '', 'Every file in the release, with its sha256. Nothing else ships.', '', '<details><summary>' + m.files.length + ' files</summary>', '', '| File | Bytes | sha256 |', '| --- | --- | --- |');
    for (const f of m.files) lines.push('| `' + f.path + '`' + (f.executable ? ' (executable)' : '') + ' | ' + f.bytes + ' | `' + f.sha256 + '` |');
    lines.push('', '</details>');
  }
  return lines.join('\n') + '\n';
}
