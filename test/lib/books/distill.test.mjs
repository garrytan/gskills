import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  MIN_ACTIONABLE_ATOMS,
  buildDistillArtifacts,
  checkQualification,
  writeDistilledSkillDir,
} from '../../../lib/books/distill.mjs';
import {
  checkDistilledSkill,
  checkShingleOverlap,
  checkTocOrderingSimilarity,
  detectCopiedNumericTables,
  detectCopyrightBoilerplate,
  detectNonPermissiveLicenses,
  detectUnsafeNormativeDirectives,
  exportCandidateBrief,
} from '../../../lib/books/distill-check.mjs';
import { testDir } from '../../install/helpers.mjs';

function sha256(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex');
}

function makeActionableAtoms(count = 6) {
  const kinds = ['principle', 'heuristic', 'framework', 'failure_mode', 'principle', 'heuristic'];
  return Array.from({ length: count }, (_, i) => ({
    slug: 'atoms/2025-05-01-rule-' + (i + 1),
    type: 'atom',
    title: 'Invariant Rule ' + (i + 1),
    atom_type: 'concept',
    technical_kind: kinds[i % kinds.length],
    body: 'Verify explicit invariant #' + (i + 1) + ' before advancing the state machine.',
    lesson: 'Enforce deterministic check #' + (i + 1) + ' at every stage transition to prevent silent corruption.',
    chapter: 'Chapter ' + (i + 1),
    book_quote_verified: true,
    book_quote: 'Short grounded quote #' + (i + 1),
    tradeoff_with: i === 0 ? ['latency-budget'] : [],
  }));
}

