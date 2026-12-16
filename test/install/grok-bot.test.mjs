import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { extractFrontmatter } from '../../lib/core/yaml.js';
import { reviewInstalled } from '../../lib/follow/review.mjs';
import {
  atomicReplaceSlot,
  claimNewSlot,
  folderInventoryDigest,
  inspectFolderInventory,
  inventoryDigest,
  realPath,
  removeManagedSlotIfUnedited,
} from '../../lib/install/folder-host.mjs';
import {
  BUILTIN_RESERVED_NAMES,
  detachGrokBot,
  inspectGrokBotHealth,
  lintRenderedGrokBotFile,
  normalizeGrokBotFrontmatter,
  renderSkillTreeForGrokBot,
} from '../../lib/install/grok-bot.mjs';
import { Journal, rollback } from '../../lib/install/journal.mjs';
import { parseArgs, resolveHarnesses } from '../../lib/install/main.mjs';
import { gskillsPaths, parseFrontmatter, readJson, writeJson } from '../../lib/install/util.mjs';
import { gskills, install, jsonError, makeEnv, REPO, run, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(120_000);

const BRAIN_MODES = readJson(path.join(REPO, 'brain-modes.json'));
const EXPECTED_STANDALONE_SLUGS = Object.entries(BRAIN_MODES.skills)
  .filter(([, e]) => e.brain_mode === 'none' || e.brain_mode === 'optional')
  .map(([slug]) => slug)
  .sort();
const EXPECTED_REQUIRED_SLUGS = Object.entries(BRAIN_MODES.skills)
  .filter(([, e]) => e.brain_mode === 'required')
  .map(([slug]) => slug)
  .sort();
const EXPECTED_STANDALONE = EXPECTED_STANDALONE_SLUGS.length;
const EXPECTED_REQUIRED = EXPECTED_REQUIRED_SLUGS.length;

function makeExecutable(filePath, scriptBody) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, scriptBody, { mode: 0o755 });
  return filePath;
}

function makeMiniSource(root, { extraSkills = {}, removeRemoteMcp = [] } = {}) {
  const src = path.join(root, 'mini-src');
  fs.rmSync(src, { recursive: true, force: true });
  for (const rel of ['install.mjs', 'gskills.json', 'levels.json', 'guard.json', 'sets.json', 'brain-modes.json', 'bin', 'hooks', 'lib', 'config']) {
    fs.cpSync(path.join(REPO, rel), path.join(src, rel), { recursive: true });
  }
  fs.mkdirSync(path.join(src, 'skills'), { recursive: true });
  for (const shared of ['conventions', '_brain-filing-rules.md']) {
    const p = path.join(REPO, 'skills', shared);
    if (fs.existsSync(p)) fs.cpSync(p, path.join(src, 'skills', shared), { recursive: true });
  }
  const keepSlugs = [
    'qr-code',
    'render-pdf',
    'report-quality-gate',
    'pdf-ingest',
    'back-catalog-check',
    'meeting-gold-standard',
    'brain-export',
    'live-state-check',
  ];
  for (const slug of keepSlugs) {
    fs.cpSync(path.join(REPO, 'skills', slug), path.join(src, 'skills', slug), { recursive: true });
  }
  const bm = readJson(path.join(src, 'brain-modes.json'));
  const setsDoc = readJson(path.join(src, 'sets.json'));
  const filteredSkills = {};
  for (const slug of keepSlugs) {
    filteredSkills[slug] = structuredClone(bm.skills[slug]);
    if (removeRemoteMcp.includes(slug)) delete filteredSkills[slug].remote_mcp;
  }
  for (const [slug, cfg] of Object.entries(extraSkills)) {
    const dir = path.join(src, 'skills', slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), cfg.skillMd);
    if (cfg.files) {
      for (const [rel, content] of Object.entries(cfg.files)) {
        const dst = path.join(dir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, content);
      }
    }
    filteredSkills[slug] = cfg.mode ?? { brain_mode: 'none' };
    if (cfg.set && setsDoc.sets[cfg.set]) setsDoc.sets[cfg.set].skills.push(slug);
    else setsDoc.sets.default.skills.push(slug);
  }
  for (const s of Object.values(setsDoc.sets)) {
    if (Array.isArray(s.skills)) s.skills = s.skills.filter((x) => x in filteredSkills);
  }
  writeJson(path.join(src, 'brain-modes.json'), { ...bm, skills: filteredSkills });
  writeJson(path.join(src, 'sets.json'), setsDoc);
  return src;
}

describe('Grok Bot CLI flag parsing, operand guards, and did-you-mean hints', () => {
  test('shared value() rejects flag-like operands while allowing empty --grok-bot-reserved ""', () => {
    expect(() => parseArgs(['--grok-bot-dir', '--dry-run'])).toThrow(/expects a value, got option/);
    expect(() => parseArgs(['--skip-harness', '--dry-run'])).toThrow(/expects a value, got option/);
    expect(() => parseArgs(['--release', '--dry-run'])).toThrow(/expects a value, got option/);
    expect(() => parseArgs(['--grok-bot-reserved', 'Bad_Slug'])).toThrow(/Invalid slug/);

    const cleared = parseArgs(['--harness', 'grok-bot', '--grok-bot-reserved', '']);
    expect(cleared.grokBotReserved).toEqual([]);

    const setRes = parseArgs(['--harness', 'grok-bot', '--grok-bot-reserved', 'my-flow, team-ops']);
    expect(setRes.grokBotReserved).toEqual(['my-flow', 'team-ops']);

    expect(() => parseArgs(['--with-brain', '--no-with-brain'])).toThrow(/cannot both be set/);
    expect(() => parseArgs(['--gbrain-bin', '/a', '--gbrain-root', '/b'])).toThrow(/cannot both be set/);
    expect(() => parseArgs(['--brain-bridge', '/a', '--gbrain-root', '/b'])).toThrow(/cannot be combined/);
    expect(() => parseArgs(['--no-with-brain', '--brain-bridge', '/a'])).toThrow(/cannot be combined/);
  });

  test('unknown harness typos emit did-you-mean hints and grok-bot is never auto-detected', () => {
    const root = testDir('gb-typo');
    const env = makeEnv(root);

    let err1;
    try { resolveHarnesses(['grokbot'], env); } catch (e) { err1 = e; }
    expect(err1?.code).toBe('GSKILLS_USAGE');
    expect(err1?.fix).toContain('--harness grok-bot');
    expect(err1?.fix).toContain('--harness grok');

    let err2;
    try { resolveHarnesses(['grok-build'], env); } catch (e) { err2 = e; }
    expect(err2?.code).toBe('GSKILLS_USAGE');
    expect(err2?.fix).toContain('--harness grok');

    // Default auto-detect must NEVER pick grok-bot even if GSKILLS_GROK_BOT_DIR exists.
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    let errAuto;
    try { resolveHarnesses(null, { ...env, PATH: '/nonexistent', GSKILLS_GROK_BOT_DIR: wf }); } catch (e) { errAuto = e; }
    expect(errAuto?.code).toBe('GSKILLS_HARNESS_NOT_FOUND');
  });

  test('grok-bot-only --link-brain fails with GSKILLS_USAGE pointing to --with-brain', () => {
    const root = testDir('gb-link-brain');
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    const env = makeEnv(root);
    const src = makeMiniSource(root);
    const r = install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--link-brain', '--json'], env);
    expect(r.status).toBe(2);
    const err = jsonError(r);
    expect(err.code).toBe('GSKILLS_USAGE');
    expect(err.fix).toContain('--with-brain');
  });
});

function makeSpaceGrokBotFixture(label) {
  const root = testDir(label);
  const spaceHome = path.join(root, 'my gskills home');
  const wf = path.join(root, 'box data', 'workflows');
  fs.mkdirSync(path.dirname(wf), { recursive: true });

  // Place a decoy local gbrain binary + ~/.gbrain/config.json to verify ensureGbrain short-circuits on grok-bot-only.
  const fakeBin = path.join(root, 'fake-bin');
  makeExecutable(path.join(fakeBin, 'gbrain'), '#!/bin/sh\necho "SHOULD_NOT_RUN" >&2\nexit 99\n');
  const baseEnv = makeEnv(root);
  const env = {
    ...baseEnv,
    GSKILLS_HOME: spaceHome,
    PATH: fakeBin + ':' + baseEnv.PATH,
  };
  fs.mkdirSync(path.join(env.GBRAIN_HOME, '.gbrain'), { recursive: true });
  const decoyCfg = JSON.stringify({ engine: 'pglite', database_path: '/tmp/decoy' });
  fs.writeFileSync(path.join(env.GBRAIN_HOME, '.gbrain', 'config.json'), decoyCfg);
  return { root, spaceHome, wf, env, decoyCfg };
}

