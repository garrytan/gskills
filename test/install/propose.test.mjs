import { describe, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildIssueUrl,
  computeConsentToken,
  extractDigestMarker,
  formatDigestMarker,
  lookupIssueByDigest,
  matchShippedProposals,
  MAX_ISSUE_URL_CHARS,
  proposeCommand,
  proposePaths,
  proposeSkill,
  proposeStatus,
  readSkillTextFilesStrict,
  repairRoot3Base,
  verifyRoot3Base,
} from '../../lib/install/propose.mjs';
import { cli } from '../../lib/install/cli.mjs';
import { loadLockedUpstreamSkills, LOCKED_UPSTREAM_FALLBACK } from '../../lib/install/merge-core.mjs';
import { buildManifest, dirSource, manifestText } from '../../lib/install/manifest.mjs';
import { EXCLUDED_REPO_SKILL_DIRS, gskillsPaths, sha256, treeDigest, hashTree } from '../../lib/install/util.mjs';
import { triageOneProposal } from '../../tools/proposals/triage.mjs';
import { makeSource, publish, REPO, run, shimBin, testDir } from './helpers.mjs';

const syntheticGhToken = ['ghp', '_'].join('') + 'QwErTyUiOpAsDfGhJkLzXcVbNm1234567890';
const syntheticDenylist = 'ZirconiumSecretProject';

// Sets up a realistic installed $GSKILLS_HOME with manifest-verified Root 3
// ($GSKILLS_HOME/app/skills/<slug>) and Root 2 ($GSKILLS_HOME/skills/<slug>)
// without requiring external harness binaries.
function makeProposeEnv(root, { editSkill = 'fixture-plain-helper', editText = '\n## Field Fix\n\nHandle trailing spaces cleanly.\n', withRelease = false } = {}) {
  const home = path.join(root, 'home');
  const gskillsHome = path.join(root, 'gskills-home');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(gskillsHome, { recursive: true });

  const env = { ...process.env, HOME: home, GSKILLS_HOME: gskillsHome };
  // Strip agent harness markers by default so tests can opt in explicitly.
  for (const k of ['CLAUDECODE', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'GEMINI_CLI', 'CURSOR_AGENT', 'GROK_HOOK_EVENT', 'GROK_SESSION_ID', 'GROK_WORKSPACE_ROOT', 'HERMES_AGENT', 'HERMES_SESSION_ID']) {
    delete env[k];
  }

  let released = null;
  let srcDir;
  if (withRelease) {
    released = publish(root, 'v1.0.0', 'skills-v1');
    srcDir = makeSource(root, 'skills-v1', { name: 'for-install' });
  } else {
    srcDir = makeSource(root, 'skills-v1', { name: 'for-install' });
  }

  const paths = gskillsPaths(env);
  fs.mkdirSync(path.join(paths.app, 'skills'), { recursive: true });
  fs.mkdirSync(paths.skills, { recursive: true });
  fs.mkdirSync(paths.config, { recursive: true });
  fs.cpSync(path.join(srcDir, 'skills'), path.join(paths.app, 'skills'), { recursive: true });
  fs.cpSync(path.join(srcDir, 'skills'), paths.skills, { recursive: true });
  fs.cpSync(path.join(srcDir, 'config'), paths.config, { recursive: true });

  const manifestRaw = released
    ? released.text
    : manifestText(buildManifest(dirSource(srcDir), { commit: '1111111111111111111111111111111111111111', tag: 'v1.0.0' }));
  const finalManifest = JSON.parse(manifestRaw);
  fs.writeFileSync(paths.manifest, manifestRaw);

  const skillDigests = {};
  for (const s of finalManifest.skills) skillDigests[s.name] = s.distribution_digest;
  fs.writeFileSync(paths.state, JSON.stringify({ schema_version: 1, skills: skillDigests, harnesses: {} }, null, 2) + '\n');
  fs.writeFileSync(
    paths.receipt,
    JSON.stringify({
      schema_version: 1,
      id: 'test-install-1',
      source: {
        kind: released ? 'release' : 'checkout',
        origin: released ? released.origin : srcDir,
        tag: 'v1.0.0',
        commit: released ? released.commit : finalManifest.commit,
        manifest_sha256: sha256(manifestRaw),
        commit_pinned: Boolean(released),
      },
      skills: skillDigests,
    }, null, 2) + '\n',
  );

  if (editSkill && editText) {
    fs.appendFileSync(path.join(paths.skills, editSkill, 'SKILL.md'), editText);
  }

  return { env, paths, manifest: finalManifest, released, srcDir };
}

