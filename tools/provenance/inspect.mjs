#!/usr/bin/env node
// Read-only provenance & eval-freshness digest inspector for gskills.
// Never mutates files and never prints an eval block in starter templates
// unless verified against a matching run manifest via --for-run <manifest.json>.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrubErrorText } from '../../lib/install/errors.mjs';
import {
  PROVENANCE_DOCS_ANCHOR,
  PROVENANCE_MAX_BYTES,
  READ_ONLY_RECOVERY,
  assertNoSymlinkSegments,
  buildStarterTemplate,
  cmpPosix,
  computeClosureDigests,
  computeSkillContentDigest,
  computeSuiteDigests,
  decodeStrictUtf8,
  getGitTrackedSet,
  isValidSkillSlug,
  parseJsonRedacted,
  statRegularNoFollow,
} from './lib.mjs';

const USAGE = [
  'Usage: node tools/provenance/inspect.mjs <slug> [options]',
  '',
  'Read-only provenance & eval-freshness inspector for skills/<slug>/.',
  '',
  'Options:',
  '  --root <dir>              Repository root (default: current working directory)',
  '  --diff                    Compare current digests against provenance/<slug>.json and list changed paths',
  '  --files                   List every hashed file with git-portable mode, size, and SHA-256',
  '  --for-run <manifest.json> Verify manifest grader_lock matches current tree before emitting eval digests',
  '  --json                    Emit structured JSON to stdout',
  '  --verbose                 Include closure members, task/safety counts, and untracked files',
  '  -h, --help                Show this help and exit 0',
  '',
  'Exit codes: 0 valid inspection (including --diff diagnostics), 1 missing/corrupt skill/evals or --for-run mismatch / I/O error, 2 usage error.',
  'Note: starter_template always omits eval; pass --for-run <manifest.json> to verify a real run.',
].join('\n');

const HEX64_RE = /^[0-9a-f]{64}$/;

function scrubValue(val, depth = 0, seen = new WeakSet()) {
  if (val === null || val === undefined) return val;
  if (depth > 4) return '[TRUNCATED]';
  if (typeof val === 'string') return scrubErrorText(val);
  if (typeof val !== 'object') return val;
  if (seen.has(val)) return '[CIRCULAR]';
  seen.add(val);
  if (Array.isArray(val)) return val.map((v) => scrubValue(v, depth + 1, seen));
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    out[scrubErrorText(k)] = scrubValue(v, depth + 1, seen);
  }
  return out;
}

function emitError(io, jsonMode, { code, what, fix, context = {}, trace = null, exitCode = 1 }) {
  const safeWhat = scrubErrorText(what);
  const safeFix = scrubErrorText(fix);
  const safeTrace = trace ? scrubErrorText(trace) : null;
  const safeContext = scrubValue(context);
  const payload = {
    ok: false,
    error: {
      code,
      what: safeWhat,
      fix: safeFix,
      recovery: READ_ONLY_RECOVERY,
      context: safeContext,
      docs: PROVENANCE_DOCS_ANCHOR,
      ...(safeTrace ? { trace: safeTrace } : {}),
    },
  };
  if (jsonMode) {
    io.out(JSON.stringify(payload, null, 2));
  } else {
    const lines = [
      'provenance inspect: error ' + code,
      '  What failed:  ' + safeWhat,
      '  Fix:          ' + safeFix,
      '  Recovery:     Nothing was changed; this command is read-only. Safe to retry unchanged: no.',
    ];
    const ctxEntries = Object.entries(safeContext).filter(([, v]) => v !== undefined && v !== null && v !== '');
    if (ctxEntries.length) {
      lines.push('  Context:      ' + ctxEntries.map(([k, v]) => k + '=' + (typeof v === 'string' ? v : JSON.stringify(v))).join(', '));
    }
    if (safeTrace) lines.push('  Trace:        ' + safeTrace);
    lines.push('  Docs:         ' + PROVENANCE_DOCS_ANCHOR);
    io.err(lines.join('\n'));
  }
  return exitCode;
}