describe('Grok Bot full standalone catalog projection, space paths, lint, and real offline execution', () => {
  test('strict --dry-run --json previews the full standalone catalog under space-containing paths without writing disk or touching local ~/.gbrain', () => {
    const { spaceHome, wf, env, decoyCfg } = makeSpaceGrokBotFixture('gb-full-dry');

    const dryRes = install(REPO, ['--harness', 'grok-bot', '--grok-bot-dir', wf, '--dry-run', '--json'], env);
    expect(dryRes.status).toBe(0);
    const dryJson = JSON.parse(dryRes.stdout.trim());
    expect(dryJson.schema_version).toBe(1);
    expect(dryJson.harness).toBe('grok-bot');
    expect(dryJson.with_brain).toBe(false);
    expect(dryJson.workflows_dir).toBe(wf);
    expect(dryJson.counts.install).toBe(EXPECTED_STANDALONE);
    expect(dryJson.counts.skip).toBe(EXPECTED_REQUIRED);
    expect(dryJson.counts.error).toBe(0);
    expect(dryJson.rows.filter((r) => r.action === 'install').map((r) => r.slug).sort()).toEqual(EXPECTED_STANDALONE_SLUGS);
    expect(dryJson.rows.filter((r) => r.action === 'skip').map((r) => r.slug).sort()).toEqual(EXPECTED_REQUIRED_SLUGS);
    expect(fs.existsSync(wf)).toBe(false);
    expect(fs.existsSync(spaceHome)).toBe(false);
    expect(fs.readFileSync(path.join(env.GBRAIN_HOME, '.gbrain', 'config.json'), 'utf8')).toBe(decoyCfg);
  });

  test('real install matches --dry-run --json preview 1:1 on the same space-containing root without touching local ~/.gbrain', () => {
    const { root, spaceHome, wf, env, decoyCfg } = makeSpaceGrokBotFixture('gb-dry-vs-install');
    const src = makeMiniSource(root);

    const dryRes = install(src, ['--harness', 'grok-bot', '--grok-bot-dir', wf, '--dry-run', '--json'], env);
    expect(dryRes.status).toBe(0);
    const dryJson = JSON.parse(dryRes.stdout.trim());
    const dryInstallSlugs = dryJson.rows.filter((r) => r.action === 'install').map((r) => r.slug).sort();
    const drySkipSlugs = dryJson.rows.filter((r) => r.action === 'skip').map((r) => r.slug).sort();
    expect(dryJson.schema_version).toBe(1);
    expect(dryJson.harness).toBe('grok-bot');
    expect(dryJson.with_brain).toBe(false);
    expect(dryJson.workflows_dir).toBe(wf);
    expect(dryJson.counts.install).toBeGreaterThan(0);
    expect(dryJson.counts.skip).toBeGreaterThan(0);
    expect(dryJson.counts.error).toBe(0);
    expect(dryInstallSlugs.length).toBe(dryJson.counts.install);
    expect(drySkipSlugs.length).toBe(dryJson.counts.skip);
    expect(fs.existsSync(wf)).toBe(false);
    expect(fs.existsSync(spaceHome)).toBe(false);
    expect(fs.readFileSync(path.join(env.GBRAIN_HOME, '.gbrain', 'config.json'), 'utf8')).toBe(decoyCfg);

    const instRes = install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf], env);
    expect(instRes.status).toBe(0);

    const paths = gskillsPaths(env);
    const st = readJson(paths.state);
    expect(st.install_profile).toBe('standalone');
    expect(Object.keys(st.harnesses['grok-bot'].installed).sort()).toEqual(dryInstallSlugs);
    expect(Object.keys(st.harnesses['grok-bot'].skipped).sort()).toEqual(drySkipSlugs);
    expect(st.harnesses['grok-bot'].workflows_dir).toBe(wf);
    expect(st.harnesses['grok-bot'].rendered_for).toBe(spaceHome);
    expect(fs.readdirSync(wf).sort()).toEqual(dryInstallSlugs);

    const receipt = readJson(paths.receipt);
    expect(receipt.grok_bot.installed_count).toBe(dryJson.counts.install);
    expect(Object.keys(receipt.grok_bot.rendered_digests).sort()).toEqual(dryInstallSlugs);
    expect(fs.readFileSync(path.join(env.GBRAIN_HOME, '.gbrain', 'config.json'), 'utf8')).toBe(decoyCfg);
  });

  test('default fresh install projects the full standalone catalog under a space-containing GSKILLS_HOME, passes YAML round-trip + reverse lint, runs scripts from an unrelated cwd, and passes installed review', async () => {
    const { root, spaceHome, wf, env, decoyCfg } = makeSpaceGrokBotFixture('gb-full-install');

    const instRes = install(REPO, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf], env);
    expect(instRes.status).toBe(0);

    const paths = gskillsPaths(env);
    const st = readJson(paths.state);
    expect(st.install_profile).toBe('standalone');
    expect(Object.keys(st.harnesses['grok-bot'].installed).length).toBe(EXPECTED_STANDALONE);
    expect(Object.keys(st.harnesses['grok-bot'].installed).sort()).toEqual(EXPECTED_STANDALONE_SLUGS);
    expect(Object.keys(st.harnesses['grok-bot'].skipped).length).toBe(EXPECTED_REQUIRED);
    expect(Object.keys(st.harnesses['grok-bot'].skipped).sort()).toEqual(EXPECTED_REQUIRED_SLUGS);
    expect(st.harnesses['grok-bot'].workflows_dir).toBe(wf);
    expect(st.harnesses['grok-bot'].rendered_for).toBe(spaceHome);
    expect(fs.readFileSync(path.join(env.GBRAIN_HOME, '.gbrain', 'config.json'), 'utf8')).toBe(decoyCfg);

    // Verify receipt seals grok_bot rendered_digests
    const receipt = readJson(paths.receipt);
    expect(receipt.grok_bot.installed_count).toBe(EXPECTED_STANDALONE);
    expect(Object.keys(receipt.grok_bot.rendered_digests).length).toBe(EXPECTED_STANDALONE);

    // Verify all projected folders: no scripts/, evals/, routing-eval.jsonl; single-line description round-trips; 0 reverse lint issues
    const entries = fs.readdirSync(wf).sort();
    expect(entries.length).toBe(EXPECTED_STANDALONE);
    for (const slug of entries) {
      const dir = path.join(wf, slug);
      expect(fs.existsSync(path.join(dir, 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(dir, 'scripts'))).toBe(false);
      expect(fs.existsSync(path.join(dir, 'evals'))).toBe(false);
      expect(fs.existsSync(path.join(dir, 'routing-eval.jsonl'))).toBe(false);

      const md = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
      const fmLine = md.split('\n').find((l) => l.startsWith('description:'));
      expect(fmLine).toBeTruthy();
      expect(fmLine.startsWith('description: "')).toBe(true);
      const parsed = extractFrontmatter(md);
      const quick = parseFrontmatter(md);
      expect(parsed.present).toBe(true);
      expect(quick.description).toBe(parsed.data.description);

      const origScriptsDir = path.join(REPO, 'skills', slug, 'scripts');
      const selfScripts = new Set();
      if (fs.existsSync(origScriptsDir)) {
        const walk = (c, rel) => {
          for (const e of fs.readdirSync(c, { withFileTypes: true })) {
            const r = rel ? rel + '/' + e.name : e.name;
            if (e.isDirectory()) walk(path.join(c, e.name), r);
            else if (e.isFile()) selfScripts.add(r);
          }
        };
        walk(origScriptsDir, '');
      }
      expect(lintRenderedGrokBotFile(md, { relFile: 'SKILL.md', selfScripts })).toEqual([]);
    }

    // Spot-check double-quote descriptions + companions copied
    for (const qSlug of ['pdf-ingest', 'business-hours-lookup', 'restore-data']) {
      const srcParsed = extractFrontmatter(fs.readFileSync(path.join(REPO, 'skills', qSlug, 'SKILL.md'), 'utf8'));
      const dstParsed = extractFrontmatter(fs.readFileSync(path.join(wf, qSlug, 'SKILL.md'), 'utf8'));
      expect(dstParsed.data.description).toBe(srcParsed.data.description.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim());
      expect(Object.keys(dstParsed.data).sort()).toEqual(Object.keys(srcParsed.data).sort());
    }
    const autoSub = fs.readdirSync(path.join(REPO, 'skills', 'automate-workflow'), { withFileTypes: true }).find((e) => e.isDirectory() && !['scripts', 'evals'].includes(e.name));
    expect(autoSub).toBeTruthy();
    expect(fs.existsSync(path.join(wf, 'automate-workflow', autoSub.name))).toBe(true);
    expect(fs.existsSync(path.join(wf, 'qr-code', 'hardening.md'))).toBe(true);

    // Real Node execution from an UNRELATED empty cwd using rewritten absolute paths under space-containing GSKILLS_HOME!
    const emptyCwd = path.join(root, 'unrelated-empty-cwd');
    fs.mkdirSync(emptyCwd, { recursive: true });

    const qrMd = fs.readFileSync(path.join(wf, 'qr-code', 'SKILL.md'), 'utf8');
    const qrMatch = qrMd.match(/'([^']*\/qr-code\/scripts\/qr\.mjs)'/);
    expect(qrMatch).toBeTruthy();
    const outSvg = path.join(emptyCwd, 'out.svg');
    const qrExec = run('node', [qrMatch[1], '--svg', outSvg, 'https://example.com'], env, { cwd: emptyCwd });
    expect(qrExec.status).toBe(0);
    expect(fs.readFileSync(outSvg, 'utf8')).toContain('<svg');

    const pdfMd = fs.readFileSync(path.join(wf, 'render-pdf', 'SKILL.md'), 'utf8');
    const pdfMatch = pdfMd.match(/'([^']*\/render-pdf\/scripts\/render-pdf\.mjs)'/);
    expect(pdfMatch).toBeTruthy();
    const pdfExec = run('node', [pdfMatch[1], '--help'], env, { cwd: emptyCwd });
    expect(pdfExec.status).toBe(2);
    expect(pdfExec.out).toContain('unknown flag');
    expect(pdfExec.out).not.toContain('ERR_MODULE_NOT_FOUND');

    const rqgMd = fs.readFileSync(path.join(wf, 'report-quality-gate', 'SKILL.md'), 'utf8');
    const rqgScriptName = fs.readdirSync(path.join(REPO, 'skills', 'report-quality-gate', 'scripts')).find((f) => f.endsWith('.mjs'));
    const rqgMatch = rqgMd.match(new RegExp("'([^']*/report-quality-gate/scripts/" + rqgScriptName.replace(/\\./g, '\\\\.') + ")'"));
    expect(rqgMatch).toBeTruthy();
    const sampleReport = path.join(emptyCwd, 'report.md');
    fs.writeFileSync(sampleReport, '# Sample\n\nVerified summary with no broken links.\n');
    const rqgExec = run('node', [rqgMatch[1], sampleReport], env, { cwd: emptyCwd });
    expect(rqgExec.status).toBe(0);
    expect(JSON.parse(rqgExec.stdout).pass).toBe(true);

    // Verify gskills check --installed scans managed Grok Bot workflows and marks them bundled: true with 0 refusals!
    const unmanagedDir = path.join(wf, 'my-custom-workflow');
    fs.mkdirSync(unmanagedDir, { recursive: true });
    fs.writeFileSync(path.join(unmanagedDir, 'SKILL.md'), '---\nname: my-custom-workflow\ndescription: Custom workflow\n---\n# Custom\n');
    const rev = await reviewInstalled(env);
    const gbReviewed = rev.skills.filter((s) => s.harness === 'grok-bot');
    expect(gbReviewed.length).toBe(EXPECTED_STANDALONE);
    expect(gbReviewed.some((s) => s.name === 'my-custom-workflow')).toBe(false);
    expect(gbReviewed.filter((s) => s.verdict === 'refused')).toEqual([]);
    expect(gbReviewed.every((s) => s.bundled === true)).toBe(true);
  });

  test('default fresh install passes gskills doctor and status for the full standalone catalog under space-containing paths', () => {
    const { wf, env, decoyCfg } = makeSpaceGrokBotFixture('gb-full-diagnostics');

    const instRes = install(REPO, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf], env);
    expect(instRes.status).toBe(0);

    // Verify gskills doctor and status are clean
    const docRes = gskills(['doctor', '--json'], env);
    expect(docRes.status).toBe(0);
    const docJson = JSON.parse(docRes.stdout.trim()).doctor;
    expect(docJson.status).toBe('ok');
    expect(docJson.grok_bot.status).toBe('ok');
    expect(docJson.grok_bot.installed_count).toBe(EXPECTED_STANDALONE);

    const stRes = gskills(['status', '--json'], env);
    expect(stRes.status).toBe(0);
    const stJson = JSON.parse(stRes.stdout.trim());
    expect(stJson.harnesses['grok-bot'].installed_count).toBe(EXPECTED_STANDALONE);
    expect(stJson.effective_load['grok-bot'].available).toBe(EXPECTED_STANDALONE);
    expect(fs.readFileSync(path.join(env.GBRAIN_HOME, '.gbrain', 'config.json'), 'utf8')).toBe(decoyCfg);
  });

  test('--set narrows Grok Bot projection and --all restores all 89', () => {
    const root = testDir('gb-sets');
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    const env = makeEnv(root);

    const r1 = install(REPO, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--set', 'default'], env);
    expect(r1.status).toBe(0);
    const paths = gskillsPaths(env);
    const st1 = readJson(paths.state);
    const narrowedCount = Object.keys(st1.harnesses['grok-bot'].installed).length;
    expect(narrowedCount).toBeGreaterThan(10);
    expect(narrowedCount).toBeLessThan(EXPECTED_STANDALONE);

    const r2 = install(REPO, ['--yes', '--harness', 'grok-bot', '--all'], env);
    expect(r2.status).toBe(0);
    const st2 = readJson(paths.state);
    expect(Object.keys(st2.harnesses['grok-bot'].installed).length).toBe(EXPECTED_STANDALONE);

    // Removing one optional set from an --all / default Grok Bot install removes only that set, keeping default intact!
    const r3 = install(REPO, ['--yes', '--harness', 'grok-bot', '--remove-set', 'writing'], env);
    expect(r3.status).toBe(0);
    const st3 = readJson(paths.state);
    const afterRemove = Object.keys(st3.harnesses['grok-bot'].installed).length;
    expect(afterRemove).toBeGreaterThan(20);
    expect(afterRemove).toBeLessThan(EXPECTED_STANDALONE);
    expect('qr-code' in st3.harnesses['grok-bot'].installed).toBe(true);
  });
});