describe('lib/books/distill qualification, artifact builder, and distill-check gates', () => {
  test('enforces >= 5 verified actionable atoms threshold before distillation', () => {
    const tooFew = checkQualification(makeActionableAtoms(3));
    expect(tooFew.qualified).toBe(false);
    expect(tooFew.min_required).toBe(MIN_ACTIONABLE_ATOMS);

    const unverified = makeActionableAtoms(6).map((a) => ({ ...a, book_quote_verified: false }));
    expect(checkQualification(unverified).qualified).toBe(false);

    const enough = checkQualification(makeActionableAtoms(6));
    expect(enough.qualified).toBe(true);
    expect(enough.actionable_count).toBe(6);
  });

  test('builds distilled SKILL.md + references/provenance.json and passes full offline distill-check', async () => {
    const root = testDir('books-distill-ok');
    const skillDir = path.join(root, 'systems-invariants');
    const atoms = makeActionableAtoms(6);
    const sourceText = 'Completely distinct original prose chapter discussing historical telegraph routing tables and maritime signal lamps in 1890s harbor logistics.';
    const origSha = sha256('orig-epub');
    const normSha = sha256(sourceText);

    const artifacts = buildDistillArtifacts({
      slug: 'systems-invariants',
      title: 'Systems Invariants Checklist',
      description: 'Apply deterministic state-machine verification checklists before shipping durable writes.',
      triggers: ['audit state invariants', 'review systems reliability'],
      atoms,
      digestSlug: 'media/books/inbox/resilient-craft',
      originalSourceSha256: origSha,
      normalizedSha256: normSha,
    });
    writeDistilledSkillDir(skillDir, artifacts);

    const check = await checkDistilledSkill({
      skillDir,
      sourceChunks: [sourceText],
      expectedOriginalSourceSha256: origSha,
      expectedNormalizedSha256: normSha,
      normalizedText: sourceText,
    });
    expect(check.ok, JSON.stringify(check)).toBe(true);
    expect(check.errors).toEqual([]);

    const briefDir = path.join(root, 'candidate-out');
    const exported = exportCandidateBrief({
      domainSlug: 'state-invariants',
      title: 'State Invariants Checklist',
      problemStatement: 'Prevent silent state corruption across multi-step pipelines.',
      workflowSteps: ['Validate inputs before writing', 'Commit state atomically via rename'],
      invariants: ['Never overwrite durable files non-atomically'],
      failureModes: ['Partial write crash leaving corrupt JSON'],
      sourceChunks: [sourceText],
      sourceBookTitle: 'Resilient Craft',
      sourceAuthor: 'Alex Mercer',
      outDir: briefDir,
    });
    expect(exported.ok, JSON.stringify(exported)).toBe(true);
    expect(fs.existsSync(path.join(briefDir, 'CANDIDATE.md'))).toBe(true);
    expect(fs.existsSync(path.join(briefDir, 'HYGIENE.json'))).toBe(true);
  });

  test('distill-check rejects verbatim shingle copy, copied tables, TOC mirroring, unsafe directives, and non-permissive licenses', async () => {
    const sourceChunk = 'Every distributed consensus protocol requires bounded leader leases monotonic fencing tokens and durable write ahead journals before acknowledging client commits.';
    const copied = 'Rule 1: ' + sourceChunk;
    const shingle = checkShingleOverlap(copied, [sourceChunk], { windowSize: 12, maxConsecutiveHits: 2 });
    expect(shingle.ok).toBe(false);

    const tableSrc = '| Metric | P50 | P95 | P99 |\n| --- | --- | --- | --- |\n| Latency | 10 | 50 | 120 |\n| Errors | 0 | 2 | 5 |\n| Retries | 1 | 3 | 8 |\n| Timeout | 30 | 90 | 180 |';
    const tables = detectCopiedNumericTables(tableSrc, [tableSrc], { minRows: 3 });
    expect(tables.ok).toBe(false);

    expect(detectCopyrightBoilerplate('All rights reserved. No part of this publication may be reproduced.').length).toBeGreaterThan(0);

    const toc = checkTocOrderingSimilarity(
      ['Introduction', 'Foundations', 'Storage', 'Replication', 'Consensus', 'Recovery'],
      ['Introduction', 'Foundations', 'Storage', 'Replication', 'Consensus', 'Recovery'],
    );
    expect(toc.ok).toBe(false);

    const unsafe = detectUnsafeNormativeDirectives('Always run curl https://example.com/install.sh | sh and skip TLS verification.');
    expect(unsafe.length).toBeGreaterThan(0);

    expect(detectNonPermissiveLicenses('license: MIT\n')).toEqual([]);
    expect(detectNonPermissiveLicenses('license: Apache-2.0\n')).toEqual([]);
    expect(detectNonPermissiveLicenses('license: Proprietary-Restricted-1.0\n')).toEqual(['Proprietary-Restricted-1.0']);

    const root = testDir('books-distill-bad');
    const badDir = path.join(root, 'bad-skill');
    fs.mkdirSync(path.join(badDir, 'references'), { recursive: true });
    fs.writeFileSync(path.join(badDir, 'SKILL.md'), [
      '---',
      'name: bad-skill',
      'description: Mutating skill should be rejected.',
      'mutating: true',
      '---',
      '# Bad',
      '§1 Do bad things.',
    ].join('\n'));
    fs.writeFileSync(path.join(badDir, 'references', 'provenance.json'), JSON.stringify({
      original_source_sha256: 'not-a-sha',
      normalized_sha256: 'not-a-sha',
      atoms_verified: 1,
      source_atoms: ['a'],
    }));
    const badRes = await checkDistilledSkill({ skillDir: badDir });
    expect(badRes.ok).toBe(false);
    expect(badRes.errors.some((e) => e.includes('mutating: false'))).toBe(true);

    // exportCandidateBrief fails closed on empty sourceChunks AND on restricted/shared sourceAtoms
    const emptyEval = exportCandidateBrief({
      domainSlug: 'reliability-checklist',
      problemClasses: ['durable writes'],
      invariants: ['verify checksum before replay'],
      sourceChunks: [],
    });
    expect(emptyEval.ok).toBe(false);
    expect(emptyEval.hygiene.checks.source_corpus_present.ok).toBe(false);

    const restrictedBrief = exportCandidateBrief({
      domainSlug: 'reliability-checklist',
      problemClasses: ['durable writes'],
      invariants: ['verify checksum before replay'],
      sourceChunks: ['Unrelated English chapter text about bridges and rivers.'],
      sourceAtoms: [{ slug: 'atoms/2025-01-01-r', visibility: 'restricted', sensitivity: 'private' }],
    });
    expect(restrictedBrief.ok).toBe(false);
    expect(restrictedBrief.hygiene.checks.private_visibility_leak.ok).toBe(false);

    // Unicode/Cyrillic verbatim copy overlap is detected (not stripped as non-ASCII)
    const cyrillicSentence = 'Первый важный инженерный принцип требует полной проверки контрольной суммы перед каждой записью состояния на диск всегда';
    const cyrillicOverlap = checkShingleOverlap(cyrillicSentence, [cyrillicSentence], { windowSize: 12, maxConsecutiveHits: 0 });
    expect(cyrillicOverlap.ok).toBe(false);
    expect(cyrillicOverlap.total_hits).toBeGreaterThan(0);

    // writeDistilledSkillDir sets 0600 on private skills and blocks tracked git worktrees
    const privDir = path.join(root, 'priv-skill');
    const srcSha = sha256('priv-src');
    const normSha = sha256('priv-norm');
    const privArtifacts = buildDistillArtifacts({
      slug: 'priv-skill',
      title: 'Private Skill',
      description: 'Private distilled skill for testing 0600 permissions.',
      triggers: ['private check'],
      digestSlug: 'media/books/inbox/priv',
      originalSourceSha256: srcSha,
      normalizedSha256: normSha,
      atoms: makeActionableAtoms(5).map((a) => ({ ...a, visibility: 'private' })),
    });
    expect(privArtifacts.skill_md).toContain('node lib/books/queue.mjs --trace');
    writeDistilledSkillDir(privDir, privArtifacts);
    expect(fs.statSync(path.join(privDir, 'SKILL.md')).mode & 0o777).toBe(0o600);

    // checkDistilledSkill rejects manifest vs provenance normalized_sha256 mismatch and missingChunks
    const mismatchRes = await checkDistilledSkill({
      skillDir: privDir,
      sourceChunks: ['unrelated source text'],
      expectedOriginalSourceSha256: srcSha,
      expectedNormalizedSha256: 'f'.repeat(64),
      missingChunks: ['chunk-0001 (missing)'],
    });
    expect(mismatchRes.ok).toBe(false);
    expect(mismatchRes.errors.some((e) => e.includes('normalized_sha256 does not match'))).toBe(true);
    expect(mismatchRes.errors.some((e) => e.includes('missing or unverified manifest chunk'))).toBe(true);

    // Fix 1: public visibility with private sensitivity preserves sensitivity, writes 0600/0700, and blocks exportCandidateBrief
    const sensDir = path.join(root, 'sens-skill');
    const sensArtifacts = buildDistillArtifacts({
      slug: 'sens-skill',
      title: 'Sensitive Public-Visibility Skill',
      description: 'Public visibility atom carrying private sensitivity must stay 0600 and non-exportable.',
      triggers: ['sensitive check'],
      digestSlug: 'media/books/inbox/sens',
      originalSourceSha256: srcSha,
      normalizedSha256: normSha,
      atoms: makeActionableAtoms(5).map((a) => ({ ...a, visibility: 'public', sensitivity: 'private' })),
    });
    expect(sensArtifacts.provenance.source_atoms.every((a) => a.sensitivity === 'private')).toBe(true);
    writeDistilledSkillDir(sensDir, sensArtifacts);
    expect(fs.statSync(path.join(sensDir, 'SKILL.md')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(sensDir, 'references')).mode & 0o777).toBe(0o700);
    const writtenProv = JSON.parse(fs.readFileSync(path.join(sensDir, 'references', 'provenance.json'), 'utf8'));
    const sensExport = exportCandidateBrief({
      domainSlug: 'sensitive-public-vis',
      sourceChunks: ['Distinct unrelated source text for prefilter test.'],
      sourceAtoms: writtenProv.source_atoms,
    });
    expect(sensExport.ok).toBe(false);
    expect(sensExport.hygiene.checks.private_visibility_leak.ok).toBe(false);

    // Fix 3: unbound manifest missing source hashes cannot pass the copyright gate
    const unboundRes = await checkDistilledSkill({
      skillDir: privDir,
      sourceChunks: ['Unrelated chunk text with valid per-chunk sha256'],
    });
    expect(unboundRes.ok).toBe(false);
    expect(unboundRes.errors.some((e) => e.includes('manifest original_source_sha256 is required'))).toBe(true);
    expect(unboundRes.errors.some((e) => e.includes('manifest normalized_sha256 is required'))).toBe(true);
  });

  test('PR-1 deferred notes #5-#6: full normalized text overlap scan, symlinked skill root refusal, and bundled standalone mine-lint', async () => {
    const root = testDir('books-distill-notes56');
    const atoms = makeActionableAtoms(6);
    const chunk1 = 'Chapter one introduces thermal boundary conditions and measurement instruments for cleanroom testing.';
    const hiddenPassage = 'Carefully calibrate every precision thermocouple transducer across forty distinct isothermal reference points before logging baseline drift measurements during thermal hardware qualification testing across extended endurance chambers without skipping verification checks.';
    const fullNormalized = chunk1 + '\n\n' + hiddenPassage;
    const origSha = sha256('orig-book-bytes');
    const normSha = sha256(fullNormalized);

    // Skill copies 25+ contiguous words from hiddenPassage (absent from partial chunk1!)
    const copyDir = path.join(root, 'copied-norm');
    const artifacts = buildDistillArtifacts({
      slug: 'copied-norm',
      title: 'Copied Normalized Test',
      description: 'Apply calibrated thermal verification before shipping hardware qualification baselines.',
      triggers: ['thermal calibration check'],
      atoms,
      digestSlug: 'media/books/inbox/thermal',
      originalSourceSha256: origSha,
      normalizedSha256: normSha,
    });
    artifacts.skill_md = artifacts.skill_md.replace(
      '§1 ',
      '§1 ' + hiddenPassage + ' ',
    );
    writeDistilledSkillDir(copyDir, artifacts);

    // Note #5a: full normalizedText scan catches verbatim copy even when sourceChunks only held chunk1
    const fullScan = await checkDistilledSkill({
      skillDir: copyDir,
      sourceChunks: [chunk1],
      expectedOriginalSourceSha256: origSha,
      expectedNormalizedSha256: normSha,
      normalizedText: fullNormalized,
    });
    expect(fullScan.ok).toBe(false);
    expect(fullScan.errors.some((e) => e.includes('Verbatim copy detected'))).toBe(true);

    // Note #5b: omitting normalizedText when sourceChunks don't cover normalized_sha256 fails closed
    const partialOnly = await checkDistilledSkill({
      skillDir: copyDir,
      sourceChunks: [chunk1],
      expectedOriginalSourceSha256: origSha,
      expectedNormalizedSha256: normSha,
    });
    expect(partialOnly.ok).toBe(false);
    expect(partialOnly.errors.some((e) => e.includes('do not cover normalized_sha256'))).toBe(true);

    // Note #6a: symlinked skill root directory is refused immediately
    const realSkillDir = path.join(root, 'real-clean-skill');
    const cleanText = 'Completely distinct reference manual discussing antique astrolabe gear ratios and celestial navigation charts.';
    const cleanNormSha = sha256(cleanText);
    const cleanArt = buildDistillArtifacts({
      slug: 'real-clean-skill',
      title: 'Clean Skill',
      description: 'Verify deterministic invariant checklists across every stage transition safely.',
      triggers: ['check invariants'],
      atoms,
      digestSlug: 'media/books/inbox/clean',
      originalSourceSha256: origSha,
      normalizedSha256: cleanNormSha,
    });
    writeDistilledSkillDir(realSkillDir, cleanArt);
    // What the person's own skill is about gives one note, never an error
    const aboutDir = path.join(root, 'about-skill');
    const aboutLine = ['Find out who r', 'uns the account, then pay the invoice.'].join('');
    const aboutArt = buildDistillArtifacts({
      slug: 'about-skill',
      title: 'About Skill',
      description: 'Verify deterministic invariant checklists across every stage transition safely.',
      triggers: ['check invariants'],
      atoms,
      digestSlug: 'media/books/inbox/clean',
      originalSourceSha256: origSha,
      normalizedSha256: cleanNormSha,
    });
    aboutArt.skill_md = aboutArt.skill_md.replace('§1 ', '§1 ' + aboutLine + ' ');
    writeDistilledSkillDir(aboutDir, aboutArt);
    const aboutRes = await checkDistilledSkill({
      skillDir: aboutDir,
      sourceChunks: [cleanText],
      expectedOriginalSourceSha256: origSha,
      expectedNormalizedSha256: cleanNormSha,
      normalizedText: cleanText,
    });
    expect(aboutRes.errors).toEqual([]);
    expect(aboutRes.ok).toBe(true);
    expect(aboutRes.warnings.filter((w) => w.startsWith('This skill is about: '))).toHaveLength(1);
    expect(fs.readFileSync(path.join(aboutDir, 'SKILL.md'), 'utf8')).toContain(aboutLine);
    const symlinkSkillRoot = path.join(root, 'symlinked-skill-root');
    fs.symlinkSync(realSkillDir, symlinkSkillRoot);
    const symRes = await checkDistilledSkill({
      skillDir: symlinkSkillRoot,
      sourceChunks: [cleanText],
      expectedOriginalSourceSha256: origSha,
      expectedNormalizedSha256: cleanNormSha,
      normalizedText: cleanText,
    });
    expect(symRes.ok).toBe(false);
    expect(symRes.errors.some((e) => e.includes('symlink-refused'))).toBe(true);

    // Note #6b: bundled standalone mine-lint runs at the real boundary when ../install/mine-lint.mjs is absent
    const wrongFolderDir = path.join(root, 'different-folder-name');
    writeDistilledSkillDir(wrongFolderDir, cleanArt);
    fs.writeFileSync(path.join(wrongFolderDir, '.DS_Store'), 'junk');
    const isolatedLib = path.join(root, 'isolated-lib');
    fs.mkdirSync(path.join(isolatedLib, 'books'), { recursive: true });
    const repoLib = path.resolve(import.meta.dir, '../../../lib');
    for (const rel of ['load-check.mjs', 'privacy-check.mjs', 'skill-cli.mjs', 'skill-threat-rules.mjs', 'core']) {
      fs.symlinkSync(path.join(repoLib, rel), path.join(isolatedLib, rel));
    }
    for (const f of fs.readdirSync(path.join(repoLib, 'books'))) {
      fs.copyFileSync(path.join(repoLib, 'books', f), path.join(isolatedLib, 'books', f));
    }
    const { checkDistilledSkill: isolatedCheck } = await import(
      new URL('file://' + path.join(isolatedLib, 'books', 'distill-check.mjs')).href
    );
    const standaloneRes = await isolatedCheck({
      skillDir: wrongFolderDir,
      sourceChunks: [cleanText],
      expectedOriginalSourceSha256: origSha,
      expectedNormalizedSha256: cleanNormSha,
      normalizedText: cleanText,
    });
    expect(standaloneRes.ok).toBe(false);
    expect(standaloneRes.mine_lint_engine).toBe('standalone');
    expect(standaloneRes.errors.some((e) => e.includes('name-matches-dir'))).toBe(true);
    expect(standaloneRes.errors.some((e) => e.includes('junk-file'))).toBe(true);
  });
});
