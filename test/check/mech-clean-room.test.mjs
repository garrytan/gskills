import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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

  test('rejects missing headings, missing provenance, textbook lead, L#### refs, and CC BY-NC-SA, and reports >14 triggers and >1800 tokens', () => {
    const tooManyTrigs = Array.from({ length: 15 }, (_, i) => '  - "trigger phrase ' + i + '"').join('\n');
    const badKinematics = [
      '---',
      'name: mech-kinematics-constraints',
      'version: 1.0.0',
      'description: "Slocum linkage rules for general multi-bar mechanism motion."',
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
    const res = check(root, { only: ['mech-clean-room'] });
    const msgs = res.findings.map((f) => f.message);
    const reported = res.warnings.map((f) => f.message);
    expect(reported.some((m) => m.includes('maximum 14'))).toBe(true);
    expect(msgs.some((m) => m.includes('first 72 chars'))).toBe(true);
    expect(msgs.some((m) => m.includes('missing required public provenance'))).toBe(true);
    expect(reported.some((m) => m.includes('maximum 1800'))).toBe(true);
    expect(msgs.some((m) => m.includes('5 clean-room ## headings'))).toBe(true);
    expect(msgs.some((m) => m.includes('L####'))).toBe(true);
    expect(msgs.some((m) => m.includes('CC BY-NC-SA'))).toBe(true);
  });

  test('inline Python fallback templates execute cleanly and handle sweep endpoint and zero-angle stop boundaries', () => {
    const extractPy = (slug) => {
      const md = fs.readFileSync(path.join(REPO, 'skills', slug, 'SKILL.md'), 'utf8');
      const m = md.match(/\`\`\`python\n([\s\S]*?)\n\`\`\`/);
      if (!m) throw new Error('missing python block in ' + slug);
      return m[1];
    };
    const runPy = (code) => JSON.parse(execFileSync('python3', ['-c', code], { encoding: 'utf8' }).trim().split('\n').pop());

    const kinCode = extractPy('mech-kinematics-constraints');
    const nonStepAligned = runPy(kinCode + '\nprint(json.dumps(sweep_four_bar(1.0, 1.0, 0.011, 0.011, 1.0, 2.0)))');
    expect(nonStepAligned.status).toBe('fail');
    expect(nonStepAligned.broken_angles_deg).toContain(2.0);
    const alignedPass = runPy(kinCode + '\nprint(json.dumps(sweep_four_bar(0.30, 0.12, 0.28, 0.22, 0.0, 120.0)))');
    expect(alignedPass.status).toBe('pass');

    const safCode = extractPy('mech-human-safety-hazards');
    const zeroStopPass = runPy(safCode + '\nprint(json.dumps(audit_pinch_and_latch([0.040, 0.030], 0.001, 0.005, 0.025, 180.0, 0.45, 0.075, 0.0, mu_min=0.0)))');
    expect(zeroStopPass.status).toBe('pass');
    expect(zeroStopPass.positive_undercut_stop).toBe(true);
    expect(zeroStopPass.latch_back_drives).toBe(false);
    const positiveRampFail = runPy(safCode + '\nprint(json.dumps(audit_pinch_and_latch([0.040, 0.030], 0.001, 0.005, 0.025, 180.0, 0.45, 0.075, 0.5, mu_min=0.0)))');
    expect(positiveRampFail.status).toBe('fail');
    expect(positiveRampFail.latch_back_drives).toBe(true);

    const statCode = extractPy('mech-statics-stability');
    const tipFail = runPy(statCode);
    expect(tipFail.status).toBe('fail');
    expect(tipFail.sf_tip).toBeLessThan(1.0);
  });
});
