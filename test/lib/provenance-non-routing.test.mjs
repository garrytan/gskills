import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSkillIndex,
  expandComposedSkills,
  IndexReader,
  resolveSkills,
} from '../../lib/core/resolver.js';
import { parseSkillDoc, SKILL_FILE_CAP_BYTES } from '../../lib/core/yaml.js';
import { skillVectorText } from '../../packages/core/src/resolver/vectors.ts';
import {
  computeClosureDigest,
  computeSkillContentDigest,
  computeSuiteDigest,
  validateSkillProvenance,
} from '../../lib/skill-provenance.mjs';

const REPO = path.resolve(import.meta.dir, '..', '..');
const SKILLS_SRC = path.join(REPO, 'skills');

// Real composed skills spanning the upper end of the 6,000-token required-closure budget
// plus all of their required and optional composed dependencies.
const REAL_CATALOG_SLUGS = [
  'engineering-blueprint-pdf',
  'technical-drawing-giesecke',
  'dfm-bralla',
  'art-of-electronics',
  'printed-circuits-coombs',
  'emc-engineering-ott',
  'hardware-supply-chain',
  'reliability-dfmea',
  'shigley-structural-fea',
  'incropera-thermal-design',
  'bms-andrea',
  'precision-machine-design',
  'google-slides-native-build',
  'slide-craft-tufte',
  'visual-design-eval',
  'kicad-atopile-pcb',
];

const UNIQUE_NEGATIVE_SENTINEL = 'xylophonequasarnegativesentinel';
const SKILL_TOKEN_BUDGET = 6000;

const LEXICAL_AND_NGRAM_SECTIONS = [
  'avg', 'lens', 'termOff', 'termDf', 'postOff', 'postDoc', 'postTf',
  'docPhraseCount', 'phraseDoc', 'phraseRef', 'phraseKind', 'phraseIdf', 'phrasePostOff', 'phrasePostId',
  'docRefCount', 'refAvg', 'refDoc', 'refLens', 'refPostOff', 'refPostId', 'refPostTf',
  'terms',
  'ngramOff', 'ngramDoc', 'ngramTf', 'ngramNorm',
];

