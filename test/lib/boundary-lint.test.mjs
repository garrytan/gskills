import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BOUNDARY_LINT_CODES,
  CATCHALL_RE,
  NEGATIVE_CLAUSE_RE,
  checkSingleLineYamlDescription,
  inspectSingleLineYamlScalar,
  lintSkillBoundaries,
} from '../../lib/boundary-lint.mjs';
import { checkSkill } from '../../lib/load-check.mjs';
import { formatLintLines, lintCommand, lintSkillFolder } from '../../lib/install/mine-lint.mjs';
import { inspectSkillDescriptionState } from '../../lib/install/sync-discovery.mjs';
import { checkSingleLineYamlDescription as triggerMatrixCheckDesc } from '../../tools/eval/trigger-matrix.mjs';

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('lib/boundary-lint.mjs — canonical zero-I/O YAML scalar & boundary checks', () => {
  test('checkSingleLineYamlDescription preserves exact { ok, style } contract across all YAML forms', () => {
    expect(checkSingleLineYamlDescription('name: demo\ndescription: Single-line description.')).toEqual({ ok: true, style: 'single_line' });
    expect(checkSingleLineYamlDescription('name: demo\ndescription: "Quoted single line"')).toEqual({ ok: true, style: 'single_line' });
    expect(checkSingleLineYamlDescription('name: demo\ndescription: "Two\\nlines"')).toEqual({ ok: false, style: 'escaped_newline' });
    expect(checkSingleLineYamlDescription('name: demo\ndescription: "Single line." # trailing \\n comment')).toEqual({ ok: true, style: 'single_line' });
    expect(checkSingleLineYamlDescription('name: demo\ndescription: "Say \\"hi\\"\\nnext"')).toEqual({ ok: false, style: 'escaped_newline' });
    expect(checkSingleLineYamlDescription('name: demo\ndescription: "Trailing\\\\" # \\n')).toEqual({ ok: true, style: 'single_line' });
    expect(checkSingleLineYamlDescription("name: demo\ndescription: 'Single quoted'")).toEqual({ ok: true, style: 'single_line' });
    expect(checkSingleLineYamlDescription('name: demo\ndescription: >-\n  folded block')).toEqual({ ok: false, style: 'folded_block' });
    expect(checkSingleLineYamlDescription('name: demo\ndescription: |\n  literal block')).toEqual({ ok: false, style: 'literal_block' });
    expect(checkSingleLineYamlDescription('name: demo\ndescription: >2\n  folded with indent')).toEqual({ ok: false, style: 'folded_block' });
    expect(checkSingleLineYamlDescription('name: demo\ndescription: >\n  folded\nwhen_to_use: ok')).toEqual({ ok: false, style: 'folded_block' });
    expect(checkSingleLineYamlDescription('name: demo\ndescription: first line\n  continued line')).toEqual({ ok: false, style: 'multiline_wrapped' });
    expect(checkSingleLineYamlDescription('name: demo\ndescription:\n  - a\n  - b')).toEqual({ ok: false, style: 'multiline_empty_header' });
    expect(checkSingleLineYamlDescription('name: demo\ndescription:')).toEqual({ ok: false, style: 'multiline_empty_header' });
    expect(checkSingleLineYamlDescription('name: demo')).toEqual({ ok: false, style: 'missing' });
    // Ignores indented nested description: under another key
    expect(checkSingleLineYamlDescription('name: demo\nmeta:\n  description: nested\ndescription: Top-level line')).toEqual({ ok: true, style: 'single_line' });
  });

  test('canonical checkSingleLineYamlDescription matches trigger-matrix.mjs and sync-discovery.mjs 1:1', () => {
    expect(triggerMatrixCheckDesc).toBe(checkSingleLineYamlDescription);
    const cases = [
      { fm: 'name: demo\ndescription: Single line.', validSingleLine: true, multilineDescription: false, missingDescription: false },
      { fm: 'name: demo\ndescription: >\n  Multi line.', validSingleLine: false, multilineDescription: true, missingDescription: false },
      { fm: 'name: demo\ndescription: Start\n  continued.', validSingleLine: false, multilineDescription: true, missingDescription: false },
      { fm: 'name: demo', validSingleLine: false, multilineDescription: false, missingDescription: true },
    ];
    for (const c of cases) {
      expect(checkSingleLineYamlDescription(c.fm).ok).toBe(c.validSingleLine);
      const md = '---\n' + c.fm + '\n---\n\n# Body\n';
      const st = inspectSkillDescriptionState(md);
      expect(st.validSingleLine).toBe(c.validSingleLine);
      expect(st.multilineDescription).toBe(c.multilineDescription);
      expect(st.missingDescription).toBe(c.missingDescription);
    }
  });

  test('inspectSingleLineYamlScalar handles arbitrary keys and preserves exact 1-based line numbers', () => {
    const fm = [
      'name: demo',
      'description: Clean single-line description.',
      'when_to_use: >',
      '  Block scalar value',
    ].join('\n');
    const desc = inspectSingleLineYamlScalar(fm, 'description');
    const wtu = inspectSingleLineYamlScalar(fm, 'when_to_use');
    expect(desc.ok).toBe(true);
    expect(desc.line).toBe(2); // 1-based line inside raw frontmatter block
    expect(wtu.ok).toBe(false);
    expect(wtu.style).toBe('folded_block');
    expect(wtu.line).toBe(3);
  });

  test('lintSkillBoundaries detects description_multiline, when_to_use_shape, when_to_use_negative, and mece_catchall', () => {
    const clean = [
      '---',
      'name: demo',
      'description: Converts CSV spreadsheets into normalized SQLite tables.',
      'when_to_use: When the user asks to import or query local CSV spreadsheets in SQLite.',
      '---',
      '',
      '# Demo',
    ].join('\n');
    expect(lintSkillBoundaries(clean)).toEqual([]);

    // 1. Multiline description
    const multi = [
      '---',
      'name: demo',
      'description: >-',
      '  Multi-line description text.',
      '---',
    ].join('\n');
    const multiFindings = lintSkillBoundaries(multi);
    expect(multiFindings.map((f) => f.code)).toEqual([BOUNDARY_LINT_CODES.DESCRIPTION_MULTILINE]);
    expect(multiFindings[0].line).toBe(3); // 1-based line in full SKILL.md (--- is line 1)
    expect(multiFindings[0].fix).toContain('single-line YAML scalar');

    // 2. when_to_use block scalar / non-scalar shape
    const badWtuBlock = [
      '---',
      'name: demo',
      'description: Good single line.',
      'when_to_use: |',
      '  Multi-line trigger guidance.',
      '---',
    ].join('\n');
    const blockFindings = lintSkillBoundaries(badWtuBlock);
    expect(blockFindings.map((f) => f.code)).toEqual([BOUNDARY_LINT_CODES.WHEN_TO_USE_SHAPE]);

    const badWtuArray = [
      '---',
      'name: demo',
      'description: Good single line.',
      'when_to_use:',
      '  - item one',
      '  - item two',
      '---',
    ].join('\n');
    expect(lintSkillBoundaries(badWtuArray).map((f) => f.code)).toContain(BOUNDARY_LINT_CODES.WHEN_TO_USE_SHAPE);

    // 3. when_to_use negative exclusion clause
    const negWtu = [
      '---',
      'name: demo',
      'description: Formats SQL migrations.',
      'when_to_use: Use for SQL migrations; do not use for NoSQL schemas.',
      '---',
    ].join('\n');
    const negFindings = lintSkillBoundaries(negWtu);
    expect(negFindings.map((f) => f.code)).toEqual([BOUNDARY_LINT_CODES.WHEN_TO_USE_NEGATIVE]);
    expect(negFindings[0].fix).toContain('do_not_use_when');

    // 4. MECE catch-all phrasing in description or when_to_use
    const catchall = [
      '---',
      'name: demo',
      'description: General-purpose assistant that helps with anything the user asks.',
      '---',
    ].join('\n');
    const caFindings = lintSkillBoundaries(catchall);
    expect(caFindings.map((f) => f.code)).toEqual([BOUNDARY_LINT_CODES.MECE_CATCHALL]);
    expect(caFindings[0].severity).toBe('warning');
    expect(CATCHALL_RE.test('General-purpose helper')).toBe(true);
    expect(NEGATIVE_CLAUSE_RE.test("don't use for web scraping")).toBe(true);
  });

  test('lib/load-check.mjs attaches direct fix hint on use_when: unknown-key refusal', () => {
    const raw = Buffer.from(
      [
        '---',
        'name: demo',
        'description: Single line description.',
        'use_when: When asked to parse logs.',
        '---',
        '',
        '# Demo',
      ].join('\n') + '\n',
    );
    const bytes = new Map([['skills/demo/SKILL.md', raw]]);
    const res = checkSkill(
      { name: 'demo', dir: 'skills/demo', skillFile: 'skills/demo/SKILL.md', files: [{ path: 'skills/demo/SKILL.md', size: raw.length }] },
      { bytes, lookup: (p) => (bytes.has(p) ? { type: 'file' } : null) },
    );
    expect(res.refusals.length).toBeGreaterThan(0);
    const refusal = res.refusals.find((r) => r.rule === 'b/frontmatter-unknown-key');
    expect(refusal).toBeDefined();
    expect(refusal.fix).toBe('rename use_when: to when_to_use:');
  });

  test('gskills mine lint surfaces boundary checks as warnings (exit 0), renders fix: lines, and scrubs unexpected trace errors', () => {
    const dir = makeTmp('gskills-minelint-boundary-');
    try {
      const skillDir = path.join(dir, 'demo-skill');
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        [
          '---',
          'name: demo-skill',
          'description: >-',
          '  General-purpose helper that helps with anything.',
          'when_to_use: Use for demos; do not use for production.',
          '---',
          '',
          '# Demo Skill',
          '',
          'Run clean deterministic steps.',
        ].join('\n') + '\n',
      );

      // 1. Boundary issues are warnings (ok: true, errors: 0) and include fix lines
      const res = lintSkillFolder(skillDir, { name: 'demo-skill' });
      expect(res.ok).toBe(true);
      expect(res.errors).toBe(0);
      const warns = res.findings.filter((f) => f.severity === 'warning');
      const warnRules = warns.map((w) => w.rule);
      expect(warnRules).toContain('description-multiline');
      expect(warnRules).toContain('when-to-use-negative');
      expect(warnRules).toContain('mece-catchall');
      for (const w of warns) {
        expect(typeof w.fix).toBe('string');
        expect(w.fix.length).toBeGreaterThan(5);
      }

      // 2. CLI formatLintLines renders the 6-space fix: hint under warnings and lintCommand exits 0
      const lines = [];
      const exitCode = lintCommand([skillDir], {
        paths: { root: dir, skills: path.join(dir, 'skills'), traces: path.join(dir, 'traces') },
        log: (line) => lines.push(line),
      });
      expect(exitCode).toBe(0);
      const rendered = lines.join('\n');
      expect(rendered).toContain('description-multiline');
      expect(rendered).toContain('      fix: ');

      // 3. Load-check use_when refusal also renders its fix: line in mine lint
      const useWhenDir = path.join(dir, 'use-when-skill');
      fs.mkdirSync(useWhenDir, { recursive: true });
      fs.writeFileSync(
        path.join(useWhenDir, 'SKILL.md'),
        [
          '---',
          'name: use-when-skill',
          'description: Single line description.',
          'use_when: When testing alias fix hints.',
          '---',
          '',
          '# Use When Skill',
        ].join('\n') + '\n',
      );
      const uwRes = lintSkillFolder(useWhenDir, { name: 'use-when-skill' });
      expect(uwRes.ok).toBe(false);
      const formattedUw = formatLintLines({
        ok: false,
        skills: [uwRes],
        summary: { skills: 1, errors: uwRes.errors, warnings: uwRes.warnings },
      }).join('\n');
      expect(formattedUw).toContain('fix: rename use_when: to when_to_use:');

      // 4. Unexpected internal throw from boundaryLinter writes scrubbed trace under traceDir (never echoing secrets)
      const traceDir = path.join(dir, 'traces');
      const fakeSecret = ['sk', 'ant', 'api03', 'SecretToken1234567890ABCDEFGH'].join('-');
      const thrownRes = lintSkillFolder(skillDir, {
        name: 'demo-skill',
        traceDir,
        boundaryLinter: () => {
          throw new Error('boom with token ' + fakeSecret);
        },
      });
      expect(thrownRes.ok).toBe(true); // warning-only; never blocks user skill lint
      const internalErr = thrownRes.findings.find((e) => e.rule === 'boundary-lint/internal-error');
      expect(internalErr).toBeDefined();
      expect(internalErr.message).not.toContain(fakeSecret);
      expect(internalErr.trace).toBeTruthy();
      expect(fs.existsSync(internalErr.trace)).toBe(true);
      const traceBody = fs.readFileSync(internalErr.trace, 'utf8');
      expect(traceBody).not.toContain(fakeSecret);
      expect(traceBody).toMatch(/\[REDACTED|<redacted/i);

      // 5. Escaped newline inside double-quoted description, quoted description key, and zero-width char in when_to_use
      const escNewlineRes = lintSkillBoundaries([
        '---',
        'name: esc-newline',
        'description: "First line\\nSecond line."',
        'when_to_use: "Use for \u200b hidden chars."',
        '---',
        '',
        '# Body',
      ].join('\n'), { path: 'skills/esc-newline/SKILL.md', mode: 'ci' });
      expect(escNewlineRes.some((f) => f.code === BOUNDARY_LINT_CODES.DESCRIPTION_MULTILINE && f.style === 'escaped_newline')).toBe(true);
      expect(escNewlineRes.some((f) => f.code === BOUNDARY_LINT_CODES.WHEN_TO_USE_SHAPE)).toBe(true);

      const quotedKeyRes = lintSkillBoundaries([
        '---',
        'name: quoted-key',
        '"description": "Single line under quoted key."',
        '---',
        '',
        '# Body',
      ].join('\n'), { path: 'skills/quoted-key/SKILL.md', mode: 'ci' });
      expect(quotedKeyRes.some((f) => f.code === BOUNDARY_LINT_CODES.DESCRIPTION_MULTILINE && f.style === 'quoted_key')).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