function gitChangedPaths(root, prefixes) {
  if (!fs.existsSync(join(root, '.git')) || prefixes.length === 0) return [];
  try {
    const out = execFileSync('git', ['-C', root, 'status', '--porcelain=v1', '-z', '--', ...prefixes], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const tokens = out.split('\0').filter(Boolean);
    const paths = [];
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (entry.length < 4) continue;
      const status = entry.slice(0, 2);
      const file = entry.slice(3);
      paths.push({ status: status.trim() || 'M', path: file });
      if (status[0] === 'R' || status[0] === 'C') i++;
    }
    return paths.sort((a, b) => cmpPosix(a.path, b.path));
  } catch {
    return [];
  }
}

function parseArgs(argv) {
  const opts = {
    slug: null,
    root: process.cwd(),
    diff: false,
    files: false,
    forRun: null,
    json: false,
    verbose: false,
    help: false,
  };
  const jsonRequested = argv.includes('--json');
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      opts.help = true;
      continue;
    }
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--diff') { opts.diff = true; continue; }
    if (a === '--files') { opts.files = true; continue; }
    if (a === '--verbose') { opts.verbose = true; continue; }
    if (a === '--root') {
      if (i + 1 >= argv.length) return { ok: false, jsonRequested, message: '--root requires a directory path' };
      opts.root = argv[++i];
      continue;
    }
    if (a.startsWith('--root=')) {
      const v = a.slice('--root='.length);
      if (!v) return { ok: false, jsonRequested, message: '--root requires a non-empty directory path' };
      opts.root = v;
      continue;
    }
    if (a === '--for-run') {
      if (i + 1 >= argv.length) return { ok: false, jsonRequested, message: '--for-run requires a run manifest JSON path' };
      opts.forRun = argv[++i];
      continue;
    }
    if (a.startsWith('--for-run=')) {
      const v = a.slice('--for-run='.length);
      if (!v) return { ok: false, jsonRequested, message: '--for-run requires a non-empty manifest path' };
      opts.forRun = v;
      continue;
    }
    if (a.startsWith('-')) {
      return { ok: false, jsonRequested, message: 'unknown option ' + a };
    }
    if (opts.slug !== null) {
      return { ok: false, jsonRequested, message: 'expected a single <slug> argument, got extra positional argument' };
    }
    opts.slug = a;
  }
  return { ok: true, opts };
}