describe('Grok Bot collision guards, reserved names, symlinks, TOCTOU, and root isolation', () => {
  test('protects built-in reserved names, --grok-bot-reserved add/clear, preexisting folder/file/symlinks, and refuses unsafe relocation or env drift', () => {
    const root = testDir('gb-guards');
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    const env = makeEnv(root);
    const src = makeMiniSource(root, {
      extraSkills: {
        canvas: { skillMd: '---\nname: canvas\ndescription: Should never collide with host canvas.\n---\n# Canvas\n' },
        meetings: { skillMd: '---\nname: meetings\ndescription: Should never collide with host meetings.\n---\n# Meetings\n' },
      },
    });

    // Preexisting unmanaged entries of all 4 types
    fs.mkdirSync(path.join(wf, 'render-pdf'), { recursive: true });
    fs.writeFileSync(path.join(wf, 'render-pdf', 'SKILL.md'), 'USER_OWNED_PDF');
    fs.writeFileSync(path.join(wf, 'pdf-ingest'), 'USER_FILE');
    const outsideTarget = path.join(root, 'outside');
    fs.mkdirSync(outsideTarget, { recursive: true });
    fs.symlinkSync(outsideTarget, path.join(wf, 'report-quality-gate'));
    fs.symlinkSync(path.join(root, 'does-not-exist'), path.join(wf, 'live-state-check'));

    // Install with --grok-bot-reserved qr-code
    const r1 = install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--grok-bot-reserved', 'qr-code'], env);
    expect(r1.status).toBe(0);

    const paths = gskillsPaths(env);
    const st1 = readJson(paths.state);
    const gb1 = st1.harnesses['grok-bot'];
    expect(gb1.skipped.canvas).toBe('reserved_name');
    expect(gb1.skipped.meetings).toBe('reserved_name');
    expect(gb1.skipped['qr-code']).toBe('reserved_name');
    expect(gb1.skipped['render-pdf']).toBe('preexisting_folder');
    expect(gb1.skipped['pdf-ingest']).toBe('preexisting_folder');
    expect(gb1.skipped['report-quality-gate']).toBe('preexisting_folder');
    expect(gb1.skipped['live-state-check']).toBe('preexisting_folder');
    // Unmanaged entries untouched!
    expect(fs.readFileSync(path.join(wf, 'render-pdf', 'SKILL.md'), 'utf8')).toBe('USER_OWNED_PDF');
    expect(fs.readFileSync(path.join(wf, 'pdf-ingest'), 'utf8')).toBe('USER_FILE');
    expect(fs.lstatSync(path.join(wf, 'report-quality-gate')).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(wf, 'live-state-check')).isSymbolicLink()).toBe(true);

    // Clear extra reserved names with --grok-bot-reserved "" -> qr-code installs!
    const r2 = install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-reserved', ''], env);
    expect(r2.status).toBe(0);
    expect(fs.existsSync(path.join(wf, 'qr-code', 'SKILL.md'))).toBe(true);

    // Refuses relocating --grok-bot-dir while owned slots exist
    const wf2 = path.join(root, 'workflows-2');
    fs.mkdirSync(wf2, { recursive: true });
    const reloc = install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf2, '--json'], env);
    expect(reloc.status).not.toBe(0);
    expect(jsonError(reloc).code).toBe('GSKILLS_GROK_BOT_PATH_UNSAFE');

    // Refuses GSKILLS_GROK_BOT_DIR mismatching recorded workflows_dir
    const envDrift = install(src, ['--yes', '--harness', 'grok-bot', '--json'], { ...env, GSKILLS_GROK_BOT_DIR: wf2 });
    expect(envDrift.status).toBe(2);
    expect(jsonError(envDrift).code).toBe('GSKILLS_USAGE');

    // Refuses overlapping $GSKILLS_HOME
    const overlapEnv = makeEnv(testDir('gb-overlap'));
    const overlap = install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', path.join(gskillsPaths(overlapEnv).gskills, 'wf'), '--json'], overlapEnv);
    expect(overlap.status).not.toBe(0);
    expect(jsonError(overlap).code).toBe('GSKILLS_GROK_BOT_PATH_UNSAFE');

    // TOCTOU claimNewSlot race: if slot appears right before claim, returns preexisting_folder without overwriting
    const raceSlot = path.join(wf, 'toctou-slot');
    fs.mkdirSync(raceSlot, { recursive: true });
    fs.writeFileSync(path.join(raceSlot, 'SKILL.md'), 'CREATED_IN_RACE');
    const claim = claimNewSlot(
      raceSlot,
      { 'SKILL.md': { content: Buffer.from('NEW_CONTENT'), mode: 0o644 } },
      { rootAbs: wf, rootReal: realPath(wf) },
    );
    expect(claim.status).toBe('preexisting_folder');
    expect(fs.readFileSync(path.join(raceSlot, 'SKILL.md'), 'utf8')).toBe('CREATED_IN_RACE');

    // Nested symlink inside managed workflow -> doctor reports symlink_unsafe, sync skips without following!
    fs.symlinkSync(outsideTarget, path.join(wf, 'qr-code', 'sneaky-link'));
    const docSym = gskills(['doctor', '--json'], env);
    expect(docSym.status).not.toBe(0);
    const docSymJson = JSON.parse(docSym.stdout.trim()).doctor;
    expect(docSymJson.code).toBe('GSKILLS_DOCTOR_GROK_BOT');
    expect(docSymJson.grok_bot.problems.some((p) => p.kind === 'symlink_unsafe' && p.slug === 'qr-code')).toBe(true);
  });
});

describe('Grok Bot --with-brain remote adapter seam, fail-closed gating, redaction, and --no-with-brain', () => {
  test('mock remote gbrain launcher enforces read-only vs read+write capabilities, older-host capabilities fallback, PATH preamble, fail-closed unaudited gating, and --no-with-brain set-aside', () => {
    const root = testDir('gb-remote-gbrain');
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    const env = makeEnv(root);
    const src = makeMiniSource(root, {
      extraSkills: {
        'unaudited-brain': {
          skillMd: '---\nname: unaudited-brain\ndescription: Calls gbrain query without remote_mcp metadata.\n---\n# Unaudited\nRun gbrain query.\n',
          mode: { brain_mode: 'required' },
        },
      },
    });

    const gbRoot = path.join(root, 'remote gbrain root');
    const gbBin = path.join(gbRoot, 'bin', 'gbrain');

    // 1. Read-only remote launcher (older host: omits available_operations in whoami -> falls back to capabilities --ops)
    makeExecutable(gbBin, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'whoami') {
  console.log(JSON.stringify({ transport: 'oauth', scopes: ['read'], write_source: null, direct_write: { prefixes: ['notes/'] } }));
  process.exit(0);
}
if (args[0] === 'capabilities') {
  const opsIdx = args.indexOf('--ops');
  const ops = opsIdx >= 0 ? args[opsIdx + 1].split(',') : [];
  const ro = new Set(['query', 'search', 'get_page', 'list_pages', 'get_backlinks', 'traverse_graph', 'entity', 'resolve_slugs', 'context_pack']);
  console.log(JSON.stringify({ ops: ops.map((op) => ({ op, callable: ro.has(op) })) }));
  process.exit(0);
}
process.exit(1);
`);

    // Dry-run with --with-brain never spawns launcher and marks provisional
    const dryRo = install(src, ['--harness', 'grok-bot', '--grok-bot-dir', wf, '--with-brain', '--gbrain-root', gbRoot, '--dry-run', '--json'], env);
    expect(dryRo.status).toBe(0);
    const dryRoJson = JSON.parse(dryRo.stdout.trim());
    expect(dryRoJson.adapter.provisional).toBe(true);
    expect(dryRoJson.adapter.probe_status).toBe('not_run');

    // Live read-only install: back-catalog-check (read-only) installs; meeting-gold-standard (needs write ops) skipped; brain-export (supported: false) skipped; unaudited-brain skipped!
    const roRes = install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--with-brain', '--gbrain-root', gbRoot], env);
    expect(roRes.status).toBe(0);
    const paths = gskillsPaths(env);
    const stRo = readJson(paths.state);
    expect('back-catalog-check' in stRo.harnesses['grok-bot'].installed).toBe(true);
    expect(stRo.harnesses['grok-bot'].skipped['meeting-gold-standard']).toBe('missing_brain_ops');
    expect(stRo.harnesses['grok-bot'].skipped['brain-export']).toBe('unsupported_remote_mcp');
    expect(stRo.harnesses['grok-bot'].skipped['unaudited-brain']).toBe('unaudited_remote_mcp');

    // Verify off-PATH launcher injects PATH prepend preamble into rendered remote skill!
    const briefMd = fs.readFileSync(path.join(wf, 'back-catalog-check', 'SKILL.md'), 'utf8');
    expect(briefMd).toContain('export PATH=');
    expect(briefMd).toContain(path.join(gbRoot, 'bin'));

    // 2. Upgrade grant to full read+write -> meeting-gold-standard (requires_gbrain_cli: true) now installs!
    makeExecutable(gbBin, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'whoami') {
  console.log(JSON.stringify({
    transport: 'oauth',
    scopes: ['read', 'write'],
    write_source: 'agent',
    direct_write: { prefixes: null },
    available_operations: ['query', 'search', 'get_page', 'put_page', 'edit_page', 'append_page', 'add_timeline_entry', 'capture', 'list_pages', 'get_backlinks', 'traverse_graph', 'entity', 'resolve_slugs', 'context_pack'],
  }));
  process.exit(0);
}
process.exit(1);
`);
    const rwRes = install(src, ['--yes', '--harness', 'grok-bot', '--with-brain', '--gbrain-root', gbRoot], env);
    expect(rwRes.status).toBe(0);
    const stRw = readJson(paths.state);
    expect('meeting-gold-standard' in stRw.harnesses['grok-bot'].installed).toBe(true);

    // 3. Edit meeting-gold-standard locally, leave back-catalog-check unedited, then run --no-with-brain!
    fs.appendFileSync(path.join(wf, 'meeting-gold-standard', 'SKILL.md'), '\n<!-- MY_REMOTE_EDIT -->\n');
    const offRes = install(src, ['--yes', '--harness', 'grok-bot', '--no-with-brain'], env);
    expect(offRes.status).toBe(0);
    // Unedited back-catalog-check removed from workflows/
    expect(fs.existsSync(path.join(wf, 'back-catalog-check'))).toBe(false);
    // Locally edited meeting-gold-standard moved out of workflows/ into set-aside/grok-bot/!
    expect(fs.existsSync(path.join(wf, 'meeting-gold-standard'))).toBe(false);
    const asideMd = path.join(paths.gskills, 'set-aside', 'grok-bot', 'meeting-gold-standard', 'SKILL.md');
    expect(fs.existsSync(asideMd)).toBe(true);
    expect(fs.readFileSync(asideMd, 'utf8')).toContain('MY_REMOTE_EDIT');

    // 4. Re-enable --with-brain, edit again, and withdraw a second time -> BOTH edits preserved!
    expect(install(src, ['--yes', '--harness', 'grok-bot', '--with-brain', '--gbrain-root', gbRoot], env).status).toBe(0);
    fs.appendFileSync(path.join(wf, 'meeting-gold-standard', 'SKILL.md'), '\n<!-- SECOND_REMOTE_EDIT -->\n');
    expect(install(src, ['--yes', '--harness', 'grok-bot', '--no-with-brain'], env).status).toBe(0);
    const asideEntries = fs.readdirSync(path.join(paths.gskills, 'set-aside', 'grok-bot')).filter((n) => n.startsWith('meeting-gold-standard'));
    expect(asideEntries.length).toBe(2);
    const allAsideTexts = asideEntries.map((n) => fs.readFileSync(path.join(paths.gskills, 'set-aside', 'grok-bot', n, 'SKILL.md'), 'utf8'));
    expect(allAsideTexts.some((t) => t.includes('MY_REMOTE_EDIT'))).toBe(true);
    expect(allAsideTexts.some((t) => t.includes('SECOND_REMOTE_EDIT'))).toBe(true);
  });

  test('mock --brain-bridge skips CLI-spawning skills and never leaks tokens/URLs on probe failure', () => {
    const root = testDir('gb-bridge');
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    const env = makeEnv(root);
    const src = makeMiniSource(root);

    const okBridge = makeExecutable(path.join(root, 'bin', 'ok-bridge'), `#!/usr/bin/env node
console.log(JSON.stringify({
  transport: 'oauth',
  scopes: ['read', 'write'],
  write_source: 'agent',
  direct_write: { prefixes: null },
  available_operations: ['query', 'search', 'get_page', 'put_page', 'edit_page', 'append_page', 'add_timeline_entry', 'capture', 'list_pages', 'get_backlinks'],
}));
`);
    const rOk = install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--with-brain', '--brain-bridge', okBridge], env);
    expect(rOk.status).toBe(0);
    const paths = gskillsPaths(env);
    const st = readJson(paths.state);
    // back-catalog-check (requires_gbrain_cli: false) installs with bridge preamble; meeting-gold-standard (requires_gbrain_cli: true) is skipped!
    expect('back-catalog-check' in st.harnesses['grok-bot'].installed).toBe(true);
    expect(st.harnesses['grok-bot'].skipped['meeting-gold-standard']).toBe('requires_gbrain_cli_for_scripts');
    expect(fs.readFileSync(path.join(wf, 'back-catalog-check', 'SKILL.md'), 'utf8')).toContain(okBridge);

    // Failing bridge emitting secret token & credentialed URL on stdout/stderr -> ZERO leakage in stderr, JSON, or traces!
    const secretTok = 'gh' + 'p_SecretToken999888777666555444333222111';
    const secretUrl = 'https://alice:TopSecretPass@remote.example.test/mcp?api_key=leak987654321';
    const badBridge = makeExecutable(path.join(root, 'bin', 'bad-bridge'), `#!/usr/bin/env node
process.stderr.write('Auth error ${secretTok} at ${secretUrl}\\n');
process.stdout.write('stdout ${secretTok}\\n');
process.exit(17);
`);
    const root2 = testDir('gb-bridge-fail');
    const wf2 = path.join(root2, 'workflows');
    fs.mkdirSync(wf2, { recursive: true });
    const env2 = makeEnv(root2);
    const rBad = install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf2, '--with-brain', '--brain-bridge', badBridge, '--json'], env2);
    expect(rBad.status).not.toBe(0);
    const err = jsonError(rBad);
    expect(err.code).toBe('GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE');
    expect(err.context.exit_code).toBe(17);
    expect(rBad.out).not.toContain(secretTok);
    expect(rBad.out).not.toContain('TopSecretPass');
    expect(rBad.out).not.toContain('leak987654321');
    const tracesDir = gskillsPaths(env2).traces;
    if (fs.existsSync(tracesDir)) {
      for (const f of fs.readdirSync(tracesDir)) {
        const txt = fs.readFileSync(path.join(tracesDir, f), 'utf8');
        expect(txt).not.toContain(secretTok);
        expect(txt).not.toContain('TopSecretPass');
      }
    }
  });
});

