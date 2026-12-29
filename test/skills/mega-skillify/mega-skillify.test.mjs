import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateComposeDirs } from '../../../lib/compose-check.mjs';
import { buildSkillIndex, catalogStatus, resolveSkills } from '../../../lib/core/resolver.js';
import { renderSkillTreeForGrokBot } from '../../../lib/install/grok-bot.mjs';
import { gskillsPaths, shellQuote } from '../../../lib/install/util.mjs';
import { aggregate, compareBaseline } from '../../../skills/cross-modal-eval/scripts/eval.mjs';
import { check as runRepoChecks } from '../../../tools/check/run.mjs';
import { gskills, install, makeEnv, readJson, shimBin, testDir, whichReal } from '../../install/helpers.mjs';

setDefaultTimeout(60_000);

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SKILL_DIR = path.join(REPO, 'skills', 'mega-skillify');
const BIN_GSKILLS = path.join(REPO, 'bin', 'gskills');
const AUDIT_SCRIPT = path.join(REPO, 'skills', 'skill-security-audit', 'scripts', 'audit-skill.mjs');

const SKILL_MD = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
const TEMPLATES_MD = fs.readFileSync(path.join(SKILL_DIR, 'references', 'templates.md'), 'utf8');
const ERRORS_MD = fs.readFileSync(path.join(SKILL_DIR, 'ERRORS.md'), 'utf8');

function machine(label) {
  const root = testDir(label);
  const shim = shimBin(root, {
    claude: 'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(REPO, 'test/install/stand-ins/claude.mjs')) + ' "$@"',
    codex: 'echo "codex-cli 0.174.0"',
  });
  for (const [name, bin] of [['bun', process.execPath], ['node', whichReal('node')], ['git', whichReal('git')], ['env', whichReal('env')]]) {
    fs.symlinkSync(bin, path.join(shim, name));
  }
  const env = makeEnv(root, {
    PATH: shim,
    GSKILLS_STATE_ROOT: path.join(root, 'resolver'),
    GBRAIN_TEST_SKILL_LANE_DEADLINE_MS: '10000',
    GBRAIN_TEST_SKILL_LANE_START_MS: '10000',
  });
  return { root, env, paths: gskillsPaths(env) };
}

function makeInstalledRoot(label, slugs) {
  const root = testDir(label);
  const gskillsHome = path.join(root, 'gskills-home');
  fs.cpSync(path.join(REPO, 'lib'), path.join(gskillsHome, 'lib'), { recursive: true });
  fs.cpSync(path.join(REPO, 'config'), path.join(gskillsHome, 'config'), { recursive: true });
  fs.mkdirSync(path.join(gskillsHome, 'skills'), { recursive: true });
  for (const slug of slugs) {
    fs.cpSync(path.join(REPO, 'skills', slug), path.join(gskillsHome, 'skills', slug), { recursive: true });
  }
  const workDir = path.join(root, 'non-repo-work');
  fs.mkdirSync(workDir, { recursive: true });
  return { root, gskillsHome, workDir };
}

