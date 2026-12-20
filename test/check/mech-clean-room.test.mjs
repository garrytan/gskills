import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { check, CONTRACT, tree } from './_import.mjs';

const REPO = path.resolve(import.meta.dir, '../..');

const VALID_MECH = [
  '---',
  'name: mech-demo-check',
  'version: 1.0.0',
  'description: "Mechanism kinematics, linkage sweep, DOF, and exact constraint checks for assemblies."',
  'triggers:',
  '  - "mechanism kinematics check"',
  '  - "linkage degrees of freedom"',
  'mutating: false',
  'proactive: on-request',
  '---',
  '',
  '# Demo',
  '',
  '## Trigger & Negative Scope',
  'Load for mechanisms.',
  '',
  '## Physical Invariant',
  'Mobility equals driven inputs.',
  '',
  '## Governing Equation',
  'M = 3*(n-1) - 2*j_1 - j_2.',
  '',
  '## Validity Limits',
  'Exact trigonometry for large angles.',
  '',
  '## Synthetic Counterexample',
  'Three collinear hinges bind under flange bow.',
  '',
].join('\n');

const VALID_PROV = JSON.stringify({
  $schema: '../docs/schemas/provenance.v1.schema.json',
  schema_version: 1,
  authored_by: 'human',
  updated_at: '2026-12-20',
  do_not_use_when: ['Do not use for software state machines or consumer shopping.'],
}, null, 2) + '\n';

describe('mech-clean-room check rule', () => {
  test('passes on live repository with 0 findings', () => {
    const res = check(REPO, { only: ['mech-clean-room'] });
    expect(res.findings).toEqual([]);
  });

  test('passes on valid 5-heading mech-* skill with provenance', () => {
    const root = tree({
      'gskills.json': CONTRACT,
      'skills/mech-demo-check/SKILL.md': VALID_MECH,
      'provenance/mech-demo-check.json': VALID_PROV,
    });
    expect(check(root, { only: ['mech-clean-room'] }).findings).toEqual([]);
  });

  test('rejects extra heading, missing provenance, >14 triggers, >1800 tokens, and chair wording in mech-kinematics-constraints', () => {
    const tooManyTrigs = Array.from({ length: 15 }, (_, i) => '  - "trigger phrase ' + i + '"').join('\n');
    const badKinematics = [
      '---',
      'name: mech-kinematics-constraints',
      'version: 1.0.0',
      'description: "Slocum linkage rules for folding chair geometry and x-frame motion."',
      'triggers:',
      tooManyTrigs,
      'mutating: false',
      'proactive: on-request',
      '---',
      '',
      '# Bad',
      '## Trigger & Negative Scope',
      'x',
      '## Extra Heading',
      'Ref L1234 under CC BY-NC-SA. ' + 'word '.repeat(2000),
    ].join('\n');
    const root = tree({
      'gskills.json': CONTRACT,
      'skills/mech-kinematics-constraints/SKILL.md': badKinematics,
    });
    const msgs = check(root, { only: ['mech-clean-room'] }).findings.map((f) => f.message);
    expect(msgs.some((m) => m.includes('maximum 14'))).toBe(true);
    expect(msgs.some((m) => m.includes('first 72 chars'))).toBe(true);
    expect(msgs.some((m) => m.includes('missing required public provenance'))).toBe(true);
    expect(msgs.some((m) => m.includes('maximum 1800'))).toBe(true);
    expect(msgs.some((m) => m.includes('5 clean-room ## headings'))).toBe(true);
    expect(msgs.some((m) => m.includes('L####'))).toBe(true);
    expect(msgs.some((m) => m.includes('CC BY-NC-SA'))).toBe(true);
    expect(msgs.some((m) => m.includes('no chair/X-frame/sling'))).toBe(true);
  });
});