describe('Grok Bot Day-2 lifecycle: skills off/on, --take-upstream-skill, doctor, rollback/crash-intent, uninstall partial+full+dry-run, and mixed-harness coexistence', () => {
  test('skills off/on digest guard + re-render, --take-upstream-skill on edited workflow, doctor mismatch codes, and uninstall --dry-run + scoped detach + full uninstall keepDir', () => {
    const root = testDir('gb-lifecycle');
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    const env = makeEnv(root);
    const src = makeMiniSource(root);

    expect(install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf], env).status).toBe(0);
    const paths = gskillsPaths(env);

    // 1. Local edit to qr-code -> doctor flags edited (non-zero), skills off refuses (GSKILLS_MINE_COPIES_DIFFER)
    fs.appendFileSync(path.join(wf, 'qr-code', 'SKILL.md'), '\n<!-- LOCAL_QR_EDIT -->\n');
    const docEdit = gskills(['doctor', '--json'], env);
    expect(docEdit.status).not.toBe(0);
    expect(JSON.parse(docEdit.stdout.trim()).doctor.code).toBe('GSKILLS_DOCTOR_GROK_BOT');

    const offEdit = gskills(['skills', 'off', 'qr-code', '--json'], env);
    expect(offEdit.status).not.toBe(0);
    expect(jsonError(offEdit).code).toBe('GSKILLS_MINE_COPIES_DIFFER');
    expect(fs.existsSync(path.join(wf, 'qr-code', 'SKILL.md'))).toBe(true);

    // 2. --take-upstream-skill qr-code replaces local edit cleanly
    const takeUp = install(src, ['--yes', '--harness', 'grok-bot', '--take-upstream-skill', 'qr-code'], env);
    expect(takeUp.status).toBe(0);
    expect(fs.readFileSync(path.join(wf, 'qr-code', 'SKILL.md'), 'utf8')).not.toContain('LOCAL_QR_EDIT');

    // 3. skills off / on on unedited qr-code removes then re-renders (with rewritten abs paths, never raw copy!)
    const offOk = gskills(['skills', 'off', 'qr-code', '--json'], env);
    expect(offOk.status).toBe(0);
    expect(fs.existsSync(path.join(wf, 'qr-code'))).toBe(false);
    const onOk = gskills(['skills', 'on', 'qr-code', '--json'], env);
    expect(onOk.status).toBe(0);
    expect(fs.existsSync(path.join(wf, 'qr-code', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(wf, 'qr-code', 'scripts'))).toBe(false);
    expect(fs.readFileSync(path.join(wf, 'qr-code', 'SKILL.md'), 'utf8')).toContain(paths.skills);
    expect(gskills(['doctor', '--json'], env).status).toBe(0);

    // 4. Uninstall unknown flag rejected before locks; --dry-run previews without modifying anything
    const badUn = gskills(['uninstall', '--bogus-flag', '--json'], env);
    expect(badUn.status).toBe(2);
    expect(jsonError(badUn).code).toBe('GSKILLS_USAGE');

    fs.appendFileSync(path.join(wf, 'render-pdf', 'SKILL.md'), '\n<!-- EDITED_PDF -->\n');
    fs.mkdirSync(path.join(wf, 'my-unmanaged'), { recursive: true });
    fs.writeFileSync(path.join(wf, 'my-unmanaged', 'SKILL.md'), 'UNMANAGED');

    const dryPart = gskills(['uninstall', '--harness', 'grok-bot', '--dry-run', '--json'], env);
    expect(dryPart.status).toBe(0);
    const dryPartJson = JSON.parse(dryPart.stdout.trim());
    expect(dryPartJson.mode).toBe('partial');
    expect(dryPartJson.would_remove_gskills_home).toBe(false);
    expect(dryPartJson.grok_bot.would_keep_edited).toContain('render-pdf');
    expect(dryPartJson.grok_bot.would_remove).toContain('qr-code');
    expect(fs.existsSync(path.join(wf, 'qr-code'))).toBe(true);

    // 5. Scoped detach when grok-bot is the ONLY harness: removes unedited, preserves edited & unmanaged & ~/.gskills!
    const partUn = gskills(['uninstall', '--harness', 'grok-bot', '--yes'], env);
    expect(partUn.status).toBe(0);
    expect(fs.existsSync(path.join(wf, 'qr-code'))).toBe(false);
    expect(fs.readFileSync(path.join(wf, 'render-pdf', 'SKILL.md'), 'utf8')).toContain('EDITED_PDF');
    expect(fs.readFileSync(path.join(wf, 'my-unmanaged', 'SKILL.md'), 'utf8')).toBe('UNMANAGED');
    expect(fs.existsSync(paths.gskills)).toBe(true);
    const stAfterPart = readJson(paths.state);
    expect(stAfterPart.harnesses['grok-bot']).toBeUndefined();
    const recAfterPart = readJson(paths.receipt);
    expect(recAfterPart.grok_bot).toBeUndefined();

    // 6. Re-install, edit qr-code, then full gskills uninstall --yes moves edited workflow to keepDir/grok-bot/qr-code!
    fs.rmSync(path.join(wf, 'render-pdf'), { recursive: true, force: true });
    expect(install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf], env).status).toBe(0);
    fs.appendFileSync(path.join(wf, 'qr-code', 'SKILL.md'), '\n<!-- FULL_UNINSTALL_EDIT -->\n');
    const fullUn = gskills(['uninstall', '--yes'], env);
    expect(fullUn.status).toBe(0);
    expect(fs.existsSync(path.join(wf, 'qr-code'))).toBe(false);
    expect(fs.existsSync(path.join(wf, 'render-pdf'))).toBe(false);
    expect(fs.readFileSync(path.join(wf, 'my-unmanaged', 'SKILL.md'), 'utf8')).toBe('UNMANAGED');
    const keptDirs = fs.readdirSync(env.HOME).filter((n) => n.startsWith('gskills-kept-'));
    expect(keptDirs.length).toBeGreaterThan(0);
    const preserved = path.join(env.HOME, keptDirs[0], 'grok-bot', 'qr-code', 'SKILL.md');
    expect(fs.existsSync(preserved)).toBe(true);
    expect(fs.readFileSync(preserved, 'utf8')).toContain('FULL_UNINSTALL_EDIT');
  });

  test('mid-removal detachGrokBot failure returns remainingRecord for idempotent pending_detach retry', () => {
    const root = testDir('gb-detach-retry');
    const wf = path.join(root, 'workflows');
    const s1 = path.join(wf, 'alpha');
    const s2 = path.join(wf, 'beta');
    fs.mkdirSync(s1, { recursive: true });
    fs.mkdirSync(s2, { recursive: true });
    fs.writeFileSync(path.join(s1, 'SKILL.md'), 'A');
    fs.writeFileSync(path.join(s2, 'SKILL.md'), 'B');
    const d1 = folderInventoryDigest(s1).digest;
    const d2 = folderInventoryDigest(s2).digest;
    const rec = {
      workflows_dir: wf,
      workflows_dir_real: realPath(wf),
      installed: {
        alpha: { rendered_digest: d1 },
        beta: { rendered_digest: d2 },
      },
    };
    let calls = 0;
    const failSecond = (dest, opts) => {
      calls++;
      if (calls === 2) return { status: 'failed', error: new Error('EACCES simulated') };
      fs.rmSync(dest, { recursive: true, force: true });
      return { status: 'removed' };
    };
    const r1 = detachGrokBot(rec, { removeSlotFn: failSecond });
    expect(r1.ok).toBe(false);
    expect(r1.removed.map((x) => x.slug)).toEqual(['alpha']);
    expect(r1.failed.map((x) => x.slug)).toEqual(['beta']);
    expect(Object.keys(r1.remainingRecord.installed)).toEqual(['beta']);

    const r2 = detachGrokBot(r1.remainingRecord);
    expect(r2.ok).toBe(true);
    expect(r2.removed.map((x) => x.slug)).toEqual(['beta']);
    expect(fs.existsSync(s2)).toBe(false);
  });

  test('rollback never creates .gskills-restore-* inside workflows_dir and refuses to clobber post-crash user edits without --force', () => {
    const root = testDir('gb-crash-intent');
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    const env = makeEnv(root);
    const paths = gskillsPaths(env);
    fs.mkdirSync(paths.gskills, { recursive: true });

    const slot = path.join(wf, 'qr-code');
    fs.mkdirSync(slot, { recursive: true });
    fs.writeFileSync(path.join(slot, 'SKILL.md'), 'BEFORE_CONTENT');
    const beforeDigest = folderInventoryDigest(slot).digest;

    const j = Journal.open(paths, { argv: ['--harness', 'grok-bot'] });
    j.touch(slot, { externalRestoreParent: path.dirname(wf) });

    // Simulate crash right after writing prepared folder_host_intents via onBeforeSwap
    let crashed = false;
    try {
      atomicReplaceSlot(
        slot,
        { 'SKILL.md': { content: Buffer.from('AFTER_CONTENT'), mode: 0o644 } },
        {
          rootAbs: wf,
          rootReal: realPath(wf),
          fallbackStageParent: paths.gskills,
          expectedBeforeDigest: beforeDigest,
          journal: j,
          slug: 'qr-code',
          onBeforeSwap: () => { throw new Error('SIMULATED_MID_SWAP_CRASH'); },
        },
      );
    } catch (e) {
      crashed = e.message === 'SIMULATED_MID_SWAP_CRASH';
    }
    expect(crashed).toBe(true);
    // Zero leftover staging entries inside workflows_dir!
    expect(fs.readdirSync(wf)).toEqual(['qr-code']);

    // User edits qr-code AFTER the crash
    fs.writeFileSync(path.join(slot, 'SKILL.md'), 'POST_CRASH_USER_EDIT');
    j.fail(new Error('crash'));

    // Rollback without --force MUST refuse to clobber POST_CRASH_USER_EDIT!
    let rbErr = null;
    try { rollback(paths, { force: false }); } catch (e) { rbErr = e; }
    expect(rbErr?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(fs.readFileSync(path.join(slot, 'SKILL.md'), 'utf8')).toBe('POST_CRASH_USER_EDIT');

    // Rollback with --force restores BEFORE_CONTENT without creating .gskills-restore-* inside workflows_dir!
    rollback(paths, { force: true });
    expect(fs.readFileSync(path.join(slot, 'SKILL.md'), 'utf8')).toBe('BEFORE_CONTENT');
    expect(fs.readdirSync(wf)).toEqual(['qr-code']);

    // Foreign workflow appearing during exclusive claim is untouched by subsequent rollback
    const foreignSlot = path.join(wf, 'foreign-race');
    const j2 = Journal.open(paths, { argv: ['--harness', 'grok-bot'] });
    j2.touch(foreignSlot, { externalRestoreParent: path.dirname(wf) });
    fs.mkdirSync(foreignSlot, { recursive: true });
    fs.writeFileSync(path.join(foreignSlot, 'SKILL.md'), 'FOREIGN_OWNED');
    const raceClaim = claimNewSlot(foreignSlot, { 'SKILL.md': { content: Buffer.from('OURS'), mode: 0o644 } }, { rootAbs: wf, rootReal: realPath(wf) });
    expect(raceClaim.status).toBe('preexisting_folder');
    j2.untouch(foreignSlot);
    j2.finish();
    rollback(paths, { force: false });
    expect(fs.readFileSync(path.join(foreignSlot, 'SKILL.md'), 'utf8')).toBe('FOREIGN_OWNED');
  });

  test('mixed-harness coexistence: Codex (--set default) + Grok Bot projects all 89 workflows resolving backing scripts via paths.skills and paths.app', () => {
    const root = testDir('gb-mixed');
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    const shim = shimBin(root, { codex: 'echo "codex-cli 0.172.0"' });
    const env = makeEnv(root, { PATH: shim + ':' + makeEnv(root).PATH });

    // 1. Fresh Codex install with --set default
    const c1 = install(REPO, ['--yes', '--harness', 'codex', '--set', 'default'], env);
    expect(c1.status).toBe(0);

    // 2. Co-install Grok Bot alongside Codex (without narrowing grok-bot!)
    const c2 = install(REPO, ['--yes', '--harness', 'codex,grok-bot', '--grok-bot-dir', wf], env);
    expect(c2.status).toBe(0);

    const paths = gskillsPaths(env);
    const st = readJson(paths.state);
    expect(Object.keys(st.harnesses).sort()).toEqual(['codex', 'grok-bot']);
    expect(Object.keys(st.harnesses['grok-bot'].installed).length).toBe(EXPECTED_STANDALONE);
    // Codex paths.skills holds only default set (< 89), while Grok Bot holds all 89 and resolves non-default skills via paths.app/skills/<slug>!
    const codexCount = Object.keys(st.skills).length;
    expect(codexCount).toBeLessThan(EXPECTED_STANDALONE);
    const appBackedSlug = Object.keys(st.harnesses['grok-bot'].installed).find((s) => !(s in st.skills) && fs.existsSync(path.join(REPO, 'skills', s, 'scripts')));
    expect(appBackedSlug).toBeTruthy();
    const renderedMd = fs.readFileSync(path.join(wf, appBackedSlug, 'SKILL.md'), 'utf8');
    expect(renderedMd).toContain(path.join(paths.app, 'skills', appBackedSlug, 'scripts'));

    // skills off / on works on that paths.app-backed grok-bot-only slug without polluting paths.skills!
    expect(gskills(['skills', 'off', appBackedSlug, '--json'], env).status).toBe(0);
    expect(fs.existsSync(path.join(wf, appBackedSlug))).toBe(false);
    expect(gskills(['skills', 'on', appBackedSlug, '--json'], env).status).toBe(0);
    expect(fs.existsSync(path.join(wf, appBackedSlug, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(paths.skills, appBackedSlug))).toBe(false);
    expect(gskills(['doctor', '--json'], env).status).toBe(0);
  });

  test('ensureGbrain scope regression: grok and muse with a configured GBrain still install gbrain profile', () => {
    for (const h of ['grok', 'muse']) {
      const root = testDir('gb-gbrain-scope-' + h);
      const shim = shimBin(root, {
        [h]: 'echo "' + h + ' 1.0.0"',
        gbrain: [
          'if [ "$1" = "--version" ]; then echo "gbrain 0.60.849.0"; exit 0; fi',
          'if [ "$1" = "skills" ] && [ "$2" = "index" ]; then exit 0; fi',
          'echo "{}"',
        ].join('\n'),
      });
      const env = makeEnv(root, { PATH: shim + ':' + makeEnv(root).PATH });
      const paths = gskillsPaths(env);
      fs.mkdirSync(paths.gbrainDir, { recursive: true });
      fs.writeFileSync(paths.gbrainConfig, JSON.stringify({ engine: 'pglite' }));
      const src = makeMiniSource(root);
      const r = install(src, ['--harness', h, '--yes', '--dry-run'], env);
      expect(r.status, r.out).toBe(0);
      expect(r.out).not.toContain('available with gskills link-brain');
      expect(r.out).toContain('copy 3 skills into');
    }
  });

  test('partial Grok Bot apply + --resume adopts claimed slots and finishes partial mkdir slots without orphaning', () => {
    const root = testDir('gb-resume-partial');
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    const env = makeEnv(root);
    const paths = gskillsPaths(env);
    const src = makeMiniSource(root);

    // First install cleanly to get paths.app/paths.skills, then simulate a crashed fresh grok-bot-sync
    const r0 = install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf], env);
    expect(r0.status, r0.out).toBe(0);
    const st0 = readJson(paths.state);
    const slugs = Object.keys(st0.harnesses['grok-bot'].installed).sort();
    expect(slugs.length).toBeGreaterThanOrEqual(2);
    const [claimedSlug, partialSlug] = slugs;
    const claimedDigest = st0.harnesses['grok-bot'].installed[claimedSlug].rendered_digest;

    // Roll back state.harnesses['grok-bot'].installed to empty (pre-step state), leave claimedSlug fully written,
    // leave partialSlug as an empty mkdir (mid-claimNewSlot crash), and mark journal as failed at grok-bot-sync.
    for (const s of slugs.slice(2)) fs.rmSync(path.join(wf, s), { recursive: true, force: true });
    fs.rmSync(path.join(wf, partialSlug), { recursive: true, force: true });
    fs.mkdirSync(path.join(wf, partialSlug), { recursive: true });

    const preCrashState = { ...st0, harnesses: { 'grok-bot': { ...st0.harnesses['grok-bot'], installed: {}, skipped: {}, status: 'pending' } } };
    fs.writeFileSync(paths.state, JSON.stringify(preCrashState, null, 2));
    const j = readJson(paths.journal);
    j.status = 'failed';
    j.failed_step = 'grok-bot-sync';
    j.steps = (j.steps || []).filter((s) => s !== 'grok-bot-sync');
    j.folder_host_intents = {
      [claimedSlug]: { slug: claimedSlug, dest: path.join(wf, claimedSlug), kind: 'install', desired_digest: claimedDigest, state: 'claimed' },
      [partialSlug]: { slug: partialSlug, dest: path.join(wf, partialSlug), kind: 'install', desired_digest: 'partial', state: 'claiming' },
    };
    fs.writeFileSync(paths.journal, JSON.stringify(j, null, 2));

    // Resume must adopt claimedSlug AND finish partialSlug (neither classified as preexisting_folder!)
    const resumed = install(src, ['--resume', '--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf], env);
    expect(resumed.status, resumed.out).toBe(0);
    const stAfter = readJson(paths.state);
    expect(stAfter.harnesses['grok-bot'].installed[claimedSlug]).toBeTruthy();
    expect(stAfter.harnesses['grok-bot'].installed[partialSlug]).toBeTruthy();
    expect(fs.existsSync(path.join(wf, partialSlug, 'SKILL.md'))).toBe(true);
    expect(stAfter.harnesses['grok-bot'].skipped?.[claimedSlug]).toBeUndefined();
    expect(stAfter.harnesses['grok-bot'].skipped?.[partialSlug]).toBeUndefined();

    // Full uninstall cleans up every adopted & resumed workflow with zero orphans left behind
    const un = gskills(['uninstall', '--yes'], env);
    expect(un.status, un.out).toBe(0);
    expect(fs.readdirSync(wf)).toEqual([]);
  });

  test('ambient GBRAIN_BIN env does not override --brain-bridge, and repeated set-aside preview matches suffixed apply path', () => {
    const root = testDir('gb-bridge-aside');
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    const src = makeMiniSource(root);
    const bridge = makeExecutable(path.join(root, 'bin', 'my-bridge'), [
      '#!/usr/bin/env node',
      'console.log(JSON.stringify({',
      '  transport: "oauth",',
      '  scopes: ["read", "write"],',
      '  write_source: "agent",',
      '  direct_write: { prefixes: null },',
      '  available_operations: ["query", "search", "get_page", "list_pages", "get_backlinks"],',
      '}));',
    ].join('\n') + '\n');
    const bogusGbrain = makeExecutable(path.join(root, 'bin', 'bogus-gbrain'), '#!/bin/sh\nexit 1\n');

    const env = makeEnv(root, { GBRAIN_BIN: bogusGbrain });
    const r1 = install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--with-brain', '--brain-bridge', bridge], env);
    expect(r1.status, r1.out).toBe(0);
    const paths = gskillsPaths(env);
    const st = readJson(paths.state);
    expect(st.harnesses['grok-bot'].brain_adapter).toBe('mcp-bridge');
    expect(st.harnesses['grok-bot'].brain_bridge).toBe(bridge);

    // Edit one remote workflow, withdraw once (creates base set-aside), re-enable, edit again, preview dry-run -> must show suffixed path!
    const remoteSlug = Object.keys(st.harnesses['grok-bot'].installed).find((s) => st.harnesses['grok-bot'].installed[s].brain_mode === 'required');
    expect(remoteSlug).toBeTruthy();
    fs.appendFileSync(path.join(wf, remoteSlug, 'SKILL.md'), '\n<!-- first edit -->\n');
    expect(install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--no-with-brain'], env).status).toBe(0);
    expect(fs.existsSync(path.join(paths.gskills, 'set-aside', 'grok-bot', remoteSlug, 'SKILL.md'))).toBe(true);

    // Re-enable, edit again, dry-run withdraw -> preview path must be suffixed (not colliding with base set-aside!)
    expect(install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--with-brain', '--brain-bridge', bridge], env).status).toBe(0);
    fs.appendFileSync(path.join(wf, remoteSlug, 'SKILL.md'), '\n<!-- second edit -->\n');
    const dry2 = install(src, ['--harness', 'grok-bot', '--grok-bot-dir', wf, '--no-with-brain', '--dry-run', '--json'], env);
    expect(dry2.status, dry2.out).toBe(0);
    const dryRow = JSON.parse(dry2.stdout).rows.find((r) => r.slug === remoteSlug);
    expect(dryRow.action).toBe('set_aside_edited');
    expect(dryRow.detail).toMatch(new RegExp(remoteSlug + '-\\d{4}-'));
    expect(install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--no-with-brain'], env).status).toBe(0);
    const asideEntries = fs.readdirSync(path.join(paths.gskills, 'set-aside', 'grok-bot')).filter((n) => n.startsWith(remoteSlug));
    expect(asideEntries.length).toBe(2);
  });

  test('scoped detach of sole grok-bot harness refuses silent auto-detect on subsequent bare install, and sync does not mkdir unmounted workflows parent', () => {
    const root = testDir('gb-detach-and-sync');
    const mountParent = path.join(root, 'agent-data');
    const wf = path.join(mountParent, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    const shim = shimBin(root, { codex: 'echo "codex-cli 0.172.0"' });
    const env = makeEnv(root, { PATH: shim + ':' + makeEnv(root).PATH });
    const src = makeMiniSource(root);

    // 1. Install sole grok-bot harness
    expect(install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf], env).status).toBe(0);
    // Simulate unmounted agent-data parent: install without --grok-bot-dir (how sync runs) must fail closed with GSKILLS_GROK_BOT_DIR_MISSING
    fs.rmSync(mountParent, { recursive: true, force: true });
    const unmounted = install(src, ['--yes', '--harness', 'grok-bot', '--json'], env);
    expect(unmounted.status).not.toBe(0);
    const parseErr = (r) => {
      const obj = JSON.parse((r.stderr || r.stdout).trim().split('\n').pop());
      return obj.error ?? obj;
    };
    expect(parseErr(unmounted).code).toBe('GSKILLS_GROK_BOT_DIR_MISSING');
    expect(fs.existsSync(mountParent)).toBe(false);

    // Restore mount and detach sole grok-bot harness via scoped uninstall
    fs.mkdirSync(wf, { recursive: true });
    expect(install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf], env).status).toBe(0);
    const det = gskills(['uninstall', '--harness', 'grok-bot', '--yes'], env);
    expect(det.status, det.out).toBe(0);
    expect(readJson(gskillsPaths(env).state).all_harnesses_detached).toBe(true);

    // Bare install without --harness must refuse auto-detecting codex!
    const bare = install(src, ['--yes', '--json'], env);
    expect(bare.status).toBe(2);
    const bareErr = parseErr(bare);
    expect(bareErr.code).toBe('GSKILLS_USAGE');
    expect(bareErr.message).toContain('detached');
  });

  test('security & crash invariants: rollback guards claimed intent edits, renderer rejects source symlinks, null digest refuses delete, --gbrain-bin validates basename, transport never leaks, doctor flags failed status, and narrowing detaches grok-bot', () => {
    const root = testDir('gb-hardening');
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    const env = makeEnv(root);
    const paths = gskillsPaths(env);

    // 1. Rollback without --force refuses deleting a claimed install slot edited after crash
    const slot = path.join(wf, 'qr-code');
    const j = Journal.open(paths, { argv: ['--harness', 'grok-bot'] });
    j.touch(slot, { externalRestoreParent: path.dirname(wf) });
    const cl = claimNewSlot(slot, { 'SKILL.md': { content: Buffer.from('CLAIMED_ORIG'), mode: 0o644 } }, { rootAbs: wf, rootReal: realPath(wf) });
    j.data.folder_host_intents = { 'qr-code': { slug: 'qr-code', dest: path.resolve(slot), kind: 'install', desired_digest: cl.digest, state: 'claimed' } };
    j.fail(new Error('crash before stamp'));
    fs.writeFileSync(path.join(slot, 'SKILL.md'), 'POST_CRASH_EDIT');
    let rbErr = null;
    try { rollback(paths, { force: false }); } catch (e) { rbErr = e; }
    expect(rbErr?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(fs.readFileSync(path.join(slot, 'SKILL.md'), 'utf8')).toBe('POST_CRASH_EDIT');
    rollback(paths, { force: true });
    expect(fs.existsSync(slot)).toBe(false);

    // 2. removeManagedSlotIfUnedited refuses deleting when expectedDigest is null
    fs.mkdirSync(slot, { recursive: true });
    fs.writeFileSync(path.join(slot, 'SKILL.md'), 'UNVERIFIABLE');
    const nullRm = removeManagedSlotIfUnedited(slot, { rootAbs: wf, rootReal: realPath(wf), expectedDigest: null });
    expect(nullRm.status).toBe('kept_edited');
    expect(fs.existsSync(path.join(slot, 'SKILL.md'))).toBe(true);
    fs.rmSync(slot, { recursive: true, force: true });

    // 3. Renderer refuses symlinks inside source skill tree
    const secretFile = path.join(root, 'private.txt');
    fs.writeFileSync(secretFile, 'PRIVATE_BYTES');
    const srcSym = makeMiniSource(root);
    fs.symlinkSync(secretFile, path.join(srcSym, 'skills', 'qr-code', 'leak.md'));
    const symRun = install(srcSym, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--json'], env);
    expect(symRun.status).not.toBe(0);
    const symErrObj = JSON.parse((symRun.stderr || symRun.stdout).trim().split('\n').pop());
    expect((symErrObj.error ?? symErrObj).code).toBe('GSKILLS_GROK_BOT_RENDER_FAILED');

    // 4. --gbrain-bin rejects non-gbrain basenames & redacts unsupported transport values
    const badNameBin = makeExecutable(path.join(root, 'bin', 'remote-brain'), '#!/bin/sh\necho "{}"\n');
    const badNameRun = install(makeMiniSource(root), ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--with-brain', '--gbrain-bin', badNameBin, '--json'], env);
    expect(badNameRun.status).not.toBe(0);
    const badNameErr = JSON.parse((badNameRun.stderr || badNameRun.stdout).trim().split('\n').pop());
    expect((badNameErr.error ?? badNameErr).context?.reason).toBe('unsupported_launcher_name');

    const leakSecret = 'https://user:SuperSecretPass99@example.invalid/mcp';
    const leakBin = makeExecutable(path.join(root, 'bin', 'gbrain'), '#!/usr/bin/env node\nconsole.log(JSON.stringify({ transport: ' + JSON.stringify(leakSecret) + ' }));\n');
    const leakRun = install(makeMiniSource(root), ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--with-brain', '--gbrain-bin', leakBin, '--json'], env);
    expect(leakRun.status).not.toBe(0);
    expect(leakRun.out).not.toContain('SuperSecretPass99');

    // 5. inspectGrokBotHealth flags status: 'failed'
    const health = inspectGrokBotHealth(paths, { harnesses: { 'grok-bot': { status: 'failed', last_error: 'GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE', workflows_dir: wf, workflows_dir_real: realPath(wf), installed: {} } } });
    expect(health.status).toBe('mismatch');
    expect(health.problems.some((p) => p.kind === 'sync_failed')).toBe(true);

    // 6. Narrowing a mixed install (codex,grok-bot -> codex) detaches grok-bot workflows instead of orphaning them
    const root2 = testDir('gb-narrow');
    const wf2 = path.join(root2, 'workflows');
    fs.mkdirSync(wf2, { recursive: true });
    const shim2 = shimBin(root2, { codex: 'echo "codex-cli 0.172.0"' });
    const env2 = makeEnv(root2, { PATH: shim2 + ':' + makeEnv(root2).PATH });
    const src2 = makeMiniSource(root2);
    expect(install(src2, ['--yes', '--harness', 'codex,grok-bot', '--grok-bot-dir', wf2], env2).status).toBe(0);
    expect(fs.existsSync(path.join(wf2, 'qr-code', 'SKILL.md'))).toBe(true);
    const narrow = install(src2, ['--yes', '--harness', 'codex'], env2);
    expect(narrow.status, narrow.out).toBe(0);
    expect(fs.existsSync(path.join(wf2, 'qr-code'))).toBe(false);
    expect(readJson(gskillsPaths(env2).state).harnesses['grok-bot']).toBeUndefined();
  });

  test('Pass-3 hardening regressions: bridge transport allowlist, --gbrain-root > GBRAIN_BIN, always-bound PATH prepend, committed intent rollback, desiredDigest concurrent-file protection, scoped detach -> full uninstall preservation, doctor same-commit fix hint, lstat unmanaged collision fast-path, skills on gbDir scoping, and uninstall help', () => {
    const { inventoryDigestFromFilesMap } = require('../../lib/install/folder-host.mjs');
    const root = testDir('gb-pass3-hardening');
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    const env = makeEnv(root);
    const paths = gskillsPaths(env);
    const src = makeMiniSource(root);

    // 1. Bridge whoami allowlists known transport labels and never echoes untrusted transport strings
    const badTransportBridge = makeExecutable(
      path.join(root, 'bin', 'bad-bridge'),
      '#!/usr/bin/env node\nconsole.log(JSON.stringify({ transport: "untrusted-secret-transport-999", available_operations: ["query"] }));\n',
    );
    const badTrRun = install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--with-brain', '--brain-bridge', badTransportBridge, '--json'], env);
    expect(badTrRun.status).not.toBe(0);
    expect(badTrRun.out).not.toContain('untrusted-secret-transport-999');

    const badPayloadBridge = makeExecutable(
      path.join(root, 'bin', 'empty-bridge'),
      '#!/usr/bin/env node\nconsole.log(JSON.stringify({ transport: "oauth" }));\n',
    );
    const badPayRun = install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--with-brain', '--brain-bridge', badPayloadBridge, '--json'], env);
    expect(badPayRun.status).not.toBe(0);
    const badPayErr = JSON.parse((badPayRun.stderr || badPayRun.stdout).trim().split('\n').pop());
    expect((badPayErr.error ?? badPayErr).context?.transport).toBeUndefined();

    // 2. Explicit CLI --gbrain-root resolves before ambient env GBRAIN_BIN, AND PATH prepend is ALWAYS bound even when launcher is first on installer PATH
    const goodRoot = path.join(root, 'good-gbrain-root');
    const goodBin = makeExecutable(
      path.join(goodRoot, 'bin', 'gbrain'),
      '#!/usr/bin/env node\nconsole.log(JSON.stringify({ transport: "oauth", scopes: ["read"], write_source: null, available_operations: ["query", "search", "get_page", "list_pages", "entity"] }));\n',
    );
    const decoyBin = makeExecutable(
      path.join(root, 'decoy', 'gbrain'),
      '#!/bin/sh\nexit 99\n',
    );
    const envWithBoth = {
      ...env,
      GBRAIN_BIN: decoyBin,
      PATH: path.dirname(goodBin) + ':' + env.PATH,
    };
    const rootWins = install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--with-brain', '--gbrain-root', goodRoot], envWithBoth);
    expect(rootWins.status, rootWins.out).toBe(0);
    const stRootWins = readJson(paths.state);
    expect(stRootWins.harnesses['grok-bot'].gbrain_bin).toBe(goodBin);
    // Even though path.dirname(goodBin) was first on installer PATH, rendered remote workflow STILL binds export PATH=<dir>:"$PATH"
    const renderedRemote = fs.readFileSync(path.join(wf, 'back-catalog-check', 'SKILL.md'), 'utf8');
    expect(renderedRemote).toContain('export PATH=' + path.dirname(goodBin) + ':"$PATH"');
    // Verify post-ingestion-enrichment is marked unsupported under remote_mcp in brain-modes.json
    expect(BRAIN_MODES.skills['post-ingestion-enrichment'].remote_mcp.supported).toBe(false);

    // 3. Doctor missing-workflow repair hint names install.mjs --harness grok-bot (not same-commit no-op gskills sync)
    fs.rmSync(path.join(wf, 'qr-code'), { recursive: true, force: true });
    const docMissing = gskills(['doctor', '--json'], env);
    expect(docMissing.status).not.toBe(0);
    const missingProblem = JSON.parse(docMissing.stdout.trim()).doctor.grok_bot.problems.find((p) => p.kind === 'missing' && p.slug === 'qr-code');
    expect(missingProblem?.fix).toContain('install.mjs --harness grok-bot');
    // Verify CLI help includes --harness and --dry-run on uninstall
    const helpRes = gskills(['--help'], env);
    expect(helpRes.stdout).toContain('gskills uninstall [--harness <list>] [--dry-run]');

    // Restore qr-code cleanly
    expect(install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--no-with-brain'], env).status).toBe(0);

    // 4. Scoped detach retains preservation record for locally edited Grok Bot slots across scoped detach -> full uninstall
    fs.appendFileSync(path.join(wf, 'render-pdf', 'SKILL.md'), '\n<!-- PRESERVED_ACROSS_DETACH -->\n');
    expect(gskills(['uninstall', '--harness', 'grok-bot', '--yes'], env).status).toBe(0);
    expect(fs.existsSync(path.join(wf, 'qr-code'))).toBe(false);
    expect(fs.existsSync(path.join(wf, 'render-pdf', 'SKILL.md'))).toBe(true);
    const stPreserved = readJson(paths.state);
    expect(stPreserved.harnesses?.['grok-bot']).toBeUndefined();
    expect(stPreserved.preserved_grok_bot?.installed?.['render-pdf']).toBeTruthy();
    // Full uninstall dry-run previews moving the preserved edited workflow
    const dryFull = gskills(['uninstall', '--dry-run', '--json'], env);
    expect(dryFull.status).toBe(0);
    const dryFullJson = JSON.parse(dryFull.stdout.trim());
    expect(dryFullJson.grok_bot.would_move_edited.map((x) => x.slug)).toContain('render-pdf');
    // Full uninstall moves the preserved edited workflow to keepDir/grok-bot/render-pdf
    const fullUn = gskills(['uninstall', '--yes'], env);
    expect(fullUn.status, fullUn.out).toBe(0);
    expect(fs.existsSync(path.join(wf, 'render-pdf'))).toBe(false);
    const keptDirs = fs.readdirSync(env.HOME).filter((n) => n.startsWith('gskills-kept-'));
    expect(keptDirs.length).toBeGreaterThan(0);
    const movedCopy = path.join(env.HOME, keptDirs[0], 'grok-bot', 'render-pdf', 'SKILL.md');
    expect(fs.existsSync(movedCopy)).toBe(true);
    expect(fs.readFileSync(movedCopy, 'utf8')).toContain('PRESERVED_ACROSS_DETACH');

    // 5. Journal checks committed intent / final_digest during interrupted-update rollback
    const rootJ = testDir('gb-committed-intent');
    const wfJ = path.join(rootJ, 'workflows');
    fs.mkdirSync(wfJ, { recursive: true });
    const envJ = makeEnv(rootJ);
    const pathsJ = gskillsPaths(envJ);
    const slotJ = path.join(wfJ, 'qr-code');
    fs.mkdirSync(slotJ, { recursive: true });
    fs.writeFileSync(path.join(slotJ, 'SKILL.md'), 'BEFORE_UPDATE');
    const j = Journal.open(pathsJ, { argv: ['--harness', 'grok-bot'] });
    j.touch(slotJ, { externalRestoreParent: path.dirname(wfJ) });
    const desiredFiles = { 'SKILL.md': { content: Buffer.from('AFTER_UPDATE'), mode: 0o644 } };
    const swapRes = atomicReplaceSlot(slotJ, desiredFiles, {
      rootAbs: wfJ,
      rootReal: realPath(wfJ),
      fallbackStageParent: pathsJ.gskills,
      journal: j,
      slug: 'qr-code',
      force: true,
    });
    expect(swapRes.status).toBe('updated');
    // Crash before journal.stamp(slotJ) + user edits committed slot
    j.fail(new Error('crash after commit before stamp'));
    fs.writeFileSync(path.join(slotJ, 'SKILL.md'), 'USER_POST_COMMIT_EDIT');
    let rbCommitErr = null;
    try { rollback(pathsJ, { force: false }); } catch (e) { rbCommitErr = e; }
    expect(rbCommitErr?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(fs.readFileSync(path.join(slotJ, 'SKILL.md'), 'utf8')).toBe('USER_POST_COMMIT_EDIT');

    // 6. atomicReplaceSlot records expected desiredDigest even if a concurrent user file appears in destDir (never claiming user file as installer-owned)
    const rootC = testDir('gb-concurrent-file');
    const wfC = path.join(rootC, 'workflows');
    fs.mkdirSync(wfC, { recursive: true });
    const slotC = path.join(wfC, 'qr-code');
    fs.mkdirSync(slotC, { recursive: true });
    fs.writeFileSync(path.join(slotC, 'SKILL.md'), 'OLD');
    const targetFiles = { 'SKILL.md': { content: Buffer.from('NEW_RENDERED'), mode: 0o644 } };
    const expectedD = inventoryDigestFromFilesMap(targetFiles);
    const repC = atomicReplaceSlot(slotC, targetFiles, {
      rootAbs: wfC,
      rootReal: realPath(wfC),
      fallbackStageParent: rootC,
      force: true,
      onBeforeSwap: ({ nextDir }) => {
        // Inject a concurrent user file BEFORE swap completes (after desiredDigest is computed)
        // so reverting folder-host.mjs to post-swap re-hashing would absorb it and fail this assertion.
        fs.writeFileSync(path.join(nextDir, 'user-note.md'), 'DO_NOT_DELETE');
      },
    });
    expect(repC.digest).toBe(expectedD);
    const rmC = removeManagedSlotIfUnedited(slotC, { rootAbs: wfC, rootReal: realPath(wfC), expectedDigest: repC.digest });
    expect(rmC.status).toBe('kept_edited');
    expect(fs.existsSync(path.join(slotC, 'user-note.md'))).toBe(true);

    // 7. lstat fast-path skips unmanaged collisions without descending into unreadable user subdirectories
    const rootU = testDir('gb-lstat-unmanaged');
    const wfU = path.join(rootU, 'workflows');
    const unmanagedSub = path.join(wfU, 'qr-code', 'locked-user-data');
    fs.mkdirSync(unmanagedSub, { recursive: true });
    fs.writeFileSync(path.join(unmanagedSub, 'data.bin'), 'USER_DATA');
    fs.chmodSync(unmanagedSub, 0o000);
    try {
      const envU = makeEnv(rootU);
      const srcU = makeMiniSource(rootU);
      const rU = install(srcU, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wfU], envU);
      expect(rU.status, rU.out).toBe(0);
      const stU = readJson(gskillsPaths(envU).state);
      expect(stU.harnesses['grok-bot'].skipped['qr-code']).toBe('preexisting_folder');
    } finally {
      fs.chmodSync(unmanagedSub, 0o755);
    }

    // 8. skills on with unmanaged Grok Bot collision does not block re-enablement in other harnesses
    const rootM = testDir('gb-skills-on-mixed');
    const wfM = path.join(rootM, 'workflows');
    fs.mkdirSync(wfM, { recursive: true });
    const shimM = shimBin(rootM, { codex: 'echo "codex-cli 0.172.0"' });
    const envM = makeEnv(rootM, { PATH: shimM + ':' + makeEnv(rootM).PATH });
    const srcM = makeMiniSource(rootM);
    expect(install(srcM, ['--yes', '--harness', 'codex,grok-bot', '--grok-bot-dir', wfM], envM).status).toBe(0);
    expect(gskills(['skills', 'off', 'qr-code', '--json'], envM).status).toBe(0);
    // Drop an unmanaged folder at wfM/qr-code while disabled
    fs.mkdirSync(path.join(wfM, 'qr-code'), { recursive: true });
    fs.writeFileSync(path.join(wfM, 'qr-code', 'SKILL.md'), 'UNMANAGED_USER_WORKFLOW');
    const onMixed = gskills(['skills', 'on', 'qr-code', '--json'], envM);
    expect(onMixed.status, onMixed.out).toBe(0);
    expect(fs.existsSync(path.join(gskillsPaths(envM).skills, 'qr-code', 'SKILL.md'))).toBe(true);
    expect(fs.readFileSync(path.join(wfM, 'qr-code', 'SKILL.md'), 'utf8')).toBe('UNMANAGED_USER_WORKFLOW');
    expect(readJson(gskillsPaths(envM).state).harnesses['grok-bot'].skipped['qr-code']).toBe('preexisting_folder');

    // 9. Reattaching Grok Bot (same dir or different dir) retains preserved edited workflow records through full uninstall
    const reattachRoot = testDir('gb-reattach-preserved');
    const reattachEnv = makeEnv(reattachRoot);
    const reattachWf1 = path.join(reattachRoot, 'wf1');
    const reattachWf2 = path.join(reattachRoot, 'wf2');
    fs.mkdirSync(reattachWf1, { recursive: true });
    fs.mkdirSync(reattachWf2, { recursive: true });
    expect(install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', reattachWf1], reattachEnv).status).toBe(0);
    fs.appendFileSync(path.join(reattachWf1, 'qr-code', 'SKILL.md'), '\n<!-- edited before detach -->\n');
    expect(gskills(['uninstall', '--harness', 'grok-bot', '--yes'], reattachEnv).status).toBe(0);
    const rPaths = gskillsPaths(reattachEnv);
    expect(readJson(rPaths.state).preserved_grok_bot?.installed?.['qr-code']).toBeTruthy();
    // Reattach to SAME dir: adopts edited qr-code into installed (not unmanaged collision) and preserves local edit
    const sameDirReattach = install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', reattachWf1], reattachEnv);
    expect(sameDirReattach.status, sameDirReattach.out).toBe(0);
    const stSameReattach = readJson(rPaths.state);
    expect(stSameReattach.harnesses?.['grok-bot']?.installed?.['qr-code']).toBeTruthy();
    expect(stSameReattach.preserved_grok_bot).toBeUndefined();
    expect(fs.readFileSync(path.join(reattachWf1, 'qr-code', 'SKILL.md'), 'utf8')).toContain('edited before detach');
    // Detach wf1 again, then reattach to DIFFERENT dir wf2: wf1 preserved record survives
    expect(gskills(['uninstall', '--harness', 'grok-bot', '--yes'], reattachEnv).status).toBe(0);
    expect(readJson(rPaths.state).preserved_grok_bot?.workflows_dir).toBe(reattachWf1);
    const diffDirReattach = install(src, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', reattachWf2], reattachEnv);
    expect(diffDirReattach.status, diffDirReattach.out).toBe(0);
    const stDiffReattach = readJson(rPaths.state);
    expect(stDiffReattach.harnesses?.['grok-bot']?.workflows_dir).toBe(reattachWf2);
    expect(stDiffReattach.preserved_grok_bot?.workflows_dir).toBe(reattachWf1);
    expect(stDiffReattach.preserved_grok_bot?.installed?.['qr-code']).toBeTruthy();
    // Full uninstall moves edited workflows from BOTH wf1 and wf2 into keepDir
    fs.appendFileSync(path.join(reattachWf2, 'qr-code', 'SKILL.md'), '\n<!-- edited in wf2 -->\n');
    const fullAfterReattach = gskills(['uninstall', '--yes'], reattachEnv);
    expect(fullAfterReattach.status, fullAfterReattach.out).toBe(0);
    expect(fs.existsSync(path.join(reattachWf1, 'qr-code'))).toBe(false);
    expect(fs.existsSync(path.join(reattachWf2, 'qr-code'))).toBe(false);
    const rKeptDirs = fs.readdirSync(reattachEnv.HOME).filter((d) => d.startsWith('gskills-kept-'));
    expect(rKeptDirs.length).toBeGreaterThan(0);
    const rKeptGbEntries = fs.readdirSync(path.join(reattachEnv.HOME, rKeptDirs[0], 'grok-bot'));
    expect(rKeptGbEntries.length).toBe(2);

    // 10. injectRemotePreamble unconditionally quotes shell metacharacters (;, (), &) in launcherDir and bridge paths
    const metaRoot = testDir('gb-meta-quote');
    const metaDir = path.join(metaRoot, 'foo(1);id', 'bin');
    fs.mkdirSync(metaDir, { recursive: true });
    const gbMod = require('../../lib/install/grok-bot.mjs');
    const metaRender = gbMod.renderSkillTreeForGrokBot('back-catalog-check', {
      paths: gskillsPaths(makeEnv(metaRoot)),
      srcDir: src,
      dryRun: true,
      brainMode: 'required',
      adapter: { kind: 'gbrain-remote', bin: path.join(metaDir, 'gbrain') },
    });
    expect(metaRender.ok, metaRender.detail).toBe(true);
    expect(metaRender.files['SKILL.md'].content.toString('utf8')).toContain("export PATH='" + metaDir + "':\"$PATH\"");

    // 11. Preserved Grok Bot helpers match canonical realPath across symlinked parent alias dirs
    const aliasBase = testDir('gb-alias-parent');
    const realParent = path.join(aliasBase, 'real-parent');
    const aliasParent = path.join(aliasBase, 'alias-parent');
    const realWf = path.join(realParent, 'workflows');
    const aliasWf = path.join(aliasParent, 'workflows');
    fs.mkdirSync(realWf, { recursive: true });
    fs.symlinkSync(realParent, aliasParent);
    const preservedAlias = gbMod.mergePreservedGrokBotRecord(null, {
      workflows_dir: aliasWf,
      workflows_dir_real: realPath(realWf),
      installed: { 'qr-code': { rendered_digest: 'd1' } },
    }, [{ slug: 'qr-code' }]);
    expect(gbMod.findPreservedGrokBotForDir(preservedAlias, realWf, realPath(realWf))?.installed?.['qr-code']).toBeTruthy();
    expect(gbMod.pruneAdoptedPreservedGrokBot(preservedAlias, realWf, { 'qr-code': {} }, realPath(realWf))).toBeNull();

    // 12. skills on in multi-harness install records symlink_unsafe on symlinked gbDir without orphaning activeDir
    expect(gskills(['skills', 'off', 'render-pdf', '--json'], envM).status).toBe(0);
    fs.symlinkSync(path.join(rootM, 'outside-target'), path.join(wfM, 'render-pdf'));
    const onSymMixed = gskills(['skills', 'on', 'render-pdf', '--json'], envM);
    expect(onSymMixed.status, onSymMixed.out).toBe(0);
    expect(fs.existsSync(path.join(gskillsPaths(envM).skills, 'render-pdf', 'SKILL.md'))).toBe(true);
    expect(readJson(gskillsPaths(envM).state).harnesses['grok-bot'].skipped['render-pdf']).toBe('symlink_unsafe');
  }, 30_000);

  test('Pass-3 regressions: multi-harness doctor repairCmd, dual active+pending_detach full uninstall, preserved merge over pending/relocated priorGrokBot, and committed-intent + take_upstream recovery', async () => {
    const gbMod = await import('../../lib/install/grok-bot.mjs');
    // A (#1). inspectGrokBotHealth suggests all installed harnesses in repairCmd so sibling harnesses are never detached
    const rootDoc = testDir('gb-p3-doctor-multi');
    const wfDoc = path.join(rootDoc, 'workflows');
    fs.mkdirSync(wfDoc, { recursive: true });
    const envDoc = makeEnv(rootDoc);
    const pathsDoc = gskillsPaths(envDoc);
    const health = gbMod.inspectGrokBotHealth(pathsDoc, {
      harnesses: {
        'claude-code': { status: 'installed' },
        'grok-bot': { workflows_dir: wfDoc, workflows_dir_real: realPath(wfDoc), status: 'failed', installed: {} },
      },
    }, envDoc);
    expect(health.problems.length).toBeGreaterThan(0);
    expect(health.problems[0].fix).toContain('--harness claude-code,grok-bot --yes');

    // B (#2). Full uninstall cleans BOTH active harnesses['grok-bot'] AND pending_detach['grok-bot'] when both exist
    const rootDual = testDir('gb-p3-dual-uninstall');
    const wfA = path.join(rootDual, 'wf-a');
    const wfB = path.join(rootDual, 'wf-b');
    const envDual = makeEnv(rootDual);
    const srcDual = makeMiniSource(rootDual);
    expect(install(srcDual, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wfA], envDual).status).toBe(0);
    const stDual = readJson(gskillsPaths(envDual).state);
    // Copy wfA into wfB and register wfB as pending_detach['grok-bot'] with an unedited managed workflow
    fs.cpSync(wfA, wfB, { recursive: true });
    stDual.pending_detach = {
      'grok-bot': {
        ...stDual.harnesses['grok-bot'],
        workflows_dir: wfB,
        workflows_dir_real: realPath(wfB),
      },
    };
    writeJson(gskillsPaths(envDual).state, stDual);
    const rUnDual = gskills(['uninstall', '--yes'], envDual);
    expect(rUnDual.status, rUnDual.out).toBe(0);
    expect(fs.existsSync(path.join(wfA, 'qr-code'))).toBe(false);
    expect(fs.existsSync(path.join(wfB, 'qr-code'))).toBe(false);

    // C (#6). Re-install merges preserved_grok_bot even when priorGrokBot is already truthy (pending/empty or relocated)
    const rootPres = testDir('gb-p3-preserved-merge');
    const wfP = path.join(rootPres, 'wf-p');
    const codexBinDir = path.join(rootPres, 'codex-bin');
    fs.mkdirSync(codexBinDir, { recursive: true });
    fs.writeFileSync(path.join(codexBinDir, 'codex'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.100.0"; exit 0; fi\nexit 0\n', { mode: 0o755 });
    const baseEnvPres = makeEnv(rootPres);
    const envPres = { ...baseEnvPres, PATH: codexBinDir + path.delimiter + baseEnvPres.PATH };
    const srcPres = makeMiniSource(rootPres);
    const rPresInit = install(srcPres, ['--yes', '--standalone', '--harness', 'codex,grok-bot', '--grok-bot-dir', wfP], envPres);
    expect(rPresInit.status, rPresInit.out).toBe(0);
    // Locally edit qr-code so partial detach preserves it into state.preserved_grok_bot
    fs.appendFileSync(path.join(wfP, 'qr-code', 'SKILL.md'), '\n<!-- edited before resume merge -->\n');
    expect(gskills(['uninstall', '--harness', 'grok-bot', '--yes'], envPres).status).toBe(0);
    const stPres = readJson(gskillsPaths(envPres).state);
    expect(stPres.preserved_grok_bot).toBeTruthy();
    // Simulate a crashed --resume where priorGrokBot exists as a pending stub with empty installed{}
    stPres.harnesses['grok-bot'] = {
      workflows_dir: wfP,
      workflows_dir_real: realPath(wfP),
      status: 'pending',
      installed: {},
    };
    writeJson(gskillsPaths(envPres).state, stPres);
    const rReAdopt = install(srcPres, ['--yes', '--standalone', '--harness', 'codex,grok-bot', '--grok-bot-dir', wfP], envPres);
    expect(rReAdopt.status, rReAdopt.out).toBe(0);
    const stReAdopt = readJson(gskillsPaths(envPres).state);
    expect(stReAdopt.harnesses['grok-bot'].installed['qr-code']).toBeTruthy();
    expect(stReAdopt.harnesses['grok-bot'].skipped['qr-code']).toBeUndefined();
    expect(fs.readFileSync(path.join(wfP, 'qr-code', 'SKILL.md'), 'utf8')).toContain('edited before resume merge');

    // D (#8). planGrokBotSync recovers committed priorIntent (same digest -> unchanged, newer upstream -> update) and applyGrokBotPlan honors take_upstream even with priorIntent
    const rootInt = testDir('gb-p3-intent-recovery');
    const wfInt = path.join(rootInt, 'wf-int');
    const envInt = makeEnv(rootInt);
    const srcInt = makeMiniSource(rootInt);
    expect(install(srcInt, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wfInt], envInt).status).toBe(0);
    const pathsInt = gskillsPaths(envInt);
    const stInt = readJson(pathsInt.state);
    const d0 = stInt.harnesses['grok-bot'].installed['qr-code'].rendered_digest;
    // Update source skill -> render D1, simulate atomic swap committed on disk while state.json still holds D0
    const skillFile = path.join(pathsInt.skills, 'qr-code', 'SKILL.md');
    const origSkill = fs.readFileSync(skillFile, 'utf8');
    fs.writeFileSync(skillFile, origSkill + '\nV1_CHANGE\n');
    const basePlanArgs = {
      catalog: [{ name: 'qr-code' }],
      brainModes: { 'qr-code': { brain_mode: 'none' } },
      sets: {},
      setOfFn: () => null,
      srcDir: srcInt,
      paths: pathsInt,
      workflowsDir: wfInt,
      workflowsDirReal: realPath(wfInt),
      priorGrokBot: stInt.harnesses['grok-bot'],
      adapter: { kind: 'none', probe_status: 'none', provisional: false },
      withBrain: false,
      env: envInt,
    };
    const planV1 = gbMod.planGrokBotSync({ ...basePlanArgs, conflict: 'keep-edited' });
    const d1 = planV1.renderCache.get('qr-code').desiredDigest;
    expect(d1).not.toBe(d0);
    // Apply V1 to disk (leaving stInt with stale d0) and record a committed journal intent for d1
    const fakeJournal = {
      data: { folder_host_intents: {} },
      touch() {},
      stamp() {},
      save() {},
      hasTouched() { return false; },
      untouch() {},
    };
    gbMod.applyGrokBotPlan(planV1, {
      paths: pathsInt,
      priorGrokBot: stInt.harnesses['grok-bot'],
      adapter: basePlanArgs.adapter,
      journal: fakeJournal,
    });
    const committedIntents = {
      'qr-code': {
        slug: 'qr-code',
        dest: path.resolve(path.join(wfInt, 'qr-code')),
        kind: 'update',
        before_digest: d0,
        final_digest: d1,
        state: 'committed',
      },
    };
    // D1: same upstream digest D1 recovers as unchanged/recovered_committed instead of keep_edited
    const planRecoverSame = gbMod.planGrokBotSync({
      ...basePlanArgs,
      priorIntents: committedIntents,
      conflict: 'keep-edited',
    });
    const rowSame = planRecoverSame.rows.find((r) => r.slug === 'qr-code');
    expect(rowSame.action).toBe('unchanged');
    expect(rowSame.reason).toBe('recovered_committed');

    // D2: newer upstream digest D2 recovers as update with expectedBeforeDigest = D1 and updates disk cleanly
    fs.writeFileSync(skillFile, origSkill + '\nV2_CHANGE\n');
    const planRecoverV2 = gbMod.planGrokBotSync({
      ...basePlanArgs,
      priorIntents: committedIntents,
      conflict: 'keep-edited',
    });
    const rowV2 = planRecoverV2.rows.find((r) => r.slug === 'qr-code');
    expect(rowV2.action).toBe('update');
    expect(rowV2.expectedBeforeDigest).toBe(d1);
    const applyV2 = gbMod.applyGrokBotPlan(planRecoverV2, {
      paths: pathsInt,
      priorGrokBot: stInt.harnesses['grok-bot'],
      adapter: basePlanArgs.adapter,
      journal: { ...fakeJournal, data: { folder_host_intents: { ...committedIntents } } },
    });
    expect(applyV2.installed['qr-code'].rendered_digest).toBe(planRecoverV2.renderCache.get('qr-code').desiredDigest);
    expect(fs.readFileSync(path.join(wfInt, 'qr-code', 'SKILL.md'), 'utf8')).toContain('V2_CHANGE');

    // D3: user edit after committed intent + --take-upstream forces replacement instead of silently preserving
    fs.appendFileSync(path.join(wfInt, 'qr-code', 'SKILL.md'), '\nUSER_POST_CRASH_EDIT\n');
    const planForce = gbMod.planGrokBotSync({
      ...basePlanArgs,
      priorIntents: committedIntents,
      conflict: 'take-upstream',
    });
    const rowForce = planForce.rows.find((r) => r.slug === 'qr-code');
    expect(rowForce.action).toBe('update');
    expect(rowForce.reason).toBe('take_upstream');
    gbMod.applyGrokBotPlan(planForce, {
      paths: pathsInt,
      priorGrokBot: stInt.harnesses['grok-bot'],
      adapter: basePlanArgs.adapter,
      journal: { ...fakeJournal, data: { folder_host_intents: { ...committedIntents } } },
    });
    const contentAfterForce = fs.readFileSync(path.join(wfInt, 'qr-code', 'SKILL.md'), 'utf8');
    expect(contentAfterForce).toContain('V2_CHANGE');
    expect(contentAfterForce).not.toContain('USER_POST_CRASH_EDIT');
  });
});