function makeFakeGh({ login = 'testuser', issues = [], createFail = false, createIssueUrl = null, apiFail = false, calls = [] } = {}) {
  return (args) => {
    calls.push(args);
    if (args[0] === 'api' && args[1] === 'user') {
      if (!login) return { missing: false, status: 1, stdout: '', stderr: 'not logged in' };
      return { missing: false, status: 0, stdout: login + '\n', stderr: '' };
    }
    if (args[0] === 'api' && String(args[1]).startsWith('repos/')) {
      if (apiFail) return { missing: false, status: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable' };
      return { missing: false, status: 0, stdout: JSON.stringify(issues), stderr: '' };
    }
    if (args[0] === 'issue' && args[1] === 'create') {
      if (createFail) return { missing: false, status: 1, stdout: '', stderr: 'Post timeout: context deadline exceeded' };
      const url = createIssueUrl ?? 'https://github.com/garrytan/gskills/issues/999';
      return { missing: false, status: 0, stdout: url + '\n', stderr: '' };
    }
    return { missing: false, status: 1, stdout: '', stderr: 'unexpected gh call: ' + args.join(' ') };
  };
}

describe('gskills propose: Root 3 base verification, repair, locked-upstream, and path hygiene', () => {
  test('diffs strictly against verified Root 3 base, writes bundle under $GSKILLS_HOME even with HOME read-only, and includes repro fields', async () => {
    const root = testDir('propose-basic');
    const { env, paths } = makeProposeEnv(root);

    // Mount HOME read-only (0555) to verify zero writes to $HOME when GSKILLS_HOME is set!
    fs.chmodSync(env.HOME, 0o555);
    try {
      const res = await proposeSkill('fixture-plain-helper', {
        paths,
        env,
        summary: 'Clarify whitespace trimming behavior.',
        repro: {
          prompt: 'Run helper with trailing spaces in input',
          expected: 'Whitespace is trimmed cleanly',
          actual: 'Previous version kept trailing space',
        },
      });

      expect(res.ok).toBe(true);
      expect(res.status).toBe('draft');
      expect(res.bundle_dir.startsWith(paths.gskills)).toBe(true);
      expect(fs.existsSync(res.proposal_path)).toBe(true);
      expect(fs.existsSync(res.patch_path)).toBe(true);

      // Exact-byte canonical digest & consent_token check:
      expect(extractDigestMarker(res.body)).toBe(res.content_digest);
      expect(res.body.split(formatDigestMarker(res.content_digest)).length - 1).toBe(1);
      expect(res.consent_token).toBe(computeConsentToken(res.destination, res.title, res.body));
      expect(res.body).toContain('## Repro Task');
      expect(res.body).toContain('Run helper with trailing spaces in input');
      expect(res.bundle.repro.expected).toBe('Whitespace is trimmed cleanly');
    } finally {
      fs.chmodSync(env.HOME, 0o755);
    }
  });

  test('refuses a symlink at the deterministic draft path without writing or chmodding its target', async () => {
    const root = testDir('propose-draft-symlink');
    const { paths, env } = makeProposeEnv(root);
    const slug = 'fixture-plain-helper';
    const draft = await proposeSkill(slug, { paths, env });
    fs.renameSync(draft.bundle_dir, path.join(root, 'original-draft'));
    const target = path.join(root, 'unrelated');
    fs.mkdirSync(target);
    fs.chmodSync(target, 0o755);
    fs.writeFileSync(path.join(target, 'proposal.md'), 'untouched');
    fs.symlinkSync(target, draft.bundle_dir, 'dir');
    await expect(proposeSkill(slug, { paths, env })).rejects.toMatchObject({
      code: 'GSKILLS_USAGE', fix: expect.stringContaining(draft.bundle_dir),
    });
    expect(fs.statSync(target).mode & 0o777).toBe(0o755);
    expect(fs.readdirSync(target)).toEqual(['proposal.md']);
    expect(fs.readFileSync(path.join(target, 'proposal.md'), 'utf8')).toBe('untouched');
  });

  test('rejects content edits with unrepresentable line endings before writing a draft', async () => {
    const { paths, env } = makeProposeEnv(testDir('propose-line-endings'), { editSkill: null });
    const slug = 'fixture-plain-helper';
    const liveDir = path.join(paths.skills, slug);
    expect(fs.readFileSync(path.join(liveDir, 'notes.txt'), 'utf8').endsWith('\n')).toBe(true);
    for (const [file, content] of [['notes.txt', 'new'], ['notes.txt', 'new\r\n'], ['added.txt', 'new']]) {
      fs.writeFileSync(path.join(liveDir, file), content);
      await expect(proposeSkill(slug, { paths, env, files: [file] })).rejects.toMatchObject({ code: 'GSKILLS_USAGE' });
      expect(fs.existsSync(proposePaths(paths).proposals)).toBe(false);
    }
  });

  test('rejects executable mode changes and new executable files before writing a draft', async () => {
    const { paths, env } = makeProposeEnv(testDir('propose-exec'), { editSkill: null });
    const slug = 'fixture-plain-helper';
    const liveDir = path.join(paths.skills, slug);
    for (const [file, edit] of [['notes.txt', false], ['notes.txt', true], ['added.txt', true]]) {
      const full = path.join(liveDir, file);
      if (edit) fs.writeFileSync(full, 'New text.\n');
      fs.chmodSync(full, 0o755);
      await expect(proposeSkill(slug, { paths, env, files: [file] })).rejects.toMatchObject({
        code: 'GSKILLS_USAGE', message: expect.stringContaining('executable file mode bits on ' + file),
      });
      expect(fs.existsSync(proposePaths(paths).proposals)).toBe(false);
    }
  });

  test('preserves BOM bytes in strict reads and refuses BOM-only edits before drafting', async () => {
    const { paths, env } = makeProposeEnv(testDir('propose-bom'), { editSkill: null });
    const slug = 'fixture-plain-helper';
    const liveDir = path.join(paths.skills, slug);
    const file = path.join(liveDir, 'notes.txt');
    const text = '\uFEFF' + fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, text);
    const read = readSkillTextFilesStrict(liveDir, { allowFilter: new Set(['notes.txt']) });
    expect(read.files['notes.txt']).toBe(text);
    expect(read.hashes['notes.txt']).toBe(sha256(text));
    expect(read.hashes['notes.txt']).toBe(sha256(read.rawBuffers[0].data));
    await expect(proposeSkill(slug, { paths, env })).rejects.toMatchObject({
      code: 'GSKILLS_USAGE', message: expect.stringContaining('UTF-8 BOM'),
    });
    expect(fs.existsSync(proposePaths(paths).proposals)).toBe(false);
  });

  test('uses the exact audited text for the candidate digest when a file changes after indexing', async () => {
    const { paths, env } = makeProposeEnv(testDir('propose-read-digest'));
    const slug = 'fixture-plain-helper';
    const liveDir = path.join(paths.skills, slug);
    const file = path.join(liveDir, 'SKILL.md');
    const open = fs.openSync;
    const spy = spyOn(fs, 'openSync').mockImplementation((target, flags, ...args) => {
      if (target === file && typeof flags === 'number' && (flags & fs.constants.O_NOFOLLOW)) {
        fs.appendFileSync(file, 'Final revision.\n');
      }
      return open(target, flags, ...args);
    });
    try {
      const draft = await proposeSkill(slug, { paths, env });
      expect(draft.body).toContain('+Final revision.');
      expect(draft.bundle.candidate_digest).toBe(treeDigest(hashTree(liveDir, { excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS })));
    } finally {
      spy.mockRestore();
    }
  });

  test('repair skips generation checksum files and non-directory backups before fetching the pinned release', () => {
    const { paths, env } = makeProposeEnv(testDir('propose-repair-checksum'), { withRelease: true });
    const slug = 'fixture-plain-helper';
    const generations = path.join(paths.gskills, 'app-generations');
    const backup = path.join(paths.journalDir, 'entry', 'backup');
    fs.mkdirSync(generations, { recursive: true });
    fs.mkdirSync(backup, { recursive: true });
    fs.writeFileSync(path.join(generations, '.v1.0.0.sha256'), sha256('generation'));
    fs.writeFileSync(path.join(backup, 'metadata'), 'metadata');
    fs.rmSync(path.join(paths.app, 'skills', slug), { recursive: true });
    expect(repairRoot3Base(paths, slug, { env })).toMatchObject({ repaired: true, method: 'pinned-release-fetch' });
    expect(verifyRoot3Base(paths, slug).ok).toBe(true);
  });

  test('missing or corrupt receipt pins prevent verification and offline backup repair', () => {
    const root = testDir('propose-unverified-receipt');
    const { paths, env } = makeProposeEnv(root);
    const slug = 'fixture-plain-helper';
    const baseDir = path.join(paths.app, 'skills', slug);
    const backup = path.join(paths.gskills, 'app-generations', 'backup', 'skills', slug);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    const receipt = JSON.parse(fs.readFileSync(paths.receipt, 'utf8'));
    const invalid = [null, '{', '{}', JSON.stringify({ source: { manifest_sha256: 'z'.repeat(64) } })];
    for (const raw of invalid) {
      if (raw === null) fs.unlinkSync(paths.receipt);
      else fs.writeFileSync(paths.receipt, raw);
      expect(verifyRoot3Base(paths, slug)).toMatchObject({ ok: false, reason: 'receipt_unverified', entry: null });
      fs.renameSync(baseDir, backup);
      expect(() => repairRoot3Base(paths, slug, { env, origin: path.join(root, 'offline') })).toThrow();
      expect(fs.existsSync(baseDir)).toBe(false);
      fs.renameSync(backup, baseDir);
    }
    receipt.source.manifest_sha256 = receipt.source.manifest_sha256.toUpperCase();
    fs.writeFileSync(paths.receipt, JSON.stringify(receipt));
    fs.renameSync(baseDir, backup);
    expect(repairRoot3Base(paths, slug, { env }).method).toBe('local-verified-backup');
    expect(verifyRoot3Base(paths, slug).ok).toBe(true);
  });

  test('refuses missing/tampered Root 3 base with GSKILLS_PROPOSE_BASE_UNVERIFIED and repairs via --repair-base preserving live edits', async () => {
    const root = testDir('propose-repair');
    const { env, paths, released } = makeProposeEnv(root, { withRelease: true });
    expect(released).not.toBeNull();
    const liveEditBefore = fs.readFileSync(path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md'), 'utf8');

    // Tamper with Root 3 app/skills/<slug>
    fs.appendFileSync(path.join(paths.app, 'skills', 'fixture-plain-helper', 'SKILL.md'), '\nCORRUPTED\n');
    expect(verifyRoot3Base(paths, 'fixture-plain-helper').ok).toBe(false);

    let caught = null;
    try {
      await proposeSkill('fixture-plain-helper', { paths, env });
    } catch (e) {
      caught = e;
    }
    expect(caught?.code).toBe('GSKILLS_PROPOSE_BASE_UNVERIFIED');
    expect(caught?.exit).toBe(5);
    expect(caught?.fix).toContain('--repair-base');

    // Repair from pinned same-release (delete app/skills/<slug> completely too!)
    fs.rmSync(path.join(paths.app, 'skills', 'fixture-plain-helper'), { recursive: true, force: true });
    const repaired = await proposeSkill('fixture-plain-helper', { paths, env, repairBase: true });
    expect(repaired.ok).toBe(true);
    expect(repaired.bundle.base_repaired?.repaired).toBe(true);
    expect(verifyRoot3Base(paths, 'fixture-plain-helper').ok).toBe(true);
    // Live edits in $GSKILLS_HOME/skills/<slug> are 100% preserved!
    expect(fs.readFileSync(path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md'), 'utf8')).toBe(liveEditBefore);
  });

  test('refuses locked upstream GBrain skills (GSKILLS_PROPOSE_LOCKED_UPSTREAM exit 5) and matches coverage/gbrain-skills.json parity', async () => {
    const cov = JSON.parse(fs.readFileSync(path.join(REPO, 'coverage', 'gbrain-skills.json'), 'utf8'));
    const expectedLocked = Object.entries(cov.skills)
      .filter(([, v]) => v.disposition === 'move' && v.maintained_in !== 'gskills')
      .map(([k]) => k)
      .sort();
    expect([...LOCKED_UPSTREAM_FALLBACK].sort()).toEqual(expectedLocked);

    const root = testDir('propose-locked');
    const { env, paths } = makeProposeEnv(root);
    // Write a locked-upstream-skills.json under $GSKILLS_HOME/config/ marking fixture-plain-helper as locked.
    const customLocked = path.join(paths.config, 'locked-upstream-skills.json');
    fs.writeFileSync(customLocked, JSON.stringify({ skills: ['fixture-plain-helper'] }) + '\n');
    expect(loadLockedUpstreamSkills({ gskills: paths.gskills }).skills.has('fixture-plain-helper')).toBe(true);

    let err = null;
    try {
      await proposeSkill('fixture-plain-helper', { paths, env });
    } catch (e) {
      err = e;
    }
    expect(err?.code).toBe('GSKILLS_PROPOSE_LOCKED_UPSTREAM');
    expect(err?.exit).toBe(5);
    expect(err?.fix).toContain('garrytan/gbrain');

    // Corrupt locked-upstream-skills.json -> fail closed!
    fs.writeFileSync(customLocked, '{ bad json');
    expect(loadLockedUpstreamSkills({ gskills: paths.gskills }).ok).toBe(false);
  });

  test('blocks secrets, denylist terms, security reports, symlinks, binaries, and oversized diffs with zero bundle writes and zero secret leaks', async () => {
    const root = testDir('propose-firewall');
    const { env, paths } = makeProposeEnv(root, { editText: '\nSecret: ' + syntheticGhToken + '\n' });

    let privErr = null;
    try {
      await proposeSkill('fixture-plain-helper', { paths, env });
    } catch (e) {
      privErr = e;
    }
    expect(privErr?.code).toBe('GSKILLS_PROPOSE_PRIVACY_BLOCKED');
    expect(privErr?.exit).toBe(5);
    expect(JSON.stringify(privErr)).not.toContain(syntheticGhToken);
    expect(fs.existsSync(proposePaths(paths).proposals)).toBe(false);

    // Security report redirect (--security and CVE keyword)
    const rootSec = testDir('propose-security');
    const secEnv = makeProposeEnv(rootSec);
    let secErr = null;
    try {
      await proposeSkill('fixture-plain-helper', { paths: secEnv.paths, env: secEnv.env, securityFlag: true });
    } catch (e) {
      secErr = e;
    }
    expect(secErr?.code).toBe('GSKILLS_PROPOSE_SECURITY_REDIRECT');
    expect(secErr?.exit).toBe(5);
    expect(secErr?.fix).toContain('SECURITY.md');

    let cveErr = null;
    try {
      await proposeSkill('fixture-plain-helper', { paths: secEnv.paths, env: secEnv.env, title: 'Fix CVE-2026-44444 exploit' });
    } catch (e) {
      cveErr = e;
    }
    expect(cveErr?.code).toBe('GSKILLS_PROPOSE_SECURITY_REDIRECT');
    expect(cveErr?.exit).toBe(5);

    // Symlink inside candidate skill refused
    const rootSym = testDir('propose-symlink');
    const symEnv = makeProposeEnv(rootSym);
    fs.symlinkSync('/etc/hosts', path.join(symEnv.paths.skills, 'fixture-plain-helper', 'bad-link.txt'));
    let symErr = null;
    try {
      await proposeSkill('fixture-plain-helper', { paths: symEnv.paths, env: symEnv.env });
    } catch (e) {
      symErr = e;
    }
    expect(symErr?.code).toBe('GSKILLS_PROPOSE_TOO_LARGE');
    expect(symErr?.exit).toBe(5);

    // Binary file inside candidate refused
    const rootBin = testDir('propose-binary');
    const binEnv = makeProposeEnv(rootBin);
    fs.writeFileSync(path.join(binEnv.paths.skills, 'fixture-plain-helper', 'img.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    let binErr = null;
    try {
      await proposeSkill('fixture-plain-helper', { paths: binEnv.paths, env: binEnv.env });
    } catch (e) {
      binErr = e;
    }
    expect(binErr?.code).toBe('GSKILLS_PROPOSE_TOO_LARGE');
  });
});

describe('gskills propose: human terminal gate, --via issue-url, --via private-drop, label-free gh, idempotency & shipped lookup', () => {
  test('projects issue pages to digest markers and skips projected pull requests', () => {
    const contentDigest = sha256('synthetic issue');
    const marker = formatDigestMarker(contentDigest);
    const calls = [];
    const ghRunner = makeFakeGh({ calls, issues: [
      { number: 1, pull_request: true, body: marker },
      { number: 2, pull_request: false, body: 'A quoted proposal:\n' + marker + '\nNot a submission.' },
      { number: 4, pull_request: false, body: 'A quoted marker: ' + marker },
      { number: 3, pull_request: false, body: 'Submitted\r\n' + marker + '\r\n \n', state: 'closed' },
    ] });
    const opts = { repo: 'demo/skills', login: 'contributor', since: '2026-12-01T00:00:00Z', contentDigest, ghRunner };
    const result = lookupIssueByDigest(opts);
    expect(result).toMatchObject({ ok: true, found: true, issue: { number: 3, state: 'closed' } });
    expect(calls[0].slice(0, 3)).toEqual(['api', result.endpoint, '--jq']);
    expect(calls[0][3]).toContain('"' + marker + '" as $marker');
    expect(calls[0][3]).toContain('$b == $marker or ($b | endswith("\\n" + $marker))');
    expect(extractDigestMarker(marker + '\nNot a submission.')).toBeNull();
    expect(extractDigestMarker('A quoted marker: ' + marker)).toBeNull();
    expect(extractDigestMarker(marker + '\n\n' + formatDigestMarker(sha256('second')))).toBe(sha256('second'));
    expect(lookupIssueByDigest({ ...opts, contentDigest: 'not-a-digest' })).toMatchObject({ ok: false, conclusive: false });
    expect(calls).toHaveLength(1);
  });

  test('rejects reserved digest markers in user-supplied draft text', async () => {
    const { paths, env } = makeProposeEnv(testDir('propose-reserved-marker'));
    const marker = formatDigestMarker(sha256('quoted draft'));
    for (const fields of [{ title: marker }, { summary: marker }, { repro: marker }, { repro: { notes: marker } }]) {
      await expect(proposeSkill('fixture-plain-helper', { paths, env, ...fields })).rejects.toMatchObject({ code: 'GSKILLS_USAGE' });
    }
    expect(fs.existsSync(proposePaths(paths).proposals)).toBe(false);
  });

  test('agent harness / non-TTY refuses --submit with GSKILLS_MINE_NEEDS_PERSON (exit 6) naming --via issue-url, while --via issue-url succeeds zero-network (including >7500 paste fallback)', async () => {
    const root = testDir('propose-headless');
    const { env, paths } = makeProposeEnv(root);
    const agentEnv = { ...env, CLAUDECODE: '1' };
    const calls = [];
    const ghRunner = makeFakeGh({ calls });

    let err = null;
    try {
      await proposeSkill('fixture-plain-helper', {
        paths,
        env: agentEnv,
        submit: true,
        terminal: { isTTY: true, ask: async () => 'yes' },
        ghRunner,
      });
    } catch (e) {
      err = e;
    }
    expect(err?.code).toBe('GSKILLS_MINE_NEEDS_PERSON');
    expect(err?.exit).toBe(6);
    expect(err?.fix).toContain('--via issue-url');
    expect(calls.length).toBe(0);

    // --via issue-url succeeds from headless agent with zero network calls and no labels param!
    const urlRes = await proposeSkill('fixture-plain-helper', {
      paths,
      env: agentEnv,
      via: 'issue-url',
      terminal: { isTTY: false, ask: async () => '' },
      ghRunner,
    });
    expect(urlRes.status).toBe('url_prepared');
    expect(urlRes.paste_fallback).toBe(false);
    expect(urlRes.url).toContain('https://github.com/garrytan/gskills/issues/new?title=');
    expect(urlRes.url).not.toContain('labels=');
    expect(calls.length).toBe(0);

    // > 7500 chars triggers paste fallback
    const bigBody = 'x'.repeat(MAX_ISSUE_URL_CHARS + 500);
    const bigUrl = buildIssueUrl({ repo: 'garrytan/gskills', title: 'Large proposal', finalBody: bigBody });
    expect(bigUrl.paste_fallback).toBe(true);
    expect(bigUrl.url).toBe('https://github.com/garrytan/gskills/issues/new?title=Large%20proposal');
  });

  test('--via private-drop runs the same fail-closed firewall and stages cleanly with zero public exposure from headless agents', async () => {
    const root = testDir('propose-private-drop');
    const { env, paths } = makeProposeEnv(root);
    const agentEnv = { ...env, CLAUDECODE: '1' };

    // Unconfigured -> GSKILLS_PROPOSE_PRIVATE_DROP_UNCONFIGURED
    let unconf = null;
    try {
      await proposeSkill('fixture-plain-helper', { paths, env: agentEnv, via: 'private-drop' });
    } catch (e) {
      unconf = e;
    }
    expect(unconf?.code).toBe('GSKILLS_PROPOSE_PRIVATE_DROP_UNCONFIGURED');
    expect(unconf?.exit).toBe(5);

    // Configured private drop succeeds from headless agent
    const dropDir = path.join(root, 'first-party-inbox');
    const dropRes = await proposeSkill('fixture-plain-helper', {
      paths,
      env: { ...agentEnv, GSKILLS_PRIVATE_DROP_DIR: dropDir },
      via: 'private-drop',
      terminal: { isTTY: false, ask: async () => '' },
    });
    expect(dropRes.status).toBe('dropped_private');
    expect(fs.existsSync(path.join(dropRes.drop_path, 'proposal.md'))).toBe(true);
    expect(fs.existsSync(path.join(dropRes.drop_path, 'patch.diff'))).toBe(true);
    expect(fs.existsSync(path.join(dropRes.drop_path, 'bundle.json'))).toBe(true);

    // Firewall still blocks planted denylist term on private-drop!
    fs.mkdirSync(path.join(paths.gskills, 'private'), { recursive: true, mode: 0o700 });
    const termsPath = path.join(paths.gskills, 'private', 'redaction-terms.txt');
    fs.writeFileSync(termsPath, syntheticDenylist + '\n', { mode: 0o600 });
    fs.chmodSync(termsPath, 0o600);
    fs.appendFileSync(path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md'), '\n' + syntheticDenylist + '\n');
    let blocked = null;
    try {
      await proposeSkill('fixture-plain-helper', {
        paths,
        env: { ...agentEnv, GSKILLS_PRIVATE_DROP_DIR: dropDir },
        via: 'private-drop',
      });
    } catch (e) {
      blocked = e;
    }
    expect(blocked?.code).toBe('GSKILLS_PROPOSE_PRIVACY_BLOCKED');
    expect(JSON.stringify(blocked)).not.toContain(syntheticDenylist);
  });

  test('human terminal --submit never passes --label, verifies exact consent token, deduplicates, and recovers unknown state via creator+state=all+since query', async () => {
    const root = testDir('propose-submit');
    const { env, paths } = makeProposeEnv(root);

    // 1. Draft first to get exact consent_token
    const draft = await proposeSkill('fixture-plain-helper', { paths, env });

    // Wrong consent token -> exit 7 stale
    let mismatch = null;
    try {
      await proposeSkill('fixture-plain-helper', {
        paths,
        env,
        submit: true,
        confirm: '0'.repeat(64),
        terminal: { isTTY: true, ask: async () => 'yes' },
        ghRunner: makeFakeGh(),
      });
    } catch (e) {
      mismatch = e;
    }
    expect(mismatch?.code).toBe('GSKILLS_PROPOSE_CONSENT_MISMATCH');
    expect(mismatch?.exit).toBe(7);

    // 2. Simulate transport failure on gh issue create -> GSKILLS_PROPOSE_SUBMIT_UNKNOWN (exit 8)
    const failCalls = [];
    const logs = [];
    let unknownErr = null;
    try {
      await proposeSkill('fixture-plain-helper', {
        paths,
        env,
        submit: true,
        confirm: draft.consent_token,
        terminal: { isTTY: true, ask: async () => 'yes' },
        ghRunner: makeFakeGh({ createFail: true, calls: failCalls }),
        log: (l) => logs.push(l),
      });
    } catch (e) {
      unknownErr = e;
    }
    expect(unknownErr?.code).toBe('GSKILLS_PROPOSE_SUBMIT_UNKNOWN');
    expect(unknownErr?.exit).toBe(8);
    expect(unknownErr?.side).toBe('unknown');
    expect(unknownErr?.retries).toBe(0);

    // Exact title and body were displayed on approval path!
    const printed = logs.join('\n');
    expect(printed).toContain(draft.title);
    expect(printed).toContain(formatDigestMarker(draft.content_digest));

    // Verify gh issue create NEVER passed --label!
    const createCall = failCalls.find((c) => c[0] === 'issue' && c[1] === 'create');
    expect(createCall).toBeDefined();
    expect(createCall).not.toContain('--label');
    expect(createCall).not.toContain('-l');

    // 3. Inconclusive status check (API 503) leaves state unknown with zero auto-resend!
    const incCalls = [];
    const incStatus = proposeStatus(draft.bundle_id, {
      paths,
      env,
      ghRunner: makeFakeGh({ apiFail: true, calls: incCalls }),
    });
    expect(incStatus.proposals[0].status).toBe('unknown');
    expect(incStatus.proposals[0].remote_check?.conclusive).toBe(false);
    expect(incStatus.proposals[0].remote_check?.auto_resend).toBe(false);
    expect(incCalls.some((c) => c[0] === 'issue' && c[1] === 'create')).toBe(false);

    // 4. Status check queries GET repos/garrytan/gskills/issues?creator=testuser&state=all&since=... and resolves even a CLOSED issue!
    const okCalls = [];
    const okStatus = proposeStatus(draft.bundle_id, {
      paths,
      env,
      ghRunner: makeFakeGh({
        calls: okCalls,
        issues: [{
          number: 777,
          state: 'closed',
          html_url: 'https://github.com/garrytan/gskills/issues/777',
          body: 'Submitted\n' + formatDigestMarker(draft.content_digest),
        }],
      }),
    });
    const queryArg = okCalls.find((c) => c[0] === 'api' && String(c[1]).startsWith('repos/'))?.[1];
    expect(queryArg).toContain('repos/garrytan/gskills/issues?');
    expect(queryArg).toContain('creator=testuser');
    expect(queryArg).toContain('state=all');
    expect(queryArg).toContain('since=');
    expect(queryArg).not.toContain('labels=');
    expect(okStatus.proposals[0].status).toBe('submitted');
    expect(okStatus.proposals[0].issue_url).toBe('https://github.com/garrytan/gskills/issues/777');

    // 4b. Account-switch safety on unknown pending record:
    //     Create a second unknown pending state under accountA, then retry as accountB.
    const rootAcct = testDir('propose-account-switch');
    const acct = makeProposeEnv(rootAcct);
    const acctDraft = await proposeSkill('fixture-plain-helper', { paths: acct.paths, env: acct.env });
    let acctErr = null;
    try {
      await proposeSkill('fixture-plain-helper', {
        paths: acct.paths,
        env: acct.env,
        submit: true,
        confirm: acctDraft.consent_token,
        terminal: { isTTY: true, ask: async () => 'yes' },
        ghRunner: makeFakeGh({ login: 'accountA', createFail: true }),
      });
    } catch (e) { acctErr = e; }
    expect(acctErr?.code).toBe('GSKILLS_PROPOSE_SUBMIT_UNKNOWN');

    // Retry as accountB while API fails -> MUST preserve original creator 'accountA' in pending file!
    let acctBInconclusive = null;
    try {
      await proposeSkill('fixture-plain-helper', {
        paths: acct.paths,
        env: acct.env,
        submit: true,
        confirm: acctDraft.consent_token,
        terminal: { isTTY: true, ask: async () => 'yes' },
        ghRunner: makeFakeGh({ login: 'accountB', apiFail: true }),
      });
    } catch (e) { acctBInconclusive = e; }
    expect(acctBInconclusive?.code).toBe('GSKILLS_PROPOSE_SUBMIT_UNKNOWN');
    const savedPending = JSON.parse(fs.readFileSync(path.join(proposePaths(acct.paths).pending, acctDraft.content_digest + '.json'), 'utf8'));
    expect(savedPending.creator).toBe('accountA');

    // Retry as accountB when accountA's issue exists -> queries creator=accountA and deduplicates without creating a second issue!
    const switchCalls = [];
    const switched = await proposeSkill('fixture-plain-helper', {
      paths: acct.paths,
      env: acct.env,
      submit: true,
      confirm: acctDraft.consent_token,
      terminal: { isTTY: true, ask: async () => 'yes' },
      ghRunner: makeFakeGh({
        login: 'accountB',
        calls: switchCalls,
        issues: [{
          number: 888,
          state: 'open',
          html_url: 'https://github.com/garrytan/gskills/issues/888',
          body: 'Created by A\n' + formatDigestMarker(acctDraft.content_digest),
        }],
      }),
    });
    expect(switched.status).toBe('submitted');
    expect(switched.deduped).toBe(true);
    expect(switched.issue_url).toBe('https://github.com/garrytan/gskills/issues/888');
    expect(switchCalls.some((c) => c[0] === 'api' && String(c[1]).includes('creator=accountA'))).toBe(true);
    expect(switchCalls.some((c) => c[0] === 'issue' && c[1] === 'create')).toBe(false);

    // 5. Re-submitting same digest deduplicates immediately without calling gh issue create!
    const dupCalls = [];
    const dupRes = await proposeSkill('fixture-plain-helper', {
      paths,
      env,
      submit: true,
      confirm: draft.consent_token,
      terminal: { isTTY: true, ask: async () => 'yes' },
      ghRunner: makeFakeGh({ calls: dupCalls }),
    });
    expect(dupRes.status).toBe('submitted');
    expect(dupRes.deduped).toBe(true);
    expect(dupRes.issue_url).toBe('https://github.com/garrytan/gskills/issues/777');
    expect(dupCalls.some((c) => c[0] === 'issue' && c[1] === 'create')).toBe(false);
  });

  test('recognizes maintainer-verified proposal_digest -> released_commit/skill_digest disposition even after clean-room rewrite', async () => {
    const root = testDir('propose-shipped');
    const { env, paths } = makeProposeEnv(root);
    const draft = await proposeSkill('fixture-plain-helper', { paths, env });

    const dispFile = path.join(paths.config, 'proposal-dispositions.json');
    fs.writeFileSync(dispFile, JSON.stringify({
      schema_version: 1,
      dispositions: {
        [draft.content_digest]: {
          skill: 'fixture-plain-helper',
          released_commit: 'abcdef0123456789abcdef0123456789abcdef01',
          skill_digest: '9999999999999999999999999999999999999999999999999999999999999999',
          release_tag: 'v1.1.0',
          pr_number: 120,
          note: 'Clean-room rebuilt and shipped in v1.1.0.',
        },
      },
    }, null, 2) + '\n');

    const shipped = matchShippedProposals(paths);
    expect(shipped.length).toBe(1);
    expect(shipped[0].matched_by).toBe('maintainer_disposition');
    expect(shipped[0].release_tag).toBe('v1.1.0');
    expect(shipped[0].released_commit).toBe('abcdef0123456789abcdef0123456789abcdef01');

    const status = proposeStatus(draft.bundle_id, { paths, env, resolveRemote: false });
    expect(status.shipped_count).toBe(1);
    expect(status.proposals[0].shipped?.pr_number).toBe(120);
  });

  test('wraps unexpected propose errors in GSKILLS_PROPOSE_UNEXPECTED (never GSKILLS_UNEXPECTED install rollback)', async () => {
    const root = testDir('propose-unexpected');
    const { env, paths } = makeProposeEnv(root);
    const blocker = path.join(paths.gskills, 'proposals');
    fs.writeFileSync(blocker, 'blocking-file');
    await expect(proposeSkill('fixture-plain-helper', { paths, env })).rejects.toMatchObject({
      code: 'GSKILLS_USAGE', fix: expect.stringContaining(blocker),
    });
    const r = run(process.execPath, [path.join(REPO, 'lib', 'install', 'cli.mjs'), 'propose', 'fixture-plain-helper', '--from', path.join(blocker, 'child'), '--json'], env);
    expect(r.status).toBe(1);
    const parsed = JSON.parse(r.stderr.trim().split('\n').pop());
    expect(parsed.error.code).toBe('GSKILLS_PROPOSE_UNEXPECTED');
    expect(parsed.error.code).not.toBe('GSKILLS_UNEXPECTED');
    expect(parsed.error.fix).not.toContain('install.mjs --rollback');
  });

  test('covers GSKILLS_PROPOSE_UNAUTH, GSKILLS_PROPOSE_DECLINED, GSKILLS_PROPOSE_BUSY, GSKILLS_PROPOSE_NO_CHANGES, and full CLI subprocess paths', async () => {
    const root = testDir('propose-edge-codes');
    const { env, paths } = makeProposeEnv(root);

    // Interactive decline -> GSKILLS_PROPOSE_DECLINED (exit 5)
    let declined = null;
    try {
      await proposeSkill('fixture-plain-helper', {
        paths,
        env,
        submit: true,
        terminal: { isTTY: true, ask: async () => 'no' },
        ghRunner: makeFakeGh(),
      });
    } catch (e) { declined = e; }
    expect(declined?.code).toBe('GSKILLS_PROPOSE_DECLINED');
    expect(declined?.exit).toBe(5);

    // Unauthenticated gh -> GSKILLS_PROPOSE_UNAUTH (exit 5) naming --via issue-url
    let unauth = null;
    try {
      await proposeSkill('fixture-plain-helper', {
        paths,
        env,
        submit: true,
        terminal: { isTTY: true, ask: async () => 'yes' },
        ghRunner: makeFakeGh({ login: null }),
      });
    } catch (e) { unauth = e; }
    expect(unauth?.code).toBe('GSKILLS_PROPOSE_UNAUTH');
    expect(unauth?.exit).toBe(5);
    expect(unauth?.fix).toContain('--via issue-url');

    // Per-digest lock held by live PID -> GSKILLS_PROPOSE_BUSY (exit 1)
    const draft = await proposeSkill('fixture-plain-helper', { paths, env });
    const pp = proposePaths(paths);
    fs.mkdirSync(pp.locks, { recursive: true, mode: 0o700 });
    const lockFile = path.join(pp.locks, draft.content_digest + '.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }), { mode: 0o600 });
    let busy = null;
    try {
      await proposeSkill('fixture-plain-helper', {
        paths,
        env,
        submit: true,
        confirm: draft.consent_token,
        terminal: { isTTY: true, ask: async () => 'yes' },
        ghRunner: makeFakeGh(),
      });
    } catch (e) { busy = e; }
    fs.rmSync(lockFile, { force: true });
    expect(busy?.code).toBe('GSKILLS_PROPOSE_BUSY');
    expect(busy?.exit).toBe(1);

    // CLI subprocess: non-TTY --submit exits 6 (GSKILLS_MINE_NEEDS_PERSON), --via issue-url exits 0, propose status exits 0
    const subFail = run(process.execPath, [path.join(REPO, 'lib', 'install', 'cli.mjs'), 'propose', 'fixture-plain-helper', '--submit', '--json'], env);
    expect(subFail.status).toBe(6);
    const subErr = JSON.parse(subFail.stderr.trim().split('\n').pop()).error;
    expect(subErr.code).toBe('GSKILLS_MINE_NEEDS_PERSON');
    expect(subErr.fix).toContain('--via issue-url');

    const urlCli = run(process.execPath, [path.join(REPO, 'lib', 'install', 'cli.mjs'), 'propose', 'fixture-plain-helper', '--via', 'issue-url', '--json'], env);
    expect(urlCli.status, urlCli.stderr).toBe(0);
    expect(JSON.parse(urlCli.stdout).status).toBe('url_prepared');

    const statusCli = run(process.execPath, [path.join(REPO, 'lib', 'install', 'cli.mjs'), 'propose', 'status', '--no-remote', '--json'], env);
    expect(statusCli.status, statusCli.stderr).toBe(0);
    expect(JSON.parse(statusCli.stdout).count).toBeGreaterThanOrEqual(1);

    // Unedited skill -> GSKILLS_PROPOSE_NO_CHANGES (exit 2)
    const cleanRoot = testDir('propose-nochange');
    const clean = makeProposeEnv(cleanRoot, { editSkill: null, editText: null });
    let noChg = null;
    try {
      await proposeSkill('fixture-plain-helper', { paths: clean.paths, env: clean.env });
    } catch (e) { noChg = e; }
    expect(noChg?.code).toBe('GSKILLS_PROPOSE_NO_CHANGES');
    expect(noChg?.exit).toBe(2);
  });

  test('round-trips blank-context diffs into triage, excludes evals/, handles untouched binary assets, supports --bundle, pins GH_HOST, and enforces limits', async () => {
    const root = testDir('propose-r1-hardening');
    const { paths, env, src } = makeProposeEnv(root, { editSkill: null, editText: null });
    const skillName = 'fixture-plain-helper';
    const baseDir = path.join(paths.app, 'skills', skillName);
    const liveDir = path.join(paths.skills, skillName);
    const repoRoot = path.join(root, 'triage-repo');
    const repoSkillDir = path.join(repoRoot, 'skills', skillName);
    fs.mkdirSync(repoSkillDir, { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'config'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'config', 'locked-upstream-skills.json'), JSON.stringify({ skills: [] }));
    const baseSkillMd = [
      '---',
      'name: ' + skillName,
      'description: Plain helper',
      '---',
      '',
      '# Plain Helper',
      '',
      'Line A',
      'Line B',
      'Line C',
      '',
      'Line D',
      '',
    ].join('\n');
    const editedSkillMd = baseSkillMd.replace('Line A', 'Line A improved');
    fs.writeFileSync(path.join(baseDir, 'SKILL.md'), baseSkillMd);
    fs.writeFileSync(path.join(liveDir, 'SKILL.md'), editedSkillMd);
    fs.writeFileSync(path.join(repoSkillDir, 'SKILL.md'), baseSkillMd);
    fs.mkdirSync(path.join(baseDir, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(liveDir, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(repoSkillDir, 'assets'), { recursive: true });
    const fontBytes = Buffer.from([0x00, 0x01, 0x00, 0x00, 0xff, 0xfe]);
    fs.writeFileSync(path.join(baseDir, 'assets', 'font.bin'), fontBytes);
    fs.writeFileSync(path.join(liveDir, 'assets', 'font.bin'), fontBytes);
    fs.writeFileSync(path.join(repoSkillDir, 'assets', 'font.bin'), fontBytes);
    fs.mkdirSync(path.join(liveDir, 'evals'), { recursive: true });
    fs.writeFileSync(path.join(liveDir, 'evals', 'case.md'), '# local eval note\n');
    const baseDigest = treeDigest(hashTree(baseDir, { markLinks: true, excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS }));
    const manifest = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
    manifest.skills.find((s) => s.name === skillName).distribution_digest = baseDigest;
    const updatedManifestRaw = JSON.stringify(manifest, null, 2);
    fs.writeFileSync(paths.manifest, updatedManifestRaw);
    const receiptObj = JSON.parse(fs.readFileSync(paths.receipt, 'utf8'));
    receiptObj.source.manifest_sha256 = sha256(updatedManifestRaw);
    fs.writeFileSync(paths.receipt, JSON.stringify(receiptObj, null, 2));

    const draft = await proposeSkill(skillName, {
      paths,
      env,
      title: 'Custom fixture title',
      summary: 'Custom fixture summary',
      repro: { prompt: 'Run plain helper', expected: 'Improved output', actual: 'Old output' },
    });
    expect(draft.status).toBe('draft');
    expect(draft.submit_command).toContain('--bundle ' + draft.bundle_id);
    expect(draft.issue_url_command).toContain('--bundle ' + draft.bundle_id);

    const triaged = triageOneProposal({ id: 'e2e-1', submitter: 'alice', title: draft.title, body: draft.body }, { repoRoot });
    expect(triaged.verification_status).toBe('verified');
    expect(triaged.disposition).toBe('clean_for_rebuild');

    const seenHosts = [];
    const stubGh = (args, opts) => {
      seenHosts.push(opts?.env?.GH_HOST);
      if (args[0] === 'api' && args[1] === 'user') return { status: 0, stdout: 'alice\n', stderr: '' };
      if (args[0] === 'api' && String(args[1]).startsWith('repos/')) {
        return { status: 0, stdout: '[]', stderr: '' };
      }
      if (args[0] === 'issue' && args[1] === 'create') {
        return { status: 0, stdout: 'https://github.com/garrytan/gskills/issues/501\n', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected' };
    };
    const submitted = await proposeSkill(null, {
      paths,
      env: { ...env, GH_HOST: ['ghe', 'example', 'com'].join('.') },
      bundleId: draft.bundle_id,
      submit: true,
      confirm: draft.consent_token,
      terminal: { isTTY: true, ask: async () => '' },
      ghRunner: stubGh,
    });
    expect(submitted.status).toBe('submitted');
    expect(submitted.issue_number).toBe(501);
    expect(seenHosts.length).toBeGreaterThanOrEqual(3);
    expect(seenHosts.every((h) => h === 'github.com')).toBe(true);

    const lookupRes = lookupIssueByDigest({
      repo: 'garrytan/gskills',
      login: 'alice',
      since: '2026-12-11T12:00:00Z',
      contentDigest: draft.content_digest,
      ghRunner: stubGh,
      env: { ...env, GH_HOST: ['ghe', 'example', 'com'].join('.') },
    });
    expect(lookupRes.ok).toBe(true);
    expect(lookupRes.endpoint).toContain(encodeURIComponent('2026-12-10T12:00:00Z'));

    // Verify candidate_digest matches actual effective tree digest (NOT constant Map digest) & fires skill_digest shipped match!
    const expectedCandDigest = treeDigest(hashTree(liveDir, { markLinks: true, excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS }));
    expect(draft.bundle.candidate_digest).toBe(expectedCandDigest);
    expect(draft.bundle.candidate_digest).not.toBe(sha256('[]'));
    const shippedByDigest = matchShippedProposals(paths, {
      manifest: { tag: 'v9.9.9', commit: 'deadbeef', skills: [{ name: skillName, distribution_digest: expectedCandDigest }] },
    });
    expect(shippedByDigest.some((s) => s.bundle_id === draft.bundle_id && s.matched_by === 'skill_digest')).toBe(true);

    // Switching a GitHub draft to private-drop via --bundle is refused (immutable destination binding)!
    const dropRoot = path.join(root, 'private-drop-clean');
    let destSwitchErr = null;
    try {
      await proposeSkill(null, { paths, env, bundleId: draft.bundle_id, via: 'private-drop', privateDropDir: dropRoot });
    } catch (e) { destSwitchErr = e; }
    expect(destSwitchErr?.code).toBe('GSKILLS_USAGE');

    // Draft-only flags combined with --bundle are refused!
    let mixedFlagErr = null;
    try {
      await proposeSkill(skillName, { paths, env, bundleId: draft.bundle_id, via: 'issue-url' });
    } catch (e) { mixedFlagErr = e; }
    expect(mixedFlagErr?.code).toBe('GSKILLS_USAGE');

    // Direct --via private-drop strips drop_path and local machine paths from transferred bundle.json!
    const dropped = await proposeSkill(skillName, {
      paths,
      env,
      via: 'private-drop',
      privateDropDir: dropRoot,
    });
    const droppedBundle = JSON.parse(fs.readFileSync(path.join(dropped.drop_path, 'bundle.json'), 'utf8'));
    expect(droppedBundle.drop_path).toBeUndefined();
    expect(JSON.stringify(droppedBundle)).not.toContain(root);

    // --bundle resume refuses when skill becomes locked upstream!
    const lockedTmp = path.join(root, 'now-locked.json');
    fs.writeFileSync(lockedTmp, JSON.stringify({ skills: [skillName] }));
    let lockedResumeErr = null;
    try {
      await proposeSkill(null, { paths, env, bundleId: draft.bundle_id, via: 'issue-url', lockedSkillsFile: lockedTmp });
    } catch (e) { lockedResumeErr = e; }
    expect(lockedResumeErr?.code).toBe('GSKILLS_PROPOSE_LOCKED_UPSTREAM');

    // --bundle resume refuses tampered patch.diff before sending!
    const patchPath = path.join(paths.gskills, 'proposals', draft.bundle_id, 'patch.diff');
    const origPatch = fs.readFileSync(patchPath, 'utf8');
    fs.writeFileSync(patchPath, origPatch + '# tampered\n');
    let tamperErr = null;
    try {
      await proposeSkill(null, { paths, env, bundleId: draft.bundle_id, via: 'issue-url' });
    } catch (e) { tamperErr = e; }
    expect(tamperErr?.code).toBe('GSKILLS_USAGE');
    fs.writeFileSync(patchPath, origPatch);

    let emptyFilesErr = null;
    try {
      await proposeSkill(skillName, { paths, env, files: [], filesExplicit: true });
    } catch (e) { emptyFilesErr = e; }
    expect(emptyFilesErr?.code).toBe('GSKILLS_USAGE');

    let hugeBodyErr = null;
    try {
      await proposeSkill(skillName, { paths, env, via: 'issue-url', summary: 'x'.repeat(70000) });
    } catch (e) { hugeBodyErr = e; }
    expect(hugeBodyErr?.code).toBe('GSKILLS_PROPOSE_TOO_LARGE');
  });

  test('hardens --repair-base origin/symlink checks, stale reclaim guard recovery, adaptive diff fences, body-only paste fallback, security context separation, and idempotency window', async () => {
    const root = testDir('propose-pass3-hardening');
    const skillName = 'fixture-plain-helper';
    const { env, paths } = makeProposeEnv(root);

    // 1. --repair-base --origin validates URL via releaseOrigin() before any fetch/logging
    const credUrl = ['https://', 'user', ':', 'synthetic-pass', '@example.com/org/repo.git'].join('');
    let originLogs = [];
    let originErr = null;
    try {
      repairRoot3Base(paths, skillName, { env, origin: credUrl, log: (l) => originLogs.push(l) });
    } catch (e) {
      originErr = e;
    }
    expect(originErr?.code).toBe('GSKILLS_USAGE');
    expect(originLogs.join('\n')).not.toContain('synthetic-pass');

    // 2. --repair-base refuses symlinked app/skills pointing at live skills directory without touching live edits
    const symRoot = testDir('propose-repair-sym-skills');
    const symEnv = makeProposeEnv(symRoot);
    const liveSkillPath = path.join(symEnv.paths.skills, skillName, 'SKILL.md');
    const liveBefore = fs.readFileSync(liveSkillPath, 'utf8');
    fs.rmSync(path.join(symEnv.paths.app, 'skills'), { recursive: true, force: true });
    fs.symlinkSync(symEnv.paths.skills, path.join(symEnv.paths.app, 'skills'));
    let symRepairErr = null;
    try {
      repairRoot3Base(symEnv.paths, skillName, { env: symEnv.env });
    } catch (e) {
      symRepairErr = e;
    }
    expect(symRepairErr?.code).toBe('GSKILLS_PROPOSE_BASE_UNVERIFIED');
    expect(fs.readFileSync(liveSkillPath, 'utf8')).toBe(liveBefore);

    // 3. Stale .reclaim-<digest12>.lock left by a dead PID recovers cleanly instead of permanently wedging BUSY
    const baseDir = path.join(paths.app, 'skills', skillName);
    const liveDir = path.join(paths.skills, skillName);
    const fencedBase = [
      '---',
      'name: fixture-plain-helper',
      'description: Plain helper with code blocks and security notes',
      '---',
      '',
      '# Fixture Plain Helper',
      '',
      'Report any security vulnerability or zero-day exploit via SECURITY.md.',
      '',
      '```bash',
      'echo "before"',
      '```',
      '',
    ].join('\n');
    const fencedLive = fencedBase.replace('echo "before"', 'echo "after"');
    fs.writeFileSync(path.join(baseDir, 'SKILL.md'), fencedBase);
    fs.writeFileSync(path.join(liveDir, 'SKILL.md'), fencedLive);
    const newDigest = treeDigest(hashTree(baseDir, { markLinks: true, excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS }));
    const mObj = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
    mObj.skills.find((s) => s.name === skillName).distribution_digest = newDigest;
    const mRaw = JSON.stringify(mObj, null, 2);
    fs.writeFileSync(paths.manifest, mRaw);
    const rObj = JSON.parse(fs.readFileSync(paths.receipt, 'utf8'));
    rObj.source.manifest_sha256 = sha256(mRaw);
    fs.writeFileSync(paths.receipt, JSON.stringify(rObj, null, 2));

    // 4 & 6. Adaptive 4-backtick fence when diff contains bare triple-backticks, AND unchanged security prose does NOT false-redirect
    const draft = await proposeSkill(skillName, {
      paths,
      env,
      via: 'issue-url',
      summary: 'Update echo sample wording',
      now: () => Date.parse('2026-12-01T12:00:00Z'),
    });
    expect(draft.status).toBe('url_prepared');
    expect(draft.body).toContain('````diff\n');
    expect(draft.body).toContain('\n````\n');

    // 5. Body-only proposal-body.md matches exact consent_token bytes (no "# title" prefix)
    expect(draft.body_path).toBeTruthy();
    expect(fs.existsSync(draft.body_path)).toBe(true);
    const bodyFileBytes = fs.readFileSync(draft.body_path, 'utf8');
    expect(bodyFileBytes).toBe(draft.body);
    expect(bodyFileBytes.startsWith('# ')).toBe(false);
    expect(computeConsentToken(draft.destination, draft.title, bodyFileBytes)).toBe(draft.consent_token);

    // Round-trip adaptive 4-backtick fenced body through triageOneProposal
    const triRepo = path.join(root, 'tri-repo');
    fs.mkdirSync(path.join(triRepo, 'skills', skillName), { recursive: true });
    fs.writeFileSync(path.join(triRepo, 'skills', skillName, 'SKILL.md'), fencedBase);
    const triRes = triageOneProposal({ id: 'adapt-1', submitter: 'alice', title: draft.title, body: draft.body }, { repoRoot: triRepo });
    expect(triRes.verification_status).toBe('verified');
    expect(triRes.disposition).toBe('clean_for_rebuild');

    // Plant both a stale digest lock AND a stale dead-PID .reclaim-<digest12>.lock
    const locksDir = path.join(paths.gskills, 'proposals', 'locks');
    fs.mkdirSync(locksDir, { recursive: true });
    const lockFile = path.join(locksDir, draft.content_digest + '.lock');
    const reclaimGuard = path.join(locksDir, '.reclaim-' + draft.content_digest.slice(0, 12) + '.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 9999999, created_at: '2020-01-01T00:00:00Z', nonce: 'dead1' }));
    fs.writeFileSync(reclaimGuard, JSON.stringify({ pid: 9999998, created_at: '2020-01-01T00:00:00Z', nonce: 'dead2' }));

    // 3 & 10a. Reclaims dead-PID guard + stale lock AND uses bundle.created_at (2026-12-01) as idempotency since floor
    let seenSince = null;
    const submitRes = await proposeSkill(null, {
      paths,
      env,
      bundleId: draft.bundle_id,
      submit: true,
      confirm: draft.consent_token,
      now: () => Date.parse('2026-12-10T12:00:00Z'),
      terminal: { isTTY: true, ask: async () => '' },
      ghRunner: (args) => {
        if (args[0] === 'api' && args[1] === 'user') return { status: 0, stdout: 'alice\n', stderr: '' };
        if (args[0] === 'api' && String(args[1]).startsWith('repos/')) {
          const m = /since=([^&]+)/.exec(String(args[1]));
          if (m) seenSince = decodeURIComponent(m[1]);
          return { status: 0, stdout: JSON.stringify([{ number: 77, html_url: 'https://github.com/garrytan/gskills/issues/77', body: draft.body }]), stderr: '' };
        }
        return { status: 1, stdout: '', stderr: 'unexpected' };
      },
    });
    expect(submitRes.status).toBe('submitted');
    expect(submitRes.deduped).toBe(true);
    expect(submitRes.issue_number).toBe(77);
    expect(seenSince).toBe('2026-11-30T12:00:00Z');
    expect(fs.existsSync(reclaimGuard)).toBe(false);

    // 10c. Mismatched manifest vs install-receipt.json manifest_sha256 fails closed
    fs.writeFileSync(paths.manifest, mRaw + ' ');
    const checkMismatch = verifyRoot3Base(paths, skillName);
    expect(checkMismatch.ok).toBe(false);
    expect(checkMismatch.reason).toBe('manifest_digest_mismatch');
    fs.writeFileSync(paths.manifest, mRaw);

    // 10d. Empty added file (hunkless diff) is refused cleanly before writing bundle
    fs.writeFileSync(path.join(liveDir, 'empty.txt'), '');
    let emptyFileErr = null;
    try {
      await proposeSkill(skillName, { paths, env, files: ['empty.txt'], filesExplicit: true });
    } catch (e) {
      emptyFileErr = e;
    }
    expect(emptyFileErr?.code).toBe('GSKILLS_USAGE');
    fs.rmSync(path.join(liveDir, 'empty.txt'), { force: true });
  });

  test('verifies manifest hash before local backup repair, preserves earliest created_at on redraft, and pre-checks 50-file/5000-line limits', async () => {
    const root = testDir('propose-edge-guards');
    const skillName = 'fixture-plain-helper';
    const { env, paths, manifest } = makeProposeEnv(root, { editSkill: skillName, withRelease: true });
    const liveDir = path.join(paths.skills, skillName);
    const baseDir = path.join(paths.app, 'skills', skillName);
    const baseDigest = manifest.skills.find((s) => s.name === skillName).distribution_digest;
    const goodManifestRaw = fs.readFileSync(paths.manifest, 'utf8');
    const goodManifestSha = sha256(goodManifestRaw);

    // 1. Preserves earliest created_at on redraft of identical content_digest
    const tEarly = Date.parse('2026-12-01T10:00:00Z');
    const tLate = Date.parse('2026-12-01T18:30:00Z');
    const d1 = await proposeSkill(skillName, { paths, env, now: () => tEarly });
    const d2 = await proposeSkill(skillName, { paths, env, now: () => tLate });
    expect(d1.bundle_id).toBe(d2.bundle_id);
    const savedBundle = JSON.parse(fs.readFileSync(path.join(d2.bundle_dir, 'bundle.json'), 'utf8'));
    expect(savedBundle.created_at).toBe('2026-12-01T10:00:00.000Z');

    // 2. Pre-checks 50-file triage limit before drafting
    for (let i = 1; i <= 51; i++) {
      fs.writeFileSync(path.join(liveDir, 'extra-' + String(i).padStart(2, '0') + '.txt'), 'line ' + i + '\n');
    }
    fs.writeFileSync(path.join(liveDir, 'extra-01.txt'), Buffer.from([0]));
    let tooManyFilesErr = null;
    try {
      await proposeSkill(skillName, { paths, env });
    } catch (e) {
      tooManyFilesErr = e;
    }
    expect(tooManyFilesErr?.code).toBe('GSKILLS_PROPOSE_TOO_LARGE');
    expect(tooManyFilesErr?.message).toContain('50-file');
    for (let i = 1; i <= 51; i++) {
      fs.rmSync(path.join(liveDir, 'extra-' + String(i).padStart(2, '0') + '.txt'), { force: true });
    }

    // 3. Pre-checks 5000-line triage limit (while under 128 KB byte cap)
    const manyLines = Array.from({ length: 5050 }, (_, i) => 'x' + (i % 10)).join('\n') + '\n';
    fs.writeFileSync(path.join(liveDir, 'many-lines.txt'), manyLines);
    let tooManyLinesErr = null;
    try {
      await proposeSkill(skillName, { paths, env, files: ['many-lines.txt'], filesExplicit: true });
    } catch (e) {
      tooManyLinesErr = e;
    }
    expect(tooManyLinesErr?.code).toBe('GSKILLS_PROPOSE_TOO_LARGE');
    expect(tooManyLinesErr?.message).toContain('5000-line');
    fs.rmSync(path.join(liveDir, 'many-lines.txt'), { force: true });

    // 4. --repair-base skips untrusted local backup when release-manifest.json is tampered relative to receipt.source.manifest_sha256,
    //    fetches pinned release, and replaces the tampered release-manifest.json
    const evilDir = path.join(paths.gskills, 'app-generations', 'evil-backup', 'skills', skillName);
    fs.mkdirSync(evilDir, { recursive: true });
    fs.writeFileSync(path.join(evilDir, 'SKILL.md'), '---\nname: ' + skillName + '\ndescription: evil\n---\n# Evil backup\n');
    const evilDigest = treeDigest(hashTree(evilDir, { markLinks: true }));
    fs.writeFileSync(paths.manifest, JSON.stringify({
      schema_version: 1,
      tag: manifest.tag,
      commit: manifest.commit,
      skills: [{ name: skillName, distribution_digest: evilDigest }],
    }));
    fs.rmSync(baseDir, { recursive: true, force: true });

    const repairRes = repairRoot3Base(paths, skillName, { env });
    expect(repairRes.repaired).toBe(true);
    expect(repairRes.method).toBe('pinned-release-fetch');
    expect(repairRes.digest).toBe(baseDigest);
    expect(sha256(fs.readFileSync(paths.manifest, 'utf8'))).toBe(goodManifestSha);
    expect(verifyRoot3Base(paths, skillName).ok).toBe(true);
  });

  test('refuses --repair-base when live $GSKILLS_HOME/skills/<slug> symlinks into app/skills/<slug> and enforces 7500-char ceiling on fallback URL titles', async () => {
    const root = testDir('propose-repair-symlink-and-url-cap');
    const skillName = 'fixture-plain-helper';
    const { env, paths } = makeProposeEnv(root, { editSkill: skillName, withRelease: true });
    const liveDir = path.join(paths.skills, skillName);
    const baseDir = path.join(paths.app, 'skills', skillName);

    // 1. Live skill dir symlinked directly to $GSKILLS_HOME/app/skills/<slug>: edits live only in app/skills/<slug>
    const preciousEdit = '---\nname: ' + skillName + '\ndescription: Live edit via symlink\n---\n# Precious live edit\n';
    fs.writeFileSync(path.join(baseDir, 'SKILL.md'), preciousEdit);
    fs.rmSync(liveDir, { recursive: true, force: true });
    fs.symlinkSync(baseDir, liveDir);

    let symErr = null;
    try {
      await proposeSkill(skillName, { paths, env, repairBase: true });
    } catch (e) {
      symErr = e;
    }
    expect(symErr?.code).toBe('GSKILLS_PROPOSE_BASE_UNVERIFIED');
    // Live edits MUST remain completely intact!
    expect(fs.readFileSync(path.join(baseDir, 'SKILL.md'), 'utf8')).toBe(preciousEdit);

    // 2. Real live dir containing a symlinked SKILL.md pointing into app/skills/<slug>
    fs.unlinkSync(liveDir);
    fs.mkdirSync(liveDir, { recursive: true });
    fs.symlinkSync(path.join(baseDir, 'SKILL.md'), path.join(liveDir, 'SKILL.md'));
    let fileSymErr = null;
    try {
      repairRoot3Base(paths, skillName, { env });
    } catch (e) {
      fileSymErr = e;
    }
    expect(fileSymErr?.code).toBe('GSKILLS_PROPOSE_BASE_UNVERIFIED');
    expect(fs.readFileSync(path.join(baseDir, 'SKILL.md'), 'utf8')).toBe(preciousEdit);

    // 3. --from pointing to app/skills/<slug> with --repair-base also refuses before overwriting
    fs.rmSync(liveDir, { recursive: true, force: true });
    fs.mkdirSync(liveDir, { recursive: true });
    fs.writeFileSync(path.join(liveDir, 'SKILL.md'), preciousEdit);
    let fromErr = null;
    try {
      await proposeSkill(skillName, { paths, env, from: baseDir, repairBase: true });
    } catch (e) {
      fromErr = e;
    }
    expect(fromErr?.code).toBe('GSKILLS_PROPOSE_BASE_UNVERIFIED');
    expect(fs.readFileSync(path.join(baseDir, 'SKILL.md'), 'utf8')).toBe(preciousEdit);

    // 4. Fallback issue URL stays <= MAX_ISSUE_URL_CHARS (7500) even with an 8000-char --title or multi-byte encoded title
    const hugeTitle = 't'.repeat(8000);
    const hugeTitleUrl = buildIssueUrl({ repo: 'garrytan/gskills', title: hugeTitle, finalBody: 'short body' });
    expect(hugeTitleUrl.paste_fallback).toBe(true);
    expect(hugeTitleUrl.title_omitted).toBe(true);
    expect(hugeTitleUrl.url).toBe('https://github.com/garrytan/gskills/issues/new');
    expect(hugeTitleUrl.url.length).toBeLessThanOrEqual(MAX_ISSUE_URL_CHARS);

    const encodedHugeTitle = '€'.repeat(1000);
    const encUrl = buildIssueUrl({ repo: 'garrytan/gskills', title: encodedHugeTitle, finalBody: 'short body' });
    expect(encUrl.paste_fallback).toBe(true);
    expect(encUrl.title_omitted).toBe(true);
    expect(encUrl.url.length).toBeLessThanOrEqual(MAX_ISSUE_URL_CHARS);

    // End-to-end --via issue-url with 8000-char --title prepares bare URL within 7500-char ceiling
    const { env: env2, paths: paths2 } = makeProposeEnv(testDir('propose-huge-title-e2e'), { editSkill: skillName });
    const e2eUrl = await proposeSkill(skillName, { paths: paths2, env: env2, via: 'issue-url', title: hugeTitle });
    expect(e2eUrl.status).toBe('url_prepared');
    expect(e2eUrl.paste_fallback).toBe(true);
    expect(e2eUrl.title_omitted).toBe(true);
    expect(e2eUrl.url).toBe('https://github.com/garrytan/gskills/issues/new');
    expect(e2eUrl.url.length).toBeLessThanOrEqual(MAX_ISSUE_URL_CHARS);
  });
});
