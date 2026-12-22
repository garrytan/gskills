import fs from 'node:fs';
import { join } from 'node:path';
import { lintSkillBoundaries } from '../../../lib/boundary-lint.mjs';
import { JUNK } from '../../../lib/install/util.mjs';
import {
  PROVENANCE_CODES,
  PROVENANCE_DOCS_ANCHOR,
  READ_ONLY_RECOVERY,
  assertNoSymlinkSegments,
  cmpPosix,
  decodeStrictUtf8,
  getGitTrackedSet,
  isValidSkillSlug,
  parseJsonRedacted,
  readAndValidateProvenanceFile,
  statRegularNoFollow,
} from '../../provenance/lib.mjs';
import { advise, finding, parseFrontmatter, skillDirs } from '../lib.mjs';

export const id = 'provenance';
export const description = 'validates provenance/<slug>.json records, enforces single-line SKILL.md descriptions and when_to_use boundaries (skipping locked upstream GBrain skills), and verifies eval digest freshness fail-closed';

const TEXT_STYLE = new Set([PROVENANCE_CODES.DESCRIPTION_MULTILINE, PROVENANCE_CODES.WHEN_TO_USE_NEGATIVE]);

function loadLockedRegistryFailClosed(ctx, out) {
  const rel = 'coverage/gbrain-skills.json';
  const seg = assertNoSymlinkSegments(ctx.root, rel);
  if (!seg.ok) {
    if (seg.kind === 'missing' && !ctx.files.includes(rel)) return new Set();
    out.push({
      ...finding(
        id,
        rel,
        0,
        PROVENANCE_CODES.LOCKED_REGISTRY + ': ' + rel + ' is present or tracked but cannot be accessed safely (' + seg.kind + '). Fix: Restore valid regular ' + rel + ' without symlinked parents. Docs: ' + PROVENANCE_DOCS_ANCHOR,
      ),
      code: PROVENANCE_CODES.LOCKED_REGISTRY,
      fix: 'Restore valid regular non-symlink ' + rel + ' inside a non-symlink coverage/ directory.',
      recovery: READ_ONLY_RECOVERY,
    });
    return null;
  }

  const readRes = statRegularNoFollow(seg.abs, { maxBytes: 4 * 1024 * 1024 });
  if (!readRes.ok) {
    out.push({
      ...finding(
        id,
        rel,
        0,
        PROVENANCE_CODES.LOCKED_REGISTRY + ': ' + rel + ' is present but cannot be read safely (' + readRes.kind + '). Fix: Restore valid regular ' + rel + '. Docs: ' + PROVENANCE_DOCS_ANCHOR,
      ),
      code: PROVENANCE_CODES.LOCKED_REGISTRY,
      fix: 'Restore valid regular non-symlink ' + rel + '.',
      recovery: READ_ONLY_RECOVERY,
    });
    return null;
  }
  const dec = decodeStrictUtf8(readRes.buf);
  if (!dec.ok) {
    out.push({
      ...finding(
        id,
        rel,
        0,
        PROVENANCE_CODES.LOCKED_REGISTRY + ': ' + rel + ' failed UTF-8 decoding (' + dec.reason + '). Fix: Restore valid UTF-8 ' + rel + '. Docs: ' + PROVENANCE_DOCS_ANCHOR,
      ),
      code: PROVENANCE_CODES.LOCKED_REGISTRY,
      fix: 'Restore valid UTF-8 ' + rel + '.',
      recovery: READ_ONLY_RECOVERY,
    });
    return null;
  }
  const parsed = parseJsonRedacted(dec.text);
  if (!parsed.ok) {
    out.push({
      ...finding(
        id,
        rel,
        parsed.line,
        PROVENANCE_CODES.LOCKED_REGISTRY + ': ' + rel + ' is invalid JSON (' + parsed.reason + ' at line ' + parsed.line + '). Fix: Repair ' + rel + '. Docs: ' + PROVENANCE_DOCS_ANCHOR,
      ),
      code: PROVENANCE_CODES.LOCKED_REGISTRY,
      fix: 'Repair JSON syntax in ' + rel + '.',
      recovery: READ_ONLY_RECOVERY,
    });
    return null;
  }

  const locked = new Set();
  const skillsMap = parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value) ? parsed.value.skills : null;
  if (skillsMap && typeof skillsMap === 'object' && !Array.isArray(skillsMap)) {
    for (const [name, entry] of Object.entries(skillsMap)) {
      if (entry?.disposition === 'move' && entry?.maintained_in !== 'gskills') locked.add(name);
    }
  }
  if (locked.size === 0) {
    out.push({
      ...finding(
        id,
        rel,
        0,
        PROVENANCE_CODES.LOCKED_REGISTRY + ': ' + rel + ' yielded 0 locked upstream skills (expected non-empty registry). Fix: Restore locked upstream entries in ' + rel + '. Docs: ' + PROVENANCE_DOCS_ANCHOR,
      ),
      code: PROVENANCE_CODES.LOCKED_REGISTRY,
      fix: 'Restore locked upstream GBrain skill entries in ' + rel + '.',
      recovery: READ_ONLY_RECOVERY,
    });
    return null;
  }
  return locked;
}

