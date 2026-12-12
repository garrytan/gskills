import { expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gskillsPaths, shellQuote } from '../../lib/install/util.mjs';
import { readZip, writeZip } from '../../lib/ooxml-zip.mjs';
import { gskills, install, makeEnv, readJson, REPO, shimBin, testDir, whichReal } from '../install/helpers.mjs';

setDefaultTimeout(60_000);

const BOUNDARY = Object.freeze({
  mode: 'keyless_deterministic_handoff',
  provesLiveModelCompliance: false,
  stages: {
    eligible: { active: true },
    ranked: { active: true },
    printed: { active: false, blocker: 'single-term lexical gate (weak_top_match), home-path tokenization, and <this-skill-dir> load footer' },
    cwd_helper_verbatim: { active: false, blocker: '<this-skill-dir> load footer and skill commands still using repo-root skills/<name>/scripts/...' },
    output_valid: { active: false, blocker: 'dependent on stage 4 cwd_helper_verbatim producing outputs verbatim from spaced cwd' },
    turn2_clean: { active: false, blocker: 'secondary candidates admitted to render and session dedupe state.last' },
    rollback_clean_and_protects_edits: { active: false, blocker: 'full journey deferred until stages 3-6 pass together; test undo separately now' },
  },
});

const PROMPTS = Object.freeze({
  qr: 'Make a QR code SVG at ./proof.svg for https://example.com',
  sheet: 'Make a spreadsheet',
  pdf: 'Read ~/Downloads/example-report.pdf into my notes.',
  prep: 'Prep me for my 3pm call with the founders of Example Robotics.',
  quiet: 'Thanks!',
  turn2: 'use excalidraw',
});

const TIEOUTS = Object.freeze([
  { id: 'rev-y2', cell: 'Forecast!C2', expected: 150000 },
  { id: 'rev-3y', cell: 'Forecast!E2', expected: 457500 },
  { id: 'gp-3y', cell: 'Forecast!E4', expected: 329400 },
]);

function setupStandalone(label) {
  const root = testDir(label);
  const shim = shimBin(root, { codex: 'echo "codex-cli 0.174.0"' });
  const nodeBin = whichReal('node');
  for (const [name, bin] of [['bun', process.execPath], ['node', nodeBin], ['git', whichReal('git')], ['env', whichReal('env')]]) {
    fs.symlinkSync(bin, path.join(shim, name));
  }
  const env = makeEnv(root, { PATH: shim, GSKILLS_STATE_ROOT: path.join(root, 'resolver'), GBRAIN_TEST_SKILL_LANE_DEADLINE_MS: '10000', GBRAIN_TEST_SKILL_LANE_START_MS: '10000' });
  for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'EXA_API_KEY', 'GEMINI_API_KEY']) expect(env[key]).toBeUndefined();
  const cwd = path.join(root, 'user project workspace');
  const selftestCwd = path.join(root, 'selftest control workspace');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(selftestCwd, { recursive: true });
  const codexCfg = path.join(env.HOME, '.codex', 'config.toml');
  const origCfg = '# synthetic user config\nmodel = "synthetic-local"\n';
  fs.mkdirSync(path.dirname(codexCfg), { recursive: true });
  fs.writeFileSync(codexCfg, origCfg);
  const inst = install(REPO, ['--yes', '--no-schedule', '--harness', 'codex'], env);
  expect(inst.status, inst.out).toBe(0);
  const paths = gskillsPaths(env);
  const hookCmd = readJson(paths.codexHooks).hooks.UserPromptSubmit[0].hooks[0].command;
  return { env, nodeBin, paths, cwd, selftestCwd, codexCfg, origCfg, hookCmd };
}

function resolveExplain(env, prompt, target) {
  const r = gskills(['skills', 'resolve', '--text', prompt, '--explain-target', target, '--harness', 'codex', '--catalog', 'codex-user', '--json'], env);
  expect(r.status, r.out).toBe(0);
  return JSON.parse(r.stdout);
}

function firePrompt(hookCmd, env, sessionId, cwd, prompt) {
  const input = JSON.stringify({ session_id: sessionId, cwd, prompt });
  const r = spawnSync('/bin/sh', ['-c', hookCmd], { env, input, cwd, encoding: 'utf8', timeout: 30_000 });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim() ? JSON.parse(r.stdout)?.hookSpecificOutput?.additionalContext ?? '' : '';
}

