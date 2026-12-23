import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { extractFrontmatter, parseSkillDoc, parseSkillJobs, yamlFields } from '../../lib/core/yaml.js';
import { parseComposes } from '../../lib/core/resolver.js';
import { parseFrontmatter as checkParseFrontmatter, yamlFields as checkYamlFields } from '../../tools/check/lib.mjs';
import { checkSkill, readFrontmatter as lcReadFrontmatter } from '../../lib/load-check.mjs';
import { check, loadAllow } from '../../tools/check/run.mjs';
import { CONTRACT, run, skill, tree } from '../check/_import.mjs';
import {
  PARSER_ALIGNMENT_INVALID_COMPOSES,
  PARSER_ALIGNMENT_VALID_FIXTURES,
} from '../fixtures/composable/parser-alignment.mjs';

const REPO = path.resolve(import.meta.dirname, '..', '..');
const YAML_FENCE_RE = new RegExp('```yaml\\n([\\s\\S]*?)```', 'g');

describe('shared parser-alignment fixture table (frontmatter.ts == tools/check/lib.mjs == lib/load-check.mjs)', () => {
  test('all three parsers agree on valid composes, gbrain_jobs, and credentials frontmatter without swallowing sibling keys', () => {
    for (const fx of PARSER_ALIGNMENT_VALID_FIXTURES) {
      const core = extractFrontmatter(fx.markdown);
      const viaYamlFields = checkYamlFields(core.raw);
      const viaCoreYamlFields = yamlFields(core.raw);
      const chk = checkParseFrontmatter(fx.markdown);
      const lc = lcReadFrontmatter(fx.markdown);

      expect(core.error, fx.id).toBeUndefined();
      expect(chk.error, fx.id).toBeUndefined();
      expect(lc.problems, fx.id).toEqual([]);
      expect(viaYamlFields, fx.id).toEqual(viaCoreYamlFields);
      expect(chk.data, fx.id).toEqual(core.data);
      expect(JSON.parse(JSON.stringify(lc.data)), fx.id).toEqual(JSON.parse(JSON.stringify(core.data)));

      for (const [k, v] of Object.entries(fx.expectedKeys)) {
        expect(core.data[k], fx.id + ':' + k).toEqual(v);
        expect(chk.data[k], fx.id + ':' + k).toEqual(v);
        expect(lc.data[k], fx.id + ':' + k).toEqual(v);
      }

      if (fx.expectedComposes) {
        const doc = parseSkillDoc(fx.markdown);
        expect(doc.composes ?? [], fx.id).toEqual(fx.expectedComposes);
        expect(parseComposes(chk.data.composes).composes, fx.id).toEqual(fx.expectedComposes);
        expect(parseComposes(lc.data.composes).composes, fx.id).toEqual(fx.expectedComposes);
      }
      if (fx.expectedJobs) {
        expect(parseSkillJobs(core.data.gbrain_jobs).jobs, fx.id).toEqual(fx.expectedJobs);
        expect(parseSkillJobs(chk.data.gbrain_jobs).jobs, fx.id).toEqual(fx.expectedJobs);
        expect(parseSkillJobs(lc.data.gbrain_jobs).jobs, fx.id).toEqual(fx.expectedJobs);
      }
    }
  });

  test('all three parsers and load-check fail closed identically on malformed composes and uses: alias', () => {
    for (const fx of PARSER_ALIGNMENT_INVALID_COMPOSES) {
      const core = extractFrontmatter(fx.markdown);
      const chk = checkParseFrontmatter(fx.markdown);
      const lc = lcReadFrontmatter(fx.markdown);
      expect(chk.data, fx.id).toEqual(core.data);
      expect(JSON.parse(JSON.stringify(lc.data)), fx.id).toEqual(JSON.parse(JSON.stringify(core.data)));

      if (fx.expectedLoadCheckRule === 'composes/schema') {
        expect(parseComposes(core.data.composes).problems.length, fx.id).toBeGreaterThan(0);
        expect(parseComposes(chk.data.composes).problems.length, fx.id).toBeGreaterThan(0);
        expect(parseComposes(lc.data.composes).problems.length, fx.id).toBeGreaterThan(0);
      }

      const verdict = checkSkill(
        { name: core.data.name, dir: '', files: [{ path: 'SKILL.md', kind: 'file', size: Buffer.byteLength(fx.markdown) }] },
        { bytes: new Map([['SKILL.md', Buffer.from(fx.markdown)]]) },
      );
      expect(verdict.verdict, fx.id).toBe('refused');
      expect(verdict.refusals.map((r) => r.rule), fx.id).toEqual([fx.expectedLoadCheckRule]);
      expect(verdict.refusals.some((r) => r.rule === 'b/frontmatter-shape'), fx.id).toBe(false);
      if (fx.expectedLoadCheckRule === 'composes/alias-uses') {
        expect(verdict.refusals[0].fix).toBe('rename uses: to composes:');
      }
    }
  });
});