export function run(ctx) {
  const out = [];
  if (!Array.isArray(ctx.warnings)) ctx.warnings = [];
  if (!ctx.stats || typeof ctx.stats !== 'object') ctx.stats = {};

  const locked = loadLockedRegistryFailClosed(ctx, out);
  const dirs = skillDirs(ctx.files);
  const skillSet = new Set(dirs);

  const stats = {
    total_skills: dirs.length,
    upstream_locked_skills: 0,
    with_provenance: 0,
    missing_provenance: 0,
    with_eval: 0,
    eval_fresh: 0,
    eval_stale: 0,
  };
  ctx.stats.provenance = stats;

  // Scan provenance/ directory directly on disk for orphan records, symlinks, and unexpected entries.
  const provRootAbs = join(ctx.root, 'provenance');
  const provRootSt = fs.lstatSync(provRootAbs, { throwIfNoEntry: false });
  const provenanceFilesBySlug = new Map();
  if (provRootSt) {
    if (provRootSt.isSymbolicLink() || !provRootSt.isDirectory()) {
      out.push({
        ...finding(
          id,
          'provenance',
          0,
          PROVENANCE_CODES.IO + ': provenance/ must be a regular directory, not a symlink or file. Fix: Replace provenance with a real directory. Docs: ' + PROVENANCE_DOCS_ANCHOR,
        ),
        code: PROVENANCE_CODES.IO,
        fix: 'Replace provenance with a regular directory.',
        recovery: READ_ONLY_RECOVERY,
      });
    } else {
      let entries = [];
      try {
        entries = fs.readdirSync(provRootAbs, { withFileTypes: true }).sort((a, b) => cmpPosix(a.name, b.name));
      } catch (err) {
        out.push({
          ...finding(
            id,
            'provenance',
            0,
            PROVENANCE_CODES.IO + ': provenance/ could not be read (' + String(err?.code || 'io_error') + '). Fix: Restore readable permissions on provenance/. Docs: ' + PROVENANCE_DOCS_ANCHOR,
          ),
          code: PROVENANCE_CODES.IO,
          fix: 'Restore readable permissions on provenance/.',
          recovery: READ_ONLY_RECOVERY,
        });
      }
      for (const entry of entries) {
        if (JUNK.has(entry.name)) continue;
        const rel = 'provenance/' + entry.name;
        const abs = join(provRootAbs, entry.name);
        let st = null;
        try {
          st = fs.lstatSync(abs, { throwIfNoEntry: false });
        } catch {
          st = null;
        }
        if (!st || st.isSymbolicLink() || !st.isFile()) {
          out.push({
            ...finding(
              id,
              rel,
              0,
              PROVENANCE_CODES.IO + ': ' + rel + ' must be a regular non-symlink JSON file. Fix: Remove symlinks, FIFOs, or subdirectories from provenance/. Docs: ' + PROVENANCE_DOCS_ANCHOR,
            ),
            code: PROVENANCE_CODES.IO,
            fix: 'Remove non-regular entries from provenance/.',
            recovery: READ_ONLY_RECOVERY,
          });
          continue;
        }
        if (!entry.name.endsWith('.json')) {
          out.push({
            ...finding(
              id,
              rel,
              0,
              PROVENANCE_CODES.ORPHAN + ': ' + rel + ' is not a <slug>.json provenance file. Fix: Remove stray files from provenance/. Docs: ' + PROVENANCE_DOCS_ANCHOR,
            ),
            code: PROVENANCE_CODES.ORPHAN,
            fix: 'Keep only provenance/<slug>.json files matching skills/<slug>/SKILL.md.',
            recovery: READ_ONLY_RECOVERY,
          });
          continue;
        }
        const slug = entry.name.slice(0, -'.json'.length);
        if (!isValidSkillSlug(slug) || !skillSet.has(slug)) {
          out.push({
            ...finding(
              id,
              rel,
              0,
              PROVENANCE_CODES.ORPHAN + ': ' + rel + ' has no matching skills/' + slug + '/SKILL.md. Fix: Remove orphan provenance file or restore skills/' + slug + '/SKILL.md. Docs: ' + PROVENANCE_DOCS_ANCHOR,
            ),
            code: PROVENANCE_CODES.ORPHAN,
            fix: 'Remove ' + rel + ' or restore skills/' + slug + '/SKILL.md.',
            recovery: READ_ONLY_RECOVERY,
          });
          continue;
        }
        provenanceFilesBySlug.set(slug, rel);
      }
    }
  }

  const trackedFiles = getGitTrackedSet(ctx.root);
  const digestCache = new Map();
  const composeCache = {};
  const policyCache = new Map();

  for (const slug of dirs) {
    const skillRel = 'skills/' + slug + '/SKILL.md';
    const isLocked = Boolean(locked && locked.has(slug));
    if (isLocked) stats.upstream_locked_skills++;

    const skillMdText = ctx.text(skillRel);
    if (typeof skillMdText === 'string' && locked !== null && !isLocked) {
      const boundaryIssues = lintSkillBoundaries(skillMdText, { surface: 'ci', slug });
      for (const bf of boundaryIssues) {
        const msg = bf.code + ': ' + bf.message + ' Fix: ' + bf.fix + ' Docs: ' + PROVENANCE_DOCS_ANCHOR;
        if (bf.severity === 'warning') {
          ctx.warnings.push({
            rule: id,
            code: bf.code,
            path: skillRel,
            line: bf.line,
            message: msg,
            fix: bf.fix,
            suppressed_by_default: false,
          });
        } else if (TEXT_STYLE.has(bf.code)) {
          advise(ctx, { ...finding(id, skillRel, bf.line, msg), code: bf.code, fix: bf.fix });
        } else {
          out.push({
            ...finding(id, skillRel, bf.line, msg),
            code: bf.code,
            fix: bf.fix,
            recovery: READ_ONLY_RECOVERY,
          });
        }
      }
    }

    const provRel = provenanceFilesBySlug.get(slug);
    if (!provRel) {
      stats.missing_provenance++;
      ctx.warnings.push({
        rule: id,
        code: PROVENANCE_CODES.MISSING,
        path: skillRel,
        line: 0,
        message: PROVENANCE_CODES.MISSING + ': no provenance/' + slug + '.json record exists yet',
        fix: 'Generate a starter record with: node tools/provenance/inspect.mjs ' + slug,
        suppressed_by_default: true,
      });
      continue;
    }

    stats.with_provenance++;
    const res = readAndValidateProvenanceFile(ctx.root, slug, {
      skillMdTextOverride: typeof skillMdText === 'string' ? skillMdText : undefined,
      trackedFiles,
      digestCache,
      composeCache,
      policyCache,
      nowUtc: ctx.options?.nowUtc,
    });

    if (res.doc?.eval !== undefined) {
      stats.with_eval++;
      const hasEvalErr = res.errors.some((e) =>
        e.code.startsWith('GSKILLS_CHECK_PROVENANCE_EVAL_STALE_') ||
        e.code === PROVENANCE_CODES.SUITE_UNAVAILABLE ||
        e.code === PROVENANCE_CODES.DYNAMIC_IMPORT ||
        e.code === PROVENANCE_CODES.GRADER_ENV_DRIFT
      );
      if (hasEvalErr) stats.eval_stale++;
      else if (res.ok) stats.eval_fresh++;
    }

    if (typeof skillMdText === 'string' && res.doc && typeof res.doc === 'object') {
      const fm = parseFrontmatter(skillMdText);
      const rawAnti = !fm.error && Array.isArray(fm.data?.anti_triggers) ? fm.data.anti_triggers : [];
      if (rawAnti.length > 0) {
        const dnuRaw = Array.isArray(res.doc.do_not_use_when) ? res.doc.do_not_use_when : [];
        const dnuLower = dnuRaw
          .filter((x) => typeof x === 'string')
          .map((x) => x.toLowerCase());
        for (const phrase of rawAnti) {
          if (typeof phrase !== 'string' || !phrase.trim()) continue;
          const needle = phrase.trim().toLowerCase();
          if (!dnuLower.some((line) => line.includes(needle))) {
            out.push({
              ...finding(
                id,
                provRel,
                0,
                'GSKILLS_CHECK_PROVENANCE_ANTI_TRIGGER_PARITY: SKILL.md anti_triggers phrase ' + JSON.stringify(phrase) + ' is not mirrored verbatim (case-insensitive) inside provenance/' + slug + '.json do_not_use_when. Fix: Add a do_not_use_when entry containing ' + JSON.stringify(phrase) + ' to ' + provRel + '. Docs: ' + PROVENANCE_DOCS_ANCHOR,
              ),
              code: 'GSKILLS_CHECK_PROVENANCE_ANTI_TRIGGER_PARITY',
              fix: 'Add a do_not_use_when entry containing ' + JSON.stringify(phrase) + ' to ' + provRel + '.',
              recovery: READ_ONLY_RECOVERY,
            });
          }
        }
      }
    }

    for (const err of res.errors) {
      const msg = err.code + ': ' + err.message + (err.fix ? ' Fix: ' + err.fix : '') + ' Docs: ' + PROVENANCE_DOCS_ANCHOR;
      out.push({
        ...finding(id, provRel, err.line ?? 0, msg),
        code: err.code,
        ...(err.fix ? { fix: err.fix } : {}),
        ...(err.context ? { context: err.context } : {}),
        recovery: err.recovery ?? READ_ONLY_RECOVERY,
      });
    }

    for (const warn of res.warnings) {
      const msg = warn.code + ': ' + warn.message + (warn.fix ? ' Fix: ' + warn.fix : '') + ' Docs: ' + PROVENANCE_DOCS_ANCHOR;
      ctx.warnings.push({
        rule: id,
        code: warn.code,
        path: provRel,
        line: warn.line ?? 0,
        message: msg,
        ...(warn.fix ? { fix: warn.fix } : {}),
        ...(warn.context ? { context: warn.context } : {}),
        suppressed_by_default: false,
      });
    }
  }

  return out;
}