function makeTmpDir(prefix = 'gskills-nonroute-') {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

function copyRealSubset(destSkillsDir) {
  fs.mkdirSync(destSkillsDir, { recursive: true });
  for (const slug of REAL_CATALOG_SLUGS) {
    fs.cpSync(path.join(SKILLS_SRC, slug), path.join(destSkillsDir, slug), { recursive: true });
  }
}

async function buildRealCatalog(skillsDir, stateRoot) {
  fs.mkdirSync(stateRoot, { recursive: true });
  const runtime = {
    paths: {
      stateRoot,
      configFile: path.join(stateRoot, 'config.json'),
    },
    rebuildCommandPrefix: ['gskills'],
    version: '0.1.0',
    commit: null,
  };
  const receipt = await buildSkillIndex(
    { catalog: 'proof', dirs: [skillsDir], scope: 'user', harness: 'codex' },
    { runtime, env: { ...process.env, HOME: stateRoot } },
  );
  expect(receipt.catalog.skipped).toEqual([]);
  const indexFile = path.join(stateRoot, 'skill-index', 'proof', 'index.bin');
  const bytes = new Uint8Array(fs.readFileSync(indexFile));
  const ix = IndexReader.open(indexFile);
  return { runtime, receipt, indexFile, bytes, ix };
}

describe('Round-2 ENG F1 non-routing proof on a real composed catalog near the 6,000-token cap', () => {
  test('Wave-1 provenance fields leave BM25F/phrase/n-gram sections byte-identical, keep resolve/compose verdicts identical, stay within 6,000-token headroom, and keep do_not_use_when out of all indexes and vectors', async () => {
    const tmp = makeTmpDir();
    const nowUtc = Date.parse('2026-12-11T12:00:00Z');
    try {
      const baseSkills = path.join(tmp, 'cat-a');
      const stampedSkills = path.join(tmp, 'cat-b');
      copyRealSubset(baseSkills);
      copyRealSubset(stampedSkills);

      const insertFrontmatterFields = (dir, yamlLines) => {
        const mdPath = path.join(dir, 'SKILL.md');
        const raw = fs.readFileSync(mdPath, 'utf8');
        const idx = raw.indexOf('\n---\n', 4);
        if (idx < 0) throw new Error('Missing frontmatter closing fence in ' + mdPath);
        fs.writeFileSync(mdPath, raw.slice(0, idx) + '\n' + yamlLines.join('\n') + raw.slice(idx));
      };

      // Populate tight-headroom skills (engineering-blueprint-pdf: 56-tok headroom; reliability-dfmea
      // + optional printed-circuits-coombs: 42-tok headroom) with minimal provenance metadata
      // (authored_by + updated_at), and populate composed skills with >=130-tok headroom with the
      // FULL 4-field Wave-1 schema including a unique sentinel token in do_not_use_when.
      for (const tightSlug of ['engineering-blueprint-pdf', 'reliability-dfmea']) {
        insertFrontmatterFields(path.join(stampedSkills, tightSlug), [
          'authored_by: human/maintainer',
          'updated_at: "2026-12-11"',
        ]);
      }

      const fullFourFieldSlugs = [
        'precision-machine-design',
        'google-slides-native-build',
        'kicad-atopile-pcb',
      ];
      for (const slug of fullFourFieldSlugs) {
        const dir = path.join(stampedSkills, slug);
        insertFrontmatterFields(dir, [
          'authored_by: anthropic/claude-opus-5-5',
          'updated_at: "2026-12-11"',
          'do_not_use_when:',
          '  - "Do not use for ' + UNIQUE_NEGATIVE_SENTINEL + ' tasks."',
          '  - "Do not use when an upstream reference-only lookup suffices."',
        ]);
        const digest = computeSkillContentDigest(dir);
        const closure = computeClosureDigest(dir, { skillsRoots: [stampedSkills] }).digest;
        const suite = computeSuiteDigest(dir).digest ?? '0'.repeat(64);
        insertFrontmatterFields(dir, [
          'eval:',
          '  score: 0.95',
          '  panel:',
          '    - anthropic/claude-opus-5-5',
          '  date: "2026-12-11"',
          '  pass: true',
          '  skill_sha256: "' + digest + '"',
          '  closure_sha256: "' + closure + '"',
          '  suite_sha256: "' + suite + '"',
          '  run_id: "run-20261211-nonroute"',
          '  source: "gskills-eval"',
        ]);
        const provCheck = validateSkillProvenance(dir, { skillsRoots: [stampedSkills], nowUtc });
        expect(provCheck.errors.filter((e) => e.code !== 'DESCRIPTION_MULTILINE')).toEqual([]);
        expect(provCheck.warnings.filter((w) => w.code === 'EVAL_STALE')).toEqual([]);
      }

      // (d.1) Every stamped SKILL.md stays strictly below SKILL_FILE_CAP_BYTES (64 KiB)
      // AND (e.1) skillVectorText() contains ZERO occurrences of UNIQUE_NEGATIVE_SENTINEL
      for (const slug of REAL_CATALOG_SLUGS) {
        const mdPath = path.join(stampedSkills, slug, 'SKILL.md');
        expect(fs.statSync(mdPath).size).toBeLessThan(SKILL_FILE_CAP_BYTES);
        const doc = parseSkillDoc(fs.readFileSync(mdPath, 'utf8'));
        const vecText = skillVectorText({
          name: doc.name || slug,
          description: doc.description || '',
          whenToUse: doc.whenToUse || '',
          triggers: doc.triggers || [],
          body: doc.body || '',
        });
        expect(vecText.toLowerCase()).not.toContain(UNIQUE_NEGATIVE_SENTINEL);
      }

      const base = await buildRealCatalog(baseSkills, path.join(tmp, 'state-a'));
      const stamped = await buildRealCatalog(stampedSkills, path.join(tmp, 'state-b'));

      try {
        // (a) Byte-identical BM25F term postings, phrase weights, ref sections, and n-gram sections
        for (const sec of LEXICAL_AND_NGRAM_SECTIONS) {
          const bRange = base.ix.header.sections[sec];
          const sRange = stamped.ix.header.sections[sec];
          expect(sRange, 'stamped section range present for ' + sec).toBeDefined();
          expect(bRange, 'base section range present for ' + sec).toBeDefined();
          const bSlice = base.bytes.subarray(bRange[0], bRange[0] + bRange[1]);
          const sSlice = stamped.bytes.subarray(sRange[0], sRange[0] + sRange[1]);
          expect(Buffer.compare(bSlice, sSlice), 'Binary index section differed: ' + sec).toBe(0);
        }

        const summarizeGroups = (groups) =>
          (groups ?? []).map((g) => ({
            primary: g.primary,
            status: g.status,
            required_children: g.required_children,
            optional_children: g.optional_children,
          }));
        const summarizeResolve = (r) => ({
          picked: (r.suggestions ?? []).map((s) => ({
            id: s.id,
            score: s.score,
            match_strength: s.match_strength,
          })),
          composed: summarizeGroups(r.compose?.groups),
        });

        // (b) & (e.2) Identical resolveSkills top-k outputs, defined match_strength, and
        // required/optional composed children across real engineering prompts, plus ZERO matches
        // on the unique sentinel placed in do_not_use_when.
        const prompts = [
          'Generate an engineering blueprint PDF with GD&T callouts and DFM tolerances',
          'Run a reliability DFMEA failure modes and effects analysis for a gearbox assembly',
          'Design a precision kinematic coupling and preload shaft tolerance stackup',
          'Build a native Google Slides presentation with executive data tables',
          'Lay out a 4-layer KiCad atopile PCB with impedance-controlled traces',
          UNIQUE_NEGATIVE_SENTINEL,
        ];
        let observedResolvedGroups = 0;
        let observedResolvedRequired = 0;
        let observedResolvedOptional = 0;
        let sampleResolveForStrength = null;
        let sampleResolveForRequired = null;
        let sampleResolveForOptional = null;
        for (let idx = 0; idx < prompts.length; idx++) {
          const prompt = prompts[idx];
          const { output: bRes } = await resolveSkills(
            { message: prompt, harness: 'codex' },
            { runtime: base.runtime, catalogs: ['proof'], router: false, env: { ...process.env, HOME: base.runtime.paths.stateRoot } },
          );
          const { output: sRes } = await resolveSkills(
            { message: prompt, harness: 'codex' },
            { runtime: stamped.runtime, catalogs: ['proof'], router: false, env: { ...process.env, HOME: stamped.runtime.paths.stateRoot } },
          );
          const bSummary = summarizeResolve(bRes);
          const sSummary = summarizeResolve(sRes);
          expect(sSummary, 'resolveSkills mismatch for prompt: ' + prompt).toEqual(bSummary);
          if (prompt.includes(UNIQUE_NEGATIVE_SENTINEL)) {
            expect(sRes.suggestions ?? []).toEqual([]);
          } else {
            expect(sSummary.picked.length, 'expected suggestions for prompt: ' + prompt).toBeGreaterThan(0);
            if (!sampleResolveForStrength) sampleResolveForStrength = sRes;
            for (const s of sSummary.picked) {
              expect(typeof s.match_strength, 'match_strength must be defined for ' + s.id).toBe('string');
              expect(s.match_strength.length).toBeGreaterThan(0);
            }
            for (const g of sSummary.composed) {
              observedResolvedGroups++;
              expect(Array.isArray(g.required_children)).toBe(true);
              expect(Array.isArray(g.optional_children)).toBe(true);
              if (g.required_children.length > 0) {
                observedResolvedRequired++;
                if (!sampleResolveForRequired) sampleResolveForRequired = sRes;
              }
              if (g.optional_children.length > 0) {
                observedResolvedOptional++;
                if (!sampleResolveForOptional) sampleResolveForOptional = sRes;
              }
            }
          }
        }
        expect(observedResolvedGroups).toBeGreaterThan(0);
        expect(observedResolvedRequired).toBeGreaterThan(0);
        expect(observedResolvedOptional).toBeGreaterThan(0);
        expect(sampleResolveForStrength).not.toBeNull();
        expect(sampleResolveForRequired).not.toBeNull();
        expect(sampleResolveForOptional).not.toBeNull();

        // Planted-mutation proof for resolveSkills assertions: mutating match_strength,
        // required_children, or optional_children MUST break summarizeResolve equality.
        const mutatedStrength = structuredClone(sampleResolveForStrength);
        mutatedStrength.suggestions[0].match_strength =
          mutatedStrength.suggestions[0].match_strength === 'weak' ? 'strong' : 'weak';
        expect(summarizeResolve(mutatedStrength)).not.toEqual(summarizeResolve(sampleResolveForStrength));

        const reqGroupIdx = sampleResolveForRequired.compose.groups.findIndex((g) => g.required_children.length > 0);
        expect(reqGroupIdx).toBeGreaterThanOrEqual(0);
        const mutatedReq = structuredClone(sampleResolveForRequired);
        mutatedReq.compose.groups[reqGroupIdx].required_children = [];
        expect(summarizeResolve(mutatedReq)).not.toEqual(summarizeResolve(sampleResolveForRequired));

        const optGroupIdx = sampleResolveForOptional.compose.groups.findIndex((g) => g.optional_children.length > 0);
        expect(optGroupIdx).toBeGreaterThanOrEqual(0);
        const mutatedOpt = structuredClone(sampleResolveForOptional);
        mutatedOpt.compose.groups[optGroupIdx].optional_children = ['bogus-child'];
        expect(summarizeResolve(mutatedOpt)).not.toEqual(summarizeResolve(sampleResolveForOptional));

        // (c) & (d.2) Identical compose.ts verdicts AND bounded tok headroom under 6,000 tokens
        const composeConfig = {
          maxDepth: 2,
          maxChildren: 8,
          skillTokenBudget: SKILL_TOKEN_BUDGET,
          disabled: false,
          explicitlyDisabled: false,
          invalid: null,
        };
        const composedParents = [
          'engineering-blueprint-pdf',
          'reliability-dfmea',
          'precision-machine-design',
          'google-slides-native-build',
          'kicad-atopile-pcb',
        ];
        const findDoc = (ix, id) => {
          for (let d = 0; d < ix.n; d++) if (ix.meta(d).id === id) return d;
          return -1;
        };
        let observedExpandRequired = 0;
        let observedExpandOptional = 0;
        let sampleGroupForRequired = null;
        let sampleGroupForOptional = null;
        for (const parentId of composedParents) {
          const bDoc = findDoc(base.ix, parentId);
          const sDoc = findDoc(stamped.ix, parentId);
          expect(bDoc).toBeGreaterThanOrEqual(0);
          expect(sDoc).toBeGreaterThanOrEqual(0);

          const bExp = expandComposedSkills({
            loaded: [{ name: 'proof', receipt: base.receipt, ix: base.ix }],
            picked: [{ c: 0, doc: bDoc, id: parentId, explicit: true }],
            config: composeConfig,
            others: false,
            excluded: new Set(),
            namesOnly: false,
            check: () => {},
          });
          const sExp = expandComposedSkills({
            loaded: [{ name: 'proof', receipt: stamped.receipt, ix: stamped.ix }],
            picked: [{ c: 0, doc: sDoc, id: parentId, explicit: true }],
            config: composeConfig,
            others: false,
            excluded: new Set(),
            namesOnly: false,
            check: () => {},
          });

          const bGroups = summarizeGroups(bExp.groupReports);
          const sGroups = summarizeGroups(sExp.groupReports);
          expect(sGroups.length).toBeGreaterThan(0);
          for (const g of sGroups) {
            expect(Array.isArray(g.required_children)).toBe(true);
            expect(Array.isArray(g.optional_children)).toBe(true);
            if (g.required_children.length > 0) {
              observedExpandRequired++;
              if (!sampleGroupForRequired) sampleGroupForRequired = sExp.groupReports;
            }
            if (g.optional_children.length > 0) {
              observedExpandOptional++;
              if (!sampleGroupForOptional) sampleGroupForOptional = sExp.groupReports;
            }
          }
          expect(sGroups).toEqual(bGroups);
          expect(sExp.diagnostics.map((d) => d.code)).toEqual(bExp.diagnostics.map((d) => d.code));
          expect(['runnable', 'optional_omitted']).toContain(sExp.groupReports[0].status);

          // Verify explicit bounded tok headroom under 6,000 tokens
          const sParentMeta = stamped.ix.meta(sDoc);
          const bParentMeta = base.ix.meta(bDoc);
          const tokDelta = (sParentMeta.tok ?? 0) - (bParentMeta.tok ?? 0);
          expect(tokDelta).toBeGreaterThanOrEqual(0);
          expect(tokDelta).toBeLessThanOrEqual(250);
          const closureTok =
            (sParentMeta.tok ?? 0) +
            [...sExp.childMetaById.values()]
              .filter((c) => c.mode === 'required')
              .reduce((sum, c) => sum + (c.meta.tok ?? 0), 0);
          expect(closureTok, parentId + ' required closure tokens must remain <= 6000').toBeLessThanOrEqual(SKILL_TOKEN_BUDGET);
        }
        expect(observedExpandRequired).toBeGreaterThan(0);
        expect(observedExpandOptional).toBeGreaterThan(0);
        expect(sampleGroupForRequired).not.toBeNull();
        expect(sampleGroupForOptional).not.toBeNull();

        // Planted-mutation proof for expandComposedSkills groupReports assertions.
        const expandMutReq = structuredClone(sampleGroupForRequired);
        const expReqIdx = expandMutReq.findIndex((g) => g.required_children.length > 0);
        expect(expReqIdx).toBeGreaterThanOrEqual(0);
        expandMutReq[expReqIdx].required_children = [];
        expect(summarizeGroups(expandMutReq)).not.toEqual(summarizeGroups(sampleGroupForRequired));

        const expandMutOpt = structuredClone(sampleGroupForOptional);
        const expOptIdx = expandMutOpt.findIndex((g) => g.optional_children.length > 0);
        expect(expOptIdx).toBeGreaterThanOrEqual(0);
        expandMutOpt[expOptIdx].optional_children = ['bogus-child'];
        expect(summarizeGroups(expandMutOpt)).not.toEqual(summarizeGroups(sampleGroupForOptional));
      } finally {
        base.ix.close();
        stamped.ix.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