export function runInspect(argv, io = { out: (s) => console.log(s), err: (s) => console.error(s) }) {
  const parsedArgs = parseArgs(argv);
  if (!parsedArgs.ok) {
    return emitError(io, parsedArgs.jsonRequested, {
      code: 'GSKILLS_PROVENANCE_INSPECT_USAGE',
      what: parsedArgs.message,
      fix: 'Run: node tools/provenance/inspect.mjs --help',
      exitCode: 2,
    });
  }

  const opts = parsedArgs.opts;
  if (opts.help) {
    io.out(USAGE);
    return 0;
  }
  if (!opts.slug) {
    return emitError(io, opts.json, {
      code: 'GSKILLS_PROVENANCE_INSPECT_USAGE',
      what: 'missing required <slug> argument',
      fix: 'Pass a skill slug, e.g. node tools/provenance/inspect.mjs qr-code --json',
      exitCode: 2,
    });
  }
  if (!isValidSkillSlug(opts.slug)) {
    return emitError(io, opts.json, {
      code: 'GSKILLS_PROVENANCE_INSPECT_USAGE',
      what: 'invalid skill slug (expected lowercase kebab-case matching ^[a-z0-9][a-z0-9-]*$)',
      fix: 'Pass a valid skill folder name under skills/.',
      exitCode: 2,
    });
  }

  const root = resolve(opts.root);
  const skillsDirCheck = assertNoSymlinkSegments(root, 'skills', { requireDir: true });
  if (!skillsDirCheck.ok) {
    return emitError(io, opts.json, {
      code: 'GSKILLS_PROVENANCE_INSPECT_ROOT_INVALID',
      what: 'repository root does not contain a real skills/ directory (' + skillsDirCheck.kind + ')',
      fix: 'Pass --root pointing to a gskills checkout containing skills/.',
      context: { root },
      exitCode: 1,
    });
  }

  const slug = opts.slug;
  const skillMdRel = 'skills/' + slug + '/SKILL.md';
  const skillMdSeg = assertNoSymlinkSegments(root, skillMdRel);
  if (!skillMdSeg.ok) {
    return emitError(io, opts.json, {
      code: 'GSKILLS_PROVENANCE_INSPECT_SKILL_MISSING',
      what: skillMdRel + ' was not found or is not accessible (' + skillMdSeg.kind + ')',
      fix: 'Verify skills/' + slug + '/SKILL.md exists as a regular non-symlink file under --root.',
      context: { slug },
      exitCode: 1,
    });
  }
  const skillMdRead = statRegularNoFollow(skillMdSeg.abs, { maxBytes: 512 * 1024 });
  if (!skillMdRead.ok) {
    return emitError(io, opts.json, {
      code: 'GSKILLS_PROVENANCE_INSPECT_IO',
      what: skillMdRel + ' could not be read safely (' + skillMdRead.kind + ')',
      fix: 'Ensure ' + skillMdRel + ' is a regular non-symlink UTF-8 file.',
      context: { slug },
      exitCode: 1,
    });
  }
  const skillMdDec = decodeStrictUtf8(skillMdRead.buf);
  if (!skillMdDec.ok) {
    return emitError(io, opts.json, {
      code: 'GSKILLS_PROVENANCE_INSPECT_IO',
      what: skillMdRel + ': ' + skillMdDec.reason,
      fix: 'Save ' + skillMdRel + ' as valid UTF-8 without BOM or NUL bytes.',
      context: { slug },
      exitCode: 1,
    });
  }

  const trackedFiles = getGitTrackedSet(root);
  const digestCache = new Map();
  const composeCache = {};

  const skillDigest = computeSkillContentDigest(root, slug, {
    skillMdTextOverride: skillMdDec.text,
    trackedFiles,
    digestCache,
  });
  if (!skillDigest.ok) {
    return emitError(io, opts.json, {
      code: 'GSKILLS_PROVENANCE_INSPECT_IO',
      what: 'failed computing skill content digest: ' + skillDigest.reason,
      fix: 'Remove symlinks, FIFOs, or oversized/forbidden entries under skills/' + slug + '/ and retry.',
      context: { slug },
      exitCode: 1,
    });
  }

  const closureDigest = computeClosureDigests(root, slug, {
    skillMdTextOverride: skillMdDec.text,
    trackedFiles,
    digestCache,
    composeCache,
  });
  if (!closureDigest.ok) {
    return emitError(io, opts.json, {
      code: 'GSKILLS_PROVENANCE_INSPECT_IO',
      what: 'failed computing composed closure digests: ' + closureDigest.reason,
      fix: 'Fix broken composes: targets or invalid files in composed skills and retry.',
      context: { slug },
      exitCode: 1,
    });
  }

  const suiteDigest = computeSuiteDigests(root, slug, { trackedFiles });
  if (suiteDigest.evals_present && !suiteDigest.available) {
    return emitError(io, opts.json, {
      code: suiteDigest.code || 'GSKILLS_PROVENANCE_INSPECT_SUITE_INVALID',
      what: 'skills/' + slug + '/evals/ failed validation: ' + suiteDigest.reason,
      fix: suiteDigest.fix,
      context: { slug, ...(suiteDigest.context ?? {}) },
      exitCode: 1,
    });
  }

  const evalsPresent = Boolean(suiteDigest.evals_present && suiteDigest.available);
  const evalDigests = evalsPresent
    ? {
        grader_tree_sha256: suiteDigest.grader_tree_sha256,
        tasks_sha256: suiteDigest.tasks_sha256,
        sidecar_sha256: suiteDigest.sidecar_sha256,
        suite_inputs_sha256: suiteDigest.suite_inputs_sha256,
      }
    : null;

  // Optional --for-run <manifest.json> verification
  let forRunResult = null;
  if (opts.forRun) {
    const manifestPath = resolve(opts.forRun);
    if (!evalsPresent) {
      return emitError(io, opts.json, {
        code: 'GSKILLS_PROVENANCE_INSPECT_MANIFEST_MISMATCH',
        what: 'cannot verify --for-run manifest because skills/' + slug + '/evals/ is absent',
        fix: 'Initialize and run a co-located eval suite before stamping eval digests.',
        context: { slug, manifest: manifestPath },
        exitCode: 1,
      });
    }
    const mRead = statRegularNoFollow(manifestPath, { maxBytes: 4 * 1024 * 1024 });
    if (!mRead.ok) {
      return emitError(io, opts.json, {
        code: 'GSKILLS_PROVENANCE_INSPECT_MANIFEST_INVALID',
        what: 'run manifest could not be read safely (' + mRead.kind + ')',
        fix: 'Pass a readable non-symlink run manifest JSON file (e.g. gskills-arms.json or run.json).',
        context: { slug, manifest: manifestPath },
        exitCode: 1,
      });
    }
    const mDec = decodeStrictUtf8(mRead.buf);
    if (!mDec.ok) {
      return emitError(io, opts.json, {
        code: 'GSKILLS_PROVENANCE_INSPECT_MANIFEST_INVALID',
        what: 'run manifest UTF-8 error: ' + mDec.reason,
        fix: 'Pass a valid UTF-8 run manifest JSON file.',
        context: { slug },
        exitCode: 1,
      });
    }
    const mParse = parseJsonRedacted(mDec.text);
    if (!mParse.ok || !mParse.value || typeof mParse.value !== 'object' || Array.isArray(mParse.value)) {
      return emitError(io, opts.json, {
        code: 'GSKILLS_PROVENANCE_INSPECT_MANIFEST_INVALID',
        what: 'run manifest is not a valid JSON object' + (!mParse.ok ? ' (' + mParse.reason + ' at line ' + mParse.line + ')' : ''),
        fix: 'Pass a valid run manifest containing call.grader_lock or grader_lock.',
        context: { slug },
        exitCode: 1,
      });
    }
    const doc = mParse.value;
    let skillSourceDoc = doc;
    let manifestSkill = doc.call?.skill !== undefined ? doc.call.skill : doc.skill;
    // Real gskills-eval run.json holds top-level grader_lock while skill identity & skill_md_sha256 live in sibling gskills-arms.json.
    if (manifestSkill === undefined && !doc.call && doc.grader_lock) {
      const siblingArmsPath = join(dirname(manifestPath), 'gskills-arms.json');
      const sibRead = statRegularNoFollow(siblingArmsPath, { maxBytes: 4 * 1024 * 1024 });
      if (sibRead.ok) {
        const sibDec = decodeStrictUtf8(sibRead.buf);
        const sibParse = sibDec.ok ? parseJsonRedacted(sibDec.text) : { ok: false };
        if (sibParse.ok && sibParse.value && typeof sibParse.value === 'object' && !Array.isArray(sibParse.value)) {
          skillSourceDoc = sibParse.value;
          manifestSkill = skillSourceDoc.call?.skill !== undefined ? skillSourceDoc.call.skill : skillSourceDoc.skill;
        }
      }
    }
    if (typeof manifestSkill !== 'string' || !manifestSkill.trim() || manifestSkill !== slug) {
      return emitError(io, opts.json, {
        code: 'GSKILLS_PROVENANCE_INSPECT_MANIFEST_MISMATCH',
        what: 'run manifest targets skill "' + String(manifestSkill ?? '<missing>') + '", expected "' + slug + '"',
        fix: 'Pass gskills-arms.json (or a run.json beside its sibling gskills-arms.json) produced for skills/' + slug + '.',
        context: { slug, manifest_skill: String(manifestSkill ?? '<missing>') },
        exitCode: 1,
      });
    }
    const lock = doc.call?.grader_lock ?? doc.grader_lock ?? null;
    if (
      !lock ||
      typeof lock !== 'object' ||
      !HEX64_RE.test(String(lock.precheck_sha256 ?? '')) ||
      !HEX64_RE.test(String(lock.raw_tasks_sha256 ?? '')) ||
      !HEX64_RE.test(String(lock.sidecar_sha256 ?? ''))
    ) {
      return emitError(io, opts.json, {
        code: 'GSKILLS_PROVENANCE_INSPECT_MANIFEST_INVALID',
        what: 'run manifest is missing valid 64-hex grader_lock.{precheck_sha256, raw_tasks_sha256, sidecar_sha256}',
        fix: 'Run ./runner/bin/gskills-eval to generate a manifest with a complete grader_lock.',
        context: { slug },
        exitCode: 1,
      });
    }
    const mismatches = [];
    if (lock.precheck_sha256 !== suiteDigest.grader_tree_sha256) {
      mismatches.push({
        field: 'grader_tree_sha256',
        manifest: lock.precheck_sha256.slice(0, 12),
        current: suiteDigest.grader_tree_sha256.slice(0, 12),
      });
    }
    if (lock.raw_tasks_sha256 !== suiteDigest.tasks_sha256) {
      mismatches.push({
        field: 'tasks_sha256',
        manifest: lock.raw_tasks_sha256.slice(0, 12),
        current: suiteDigest.tasks_sha256.slice(0, 12),
      });
    }
    if (lock.sidecar_sha256 !== suiteDigest.sidecar_sha256) {
      mismatches.push({
        field: 'sidecar_sha256',
        manifest: lock.sidecar_sha256.slice(0, 12),
        current: suiteDigest.sidecar_sha256.slice(0, 12),
      });
    }
    if (skillSourceDoc !== doc && skillSourceDoc.call?.grader_lock !== undefined) {
      const sibLock = skillSourceDoc.call.grader_lock;
      if (!sibLock || typeof sibLock !== 'object') {
        mismatches.push({
          field: 'sibling_grader_lock',
          manifest: 'invalid',
          current: lock.precheck_sha256.slice(0, 12),
        });
      } else {
        for (const k of ['precheck_sha256', 'raw_tasks_sha256', 'sidecar_sha256']) {
          if (sibLock[k] !== lock[k]) {
            mismatches.push({
              field: 'sibling_grader_lock.' + k,
              manifest: typeof sibLock[k] === 'string' && /^[0-9a-f]{64}$/.test(sibLock[k]) ? sibLock[k].slice(0, 12) : 'invalid',
              current: lock[k].slice(0, 12),
            });
          }
        }
      }
    }
    const liveSkillMdSha = createHash('sha256').update(skillMdRead.buf).digest('hex');
    const recordedSkillMdShas = [];
    let hasSkillMdLockKey = false;
    if (skillSourceDoc.call && typeof skillSourceDoc.call === 'object' && Object.hasOwn(skillSourceDoc.call, 'skill_md_sha256')) {
      hasSkillMdLockKey = true;
      if (typeof skillSourceDoc.call.skill_md_sha256 === 'string' && HEX64_RE.test(skillSourceDoc.call.skill_md_sha256)) {
        recordedSkillMdShas.push(skillSourceDoc.call.skill_md_sha256);
      }
    }
    if (skillSourceDoc.arms && typeof skillSourceDoc.arms === 'object' && !Array.isArray(skillSourceDoc.arms)) {
      for (const arm of Object.values(skillSourceDoc.arms)) {
        if (arm && typeof arm === 'object' && Object.hasOwn(arm, 'skill_md_sha256')) {
          hasSkillMdLockKey = true;
          if (typeof arm.skill_md_sha256 === 'string' && HEX64_RE.test(arm.skill_md_sha256)) {
            recordedSkillMdShas.push(arm.skill_md_sha256);
          }
        }
      }
    }
    if (hasSkillMdLockKey && !recordedSkillMdShas.includes(liveSkillMdSha)) {
      mismatches.push({
        field: 'skill_md_sha256',
        manifest: recordedSkillMdShas[0] ? recordedSkillMdShas[0].slice(0, 12) : 'null',
        current: liveSkillMdSha.slice(0, 12),
      });
    }
    if (mismatches.length > 0) {
      return emitError(io, opts.json, {
        code: 'GSKILLS_PROVENANCE_INSPECT_MANIFEST_MISMATCH',
        what: 'run manifest lock does not match the current aligned skill/evals tree (' + mismatches.map((m) => m.field).join(', ') + ')',
        fix: 'Re-run ./runner/bin/gskills-eval check --skill ' + slug + ' and the eval suite on the current tree before stamping provenance/' + slug + '.json.',
        context: { slug, mismatches },
        exitCode: 1,
      });
    }
    const verifiedFields = ['grader_tree_sha256', 'tasks_sha256', 'sidecar_sha256', ...(hasSkillMdLockKey ? ['skill_md_sha256'] : [])];
    const unverifiedCurrentTreeFields = [
      'skill_sha256',
      'required_closure_sha256',
      'optional_closure_sha256',
      'suite_inputs_sha256',
      ...(hasSkillMdLockKey ? [] : ['skill_md_sha256']),
    ];
    forRunResult = {
      verified_against_manifest: true,
      verified_fields: verifiedFields,
      unverified_current_tree_fields: unverifiedCurrentTreeFields,
      eval_digests: {
        skill_sha256: skillDigest.sha256,
        required_closure_sha256: closureDigest.required_closure_sha256,
        optional_closure_sha256: closureDigest.optional_closure_sha256,
        grader_tree_sha256: suiteDigest.grader_tree_sha256,
        tasks_sha256: suiteDigest.tasks_sha256,
        sidecar_sha256: suiteDigest.sidecar_sha256,
        suite_inputs_sha256: suiteDigest.suite_inputs_sha256,
      },
    };
  }

  // Optional --diff comparison against existing provenance/<slug>.json
  let diffResult = null;
  if (opts.diff) {
    const provRel = 'provenance/' + slug + '.json';
    const provSeg = assertNoSymlinkSegments(root, provRel);
    if (!provSeg.ok) {
      return emitError(io, opts.json, {
        code: 'GSKILLS_PROVENANCE_INSPECT_PROVENANCE_MISSING',
        what: provRel + ' does not exist or is not accessible (' + provSeg.kind + ')',
        fix: 'Create ' + provRel + ' first (run inspect without --diff to see the starter template).',
        context: { slug, path: provRel },
        exitCode: 1,
      });
    }
    const pRead = statRegularNoFollow(provSeg.abs, { maxBytes: PROVENANCE_MAX_BYTES });
    if (!pRead.ok) {
      return emitError(io, opts.json, {
        code: 'GSKILLS_PROVENANCE_INSPECT_IO',
        what: provRel + ' could not be read safely (' + pRead.kind + ')',
        fix: 'Ensure ' + provRel + ' is a regular non-symlink UTF-8 JSON file <= 64 KiB.',
        context: { slug, path: provRel },
        exitCode: 1,
      });
    }
    const pDec = decodeStrictUtf8(pRead.buf);
    if (!pDec.ok) {
      return emitError(io, opts.json, {
        code: 'GSKILLS_PROVENANCE_INSPECT_IO',
        what: provRel + ': ' + pDec.reason,
        fix: 'Save ' + provRel + ' as valid UTF-8 without BOM or NUL bytes.',
        context: { slug },
        exitCode: 1,
      });
    }
    const pParse = parseJsonRedacted(pDec.text);
    if (!pParse.ok || !pParse.value || typeof pParse.value !== 'object' || Array.isArray(pParse.value)) {
      return emitError(io, opts.json, {
        code: 'GSKILLS_PROVENANCE_INSPECT_IO',
        what: provRel + ' is not valid JSON' + (!pParse.ok ? ' (' + pParse.reason + ' at line ' + pParse.line + ')' : ''),
        fix: 'Repair JSON syntax in ' + provRel + '.',
        context: { slug },
        exitCode: 1,
      });
    }
    const rawEval = pParse.value.eval;
    if (rawEval !== undefined && rawEval !== null && (typeof rawEval !== 'object' || Array.isArray(rawEval))) {
      return emitError(io, opts.json, {
        code: 'GSKILLS_PROVENANCE_INSPECT_IO',
        what: provRel + ' has non-object eval field',
        fix: 'Repair eval in ' + provRel + ' so it is a JSON object or omitted.',
        context: { slug, path: provRel },
        exitCode: 1,
      });
    }
    const stampedEval = rawEval ?? null;
    if (!stampedEval) {
      diffResult = {
        provenance_path: provRel,
        has_eval: false,
        in_sync: true,
        components: [],
        changed_paths: [],
      };
    } else {
      const pairs = [
        ['skill_sha256', stampedEval.skill_sha256 ?? null, skillDigest.sha256, skillDigest.files.map((f) => f.path)],
        [
          'required_closure_sha256',
          stampedEval.required_closure_sha256 ?? null,
          closureDigest.required_closure_sha256,
          closureDigest.files.filter((f) => f.component === 'required_closure').map((f) => f.path),
        ],
        [
          'optional_closure_sha256',
          stampedEval.optional_closure_sha256 ?? null,
          closureDigest.optional_closure_sha256,
          closureDigest.files.filter((f) => f.component === 'optional_closure').map((f) => f.path),
        ],
        [
          'grader_tree_sha256',
          stampedEval.grader_tree_sha256 ?? null,
          evalDigests ? evalDigests.grader_tree_sha256 : null,
          evalsPresent ? suiteDigest.files.filter((f) => f.component === 'grader_tree').map((f) => f.path) : [],
        ],
        [
          'tasks_sha256',
          stampedEval.tasks_sha256 ?? null,
          evalDigests ? evalDigests.tasks_sha256 : null,
          evalsPresent ? suiteDigest.files.filter((f) => f.component === 'tasks').map((f) => f.path) : [],
        ],
        [
          'sidecar_sha256',
          stampedEval.sidecar_sha256 ?? null,
          evalDigests ? evalDigests.sidecar_sha256 : null,
          evalsPresent ? ['skills/' + slug + '/evals/tasks.ext.json'] : [],
        ],
        [
          'suite_inputs_sha256',
          stampedEval.suite_inputs_sha256 ?? null,
          evalDigests ? evalDigests.suite_inputs_sha256 : null,
          evalsPresent ? suiteDigest.files.filter((f) => f.component.startsWith('suite_inputs:')).map((f) => f.path) : [],
        ],
      ];
      const sanitizeDigest = (v) => (v === null || v === undefined ? null : typeof v === 'string' && HEX64_RE.test(v) ? v : '<invalid-digest>');
      const components = pairs.map(([name, rawStamped, current, paths]) => {
        const stamped = sanitizeDigest(rawStamped);
        const match = rawStamped === current;
        return {
          component: name,
          match,
          stamped,
          current,
          affected_paths: match ? [] : [...new Set(paths)].sort(cmpPosix),
        };
      });
      const staleAffected = [...new Set(components.filter((c) => !c.match).flatMap((c) => c.affected_paths))].sort(cmpPosix);
      const gitPrefixes = [
        'skills/' + slug,
        ...closureDigest.required_slugs.map((s) => 'skills/' + s),
        ...closureDigest.optional_slugs.map((s) => 'skills/' + s),
        ...(evalsPresent ? suiteDigest.files.filter((f) => f.component === 'suite_inputs:external').map((f) => f.path) : []),
      ];
      const gitModified = gitChangedPaths(root, [...new Set(gitPrefixes)]);
      diffResult = {
        provenance_path: provRel,
        has_eval: true,
        in_sync: components.every((c) => c.match),
        components,
        changed_paths: staleAffected,
        git_modified_paths: gitModified,
      };
    }
  }

  const starterTemplate = buildStarterTemplate(slug, io.nowUtc ? { nowUtc: io.nowUtc } : {});
  const allUntracked = [
    ...skillDigest.untracked,
    ...(evalsPresent ? suiteDigest.untracked : []),
  ].sort(cmpPosix);

  const report = {
    ok: true,
    read_only: true,
    slug,
    evals_present: evalsPresent,
    digests: {
      skill_sha256: skillDigest.sha256,
      required_closure_sha256: closureDigest.required_closure_sha256,
      optional_closure_sha256: closureDigest.optional_closure_sha256,
    },
    eval_digests: evalDigests,
    closure: {
      required_slugs: closureDigest.required_slugs,
      optional_slugs: closureDigest.optional_slugs,
    },
    ...(evalsPresent
      ? {
          suite_meta: {
            task_count: suiteDigest.task_count,
            manifest_safety_count: suiteDigest.manifest_safety_count,
            manifest_pass_threshold: suiteDigest.manifest_pass_threshold,
            explicit_inputs: suiteDigest.explicit_inputs,
          },
        }
      : {}),
    ...(allUntracked.length > 0 ? { untracked_files: allUntracked } : {}),
    ...(opts.files
      ? {
          files: {
            skill: skillDigest.files,
            closure: closureDigest.files,
            suite: evalsPresent ? suiteDigest.files : [],
          },
        }
      : {}),
    ...(diffResult ? { diff: diffResult } : {}),
    ...(forRunResult ? { for_run: forRunResult } : {}),
    starter_template: starterTemplate,
  };

  if (opts.json) {
    io.out(JSON.stringify(report, null, 2));
    return 0;
  }

  const lines = [
    'skill: ' + slug,
    'evals_present: ' + evalsPresent,
    'skill_sha256: ' + skillDigest.sha256,
    'required_closure_sha256: ' + (closureDigest.required_closure_sha256 ?? 'null'),
    'optional_closure_sha256: ' + (closureDigest.optional_closure_sha256 ?? 'null'),
  ];
  if (evalDigests) {
    lines.push('grader_tree_sha256: ' + evalDigests.grader_tree_sha256);
    lines.push('tasks_sha256: ' + evalDigests.tasks_sha256);
    lines.push('sidecar_sha256: ' + evalDigests.sidecar_sha256);
    lines.push('suite_inputs_sha256: ' + evalDigests.suite_inputs_sha256);
  } else {
    lines.push('eval_digests: null (no co-located skills/' + slug + '/evals/ suite)');
  }
  if (opts.verbose) {
    lines.push('required_closure_slugs: ' + (closureDigest.required_slugs.length ? closureDigest.required_slugs.join(', ') : '(none)'));
    lines.push('optional_closure_slugs: ' + (closureDigest.optional_slugs.length ? closureDigest.optional_slugs.join(', ') : '(none)'));
    if (evalsPresent) {
      lines.push('suite_tasks: ' + suiteDigest.task_count + ' (safety: ' + suiteDigest.manifest_safety_count + ')');
    }
    if (allUntracked.length) {
      lines.push('untracked_files: ' + allUntracked.join(', '));
    }
  }
  if (opts.files) {
    lines.push('');
    lines.push('Hashed files:');
    for (const f of skillDigest.files) lines.push('  [skill] ' + f.mode + ' ' + f.sha256.slice(0, 12) + ' ' + f.path);
    for (const f of closureDigest.files) lines.push('  [' + f.component + '] ' + f.mode + ' ' + f.sha256.slice(0, 12) + ' ' + f.path);
    if (evalsPresent) {
      for (const f of suiteDigest.files) lines.push('  [' + f.component + '] ' + f.mode + ' ' + f.sha256.slice(0, 12) + ' ' + f.path);
    }
  }
  if (diffResult) {
    lines.push('');
    lines.push('Diff against ' + diffResult.provenance_path + ': ' + (diffResult.in_sync ? 'in sync' : 'STALE'));
    for (const c of diffResult.components) {
      if (!c.match) {
        const fmtDigest = (v) => (v === null || v === undefined ? 'null' : typeof v === 'string' && HEX64_RE.test(v) ? v.slice(0, 12) : '<invalid-digest>');
        lines.push('  STALE ' + c.component + ': stamped=' + fmtDigest(c.stamped) + ' current=' + fmtDigest(c.current));
        for (const p of c.affected_paths) lines.push('    - ' + p);
      }
    }
    if (diffResult.git_modified_paths?.length) {
      lines.push('  Git working-tree changes:');
      for (const g of diffResult.git_modified_paths) lines.push('    ' + g.status + ' ' + g.path);
    }
  }
  if (forRunResult) {
    lines.push('');
    lines.push('Verified --for-run eval digests:');
    lines.push(JSON.stringify(forRunResult.eval_digests, null, 2));
  }
  lines.push('');
  lines.push('Starter template (eval omitted; verify a real run with --for-run <manifest.json>):');
  lines.push(JSON.stringify(starterTemplate, null, 2));

  io.out(lines.join('\n'));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runInspect(process.argv.slice(2));
}