describe('tools/check/rules/composes.mjs — repo lint rule & strict allow.json scoping', () => {
  test('passes on valid same-set composable skills and catches all repo-lint violations', () => {
    const sets = JSON.stringify({
      schema_version: 1,
      sets: {
        default: { description: 'Default.', skills: ['base-std', 'def-ok'] },
        optA: { description: 'Opt A.', skills: ['opt-a-base', 'opt-a-parent'] },
        optB: { description: 'Opt B.', skills: ['opt-b-base'] },
      },
    });
    const brainModes = JSON.stringify({
      skills: {
        'base-std': { brain_mode: 'none' },
        'def-ok': { brain_mode: 'none' },
        'opt-a-base': { brain_mode: 'none' },
        'opt-a-parent': { brain_mode: 'none' },
        'opt-b-base': { brain_mode: 'required' },
      },
    });

    const clean = run({
      'sets.json': sets,
      'brain-modes.json': brainModes,
      'skills/base-std/SKILL.md': skill('base-std') + '\n## §1 Units\nUse mm.\n',
      'skills/def-ok/SKILL.md': skill('def-ok', 'composes:\n  - skill: base-std\n    mode: required\n    sections:\n      - "§1"\n  - skill: opt-b-base\n    mode: optional\n'),
      'skills/opt-a-base/SKILL.md': skill('opt-a-base') + '\n## §1 Layout\nUse grid.\n',
      'skills/opt-a-parent/SKILL.md': skill('opt-a-parent', 'composes:\n  - skill: opt-a-base\n    mode: required\n    sections:\n      - "§1"\n  - skill: base-std\n    mode: required\n'),
      'skills/opt-b-base/SKILL.md': skill('opt-b-base'),
    }, 'composes');
    expect(clean).toEqual([]);

    const dirty = run({
      'sets.json': sets,
      'brain-modes.json': brainModes,
      'skills/base-std/SKILL.md': skill('base-std', 'audience: owner\n') + '\n## §1 Units\nUse mm.\n',
      'skills/def-ok/SKILL.md': skill('def-ok', 'uses:\n  - opt-a-base\ncomposes:\n  - skill: base-std\n    mode: required\n    sections:\n      - "§9"\n  - skill: opt-a-base\n    mode: required\n'),
      'skills/opt-a-base/SKILL.md': skill('opt-a-base', 'composes:\n  - opt-a-parent\n'),
      'skills/opt-a-parent/SKILL.md': skill('opt-a-parent', 'composes:\n  - opt-a-base\n  - opt-b-base\n'),
      'skills/opt-b-base/SKILL.md': skill('opt-b-base'),
    }, 'composes');

    const codes = dirty.map((f) => f.code);
    expect(codes).toContain('composes/alias-uses');
    expect(codes).toContain('composes/section-missing');
    expect(codes).toContain('composes/set-closure');
    expect(codes).toContain('composes/audience-closure');
    expect(codes).toContain('composes/cycle');
    expect(codes).toContain('composes/brain-mode-closure');
    for (const f of dirty) {
      expect(f.message).toContain(f.code + ':');
      expect(f.fix.length).toBeGreaterThan(0);
    }
  });

  test('allow.json permits only exact { rule: "composes", code: "composes/duplication", path, child, reason } and never mutes cycles or dangling', () => {
    const shared = [
      'Every drawing must declare projection angle explicitly in the title block.',
      'Never omit the primary, secondary, and tertiary datum reference frames.',
      'All linear dimensions shall specify tolerance to two decimal places in mm.',
    ].join('\n');

    const baseFiles = {
      'gskills.json': CONTRACT,
      'skills/base/SKILL.md': skill('base') + '\n' + shared + '\n',
      'skills/parent/SKILL.md': skill('parent', 'composes:\n  - base\n  - ghost-skill\n') + '\n' + shared + '\n',
    };

    const exactAllowRoot = tree({
      ...baseFiles,
      'tools/check/allow.json': JSON.stringify([
        {
          rule: 'composes',
          code: 'composes/duplication',
          path: 'skills/parent/SKILL.md',
          child: 'base',
          reason: 'intentional verified exception for exact duplicated summary table',
        },
      ]),
    });
    const res = check(exactAllowRoot, { only: ['composes'] });
    expect([...res.findings, ...res.warnings].some((f) => f.code === 'composes/duplication')).toBe(false);
    expect(res.findings.some((f) => f.code === 'composes/dangling' && f.child === 'ghost-skill')).toBe(true);

    for (const badEntry of [
      { rule: 'composes', path: 'skills/parent/SKILL.md', reason: 'too broad without code and child' },
      { rule: 'composes', code: 'composes/cycle', path: 'skills/parent/SKILL.md', child: 'base', reason: 'trying to mute a cycle' },
      { rule: 'composes', code: 'composes/dangling', path: 'skills/parent/SKILL.md', child: 'ghost-skill', reason: 'trying to mute a missing target' },
      { rule: 'composes', code: 'composes/duplication', path: 'skills/', child: 'base', reason: 'folder prefix must be refused' },
      { rule: 'composes/duplication', path: 'skills/parent/SKILL.md', child: 'base', reason: 'sub-rule string instead of canonical rule+code' },
    ]) {
      const badRoot = tree({
        ...baseFiles,
        'tools/check/allow.json': JSON.stringify([badEntry]),
      });
      expect(() => loadAllow(badRoot)).toThrow(/composes entries must specify/);
    }
  });

  test('docs/skill-resolver.md YAML composes example parses cleanly through parseComposes', () => {
    const doc = fs.readFileSync(path.join(REPO, 'docs', 'skill-resolver.md'), 'utf8');
    const blocks = [...doc.matchAll(YAML_FENCE_RE)].map((m) => m[1]);
    const composeBlocks = blocks.filter((b) => /\bcomposes:/m.test(b));
    expect(composeBlocks.length).toBeGreaterThan(0);
    for (const b of composeBlocks) {
      const data = yamlFields(b);
      expect(data).not.toBeNull();
      const parsed = parseComposes(data.composes);
      expect(parsed.problems).toEqual([]);
      expect(parsed.composes.length).toBeGreaterThan(0);
    }
  });
});
