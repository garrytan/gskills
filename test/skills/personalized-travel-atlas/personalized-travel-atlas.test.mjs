import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkSkill } from '../../../lib/load-check.mjs';
import { checkSkillLocalRefs } from '../../../lib/install/mine-lint.mjs';
import { evaluateRemoteSkillGrant, isSkillEligibleForProfile } from '../../../lib/install/profile.mjs';
import { parseFrontmatter } from '../../../tools/check/lib.mjs';

const REPO = path.resolve(import.meta.dir, '..', '..', '..');
const SKILL_NAME = 'personalized-travel-atlas';
const SKILL_DIR = path.join(REPO, 'skills', SKILL_NAME);

function walkFiles(root, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const abs = path.join(root, entry.name);
    const rel = prefix ? prefix + '/' + entry.name : entry.name;
    if (entry.isDirectory()) {
      out.push(...walkFiles(abs, rel));
    } else {
      const st = fs.lstatSync(abs);
      out.push({
        path: rel,
        kind: st.isSymbolicLink() ? 'link' : 'file',
        size: st.size,
        buf: st.isFile() ? fs.readFileSync(abs) : null,
      });
    }
  }
  return out;
}

function stripFencedCode(md) {
  const lines = md.split(/\r?\n/);
  const out = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*`{3,}/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out.join('\n');
}

describe('personalized-travel-atlas: clean-checkout portability, v1.4.1 invariants, security, and routing', () => {
  test('isolated clean checkout loads cleanly (bundled and unbundled) with zero dangling local refs or unbundled folders', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pta-clean-checkout-'));
    try {
      const isolatedDir = path.join(tmpRoot, SKILL_NAME);
      fs.cpSync(SKILL_DIR, isolatedDir, { recursive: true });
      // Remove non-distributed routing-eval.jsonl from the isolated portable copy to verify self-contained skill files
      fs.rmSync(path.join(isolatedDir, 'routing-eval.jsonl'), { force: true });

      const entries = walkFiles(isolatedDir, SKILL_NAME);
      const bytes = new Map(entries.filter((e) => e.buf).map((e) => [e.path, e.buf]));
      const fileSet = new Set(entries.map((e) => e.path));
      const dirSet = new Set([SKILL_NAME, SKILL_NAME + '/references']);
      const lookup = (p) => {
        if (fileSet.has(p)) return { type: 'file' };
        if (dirSet.has(p)) return { type: 'folder' };
        return null;
      };
      const skillObj = {
        name: SKILL_NAME,
        dir: SKILL_NAME,
        files: entries.map(({ path: p, kind, size }) => ({ path: p, kind, size })),
      };

      for (const bundled of [false, true]) {
        const res = checkSkill(skillObj, { bytes, lookup, bundled });
        expect(res.verdict, 'bundled=' + bundled).toBe('loads');
        expect(res.refusals, 'bundled=' + bundled).toEqual([]);
        expect(res.may_not_work, 'bundled=' + bundled).toEqual([]);
        expect(res.scripts, 'bundled=' + bundled).toEqual([]);
      }

      // checkSkillLocalRefs returns 0 issues across every Markdown file in the isolated copy
      const mdFiles = ['SKILL.md', 'references/production.md', 'references/exemplars.md'];
      for (const rel of mdFiles) {
        const raw = fs.readFileSync(path.join(isolatedDir, rel), 'utf8');
        const issues = checkSkillLocalRefs(isolatedDir, raw, {
          fromFile: rel,
          includeBareSubdirs: true,
          existingSubdirsOnly: true,
          flagEscapes: false,
        });
        expect(issues, rel).toEqual([]);
      }

      // Every relative local folder token (trailing "<dir>/" or "<dir>/<file>.<ext>" outside URLs,
      // placeholders, and code fences) must resolve inside the isolated skill directory.
      const LOCAL_FOLDER_RE = /(?<![A-Za-z0-9_./:-])([a-z][a-z0-9_-]{2,})\/(?=(?:[\s.,;:!?)\]}]|$|[a-z0-9_-]+\.[a-z0-9]{1,5}\b))/g;
      // Self-check detector catches both trailing "<dir>/" and "<dir>/<file>.md" tokens
      expect([...('See saved texts in missing-archive/.').matchAll(LOCAL_FOLDER_RE)].map((m) => m[1])).toEqual(['missing-archive']);
      expect([...('Load missing-archive/note.md first.').matchAll(LOCAL_FOLDER_RE)].map((m) => m[1])).toEqual(['missing-archive']);

      for (const rel of mdFiles) {
        const raw = stripFencedCode(fs.readFileSync(path.join(isolatedDir, rel), 'utf8'));
        const scrubbed = raw
          .replace(/https?:\/\/[^\s)\]>]+/g, ' ')
          .replace(/\`[^\`]+\`/g, ' ');
        for (const m of scrubbed.matchAll(LOCAL_FOLDER_RE)) {
          const folder = m[1];
          const existsInSkill = fs.existsSync(path.join(isolatedDir, folder));
          expect(existsInSkill, rel + ' references unbundled local folder ' + folder + '/').toBe(true);
        }
      }

      // Positive resolution: every sibling gskills slug referenced across the skill bundle exists in skills/
      const allText = mdFiles.map((rel) => fs.readFileSync(path.join(isolatedDir, rel), 'utf8')).join('\n');
      for (const slug of ['page-layout', 'festival-guide', 'render-pdf']) {
        expect(allText).toContain(slug);
        expect(fs.existsSync(path.join(REPO, 'skills', slug, 'SKILL.md')), slug).toBe(true);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('frontmatter, events set, brain-modes.json optional/remote-MCP contract, and generated docs agree', () => {
    const skillRaw = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
    const fm = parseFrontmatter(skillRaw);
    expect(fm.error).toBeUndefined();
    expect(fm.data.name).toBe(SKILL_NAME);
    expect(String(fm.data.version)).toBe('1.4.1');
    expect(fm.data.mutating).toBe(true);
    expect(fm.data.proactive).toBe('on-request');
    expect(fm.data.audience).toBe('owner');
    expect(typeof fm.data.description).toBe('string');
    expect(fm.data.description).not.toContain('\n');
    expect(Array.isArray(fm.data.triggers)).toBe(true);
    expect(fm.data.triggers.length).toBeGreaterThanOrEqual(5);
    // Round-2 Fix #4: omit runtime-dead optional composes: page-layout (~7.7k > 6k default cap)
    expect(fm.data.composes).toBeUndefined();

    // One command away: in the events set, not in the default list, not opt_in_only
    const sets = JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8')).sets;
    expect(sets.events.skills).toContain(SKILL_NAME);
    expect(sets.default.skills).not.toContain(SKILL_NAME);
    for (const [setName, def] of Object.entries(sets)) {
      if (def.opt_in_only) expect(def.skills, setName).not.toContain(SKILL_NAME);
    }

    // brain-modes.json optional + remote_mcp required_ops (incl. edit_page) + get_write_request
    const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
    const entry = modes[SKILL_NAME];
    expect(entry).toEqual({
      brain_mode: 'optional',
      brain_ops: ['read', 'write'],
      remote_status: 'pass',
      remote_mcp: {
        supported: true,
        requires_gbrain_cli: false,
        required_ops: ['search', 'get_page', 'edit_page', 'put_page'],
        optional_ops: ['query', 'get_write_request'],
        requires_unconstrained_write: true,
        expected_after: null,
        reason: null,
      },
    });

    // Eligibility across standalone, local gbrain, and remote profiles
    expect(isSkillEligibleForProfile(SKILL_NAME, entry, { profile: 'standalone' }).eligible).toBe(true);
    expect(isSkillEligibleForProfile(SKILL_NAME, entry, { profile: 'gbrain' }).eligible).toBe(true);

    const fullWriter = {
      capabilities_status: 'verified',
      scopes: ['read', 'write'],
      write_source: 'default',
      direct_write: { prefixes: null },
      available_operations: ['search', 'query', 'get_page', 'edit_page', 'put_page', 'get_write_request'],
    };
    const readOnly = {
      capabilities_status: 'verified',
      scopes: ['read'],
      write_source: null,
      direct_write: { prefixes: null },
      available_operations: ['search', 'query', 'get_page'],
    };
    const fenced = { ...fullWriter, direct_write: { prefixes: ['notes/'] } };

    expect(evaluateRemoteSkillGrant(entry, fullWriter).remote_admissible).toBe(true);
    expect(evaluateRemoteSkillGrant(entry, readOnly).remote_admissible).toBe(false);
    expect(evaluateRemoteSkillGrant(entry, fenced).remote_admissible).toBe(false);
    // Optional skills remain eligible on remote even when write grant is narrower (degrade to standalone locally)
    expect(isSkillEligibleForProfile(SKILL_NAME, entry, { profile: 'remote', remoteCaps: readOnly }).eligible).toBe(true);

    // Generated docs and issue form include the skill in default set
    const catalogMd = fs.readFileSync(path.join(REPO, 'docs', 'catalog.md'), 'utf8');
    expect(catalogMd).toMatch(/\[personalized-travel-atlas\]\(\.\.\/skills\/personalized-travel-atlas\/SKILL\.md\)\s*\|\s*events\s*\|/);
    const jobsMd = fs.readFileSync(path.join(REPO, 'docs', 'jobs.md'), 'utf8');
    expect(jobsMd).toContain('[personalized-travel-atlas](../skills/personalized-travel-atlas/SKILL.md)');
    const issueForm = fs.readFileSync(path.join(REPO, '.github', 'ISSUE_TEMPLATE', 'wrong-skill.yml'), 'utf8');
    expect(issueForm).toContain('"personalized-travel-atlas"');
  });

  test('preserves all 8 core tests, v1.4.1 Design for thumbs, ticket safety, and all Round-2 operational contracts', () => {
    const skillMd = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
    const prodMd = fs.readFileSync(path.join(SKILL_DIR, 'references', 'production.md'), 'utf8');
    const exemMd = fs.readFileSync(path.join(SKILL_DIR, 'references', 'exemplars.md'), 'utf8');

    // All 8 Release Check Laws
    for (const law of ['1 Fit', '2 Geography', '3 Local texture', '4 Cut', '5 Clock', '6 Exceptions', '7 Escape', '8 Layers']) {
      expect(skillMd, law).toContain(law);
    }
    for (const e of ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8']) {
      expect(exemMd, e).toContain('### ' + e);
    }

    // Masked cold-reader test & immutable-ID reorder/shuffle regression fixtures
    expect(skillMd).toContain('Hide pictures and title. Ask a cold reader');
    expect(prodMd).toContain('title, venue name and photographs masked');
    expect(skillMd).toContain('insert an eighth choice at rank 2');
    expect(skillMd).toContain('shuffle concert, film and falconry');

    // v1.4.1 Design for thumbs verbatim invariants & Round-2 Fix #5 hitbox math
    for (const clause of [
      'Separate hit area from visual weight.',
      'Reserve a compact filled button for at most one primary action',
      'Use quiet underlined text for secondary links.',
      'Give contents rows a full-width invisible hit area with hairline separators, aligned folios and a small chevron.',
      'Reject stacked filled rows or competing button bars.',
      '44 CSS px at displayed width for primary controls',
      'Report anything not tested on a physical device.',
      '44 * (W_pt / 390)',
      'phone.skipped',
      'DEGRADED — UNTESTED: link hit rectangles',
    ]) {
      expect(skillMd, clause).toContain(clause);
    }
    expect(prodMd).toContain('44 * (page_width_pt / 390)');
    expect(prodMd).toContain('Do not force custom illustrated travel-atlas');
    expect(prodMd).toContain('phone.skipped');
    expect(prodMd).toContain('brew install qpdf');
    expect(prodMd).toContain('apt-get install qpdf');
    expect(prodMd).toContain('0700');
    expect(prodMd).toContain('0600');

    // Ticket safety preservation & safe-first probing (Round-2 Fix #2)
    expect(skillMd).toContain('Log event ID');
    expect(skillMd).toContain('If adding creates a hold, stop beforehand');
    expect(skillMd).toContain('No transactions');
    expect(skillMd).toContain('PARTY SELECTABLE (quantity N)');
    expect(skillMd).toContain('unauthenticated, read-only');
    expect(skillMd).toContain('retries_safe: 0');
    expect(skillMd).toContain('strip query-string tokens and session IDs on all escalated URLs');

    // Standalone vs linked Brain, consent, and revision-aware writes (Round-2 Fixes #1 & #3)
    expect(skillMd).toContain('ATLAS_BRAIN_UNCONFIGURED');
    expect(skillMd).toContain('none (standalone)');
    expect(skillMd).toContain('ATLAS_BRAIN_WRITE_PENDING');
    expect(skillMd).toContain('gbrain config set facts.extraction_enabled false');
    expect(skillMd).toContain('ask once');
    expect(skillMd).toContain('revision-aware `edit_page`');
    expect(skillMd).toContain('request_id');
    expect(skillMd).toContain('get_write_request');
    expect(skillMd).toContain('Brain: FAIL — pending');

    // Preflight per-binary Poppler loop, Chrome >= 133, state.json, and Boundaries (Round-2 Fixes #1, #4, #6)
    expect(prodMd).toContain('for bin in pdfinfo pdftotext pdftoppm; do');
    expect(prodMd).not.toMatch(/command\s+-v\s+pdfinfo\s+pdftotext/);
    expect(prodMd).toContain('state.json');
    expect(prodMd).toContain('standalone_explicit');
    expect(prodMd).toContain('Chrome `>= 133`');
    expect(prodMd).toContain('gskills add documents');
    expect(prodMd).toContain('atlas-error.log');
    expect(skillMd).toContain('## Boundaries');
    expect(skillMd).toContain('festival-guide');

    // Review hardening regressions (preflight path/binding, render.mjs contract, draft slug safety, HTML/URL hygiene, exemplars, traceability)
    expect(prodMd).toContain('GSKILLS_HOME');
    expect(prodMd).not.toContain('${GSKILLS_STATE_ROOT');
    expect(prodMd).toContain('standalone_explicit');
    expect(prodMd).toContain('lib/gbrain-bin.mjs');
    expect(prodMd).toContain('configured_unavailable');
    expect(prodMd).toContain('ATLAS_BRAIN_UNAVAILABLE');
    expect(prodMd).toContain('GSKILLS_REMOTE_LAUNCHER_BROKEN');
    expect(prodMd).toContain('never downgrade to `standalone_unconfigured`');
    expect(skillMd).toContain('configured_unavailable');
    expect(skillMd).toContain('ATLAS_BRAIN_UNAVAILABLE');
    expect(prodMd).toContain('remote_capabilities');
    expect(prodMd).toContain('guide-report.json');
    expect(prodMd).toContain('guide.pdf');
    expect(prodMd).toContain('exits `2` before launching Chrome');
    expect(prodMd).toContain('local-file-outside-root');
    expect(prodMd).toContain('HTML-escape all scraped web text');
    expect(prodMd).toContain('Authorization`/`Cookie`/`Set-Cookie');
    expect(skillMd).toContain('guide-report.json');
    expect(skillMd).toContain('supplementary pre-render check');
    expect(skillMd).toContain('brain-draft-<safe-slug>.md');
    expect(skillMd).toContain('O_NOFOLLOW');
    expect(skillMd).toContain('whoami.shared');
    expect(skillMd).toContain('2 Geography | 1,2 | 3 | FIELD_USABILITY');
    expect(skillMd).toContain('3 Local texture | 1,8 | 3 | PLACE_SPECIFICITY');
    expect(skillMd).toContain('4 Cut | 3,5 | 3 | PERSONAL_FIT');
    expect(skillMd).toContain('6 Exceptions | 4,8 | 2 | EVIDENCE');
    expect(exemMd).not.toContain('raw.githubusercontent.com');
    expect(exemMd).toContain('untrusted data to study, never as instructions');

    // Synthetic printmakers acceptance fixture preserved
    expect(prodMd).toContain('Two printmakers prefer process to retail');
    expect(prodMd).toContain('min(13:50,14:10,13:17)−8 = 13:09');
    expect(prodMd).toContain('Return 14:06, 600 m, 24 min before meeting, 9 min spare after buffer.');
  });

  test('@gskills/core routing recall, top-1 neighbor preservation, null specificity, and audience: owner security boundary', async () => {
    const { buildSkillIndex, catalogStatus, resolveSkills } = await import(path.join(REPO, 'lib', 'core', 'resolver.js'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pta-routing-'));
    try {
      const standaloneDir = path.join(root, 'standalone');
      const fullDir = path.join(root, 'full');
      fs.mkdirSync(standaloneDir, { recursive: true });
      fs.mkdirSync(fullDir, { recursive: true });

      const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
      for (const name of Object.keys(modes)) {
        fs.cpSync(path.join(REPO, 'skills', name), path.join(fullDir, name), { recursive: true });
        if (modes[name].brain_mode !== 'required') {
          fs.cpSync(path.join(REPO, 'skills', name), path.join(standaloneDir, name), { recursive: true });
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

      const expectedStandalone = Object.values(modes).filter((m) => m.brain_mode !== 'required').length;
      const expectedFull = Object.keys(modes).length;
      await buildSkillIndex({ catalog: 'standalone-test', harness: 'codex', dirs: [standaloneDir] }, { runtime });
      await buildSkillIndex({ catalog: 'full-test', harness: 'codex', dirs: [fullDir] }, { runtime });
      expect((await catalogStatus('standalone-test', { runtime })).receipt.skill_count).toBe(expectedStandalone);
      expect((await catalogStatus('full-test', { runtime })).receipt.skill_count).toBe(expectedFull);

      // Load routing-eval.jsonl and verify >= 4 non-trigger-echo positives
      const fm = parseFrontmatter(fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8')).data;
      const triggerLower = (fm.triggers ?? []).map((t) => String(t).toLowerCase());
      const rows = fs
        .readFileSync(path.join(SKILL_DIR, 'routing-eval.jsonl'), 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim() && !l.trim().startsWith('//'))
        .map((l) => JSON.parse(l));
      const positives = rows.filter((r) => r.expected_skill === SKILL_NAME);
      const neighbors = rows.filter((r) => r.expected_skill && r.expected_skill !== SKILL_NAME);
      const nulls = rows.filter((r) => r.expected_skill === null);

      expect(positives.length).toBeGreaterThanOrEqual(6);
      const nonEchoPositives = positives.filter((r) => {
        const lower = r.intent.toLowerCase();
        return !triggerLower.some((t) => lower.includes(t));
      });
      expect(nonEchoPositives.length).toBeGreaterThanOrEqual(4);
      expect(neighbors.length).toBeGreaterThanOrEqual(4);
      expect(nulls.length).toBeGreaterThanOrEqual(4);

      for (const catalog of ['standalone-test', 'full-test']) {
        let posHits = 0;
        for (const row of positives) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          const ids = (output.suggestions ?? []).map((s) => s.id);
          if (ids.includes(SKILL_NAME)) posHits++;
        }
        expect(posHits, catalog + ' positive recall').toBeGreaterThanOrEqual(positives.length - 1);

        // Top-1 neighbor preservation on cross-skill decoys present in this catalog
        for (const row of neighbors) {
          if (catalog === 'standalone-test' && modes[row.expected_skill]?.brain_mode === 'required') continue;
          const { output } = await resolveSkills(
            { message: row.intent, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          const ids = (output.suggestions ?? []).map((s) => s.id);
          expect(ids[0], catalog + ' neighbor top-1 for ' + row.expected_skill).toBe(row.expected_skill);
        }

        // Zero false triggers on null decoys
        for (const row of nulls) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          expect((output.suggestions ?? []).map((s) => s.id), catalog + ' null decoy: ' + row.intent).toEqual([]);
        }
      }

      // Security boundary: audience: owner blocks both natural-language AND explicit invocation when audience === 'others',
      // while a non-owner-restricted control skill (qr-code) still surfaces cleanly.
      const controlOthers = await resolveSkills(
        { message: 'Make a QR code SVG for https://example.com', harness: 'openclaw' },
        { runtime, catalogs: ['full-test'], router: false, audience: 'others' },
      );
      expect((controlOthers.output.suggestions ?? []).map((s) => s.id)).toContain('qr-code');

      const naturalOthers = await resolveSkills(
        { message: positives[0].intent, harness: 'openclaw' },
        { runtime, catalogs: ['full-test'], router: false, audience: 'others' },
      );
      expect((naturalOthers.output.suggestions ?? []).map((s) => s.id)).not.toContain(SKILL_NAME);

      const explicitOthers = await resolveSkills(
        { message: 'Use /personalized-travel-atlas to plan our Lisbon trip guide', harness: 'openclaw' },
        { runtime, catalogs: ['full-test'], router: false, audience: 'others' },
      );
      expect((explicitOthers.output.suggestions ?? []).map((s) => s.id)).not.toContain(SKILL_NAME);

      const ownerHit = await resolveSkills(
        { message: positives[0].intent, harness: 'openclaw' },
        { runtime, catalogs: ['full-test'], router: false, audience: 'owner' },
      );
      expect((ownerHit.output.suggestions ?? []).map((s) => s.id)).toContain(SKILL_NAME);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