function parseBlock(ctx, tag = 'relevant_skills') {
  const body = ctx.match(new RegExp('<' + tag + '>([\\s\\S]*?)<\\/' + tag + '>'))?.[1];
  if (!body) return null;
  const lines = body.split('\n').map((l) => l.trim()).filter(Boolean);
  const entries = lines.filter((l) => l.startsWith('- id:')).map((line) => ({
    id: JSON.parse(line.match(/id:\s*("(?:[^"\\]|\\.)*")/)?.[1] ?? 'null'),
    path: JSON.parse(line.match(/path:\s*("(?:[^"\\]|\\.)*")/)?.[1] ?? 'null'),
  }));
  return { entries, hasFooterRule: lines.some((l) => !l.startsWith('- id:') && l.includes('<this-skill-dir>')) };
}

function checkPrinted(ctx, targetId, { tag = 'relevant_skills', requireFooterRule = true } = {}) {
  const block = parseBlock(ctx, tag);
  if (!block) return { ok: false, stage: 'printed', reason: 'no_' + tag + '_block', block: null, entry: null };
  const entry = block.entries.find((e) => e.id === targetId) ?? null;
  if (!entry) return { ok: false, stage: 'printed', reason: 'missing_pointer', block, entry: null };
  if (!entry.path || !fs.existsSync(entry.path)) return { ok: false, stage: 'printed', reason: 'broken_pointer_path', block, entry };
  if (requireFooterRule && !block.hasFooterRule) return { ok: false, stage: 'printed', reason: 'missing_skill_dir_footer', block, entry };
  return { ok: true, stage: 'printed', reason: null, block, entry };
}

function findFencedCommand(md, pattern) {
  const block = md.match(/```(?:bash|sh)\s*\n([\s\S]*?)```/)?.[1] ?? '';
  return block.split('\n').map((l) => l.replace(/\s+#.*$/, '').trim()).find((l) => pattern.test(l)) ?? null;
}

function runVerbatim(cmd, { skillMdPath, hasFooterRule, cwd, env }) {
  const dir = path.dirname(skillMdPath);
  const prepared = hasFooterRule
    ? cmd.replace(/<this-skill-dir>(\/[^\s"']+)?/g, (_, rel) => shellQuote(rel ? path.join(dir, rel.slice(1)) : dir))
    : cmd;
  const placeholder = prepared.match(/<[a-z0-9][a-z0-9' -]*>/i)?.[0] ?? null;
  if (placeholder) return { ok: false, stage: 'cwd_helper_verbatim', reason: 'residual_placeholder', placeholder, exec: null };
  const r = spawnSync('/bin/sh', ['-c', prepared], { cwd, env, encoding: 'utf8', timeout: 30_000 });
  const exec = { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  return exec.status === 0
    ? { ok: true, stage: 'cwd_helper_verbatim', reason: null, exec }
    : { ok: false, stage: 'cwd_helper_verbatim', reason: 'helper_exec_failed', exec };
}

function checkQrSvg(cwd, relFile, exec) {
  const full = path.join(cwd, relFile);
  if (!fs.existsSync(full)) return { ok: false, stage: 'output_valid', reason: 'output_missing' };
  const svg = fs.readFileSync(full, 'utf8').trim();
  const vb = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
  const size = vb ? Number(vb[1]) : 0;
  const hasShape = /<path\b/.test(svg) || (svg.match(/<rect\b/g)?.length ?? 0) >= 2;
  if (!svg.startsWith('<svg') || !svg.includes('http://www.w3.org/2000/svg') || size < 21 || size !== Number(vb?.[2]) || !hasShape) {
    return { ok: false, stage: 'output_valid', reason: 'qr_svg_invalid' };
  }
  const metaLine = exec?.stderr?.trim().split('\n').reverse().find((l) => l.startsWith('{'));
  const meta = metaLine ? JSON.parse(metaLine) : null;
  if (!meta || meta.svg !== relFile || !(meta.size >= 21)) return { ok: false, stage: 'output_valid', reason: 'qr_meta_invalid' };
  return { ok: true, stage: 'output_valid', reason: null, size, meta };
}

function checkWorkbook({ cwd, relFile, tieoutsFile, sheetDir, nodeBin, env }) {
  if (!fs.existsSync(path.join(cwd, relFile))) return { ok: false, stage: 'output_valid', reason: 'output_missing' };
  const insp = spawnSync(nodeBin, [path.join(sheetDir, 'scripts', 'xlsx-tool.mjs'), 'inspect', relFile, '--cells', '--json'], { cwd, env, encoding: 'utf8', timeout: 30_000 });
  if (insp.status !== 0) return { ok: false, stage: 'output_valid', reason: 'workbook_inspect_failed' };
  const forecast = JSON.parse(insp.stdout).sheets?.find((s) => s.name === 'Forecast')?.cells;
  const aud = spawnSync(nodeBin, [path.join(sheetDir, 'scripts', 'audit-xls.mjs'), relFile, '--tieouts', tieoutsFile, '--json'], { cwd, env, encoding: 'utf8', timeout: 30_000 });
  const audit = aud.stdout ? JSON.parse(aud.stdout) : null;
  if (aud.status !== 0 || !audit?.ok || audit.structure_status !== 'pass' || audit.recalc_status !== 'self_evaluated' || audit.tieout_status !== 'pass' || audit.findings.length !== 0) {
    return { ok: false, stage: 'output_valid', reason: 'workbook_audit_failed', exitCode: aud.status, audit };
  }
  if (forecast?.C2?.value !== 150000 || forecast?.E2?.value !== 457500 || forecast?.E4?.value !== 329400) {
    return { ok: false, stage: 'output_valid', reason: 'workbook_value_mismatch' };
  }
  return { ok: true, stage: 'output_valid', reason: null, audit };
}

function checkTurn2(turn1Ctx, turn2Ctx, turn1Target, turn2Target) {
  const t1 = parseBlock(turn1Ctx);
  if (!t1?.entries.some((e) => e.id === turn1Target)) return { ok: false, stage: 'turn2_clean', reason: 'turn1_missing_target' };
  const t2 = parseBlock(turn2Ctx);
  const t1Polluted = t1.entries.some((e) => e.id === turn2Target);
  const hit = t2?.entries.find((e) => e.id === turn2Target);
  if (!hit?.path || !fs.existsSync(hit.path)) return { ok: false, stage: 'turn2_clean', reason: 'turn2_missing_target', t1Polluted };
  if (t1Polluted) return { ok: false, stage: 'turn2_clean', reason: 'turn1_polluted_shortlist', t1Polluted };
  return { ok: true, stage: 'turn2_clean', reason: null, t1Polluted: false };
}

test('standalone 7-stage user journey and keyless planted-mutation selftest', () => {
  const { env, nodeBin, paths, cwd, selftestCwd, codexCfg, origCfg, hookCmd } = setupStandalone('user-journey');

  const state = readJson(paths.state);
  expect(state.install_profile).toBe('standalone');
  expect(Object.keys(state.skills)).toHaveLength(108);
  expect(fs.existsSync(path.join(paths.app, 'node_modules'))).toBe(false);
  expect(fs.existsSync(paths.gbrainDir)).toBe(false);
  for (const name of ['qr-code', 'spreadsheet-author', 'excalidraw', 'pdf-ingest', 'interview-prep', 'context-now']) {
    expect(fs.existsSync(path.join(paths.skills, name, 'SKILL.md')), name).toBe(true);
  }
  expect(state.skills['brain-pdf']).toBeUndefined();
  expect(state.skills['kicad-atopile-pcb']).toBeUndefined();
  expect(gskills(['doctor'], env).status).toBe(0);
  expect(JSON.parse(gskills(['sets', '--json'], env).stdout)).toMatchObject({ profile: 'standalone', catalog_skills: 174, installed_skills: 108, available_after_link: 45 });

  for (const [prompt, target] of [[PROMPTS.qr, 'qr-code'], [PROMPTS.sheet, 'spreadsheet-author'], [PROMPTS.pdf, 'pdf-ingest'], [PROMPTS.prep, 'interview-prep']]) {
    expect(resolveExplain(env, prompt, target).explain, prompt).toMatchObject({ target, indexed: true, catalog: 'codex-user', rank: 1, excluded: false });
  }
  expect(resolveExplain(env, PROMPTS.quiet, 'qr-code').suggestions).toEqual([]);

  const quietCtx = firePrompt(hookCmd, env, 'sess-quiet', cwd, PROMPTS.quiet);
  expect(parseBlock(quietCtx, 'pinned_skills')).not.toBeNull();
  expect(parseBlock(quietCtx)).toBeNull();

  const qrCtx = firePrompt(hookCmd, env, 'sess-qr-1', cwd, PROMPTS.qr);
  const qrPtr = checkPrinted(qrCtx, 'qr-code', { requireFooterRule: false });
  expect(qrPtr.ok).toBe(true);
  expect(checkPrinted(qrCtx, 'qr-code'), BOUNDARY.stages.printed.blocker).toMatchObject({ ok: false, stage: 'printed', reason: 'missing_skill_dir_footer' });

  for (const [prompt, target, sid] of [[PROMPTS.sheet, 'spreadsheet-author', 'sess-sheet'], [PROMPTS.pdf, 'pdf-ingest', 'sess-pdf']]) {
    const exp = resolveExplain(env, prompt, target);
    expect(exp.explain.rank).toBe(1);
    expect(exp.block_reason, BOUNDARY.stages.printed.blocker).toBe('weak_top_match');
    expect(exp.suggestions).toEqual([]);
    expect(checkPrinted(firePrompt(hookCmd, env, sid, cwd, prompt), target)).toMatchObject({ ok: false, stage: 'printed', reason: 'no_relevant_skills_block' });
  }

  const qrCmd = findFencedCommand(fs.readFileSync(qrPtr.entry.path, 'utf8'), /qr\.mjs.*--svg/);
  expect(qrCmd).toContain('skills/qr-code/scripts/qr.mjs');
  const qrRun = runVerbatim(qrCmd, { skillMdPath: qrPtr.entry.path, hasFooterRule: qrPtr.block.hasFooterRule, cwd, env });
  expect(qrRun, BOUNDARY.stages.cwd_helper_verbatim.blocker).toMatchObject({ ok: false, stage: 'cwd_helper_verbatim', reason: 'helper_exec_failed' });
  expect(qrRun.exec.status).toBe(1);
  expect(qrRun.exec.stderr).toMatch(/MODULE_NOT_FOUND|Cannot find module/);
  expect(qrRun.exec.stderr).toContain('user project workspace');

  expect(checkQrSvg(cwd, 'rsvp.svg', qrRun.exec), BOUNDARY.stages.output_valid.blocker).toMatchObject({ ok: false, stage: 'output_valid', reason: 'output_missing' });
  expect(fs.existsSync(path.join(cwd, 'out.xlsx'))).toBe(false);

  expect(checkPrinted(firePrompt(hookCmd, env, 'sess-ex-fresh', cwd, PROMPTS.turn2), 'excalidraw', { requireFooterRule: false }).ok).toBe(true);
  const turn2Ctx = firePrompt(hookCmd, env, 'sess-qr-1', cwd, PROMPTS.turn2);
  expect(checkTurn2(qrCtx, turn2Ctx, 'qr-code', 'excalidraw'), BOUNDARY.stages.turn2_clean.blocker).toMatchObject({ ok: false, stage: 'turn2_clean', reason: 'turn2_missing_target', t1Polluted: true });

  const qrDir = path.join(paths.skills, 'qr-code');
  const sheetDir = path.join(paths.skills, 'spreadsheet-author');
  const qrDirect = spawnSync(nodeBin, [path.join(qrDir, 'scripts', 'qr.mjs'), 'https://example.com/rsvp', '--svg', 'rsvp.svg', '--text'], { cwd: selftestCwd, env, encoding: 'utf8', timeout: 30_000 });
  expect(qrDirect.status, qrDirect.stderr).toBe(0);
  expect(checkQrSvg(selftestCwd, 'rsvp.svg', qrDirect).ok).toBe(true);

  fs.copyFileSync(path.join(sheetDir, 'examples', 'hello-model.json'), path.join(selftestCwd, 'spec.json'));
  fs.writeFileSync(path.join(selftestCwd, 'tieouts.json'), JSON.stringify(TIEOUTS));
  const sheetBuild = spawnSync(nodeBin, [path.join(sheetDir, 'scripts', 'xlsx-tool.mjs'), 'build', 'spec.json', 'out.xlsx', '--json'], { cwd: selftestCwd, env, encoding: 'utf8', timeout: 30_000 });
  expect(sheetBuild.status, sheetBuild.stderr).toBe(0);
  expect(checkWorkbook({ cwd: selftestCwd, relFile: 'out.xlsx', tieoutsFile: 'tieouts.json', sheetDir, nodeBin, env }).ok).toBe(true);

  const prepCtx = firePrompt(hookCmd, env, 'sess-st-t2', selftestCwd, PROMPTS.prep);
  const prepTurn2Ctx = firePrompt(hookCmd, env, 'sess-st-t2', selftestCwd, PROMPTS.turn2);
  expect(checkTurn2(prepCtx, prepTurn2Ctx, 'interview-prep', 'excalidraw').ok).toBe(true);

  const m1 = checkPrinted(qrCtx.split('\n').filter((l) => !l.includes('id: "qr-code"')).join('\n'), 'qr-code', { requireFooterRule: false });
  expect(m1).toMatchObject({ ok: false, stage: 'printed', reason: 'missing_pointer' });

  const m2 = runVerbatim('node <skill-dir>/scripts/qr.mjs --svg rsvp.svg https://example.com', { skillMdPath: qrPtr.entry.path, hasFooterRule: true, cwd: selftestCwd, env });
  expect(m2).toMatchObject({ ok: false, stage: 'cwd_helper_verbatim', reason: 'residual_placeholder', placeholder: '<skill-dir>', exec: null });
  expect(runVerbatim('node <this-skill-dir>/scripts/qr.mjs --svg rsvp.svg https://example.com', { skillMdPath: qrPtr.entry.path, hasFooterRule: false, cwd: selftestCwd, env })).toMatchObject({ ok: false, stage: 'cwd_helper_verbatim', reason: 'residual_placeholder', placeholder: '<this-skill-dir>', exec: null });

  const m3 = runVerbatim('node ' + shellQuote(path.join(qrDir, 'scripts', 'missing-qr.mjs')) + ' --svg rsvp.svg https://example.com', { skillMdPath: qrPtr.entry.path, hasFooterRule: true, cwd: selftestCwd, env });
  expect(m3).toMatchObject({ ok: false, stage: 'cwd_helper_verbatim', reason: 'helper_exec_failed' });
  expect(m3.exec.stderr).toMatch(/MODULE_NOT_FOUND|Cannot find module/);

  const xlsxPath = path.join(selftestCwd, 'out.xlsx');
  const entries = new Map(readZip(fs.readFileSync(xlsxPath)).entries);
  const xml = entries.get('xl/worksheets/sheet2.xml').toString('utf8');
  expect(xml).toContain('<f>SUM(B2:D2)</f>');
  entries.set('xl/worksheets/sheet2.xml', Buffer.from(xml.replace('<f>SUM(B2:D2)</f>', '<f>SUM(B2:C2)</f>'), 'utf8'));
  fs.writeFileSync(xlsxPath, writeZip(entries));
  const m4 = checkWorkbook({ cwd: selftestCwd, relFile: 'out.xlsx', tieoutsFile: 'tieouts.json', sheetDir, nodeBin, env });
  expect(m4).toMatchObject({ ok: false, stage: 'output_valid', reason: 'workbook_audit_failed', exitCode: 5 });
  expect(m4.audit.structure_status).toBe('fail');
  expect(m4.audit.findings.some((f) => f.rule_id === 'xlsx/stale-cache')).toBe(true);

  fs.writeFileSync(path.join(selftestCwd, 'rsvp.svg'), '<svg></svg>\n');
  const m5 = checkQrSvg(selftestCwd, 'rsvp.svg', qrDirect);
  expect(m5).toMatchObject({ ok: false, stage: 'output_valid', reason: 'qr_svg_invalid' });

  const m6 = checkTurn2(prepCtx, '<pinned_skills>\n</pinned_skills>', 'interview-prep', 'excalidraw');
  expect(m6).toMatchObject({ ok: false, stage: 'turn2_clean', reason: 'turn2_missing_target' });

  const signatures = [m1, m2, m3, m4, m5, m6].map((m) => m.stage + ':' + m.reason);
  expect(new Set(signatures).size).toBe(signatures.length);

  const installedCfg = fs.readFileSync(codexCfg, 'utf8');
  const editedCfg = installedCfg + 'approval_policy = "on-request"\n';
  fs.writeFileSync(codexCfg, editedCfg);
  const rbEdit = gskills(['rollback'], env);
  expect(rbEdit.status).not.toBe(0);
  expect(rbEdit.out).toContain('GSKILLS_ROLLBACK_BLOCKED');
  expect(rbEdit.out).toContain('config.toml');
  expect(fs.readFileSync(codexCfg, 'utf8')).toBe(editedCfg);
  expect(fs.existsSync(paths.state)).toBe(true);

  fs.writeFileSync(codexCfg, installedCfg);
  const rbDry = gskills(['rollback', '--dry-run'], env);
  expect(rbDry.status, rbDry.out).toBe(0);
  const rbReal = gskills(['rollback'], env);
  expect(rbReal.status, rbReal.out).toBe(0);
  expect(fs.readFileSync(codexCfg, 'utf8')).toBe(origCfg);
  expect(fs.existsSync(paths.state)).toBe(false);
  expect(fs.existsSync(paths.codexHooks)).toBe(false);
});