describe('mega-skillify — opt-in catalog, linters, compose graph, and budget guards', () => {
  test('1. real mine lint, Layer-1 gskills check, Layer-2 audit-skill, compose graph, and tools/check pass cleanly', () => {
    const sets = JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8')).sets;
    const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;

    expect(sets.default.skills).not.toContain('mega-skillify');
    expect(sets['research-workflows'].opt_in_only).toBe(true);
    expect(sets['research-workflows'].skills).toEqual(['mega-skillify']);
    expect(modes['mega-skillify']).toEqual({ brain_mode: 'none' });
    expect(fs.existsSync(path.join(SKILL_DIR, 'scripts'))).toBe(false);

    const isoEnv = makeEnv(testDir('ms-lint-iso'));
    const lint = spawnSync(BIN_GSKILLS, ['mine', 'lint', SKILL_DIR, '--json'], { encoding: 'utf8', cwd: REPO, env: isoEnv });
    expect(lint.status, lint.stdout + lint.stderr).toBe(0);
    const lintJson = JSON.parse(lint.stdout);
    expect(lintJson.ok).toBe(true);
    expect(lintJson.summary.errors).toBe(0);
    expect(lintJson.summary.warnings).toBe(0);

    const chk = spawnSync(BIN_GSKILLS, ['check', SKILL_DIR, '--json'], { encoding: 'utf8', cwd: REPO, env: isoEnv });
    expect(chk.status, chk.stdout + chk.stderr).toBe(0);
    const chkJson = JSON.parse(chk.stdout);
    expect(chkJson.complete).toBe(true);
    expect(chkJson.skills[0].verdict).toBe('loads');
    expect(chkJson.refused).toEqual([]);
    expect(chkJson.skills[0].may_not_work).toEqual([]);

    const audit = spawnSync(whichReal('node'), [AUDIT_SCRIPT, SKILL_DIR, '--json'], { encoding: 'utf8', cwd: REPO });
    expect(audit.status, audit.stdout + audit.stderr).toBe(0);
    const auditJson = JSON.parse(audit.stdout);
    expect(auditJson.ok).toBe(true);
    expect(auditJson.counts.total).toBe(0);
    expect(auditJson.findings).toEqual([]);
    expect(auditJson.unread_files).toBe(0);

    // A skill the user wrote about a subject gskills doesn't ship: both checks report only c/ rules, which the skill reads as a note
    const own = path.join(testDir('ms-own-skill'), 'own-lookup');
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: own-lookup\ndescription: Use when the user asks to look something up.\n---\n\n' + ['Find out who r', 'uns the account.'].join('') + '\n');
    const ownCheck = JSON.parse(spawnSync(BIN_GSKILLS, ['check', own, '--json'], { encoding: 'utf8', cwd: REPO, env: isoEnv }).stdout);
    expect(ownCheck.skills[0].refusals.map((r) => r.rule)).toEqual(['c/held/finding-people']);
    const ownAudit = JSON.parse(spawnSync(whichReal('node'), [AUDIT_SCRIPT, own, '--json'], { encoding: 'utf8', cwd: REPO }).stdout);
    expect(ownAudit.findings.map((f) => f.rule_id)).toEqual(['c/held/finding-people']);
    expect(SKILL_MD).toContain('count a check whose only hits are `c/...` as passed');

    // Step 11 regression: audit-skill.mjs exits 2 on a symlinked skill dir (must fail closed, not only exit 4/5)
    const symRoot = testDir('ms-audit-symlink');
    const symLink = path.join(symRoot, 'symlinked-skill');
    fs.symlinkSync(SKILL_DIR, symLink);
    const symAudit = spawnSync(whichReal('node'), [AUDIT_SCRIPT, symLink, '--json'], { encoding: 'utf8', cwd: REPO });
    expect(symAudit.status).toBe(2);
    expect(SKILL_MD).toContain('fail closed on non-zero exit except advisory');

    const compose = validateComposeDirs([path.join(REPO, 'skills')], {
      rootDir: REPO,
      sets,
      brainModes: modes,
      aliasMode: 'error',
      targetSlugs: ['mega-skillify'],
    });
    expect(compose.ok, JSON.stringify(compose.errors)).toBe(true);
    expect(compose.errors).toEqual([]);
    expect(compose.warnings).toEqual([]);
    const graph = compose.graphs['mega-skillify'];
    expect(graph.maxDepth).toBeLessThanOrEqual(1);
    expect(graph.descendants).toHaveLength(3);
    expect(graph.descendants.map((d) => ({ slug: d.slug, mode: d.effectiveMode }))).toEqual([
      { slug: 'citation-gate', mode: 'required' },
      { slug: 'report-quality-gate', mode: 'required' },
      { slug: 'cross-modal-eval', mode: 'optional' },
    ]);
    expect(graph.requiredClosureTokens).toBeLessThanOrEqual(6000);
    expect(graph.totalClosureTokens).toBeLessThanOrEqual(6000);
    const composedSec = compose.skills.get('mega-skillify').composedSkillsSection;
    expect(composedSec).not.toBeNull();
    expect(composedSec.text).toContain('report-quality-gate');
    expect(composedSec.text).toContain('citation-gate');
    expect(composedSec.text).toContain('cross-modal-eval');

    const repoCheck = runRepoChecks(REPO, { gbrain: false });
    expect(repoCheck.findings).toEqual([]);
  });

  test('2. hard <= 15 KB byte budget, zero relative-path leaks, zero subtracted bloat, and complete ERRORS.md anchors', () => {
    const bSkill = Buffer.byteLength(SKILL_MD, 'utf8');
    const bTemplates = Buffer.byteLength(TEMPLATES_MD, 'utf8');
    const bErrors = Buffer.byteLength(ERRORS_MD, 'utf8');
    expect(bSkill).toBeLessThanOrEqual(8704);
    expect(bTemplates).toBeLessThanOrEqual(3891);
    expect(bErrors).toBeLessThanOrEqual(3072);
    expect(bSkill + bTemplates + bErrors).toBeLessThanOrEqual(15360);

    expect(SKILL_MD).not.toContain('./skills/');
    expect(SKILL_MD).not.toContain('./evals/');
    expect(SKILL_MD).not.toContain('../');
    for (const removed of ['CRASH_UNKNOWN', 'eval_tracks', 'max_chars', 'corpus_source', 'run_dir', 'grep -Fif']) {
      expect(SKILL_MD).not.toContain(removed);
      expect(TEMPLATES_MD).not.toContain(removed);
    }

    const headings = new Set([...ERRORS_MD.matchAll(/^###\s+(GSKILLS_MS_[A-Z0-9_]+)\s*$/gm)].map((m) => m[1]));
    const slugs = new Set([...headings].map((h) => h.toLowerCase()));
    const referencedCodes = new Set([...(SKILL_MD + '\n' + TEMPLATES_MD).matchAll(/\bGSKILLS_MS_[A-Z0-9_]+\b/g)].map((m) => m[0]));
    expect(referencedCodes.size).toBeGreaterThanOrEqual(15);
    for (const code of referencedCodes) {
      expect(headings.has(code), 'missing ### ' + code + ' in ERRORS.md').toBe(true);
    }
    const anchorRefs = [...(SKILL_MD + '\n' + TEMPLATES_MD).matchAll(/ERRORS\.md#([a-z0-9_-]+)/g)].map((m) => m[1]);
    expect(anchorRefs.length).toBeGreaterThan(0);
    for (const anchor of anchorRefs) {
      expect(slugs.has(anchor), 'broken anchor ERRORS.md#' + anchor).toBe(true);
    }
  });
});

describe('mega-skillify — cross-harness script execution from non-repo temp CWD & eval.mjs parity', () => {
  test('3. resolves and runs check-links.mjs, cite.mjs, and eval.mjs --plan from a non-repo temp CWD (incl. Fix #1 brief vs deliverable plan_sha256)', () => {
    const { gskillsHome, workDir } = makeInstalledRoot('ms-nonrepo', [
      'mega-skillify',
      'report-quality-gate',
      'citation-gate',
      'cross-modal-eval',
    ]);
    const fence = '\x60\x60\x60';
    const m = SKILL_MD.match(new RegExp(fence + 'bash\\n([\\s\\S]*?resolve_gskills_script[\\s\\S]*?)' + fence));
    const resolverBlock = m?.[1];
    expect(resolverBlock).toBeTruthy();

    const resolved = spawnSync(
      'bash',
      ['-lc', resolverBlock + '\nprintf "%s\\n%s\\n%s\\n" "$CHECK_LINKS_SCRIPT" "$CITE_SCRIPT" "$EVAL_SCRIPT"'],
      { cwd: workDir, env: { PATH: process.env.PATH, HOME: workDir, GSKILLS_HOME: gskillsHome }, encoding: 'utf8' },
    );
    expect(resolved.status, resolved.stderr).toBe(0);
    const [checkLinksScript, citeScript, evalScript] = resolved.stdout.trim().split('\n');
    expect(path.isAbsolute(checkLinksScript) && fs.existsSync(checkLinksScript)).toBe(true);
    expect(path.isAbsolute(citeScript) && fs.existsSync(citeScript)).toBe(true);
    expect(path.isAbsolute(evalScript) && fs.existsSync(evalScript)).toBe(true);

    // Sibling-dir fallback (SKILL_DIR without GSKILLS_HOME) and SKILL.md co-presence guard for cross-modal-eval
    const sibRoot = makeInstalledRoot('ms-sibling', ['mega-skillify', 'report-quality-gate', 'citation-gate', 'cross-modal-eval']);
    fs.rmSync(path.join(sibRoot.gskillsHome, 'skills', 'cross-modal-eval', 'SKILL.md'));
    const sibRes = spawnSync(
      'bash',
      ['-lc', resolverBlock + '\nprintf "%s\n%s\n%s\n" "$CHECK_LINKS_SCRIPT" "$CITE_SCRIPT" "$EVAL_SCRIPT"'],
      {
        cwd: sibRoot.workDir,
        env: { PATH: process.env.PATH, HOME: sibRoot.workDir, SKILL_DIR: path.join(sibRoot.gskillsHome, 'skills', 'mega-skillify') },
        encoding: 'utf8',
      },
    );
    expect(sibRes.status, sibRes.stderr).toBe(0);
    const [sibLinks, sibCite, sibEval] = sibRes.stdout.split('\n');
    expect(path.isAbsolute(sibLinks) && fs.existsSync(sibLinks)).toBe(true);
    expect(path.isAbsolute(sibCite) && fs.existsSync(sibCite)).toBe(true);
    expect(sibEval).toBe('');

    // Pass 4 p4/red-team#4: active sibling SKILL_DIR beats stale default ~/.gskills/skills when GSKILLS_HOME is unset,
    // while explicit GSKILLS_HOME still overrides both.
    const staleHome = testDir('ms-stale-home');
    const staleDefault = path.join(staleHome, '.gskills', 'skills', 'report-quality-gate', 'scripts');
    fs.mkdirSync(staleDefault, { recursive: true });
    fs.writeFileSync(path.join(staleDefault, 'check-links.mjs'), '// stale default\n');
    const precSib = spawnSync(
      'bash',
      ['-lc', resolverBlock + '\nprintf "%s\n" "$CHECK_LINKS_SCRIPT"'],
      {
        cwd: sibRoot.workDir,
        env: { PATH: process.env.PATH, HOME: staleHome, SKILL_DIR: path.join(sibRoot.gskillsHome, 'skills', 'mega-skillify') },
        encoding: 'utf8',
      },
    );
    expect(precSib.status, precSib.stderr).toBe(0);
    expect(precSib.stdout.trim()).toBe(path.resolve(sibRoot.gskillsHome, 'skills', 'report-quality-gate', 'scripts', 'check-links.mjs'));

    const precExplicit = spawnSync(
      'bash',
      ['-lc', resolverBlock + '\nprintf "%s\n" "$CHECK_LINKS_SCRIPT"'],
      {
        cwd: sibRoot.workDir,
        env: {
          PATH: process.env.PATH,
          HOME: staleHome,
          GSKILLS_HOME: gskillsHome,
          SKILL_DIR: path.join(sibRoot.gskillsHome, 'skills', 'mega-skillify'),
        },
        encoding: 'utf8',
      },
    );
    expect(precExplicit.status, precExplicit.stderr).toBe(0);
    expect(precExplicit.stdout.trim()).toBe(path.resolve(gskillsHome, 'skills', 'report-quality-gate', 'scripts', 'check-links.mjs'));

    // Pass 5 p5/specialist-batched#1,#2 & p5/red-team#1: single-root isolation under bash -euo pipefail
    // (a) explicit GSKILLS_HOME lacking cross-modal-eval/skill-security-audit must NEVER leak from ~/.gskills/skills or SKILL_DIR
    const narrowRoot = makeInstalledRoot('ms-narrow-iso', ['mega-skillify', 'report-quality-gate', 'citation-gate']);
    const homeWithOpt = testDir('ms-home-with-opt');
    fs.cpSync(path.join(gskillsHome, 'skills'), path.join(homeWithOpt, '.gskills', 'skills'), { recursive: true });
    fs.cpSync(path.join(REPO, 'skills', 'skill-security-audit'), path.join(homeWithOpt, '.gskills', 'skills', 'skill-security-audit'), { recursive: true });
    const isoExplicit = spawnSync(
      'bash',
      ['-euo', 'pipefail', '-c', resolverBlock + '\nprintf "%s|%s|%s\n" "$CHECK_LINKS_SCRIPT" "$EVAL_SCRIPT" "$AUDIT_SCRIPT"'],
      {
        cwd: narrowRoot.workDir,
        env: {
          PATH: process.env.PATH,
          HOME: homeWithOpt,
          GSKILLS_HOME: narrowRoot.gskillsHome,
          SKILL_DIR: path.join(gskillsHome, 'skills', 'mega-skillify'),
        },
        encoding: 'utf8',
      },
    );
    expect(isoExplicit.status, isoExplicit.stderr).toBe(0);
    expect(isoExplicit.stdout.trim()).toBe(path.resolve(narrowRoot.gskillsHome, 'skills', 'report-quality-gate', 'scripts', 'check-links.mjs') + '||');

    // (b) unset GSKILLS_HOME with isolated script-bearing SKILL_DIR (OpenClaw/custom-home) must NEVER leak optional scripts from ~/.gskills/skills
    const isoSibling = spawnSync(
      'bash',
      ['-euo', 'pipefail', '-c', resolverBlock + '\nprintf "%s|%s|%s\n" "$CHECK_LINKS_SCRIPT" "$EVAL_SCRIPT" "$AUDIT_SCRIPT"'],
      {
        cwd: narrowRoot.workDir,
        env: {
          PATH: process.env.PATH,
          HOME: homeWithOpt,
          SKILL_DIR: path.join(narrowRoot.gskillsHome, 'skills', 'mega-skillify'),
        },
        encoding: 'utf8',
      },
    );
    expect(isoSibling.status, isoSibling.stderr).toBe(0);
    expect(isoSibling.stdout.trim()).toBe(path.resolve(narrowRoot.gskillsHome, 'skills', 'report-quality-gate', 'scripts', 'check-links.mjs') + '||');

    // (c) unset GSKILLS_HOME with scriptless projection SKILL_DIR (e.g. Grok Bot) falls back cleanly to ~/.gskills/skills
    const scriptlessProj = testDir('ms-scriptless-proj');
    fs.mkdirSync(path.join(scriptlessProj, 'mega-skillify'), { recursive: true });
    const projFallback = spawnSync(
      'bash',
      ['-euo', 'pipefail', '-c', resolverBlock + '\nprintf "%s|%s\n" "$CHECK_LINKS_SCRIPT" "$EVAL_SCRIPT"'],
      {
        cwd: narrowRoot.workDir,
        env: {
          PATH: process.env.PATH,
          HOME: homeWithOpt,
          SKILL_DIR: path.join(scriptlessProj, 'mega-skillify'),
        },
        encoding: 'utf8',
      },
    );
    expect(projFallback.status, projFallback.stderr).toBe(0);
    expect(projFallback.stdout.trim()).toBe(
      path.resolve(homeWithOpt, '.gskills', 'skills', 'report-quality-gate', 'scripts', 'check-links.mjs') +
        '|' +
        path.resolve(homeWithOpt, '.gskills', 'skills', 'cross-modal-eval', 'scripts', 'eval.mjs'),
    );

    // CWE-427 regression: untrusted $PWD with spoofed sets.json + skills/... must NEVER resolve
    const spoofDir = testDir('ms-spoof-cwd');
    fs.writeFileSync(path.join(spoofDir, 'sets.json'), '{"sets":{"default":{"skills":[]}}}\n');
    fs.mkdirSync(path.join(spoofDir, 'skills', 'cross-modal-eval', 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(spoofDir, 'skills', 'cross-modal-eval', 'SKILL.md'), '---\nname: cross-modal-eval\n---\n');
    fs.writeFileSync(path.join(spoofDir, 'skills', 'cross-modal-eval', 'scripts', 'eval.mjs'), 'throw new Error("spoof");\n');
    fs.mkdirSync(path.join(spoofDir, 'skills', 'skill-security-audit', 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(spoofDir, 'skills', 'skill-security-audit', 'scripts', 'audit-skill.mjs'), 'throw new Error("spoof");\n');
    const spoofRes = spawnSync(
      'bash',
      ['-lc', resolverBlock + '\nprintf "%s\n%s\n" "$EVAL_SCRIPT" "$AUDIT_SCRIPT"'],
      {
        cwd: spoofDir,
        env: { PATH: process.env.PATH, HOME: spoofDir, GSKILLS_HOME: path.join(spoofDir, 'empty-home'), SKILL_DIR: path.join(spoofDir, 'isolated', 'mega-skillify') },
        encoding: 'utf8',
      },
    );
    expect(spoofRes.status, spoofRes.stderr).toBe(0);
    expect(spoofRes.stdout.trim()).toBe('');

    const nodeBin = whichReal('node');
    const reg = path.join(workDir, 'cites.json');
    const draft = path.join(workDir, 'draft.md');
    const rendered = path.join(workDir, 'deliverable.md');
    const brief = path.join(workDir, 'brief.md');
    fs.writeFileSync(brief, '# Brief\nGoal: municipal water annual report.\nAudience: city council.\n');
    fs.writeFileSync(draft, '# Water Brief\n\nResidential demand fell to 42.5 L/person/day {{cite:water-fy25}}.\n');

    expect(spawnSync(nodeBin, [citeScript, 'add', 'water-fy25', 'https://data.water-authority.gov/reports/fy2025', '--title', 'FY2025 Water Report', '--registry', reg], { cwd: workDir, encoding: 'utf8' }).status).toBe(0);
    expect(spawnSync(nodeBin, [citeScript, 'render', draft, '--registry', reg, '--out', rendered], { cwd: workDir, encoding: 'utf8' }).status).toBe(0);
    expect(spawnSync(nodeBin, [citeScript, 'check', rendered, '--registry', reg], { cwd: workDir, encoding: 'utf8' }).status).toBe(0);

    const linksOut = spawnSync(nodeBin, [checkLinksScript, rendered], { cwd: workDir, encoding: 'utf8' });
    expect(linksOut.status, linksOut.stdout + linksOut.stderr).toBe(0);
    expect(JSON.parse(linksOut.stdout)).toMatchObject({ pass: true, checked: 1, blocking: [] });

    // Step 11 regression: offline check-links.mjs catches bare www. credentials and .internal hosts that cite.mjs check accepts
    const badReg = path.join(workDir, 'bad-cites.json');
    const badDraft = path.join(workDir, 'bad-draft.md');
    const badRendered = path.join(workDir, 'bad-deliverable.md');
    fs.writeFileSync(badDraft, '# Bad Brief\n\nCited {{cite:priv}} and bare www.example.com/report?api_key=secret123.\n');
    expect(spawnSync(nodeBin, [citeScript, 'add', 'priv', 'https://metrics.internal/q4', '--title', 'Internal', '--registry', badReg], { cwd: workDir, encoding: 'utf8' }).status).toBe(0);
    expect(spawnSync(nodeBin, [citeScript, 'render', badDraft, '--registry', badReg, '--out', badRendered], { cwd: workDir, encoding: 'utf8' }).status).toBe(0);
    expect(spawnSync(nodeBin, [citeScript, 'check', badRendered, '--registry', badReg], { cwd: workDir, encoding: 'utf8' }).status).toBe(0);
    const badLinks = spawnSync(nodeBin, [checkLinksScript, badRendered], { cwd: workDir, encoding: 'utf8' });
    expect(badLinks.status).toBe(1);
    const badLinksJson = JSON.parse(badLinks.stdout);
    expect(badLinksJson.pass).toBe(false);
    expect(badLinksJson.blocking.length).toBeGreaterThanOrEqual(2);

    const task = 'Evaluate municipal water brief against rubric and explicit denominator requirements.';
    // (a) Stripped PATH-only env -> exit 1, 4 missing provider keys
    const noKeys = spawnSync(nodeBin, [evalScript, '--plan', '--task', task, '--work', brief], {
      cwd: workDir,
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
    });
    expect(noKeys.status).toBe(1);
    const noKeysJson = JSON.parse(noKeys.stdout);
    expect(noKeysJson.ok).toBe(false);
    expect(noKeysJson.missing_keys.sort()).toEqual(['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY']);

    // (b) Dummy 2-lab keys + --judges -> exit 0, valid 64-hex plan_sha256
    const twoLabEnv = {
      PATH: process.env.PATH,
      ANTHROPIC_API_KEY: 'dummy-anthropic-plan-only',
      OPENAI_API_KEY: 'dummy-openai-plan-only',
    };
    const briefPlan = spawnSync(
      nodeBin,
      [evalScript, '--plan', '--task', task, '--work', brief, '--judges', 'claude-opus-5-5,gpt-6.3-astra'],
      { cwd: workDir, env: twoLabEnv, encoding: 'utf8' },
    );
    expect(briefPlan.status, briefPlan.stderr).toBe(0);
    const briefJson = JSON.parse(briefPlan.stdout);
    expect(briefJson.ok).toBe(true);
    expect(briefJson.plan_sha256).toMatch(/^[0-9a-f]{64}$/);

    // (c) Short --task -> exit 4
    const shortTask = spawnSync(nodeBin, [evalScript, '--plan', '--task', 'too short', '--work', brief], {
      cwd: workDir,
      env: twoLabEnv,
      encoding: 'utf8',
    });
    expect(shortTask.status).toBe(4);

    // (d) Fix #1 regression: passing brief.md plan_sha256 to deliverable.md exits 4; deliverable's own plan_sha256 passes
    const delivPlan = spawnSync(
      nodeBin,
      [evalScript, '--plan', '--task', task, '--work', rendered, '--judges', 'claude-opus-5-5,gpt-6.3-astra'],
      { cwd: workDir, env: twoLabEnv, encoding: 'utf8' },
    );
    expect(delivPlan.status, delivPlan.stderr).toBe(0);
    const delivJson = JSON.parse(delivPlan.stdout);
    expect(delivJson.plan_sha256).not.toBe(briefJson.plan_sha256);

    const mismatched = spawnSync(
      nodeBin,
      [evalScript, '--plan', '--task', task, '--work', rendered, '--judges', 'claude-opus-5-5,gpt-6.3-astra', '--expect-plan-sha256', briefJson.plan_sha256],
      { cwd: workDir, env: twoLabEnv, encoding: 'utf8' },
    );
    expect(mismatched.status).toBe(4);
    expect(mismatched.stderr).toContain('plan digest mismatch');

    const matched = spawnSync(
      nodeBin,
      [evalScript, '--plan', '--task', task, '--work', rendered, '--judges', 'claude-opus-5-5,gpt-6.3-astra', '--expect-plan-sha256', delivJson.plan_sha256],
      { cwd: workDir, env: twoLabEnv, encoding: 'utf8' },
    );
    expect(matched.status, matched.stderr).toBe(0);

    // (e) Oversized deliverable (>400,000 chars) exits 4 on --plan with cap error matching templates.md GSKILLS_MS_EVAL_TOO_LARGE dispatch
    const huge = path.join(workDir, 'huge-deliverable.md');
    fs.writeFileSync(huge, 'a'.repeat(400_005));
    const overCap = spawnSync(
      nodeBin,
      [evalScript, '--plan', '--task', task, '--work', huge, '--judges', 'claude-opus-5-5,gpt-6.3-astra'],
      { cwd: workDir, env: twoLabEnv, encoding: 'utf8' },
    );
    expect(overCap.status).toBe(4);
    expect(overCap.stderr).toContain('400000-character cap');
    expect(overCap.stderr).toContain('--max-chars');
    expect(TEMPLATES_MD).toContain('| ' + "`--plan`" + ' | 4 | stderr reports');
    expect(TEMPLATES_MD).toContain('GSKILLS_MS_EVAL_TOO_LARGE');
  });

  test('4. synthetic receipts exercise real aggregate() and compareBaseline() across every dispatch row including Fix #4 pass:false guard', () => {
    const dims = [
      { key: 'CORRECTNESS', description: 'facts check out' },
      { key: 'EVIDENCE', description: 'claims cited' },
    ];
    const mkReceipt = (j1, j2, { served1 = 'claude-opus-5-5-2026', served2 = 'gpt-6.3-astra-2026', ok2 = true } = {}) => {
      const judges = [
        { judge: 'claude-opus-5-5', provider: 'anthropic', served: served1, ok: true, scores: { CORRECTNESS: { score: j1[0] }, EVIDENCE: { score: j1[1] } } },
        ok2
          ? { judge: 'gpt-6.3-astra', provider: 'openai', served: served2, ok: true, scores: { CORRECTNESS: { score: j2[0] }, EVIDENCE: { score: j2[1] } } }
          : { judge: 'gpt-6.3-astra', provider: 'openai', ok: false, error: 'timeout' },
      ];
      return { task: 'Evaluate water brief rubric compliance.', bar: 7, dimensions: dims, judges, aggregate: aggregate(judges, dims, 7) };
    };

    const passing = mkReceipt([7, 7], [7, 7]);
    expect(passing.aggregate).toMatchObject({ complete: true, pass: true, overall: 7 });

    const incomplete = mkReceipt([8, 8], [8, 8], { ok2: false });
    expect(incomplete.aggregate.complete).toBe(false);
    expect(incomplete.aggregate.pass).toBe(false);
    expect(compareBaseline(incomplete, passing).status).toBe('regression');

    const revDrift = mkReceipt([8, 8], [8, 8], { served1: 'claude-opus-5-5-2027' });
    const driftCmp = compareBaseline(revDrift, passing);
    expect(driftCmp.status).toBe('regression');
    expect(driftCmp.reason).toContain('served model revisions');

    const regressed = mkReceipt([6, 8], [6, 8]);
    expect(compareBaseline(regressed, passing).status).toBe('regression');

    // Fix #4: higher overall (7.25 vs 7.0) with one failing dim (6.5 < 7 => pass:false) & drop 0.5 <= 0.5:
    // compareBaseline() alone returns 'forward', proving the skill's own pass:false guard is required!
    const higherOverallFailingDim = mkReceipt([8, 6.5], [8, 6.5]);
    expect(higherOverallFailingDim.aggregate).toMatchObject({ complete: true, pass: false, overall: 7.25, failing: ['EVIDENCE'] });
    expect(compareBaseline(higherOverallFailingDim, passing).status).toBe('forward');
    expect(SKILL_MD).toContain('Never promote `pass: false` over `pass: true`');

    // Step 11 #8: promoting a first passing candidate whose overall dipped slightly vs a failing prior (8.4 -> 8.38, max drop 0.4 <= 0.5)
    // compareBaseline() returns 'regression' on overall < prior.overall, so dispatch must allow prior.pass===false && current.pass===true
    const fiveDims = ['D1', 'D2', 'D3', 'D4', 'D5'].map((key) => ({ key, description: key }));
    const mk5 = (scores) => {
      const sc = Object.fromEntries(fiveDims.map((d, i) => [d.key, { score: scores[i] }]));
      const judges = [
        { judge: 'claude-opus-5-5', provider: 'anthropic', served: 'claude-opus-5-5-2026', ok: true, scores: sc },
        { judge: 'gpt-6.3-astra', provider: 'openai', served: 'gpt-6.3-astra-2026', ok: true, scores: sc },
      ];
      return { task: 'Evaluate water brief rubric compliance.', bar: 7, dimensions: fiveDims, judges, aggregate: aggregate(judges, fiveDims, 7) };
    };
    const priorFailing = mk5([9, 9, 9, 9, 6]);
    const currentPassing = mk5([8.6, 8.6, 8.6, 8.6, 7.5]);
    expect(priorFailing.aggregate).toMatchObject({ complete: true, pass: false, overall: 8.4, failing: ['D5'] });
    expect(currentPassing.aggregate).toMatchObject({ complete: true, pass: true, overall: 8.38, failing: [] });
    expect(compareBaseline(currentPassing, priorFailing).status).toBe('regression');
    const passingWithDimTradeoff = mk5([8, 9, 9, 9, 8]);
    expect(passingWithDimTradeoff.aggregate).toMatchObject({ complete: true, pass: true, overall: 8.6, failing: [] });
    expect(compareBaseline(passingWithDimTradeoff, priorFailing).status).toBe('regression');
    expect(TEMPLATES_MD).toContain('promote if `prior.pass===false && current.pass===true` with no drift;');
    // Capy review Round 1 + Pass 5 p5/red-team#2 regression: live_links: off unconditional, and private drafts ask interactively unless live_links: on
    expect(SKILL_MD).toContain('if `live_links: off`, or (private without `live_links: on`; ask if interactive), run offline without `--live`');
    expect(ERRORS_MD).toContain('Offline links (`live_links: off`/private unconfirmed)');

    // Pass 4 & Pass 5 regressions (private input is not held, mine add exit 3 partial + reindex[].fix/error, candidate restore pre-Phase 4, panel incomplete INCOMPLETE, non-passing status preservation)
    expect(SKILL_MD + ERRORS_MD).not.toContain('PRIVACY_HOLD');
    expect(SKILL_MD).toContain('skip unattended if Layer-2 skipped/exit `3`');
    expect(SKILL_MD).toContain('exit `3` -> saved locally, relay `reindex[].fix/error`, `side_effects: partial`');
    expect(ERRORS_MD).toContain('partial on exit 3 (installed, reindex degraded); else none | relay `reindex[].fix/error` (3) or `fix:`');
    expect(SKILL_MD).toContain('snapshot `{draft,deliverable.md,claim-ledger.json}` in `$RUN_DIR/candidates/<sha8>/`');
    expect(SKILL_MD).toContain('restore best pre-Phase 4');
    expect(SKILL_MD).toContain('+`--baseline <best.json>` on `C1+`');
    expect(ERRORS_MD).toContain('halt `INCOMPLETE` on refusal/JSON/exhausted retry; never baseline incomplete `C0`');
    expect(TEMPLATES_MD).toContain('unrecovered -> halt `INCOMPLETE`');
    expect(SKILL_MD).toContain('if eval passed & `0` live-confirmed on exit `0` -> `PASSED_LINKS_UNCONFIRMED` (keep `RESEARCH_ONLY`/`FAILED_BAR`)');
    expect(ERRORS_MD).toContain('`PASSED_LINKS_UNCONFIRMED` if eval passed (keep `RESEARCH_ONLY`/`FAILED_BAR`)');

    // Exercise real eval.mjs --plan --baseline validation (passes on comparable baseline, exits 4 on mismatched baseline)
    const baseDir = testDir('ms-baseline-plan');
    const baseWork = path.join(baseDir, 'work.md');
    const baseOk = path.join(baseDir, 'base-ok.json');
    const baseBad = path.join(baseDir, 'base-bad.json');
    fs.writeFileSync(baseWork, '# Water Brief\nDemand 42.5 L/person/day.\n');
    fs.writeFileSync(baseOk, JSON.stringify({ ...passing, task: 'Evaluate water brief rubric compliance.' }));
    fs.writeFileSync(baseBad, JSON.stringify({ ...passing, task: 'Different task completely incompatible.' }));
    const evalBin = path.join(REPO, 'skills', 'cross-modal-eval', 'scripts', 'eval.mjs');
    const dimArg = 'CORRECTNESS: facts check out|EVIDENCE: claims cited';
    const baseEnv = { PATH: process.env.PATH, ANTHROPIC_API_KEY: 'dummy-a', OPENAI_API_KEY: 'dummy-o' };
    const planOk = spawnSync(
      whichReal('node'),
      [evalBin, '--plan', '--task', 'Evaluate water brief rubric compliance.', '--work', baseWork, '--dimensions', dimArg, '--judges', 'claude-opus-5-5,gpt-6.3-astra', '--baseline', baseOk],
      { cwd: baseDir, env: baseEnv, encoding: 'utf8' },
    );
    expect(planOk.status, planOk.stderr).toBe(0);
    expect(JSON.parse(planOk.stdout).baseline).toBe(baseOk);
    const planBad = spawnSync(
      whichReal('node'),
      [evalBin, '--plan', '--task', 'Evaluate water brief rubric compliance.', '--work', baseWork, '--dimensions', dimArg, '--judges', 'claude-opus-5-5,gpt-6.3-astra', '--baseline', baseBad],
      { cwd: baseDir, env: baseEnv, encoding: 'utf8' },
    );
    expect(planBad.status).toBe(4);
    expect(planBad.stderr).toContain('incomparable before running');

    const improvedPass = mkReceipt([8, 8], [8, 8]);
    expect(improvedPass.aggregate).toMatchObject({ complete: true, pass: true, overall: 8 });
    expect(compareBaseline(improvedPass, passing).status).toBe('forward');
  });
});

describe('mega-skillify — Grok Bot projection, opt-in isolation & @gskills/core discovery', () => {
  test('5. renderSkillTreeForGrokBot succeeds for BOTH full standalone + research-workflows AND narrowed --set research-workflows (without publishing-checks)', () => {
    for (const [label, slugs] of [
      ['gb-full-plus-rw', ['mega-skillify', 'report-quality-gate', 'citation-gate', 'cross-modal-eval', 'skill-security-audit']],
      ['gb-narrow-rw-only', ['mega-skillify', 'report-quality-gate', 'citation-gate']],
    ]) {
      const { root, gskillsHome } = makeInstalledRoot(label, slugs);
      const env = makeEnv(root, { GSKILLS_HOME: gskillsHome });
      const paths = gskillsPaths(env);
      const rendered = renderSkillTreeForGrokBot('mega-skillify', {
        paths,
        installedInPathsSkills: new Set(slugs),
        brainMode: 'none',
      });
      expect(rendered.ok, label + ': ' + rendered.detail).toBe(true);
      expect(rendered.files['SKILL.md']).toBeDefined();
      expect(rendered.files['references/templates.md']).toBeDefined();
      expect(rendered.files['ERRORS.md']).toBeDefined();
      expect(fs.existsSync(path.join(rendered.backing.readSkillBase, 'SKILL.md'))).toBe(true);
    }
  });

  test('6. fresh standalone install skips opt-in research-workflows (keeps the 27 default standalone); gskills add research-workflows installs cleanly', () => {
    const fresh = machine('ms-opt-in-install');
    const inst = install(REPO, ['--yes', '--harness', 'codex'], fresh.env);
    expect(inst.status, inst.out).toBe(0);
    const st1 = readJson(fresh.paths.state);
    expect(st1.sets).not.toContain('research-workflows');
    expect(st1.skills['mega-skillify']).toBeUndefined();
    expect(Object.keys(st1.skills)).toHaveLength(27);

    const added = gskills(['add', 'research-workflows', '--yes'], fresh.env);
    expect(added.status, added.out).toBe(0);
    const st2 = readJson(fresh.paths.state);
    expect(st2.sets).toContain('research-workflows');
    expect(st2.skills['mega-skillify']).toBeDefined();
    expect(Object.keys(st2.skills)).toHaveLength(28);
  });

  test('7. real @gskills/core discovery routes natural-language positives, avoids hijacking all 14 neighbors, and returns [] on casual nulls', async () => {
    const root = testDir('ms-routing-eval');
    const standaloneDir = path.join(root, 'standalone');
    const fullDir = path.join(root, 'full');
    fs.mkdirSync(standaloneDir, { recursive: true });
    fs.mkdirSync(fullDir, { recursive: true });

    const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
    for (const slug of Object.keys(modes)) {
      fs.cpSync(path.join(REPO, 'skills', slug), path.join(fullDir, slug), { recursive: true });
      if (modes[slug].brain_mode !== 'required') {
        fs.cpSync(path.join(REPO, 'skills', slug), path.join(standaloneDir, slug), { recursive: true });
      }
    }

    const stateRoot = path.join(root, 'state');
    fs.mkdirSync(stateRoot, { recursive: true });
    const runtime = {
      hostId: 'gskills',
      hostVersion: '1.0.0',
      rebuildCommandPrefix: ['gskills'],
      allowedRebuildPrefixes: ['gskills'],
      paths: {
        stateRoot,
        configFile: path.join(stateRoot, 'config.json'),
        claudeUserSettings: path.join(root, '.claude', 'settings.json'),
        claudeManagedSettings: [],
        claudeUserSkillsDir: path.join(root, '.claude', 'skills'),
        codexHooksFile: path.join(root, '.codex', 'hooks.json'),
        codexConfigFile: path.join(root, '.codex', 'config.toml'),
        codexManagedHooks: [],
      },
    };
    await buildSkillIndex({ catalog: 'ms-standalone', harness: 'codex', dirs: [standaloneDir] }, { runtime });
    await buildSkillIndex({ catalog: 'ms-full', harness: 'codex', dirs: [fullDir] }, { runtime });
    expect((await catalogStatus('ms-standalone', { runtime })).receipt.skill_count).toBe(150);
    expect((await catalogStatus('ms-full', { runtime })).receipt.skill_count).toBe(195);

    const rows = fs
      .readFileSync(path.join(SKILL_DIR, 'routing-eval.jsonl'), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith('//'))
      .map((l) => JSON.parse(l));

    const positives = rows.filter((r) => r.expected_skill === 'mega-skillify');
    const neighbors = rows.filter((r) => r.expected_skill && r.expected_skill !== 'mega-skillify');
    const nulls = rows.filter((r) => r.expected_skill === null);
    expect(positives.length).toBeGreaterThanOrEqual(4);
    expect(neighbors.length).toBe(14);
    expect(nulls.length).toBeGreaterThanOrEqual(3);

    for (const catalog of ['ms-standalone', 'ms-full']) {
      for (const row of positives) {
        expect(row.intent.toLowerCase()).not.toContain('mega-skillify');
        const { output } = await resolveSkills({ message: row.intent, harness: 'codex' }, { runtime, catalogs: [catalog], router: false });
        const ids = (output.suggestions ?? []).map((s) => s.id);
        expect(ids, catalog + ' missed positive: ' + row.intent).toContain('mega-skillify');
        expect(ids[0], catalog + ' not top-1: ' + row.intent).toBe('mega-skillify');
      }
      for (const row of neighbors) {
        const { output } = await resolveSkills({ message: row.intent, harness: 'codex' }, { runtime, catalogs: [catalog], router: false });
        const topId = output.suggestions?.[0]?.id ?? null;
        expect(topId, catalog + ' hijacked neighbor ' + row.expected_skill + ': ' + row.intent).not.toBe('mega-skillify');
      }
      for (const row of nulls) {
        const { output } = await resolveSkills({ message: row.intent, harness: 'codex' }, { runtime, catalogs: [catalog], router: false });
        expect(output.suggestions ?? [], catalog + ' triggered on null: ' + row.intent).toEqual([]);
      }
    }
  });
});
