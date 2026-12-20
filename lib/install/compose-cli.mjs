// Read-only CLI inspection for composable skills:
//   gskills skills resolve <slug> [--dir <folder>] [--catalog <name>] [--harness <h>] [--json]
//   gskills skills resolve --text "<query>" [--catalog <name>] [--harness <h>] [--explain-target <id>] [--dir <folder>] [--json]
//   gskills skills tree [slug] [--dir <folder>] [--catalog <name>] [--harness <h>] [--json]
//
// Strictly read-only: never writes to state.json, journal.json, sessions/,
// skill-index/, or traces/, and never recommends gskills rollback.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSkillIndex,
  classifySkillTrust,
  composeFixFor,
  composeSettings,
  diagnoseLegacyComposeIndex,
  evaluateLessonBoundary,
  isPathWithinVault,
  listCatalogs,
  loadRevocationStore,
  readLessonMetaForSkillDir,
  resolveCallerScopeForWorkspace,
  ResolverError,
  resolveSkills,
  UNKNOWN_SKILL_TOKENS_CONSERVATIVE,
} from '../core/resolver.js';
import {
  DEFAULT_COMPOSE_LIMITS,
  estimateTokens,
  loadSkillsFromDirs,
  parseSkillComposeMeta,
  resolveTargetSlug,
  validateComposeGraph,
} from '../compose-check.mjs';
import { inspectSkillAvailability, inspectSkillReadiness, isGrokBotOnlyState, loadInstallMetadata, readMetadataFile, stripSkillNamespace } from './availability.mjs';
import { GskillsError, scrubErrorText } from './errors.mjs';
import { catalogFor } from './harnesses.mjs';
import { hasLocalGbrain } from './profile.mjs';
import { resolverRuntime } from './resolver.mjs';
import { resolveSkillAlias } from './skills.mjs';
import { assertNoSymlinkSegments, checkoutInstallCommand, homeCommand, readRegularFileBounded, shellQuote } from './util.mjs';

export const SKILLS_RESOLVE_USAGE =
  'Usage:\n' +
  '  gskills skills resolve <slug> [--dir <folder>] [--catalog <name>] [--harness <h>] [--json]\n' +
  '  gskills skills resolve --text "<query>" [--catalog <name>] [--harness <h>] [--applicability on|off] [--explain-target <id>] [--dir <folder>] [--json]\n' +
  '  gskills skills resolve --stdin [--catalog <name>] [--harness <h>] [--audience owner|others] [--applicability on|off] [--explain-target <id>] [--dir <folder>] [--json]\n\n' +
  'Read-only inspection of a skill\'s composed dependency DAG or an offline prompt match.\n' +
  'Pass --stdin (or --text -) to read up to 8192 bytes of query text safely from stdin without shell interpolation.\n' +
  'On hookless installs without a built catalog (Grok Build / Muse Code), opens a temporary local view.';

const STDIN_QUERY_CAP_BYTES = 8192;

async function readBoundedStdinText(stream = process.stdin, maxBytes = STDIN_QUERY_CAP_BYTES) {
  if (!stream || stream.isTTY) return '';
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
    if (total < maxBytes) {
      const take = Math.min(buf.length, maxBytes - total);
      chunks.push(buf.subarray(0, take));
      total += take;
    }
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export const SKILLS_TREE_USAGE =
  'Usage:\n' +
  '  gskills skills tree [slug] [--dir <folder>] [--catalog <name>] [--harness <h>] [--json]\n\n' +
  'Read-only display of the composed dependency tree for one skill or all composable skills.';

const READ_ONLY_RECOVERY = 'Nothing was changed; this command only reads.';
const REBUILD_VALUE_FLAGS = new Set(['--catalog', '--dir', '--from-json', '--claude-plugins', '--routing', '--harness', '--scope']);
const REBUILD_BOOL_FLAGS = new Set(['--bundled']);
const SAFE_HARNESS_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const MIRROR_CATALOG_FILES = ['receipt.json', 'index.bin', 'picker.json', 'vectors.bin', 'fingerprint.json', 'skills-applicability.json'];

function isSafeRebuildArgv(argv, { expectedCatalog = null, expectedPrefix = null } = {}) {
  if (!Array.isArray(argv) || argv.length < 6 || argv.length > 32) return false;
  if (!argv.every((a) => typeof a === 'string' && a.length > 0 && !CONTROL_CHAR_RE.test(a))) return false;
  if (argv[0] !== 'gskills' && argv[0] !== 'gbrain') return false;
  if (expectedPrefix && argv[0] !== expectedPrefix) return false;
  if (argv[1] !== 'skills' || argv[2] !== 'index' || argv[3] !== 'build') return false;
  let seenCatalog = 0;
  let catalogVal = null;
  for (let i = 4; i < argv.length; i++) {
    const flag = argv[i];
    if (REBUILD_BOOL_FLAGS.has(flag)) {
      if (argv[0] === 'gskills') return false;
      continue;
    }
    if (!REBUILD_VALUE_FLAGS.has(flag)) return false;
    if (flag === '--from-json' && argv[0] === 'gskills') return false;
    const val = argv[++i];
    const allowStdinDash = flag === '--from-json' && argv[0] === 'gbrain' && val === '-';
    if (typeof val !== 'string' || !val.length || (!allowStdinDash && val.startsWith('-'))) return false;
    if (flag === '--catalog') {
      if (!SAFE_CATALOG_RE.test(val) || val.includes('..')) return false;
      seenCatalog++;
      catalogVal = val;
    }
    if (flag === '--harness' && !SAFE_HARNESS_RE.test(val)) return false;
    if (flag === '--scope' && val !== 'user' && val !== 'project') return false;
  }
  if (seenCatalog !== 1) return false;
  if (expectedCatalog && expectedCatalog !== '<name>' && catalogVal !== expectedCatalog) return false;
  return true;
}

function sanitizeReceiptForReadOnly(receipt, catalogName, { linkedGbrain = false } = {}) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return receipt;
  const expectedPrefix = linkedGbrain ? 'gbrain' : 'gskills';
  const fallbackArgv = [expectedPrefix, 'skills', 'index', 'build', '--catalog', catalogName];
  const build = (receipt.build && typeof receipt.build === 'object' && !Array.isArray(receipt.build))
    ? { ...receipt.build }
    : {};
  const rawArgv = build.rebuild_argv;
  const isStdinSource = linkedGbrain && receipt?.catalog?.source?.stdin === true;
  if (rawArgv === null && isStdinSource) {
    build.rebuild_argv = null;
  } else {
    build.rebuild_argv = isSafeRebuildArgv(rawArgv, { expectedCatalog: catalogName, expectedPrefix })
      ? rawArgv
      : fallbackArgv;
  }
  if (build.args !== undefined) {
    if (!isSafeRebuildArgv(build.args, { expectedCatalog: catalogName, expectedPrefix })) {
      build.args = fallbackArgv;
    }
  }
  return { ...receipt, build };
}

export function mirrorCatalogDirForReadOnly(srcRoot, dstRoot, catalogName, { linkedGbrain = false, maxBytes = INDEX_MAX_BYTES } = {}) {
  if (!srcRoot || !dstRoot || !catalogName || !SAFE_CATALOG_RE.test(catalogName) || catalogName.includes('..')) return false;
  const srcCatDir = path.join(srcRoot, 'skill-index', catalogName);
  try {
    assertNoSymlinkSegments(srcRoot, srcCatDir);
    const srcCatLst = fs.lstatSync(srcCatDir, { throwIfNoEntry: false });
    if (!srcCatLst || !srcCatLst.isDirectory() || srcCatLst.isSymbolicLink()) return false;
  } catch {
    return false;
  }
  const dstCatDir = path.join(dstRoot, 'skill-index', catalogName);
  const readReceiptBytes = () => {
    const res = readRegularFileBounded(path.join(srcCatDir, 'receipt.json'), { maxBytes: RECEIPT_MAX_BYTES });
    return res.ok ? res.buffer : null;
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    fs.rmSync(dstCatDir, { recursive: true, force: true });
    fs.mkdirSync(dstCatDir, { recursive: true });
    const beforeRec = readReceiptBytes();
    let transientMissing = false;
    for (const fileName of MIRROR_CATALOG_FILES) {
      const srcEnt = path.join(srcCatDir, fileName);
      const limit = fileName === 'receipt.json' ? RECEIPT_MAX_BYTES : maxBytes;
      const res = readRegularFileBounded(srcEnt, { maxBytes: limit });
      if (!res.ok) {
        if (res.reason === 'missing' && (fileName === 'receipt.json' || fileName === 'index.bin') && beforeRec !== null) {
          transientMissing = true;
        }
        continue;
      }
      if (fileName === 'receipt.json') {
        let outBuf = res.buffer;
        try {
          const parsed = JSON.parse(res.buffer.toString('utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            outBuf = Buffer.from(JSON.stringify(sanitizeReceiptForReadOnly(parsed, catalogName, { linkedGbrain }), null, 2) + '\n', 'utf8');
          }
        } catch {
          // Leave malformed JSON bytes intact so IndexReader reports GSKILLS_INDEX_CORRUPT cleanly.
        }
        fs.writeFileSync(path.join(dstCatDir, fileName), outBuf);
      } else {
        fs.writeFileSync(path.join(dstCatDir, fileName), res.buffer);
      }
    }
    const afterRec = readReceiptBytes();
    const receiptStable = !transientMissing && (
      (beforeRec === null && afterRec === null)
      || (beforeRec !== null && afterRec !== null && beforeRec.equals(afterRec))
    );
    if (!receiptStable) continue;
    const copiedRecPath = path.join(dstCatDir, 'receipt.json');
    const copiedBinPath = path.join(dstCatDir, 'index.bin');
    if (!fs.existsSync(copiedRecPath) || !fs.existsSync(copiedBinPath)) break;
    let pairConsistent = true;
    try {
      const parsed = JSON.parse(fs.readFileSync(copiedRecPath, 'utf8'));
      const expectedHash = parsed?.index?.index_hash;
      const expectedSize = parsed?.index?.size;
      if (typeof expectedHash === 'string' && expectedHash && typeof expectedSize === 'number' && Number.isInteger(expectedSize)) {
        const binBytes = fs.readFileSync(copiedBinPath);
        const actualHash = createHash('sha256').update(binBytes).digest('hex');
        pairConsistent = binBytes.byteLength === expectedSize && actualHash === expectedHash;
      }
    } catch {
      pairConsistent = false;
    }
    if (pairConsistent) break;
  }
  return true;
}

export function mapResolverErrorToReadOnlyCliError(err, context = {}) {
  const { rebuild_argv: ctxRebuildArgv, is_linked_gbrain: ctxLinkedGbrain, is_configured_catalog: ctxConfiguredCatalog, paths: ctxPaths, env: ctxEnv, ...publicCtx } = context ?? {};
  if (err instanceof GskillsError) {
    if (err.side !== 'none' || !err.recovery) {
      return new GskillsError(err.code, err.message, {
        side: 'none',
        retries: err.retries,
        exit: err.exit,
        fix: err.fix,
        recovery: READ_ONLY_RECOVERY,
        context: { ...err.context, ...publicCtx },
      });
    }
    return err;
  }
  if (err instanceof ResolverError || (err && typeof err === 'object' && typeof err.code === 'string' && err.code.startsWith('skill_'))) {
    const code = err.code;
    const errCtx = (err.context && typeof err.context === 'object') ? err.context : {};
    const rawSuggestion = typeof err.fix?.suggestion === 'string'
      ? err.fix.suggestion
      : (typeof err.suggestion === 'string' ? err.suggestion : '');
    const failingCat = typeof errCtx.catalog === 'string' && errCtx.catalog
      ? errCtx.catalog
      : (typeof publicCtx.catalog === 'string' && publicCtx.catalog ? publicCtx.catalog : null);
    const filteredValid = Array.isArray(publicCtx.valid_catalogs)
      ? publicCtx.valid_catalogs.filter((c) => typeof c === 'string' && c && c !== failingCat)
      : null;
    const cleanPublicCtx = { ...publicCtx };
    if (filteredValid) {
      if (filteredValid.length > 0) cleanPublicCtx.valid_catalogs = filteredValid;
      else delete cleanPublicCtx.valid_catalogs;
    }
    if (code === 'skill_resolver_config_invalid') {
      return new GskillsError('GSKILLS_RESOLVER_CONFIG_INVALID', err.message || 'Invalid resolver configuration (applicability_layer must be "on" or "off").', {
        side: 'none',
        retries: 0,
        exit: 2,
        fix: rawSuggestion || 'Set skills.resolver.applicability_layer to "on" or "off" in config.json, or unset GSKILLS_APPLICABILITY_LAYER / GBRAIN_APPLICABILITY_LAYER.',
        recovery: READ_ONLY_RECOVERY,
        context: { resolver_code: code, ...cleanPublicCtx },
      });
    }
    if (code === 'skill_index_incompatible') {
      const isCorrupt = errCtx.reason === 'corrupt' || errCtx.reason === 'applicability_corrupt';
      const cliCode = isCorrupt ? 'GSKILLS_INDEX_CORRUPT' : 'GSKILLS_INDEX_INCOMPATIBLE';
      const cat = failingCat ?? '<name>';
      const linkedOwned = Boolean(ctxLinkedGbrain);
      const expectedPrefix = linkedOwned ? 'gbrain' : 'gskills';
      const rawFixArgv = Array.isArray(err.fix?.argv) && err.fix.argv.length
        ? err.fix.argv
        : (Array.isArray(ctxRebuildArgv) && ctxRebuildArgv.length ? ctxRebuildArgv : null);
      const fixArgv = isSafeRebuildArgv(rawFixArgv, { expectedCatalog: cat, expectedPrefix }) ? rawFixArgv : null;
      const rebuildCmd = catalogRebuildCmd(cat, { rebuildArgv: fixArgv, linkedGbrain: linkedOwned, paths: ctxPaths, env: ctxEnv });
      const remediation = linkedOwned
        ? (isCorrupt
          ? 'Rebuild the damaged GBrain-owned catalog with GBrain: ' + rebuildCmd + ' (do not delete GBrain-owned indexes from gskills).'
          : 'Rebuild the GBrain-owned catalog with GBrain: ' + rebuildCmd + ', or match your GBrain and gskills versions.')
        : (isCorrupt
          ? 'Rebuild the damaged standalone catalog index with: ' + rebuildCmd
          : 'Rebuild the standalone catalog index with: ' + rebuildCmd + ', or install a matching gskills version.');
      const supported = Array.isArray(errCtx.supported_versions) ? errCtx.supported_versions : [3, 4];
      const foundVersion = errCtx.found_version !== undefined ? errCtx.found_version : null;
      const docs = typeof errCtx.docs === 'string' && errCtx.docs ? errCtx.docs : 'docs/skill-resolver.md#index-compatibility';
      const safeMsg = isCorrupt
        ? 'Skill index for catalog "' + cat + '" is corrupt; rebuild with: ' + rebuildCmd
        : 'Skill index for catalog "' + cat + '" uses unsupported ranker version ' + (foundVersion ?? 'unknown') + ' (supported: ' + supported.join(', ') + '); rebuild with: ' + rebuildCmd;
      return new GskillsError(cliCode, safeMsg, {
        side: 'none',
        retries: 0,
        exit: 1,
        fix: remediation,
        recovery: READ_ONLY_RECOVERY,
        context: {
          ...cleanPublicCtx,
          catalog: cat,
          found_version: foundVersion,
          supported_versions: supported,
          remediation,
          docs,
          reason: isCorrupt ? 'corrupt' : 'unsupported_version',
          resolver_code: code,
        },
      });
    }
    const validCatalogs = filteredValid && filteredValid.length > 0 ? filteredValid : null;
    const baseMsg = err.message || 'Resolver inspection failed (' + code + ').';
    const msgWithCatalogs = code === 'skill_index_missing' && validCatalogs
      ? baseMsg + ' Valid catalogs: ' + validCatalogs.join(', ') + '.'
      : baseMsg;
    const fallbackRebuild = catalogRebuildCmd(failingCat ?? '<name>', {
      rebuildArgv: ctxRebuildArgv,
      linkedGbrain: Boolean(ctxLinkedGbrain),
      paths: ctxPaths,
      env: ctxEnv,
    });
    const safeFix = code === 'skill_index_missing' && validCatalogs && !ctxConfiguredCatalog
      ? 'Use a valid catalog (--catalog ' + validCatalogs[0] + (validCatalogs.length > 1 ? '; valid catalogs: ' + validCatalogs.join(', ') : '') + '), or pass --dir <skills-folder> to inspect a local folder.'
      : code === 'skill_index_missing' && ctxConfiguredCatalog
        ? 'Run ' + fallbackRebuild + ', or pass --dir <skills-folder> to inspect a local folder.'
        : rawSuggestion && !/rollback/i.test(rawSuggestion) && !(ctxLinkedGbrain && /\bgskills skills index build\b/.test(rawSuggestion))
          ? rawSuggestion
          : code === 'skill_index_missing'
            ? 'Run ' + fallbackRebuild + ', or pass --dir <skills-folder> to inspect a local folder.'
            : code === 'skill_index_corrupt' || code === 'skill_catalog_mismatch'
              ? 'Rebuild the ' + (ctxLinkedGbrain ? 'GBrain-owned' : 'local') + ' catalog index with: ' + fallbackRebuild
              : 'Check your local catalog and config.json, or pass --dir <skills-folder> to inspect local skills directly.';
    return new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', msgWithCatalogs, {
      side: 'none',
      retries: code === 'skill_resolve_timeout' ? 1 : 0,
      exit: 1,
      fix: safeFix,
      recovery: READ_ONLY_RECOVERY,
      context: { resolver_code: code, ...cleanPublicCtx },
    });
  }

  return new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', scrubErrorText(err?.message ?? String(err)), {
    side: 'none',
    retries: 0,
    exit: 1,
    fix: 'Inspect the arguments or pass --dir <skills-folder> to inspect skills directly.',
    recovery: READ_ONLY_RECOVERY,
    context: publicCtx,
  });
}

function parseInspectArgs(args, { allowText = false, usage }) {
  const opts = {
    positional: null,
    text: null,
    fromStdin: false,
    catalog: null,
    harness: null,
    explainTarget: null,
    audience: null,
    applicability: null,
    dirs: [],
    topGate: null,
    help: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--json') continue;
    if (a === '--stdin') {
      if (!allowText) throw new GskillsError('GSKILLS_USAGE', '--stdin is only valid with gskills skills resolve.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      opts.fromStdin = true;
      continue;
    }
    if (a === '--text') {
      if (!allowText) throw new GskillsError('GSKILLS_USAGE', '--text is only valid with gskills skills resolve.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      const val = args[++i];
      if (val === undefined) throw new GskillsError('GSKILLS_USAGE', '--text requires a prompt string.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      if (val === '-') opts.fromStdin = true;
      else opts.text = val;
      continue;
    }
    if (a === '--catalog') {
      const val = args[++i];
      if (!val || val.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', '--catalog requires a catalog name.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      opts.catalog = val;
      continue;
    }
    if (a === '--harness') {
      const val = args[++i];
      if (!val || val.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', '--harness requires a harness name.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      opts.harness = val;
      continue;
    }
    if (a === '--audience') {
      if (!allowText) throw new GskillsError('GSKILLS_USAGE', '--audience is only valid with gskills skills resolve.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      const val = args[++i];
      if (val !== 'owner' && val !== 'others') throw new GskillsError('GSKILLS_USAGE', '--audience must be "owner" or "others".', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      opts.audience = val;
      continue;
    }
    if (a === '--applicability') {
      if (!allowText) throw new GskillsError('GSKILLS_USAGE', '--applicability is only valid with gskills skills resolve.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      const val = args[++i];
      if (val !== 'on' && val !== 'off') {
        throw new GskillsError('GSKILLS_RESOLVER_CONFIG_INVALID', '--applicability must be "on" or "off" (got ' + JSON.stringify(val ?? '') + ').', {
          side: 'none',
          retries: 0,
          exit: 2,
          recovery: READ_ONLY_RECOVERY,
          fix: 'Pass --applicability on or --applicability off, or check skills.resolver.applicability_layer in config.json.',
        });
      }
      opts.applicability = val;
      continue;
    }
    if (a === '--explain-target') {
      if (!allowText) throw new GskillsError('GSKILLS_USAGE', '--explain-target is only valid with gskills skills resolve --text.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      const val = args[++i];
      if (!val || val.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', '--explain-target requires a skill id.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      opts.explainTarget = val;
      continue;
    }
    if (a === '--dir') {
      const val = args[++i];
      if (!val || val.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', '--dir requires a directory path.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      opts.dirs.push(path.resolve(val));
      continue;
    }
    if (a === '--top-gate') {
      if (!allowText) throw new GskillsError('GSKILLS_USAGE', '--top-gate is only valid with gskills skills resolve --text.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      const val = args[++i];
      const num = Number(val);
      if (val === undefined || !Number.isFinite(num) || num < 0) throw new GskillsError('GSKILLS_USAGE', '--top-gate requires a non-negative number.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      opts.topGate = num;
      continue;
    }
    if (a.startsWith('-')) {
      throw new GskillsError('GSKILLS_USAGE', 'Unknown option "' + a + '".', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
    }
    if (opts.positional !== null) {
      throw new GskillsError('GSKILLS_USAGE', 'Unexpected extra argument "' + a + '".', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
    }
    opts.positional = a;
  }
  return opts;
}

const RECEIPT_MAX_BYTES = 4 << 20;
const CONFIG_MAX_BYTES = 4 << 20;

function readStateSafe(paths) {
  try {
    return readMetadataFile(paths.state, 'state', { optional: true, rootDir: paths?.gskills ?? null });
  } catch {
    return null;
  }
}

function readBoundedJsonFile(filePath, { rootDir = null, maxBytes = RECEIPT_MAX_BYTES, throwOnError = false, catalog = null } = {}) {
  if (typeof filePath !== 'string' || !filePath) return null;
  if (rootDir) {
    try {
      assertNoSymlinkSegments(rootDir, filePath);
    } catch (e) {
      if (throwOnError) {
        const reason = e?.code === 'ERR_SYMLINK_SEGMENT' ? 'symbolic link refused' : (e?.code === 'ERR_PATH_ESCAPE' ? 'path outside expected root' : (e?.code || 'unreadable'));
        throw new ResolverError('skill_index_corrupt', 'Catalog ' + (catalog ? '"' + catalog + '" ' : '') + 'metadata ' + filePath + ' is unsafe or unreadable (' + reason + ').', {}, { ...(catalog ? { catalog } : {}) });
      }
      return null;
    }
  }
  const res = readRegularFileBounded(filePath, { maxBytes, encoding: 'utf8' });
  if (!res.ok) {
    if (res.reason === 'missing') return null;
    if (throwOnError) {
      throw new ResolverError('skill_index_corrupt', 'Catalog ' + (catalog ? '"' + catalog + '" ' : '') + 'metadata ' + filePath + ' is unreadable (' + res.reason + ').', {}, { ...(catalog ? { catalog } : {}) });
    }
    return null;
  }
  try {
    return JSON.parse(res.text);
  } catch {
    if (throwOnError) {
      throw new ResolverError('skill_index_corrupt', 'Catalog ' + (catalog ? '"' + catalog + '" ' : '') + 'receipt.json is corrupt (invalid JSON).', {}, { ...(catalog ? { catalog } : {}) });
    }
    return null;
  }
}

function readComposeLimitsForInspect(paths, state, harness, env = process.env) {
  const defaultCs = composeSettings({}, harness ?? undefined);
  const fallback = {
    maxDepth: defaultCs.maxDepth,
    maxChildren: defaultCs.maxChildren,
    tokenBudget: defaultCs.skillTokenBudget,
    disabled: defaultCs.disabled,
    invalid: defaultCs.invalid,
  };
  const runtime = state ? resolverRuntime(paths, state, env, harness ?? null) : null;
  const configRoot = runtime?.paths?.stateRoot ?? (typeof state?.resolver_state_root === 'string' ? state.resolver_state_root : paths.gskills);
  const configFile = runtime?.paths?.configFile ?? path.join(configRoot, 'config.json');
  try {
    const doc = readBoundedJsonFile(configFile, { rootDir: configRoot, maxBytes: CONFIG_MAX_BYTES }) ?? {};
    const section = doc?.skills?.resolver;
    if (!section || typeof section !== 'object' || Array.isArray(section)) return fallback;
    const cs = composeSettings(section, harness ?? undefined);
    return {
      maxDepth: cs.maxDepth,
      maxChildren: cs.maxChildren,
      tokenBudget: cs.skillTokenBudget,
      disabled: cs.disabled,
      invalid: cs.invalid,
    };
  } catch {
    return fallback;
  }
}

const SAFE_CATALOG_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const HOOKLESS_INSPECT_HARNESSES = new Set(['grok', 'grok-bot']);
const EPHEMERAL_NO_CATALOG_HARNESSES = new Set(['grok', 'grok-bot', 'muse', 'openclaw', 'qm', 'pi', 'cursor', 'gemini']);
const toResolverHarness = (h) => (!h || HOOKLESS_INSPECT_HARNESSES.has(h) ? 'codex' : h);
const PROVIDER_KEY_ENVS = [
  'VOYAGE_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GEMINI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
];

function stripProviderKeyEnvs(env) {
  const out = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    if (PROVIDER_KEY_ENVS.includes(k)) continue;
    out[k] = v;
  }
  return out;
}

function writeOfflineMirrorConfig(srcConfig, dstConfig, srcRoot = null) {
  const safe = { embedding_disabled: true };
  if (srcConfig) {
    try {
      const raw = readBoundedJsonFile(srcConfig, { rootDir: srcRoot, maxBytes: CONFIG_MAX_BYTES });
      if (raw?.skills?.resolver && typeof raw.skills.resolver === 'object' && !Array.isArray(raw.skills.resolver)) {
        safe.skills = { resolver: { ...raw.skills.resolver, router: false } };
      }
    } catch {}
  }
  fs.writeFileSync(dstConfig, JSON.stringify(safe, null, 2) + '\n', { mode: 0o600 });
}

const INDEX_MAGIC = 'GBSKIDX1';
const INDEX_MAX_BYTES = 64 * 1024 * 1024;
const SKILL_DISK_CAP_BYTES = 1024 * 1024;

function readBoundedDiskSkill(filePath, allowedRoots = null) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return null;
  let st;
  try { st = fs.lstatSync(filePath); } catch { return null; }
  if (!st.isFile() || st.isSymbolicLink() || st.size > SKILL_DISK_CAP_BYTES) return null;
  if (Array.isArray(allowedRoots)) {
    let realFile;
    try { realFile = fs.realpathSync(filePath); } catch { return null; }
    let contained = false;
    for (const root of allowedRoots) {
      if (typeof root !== 'string') continue;
      try {
        const realRoot = fs.realpathSync(root);
        if (realFile === realRoot || realFile.startsWith(realRoot + path.sep)) {
          contained = true;
          break;
        }
      } catch {}
    }
    if (!contained) return null;
  }
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function readCatalogIndexMeta(catalogDir, receipt, catalogName, { rebuildCmd, paths = null, env = process.env } = {}) {
  const cmd = rebuildCmd || catalogRebuildCmd(catalogName, { rebuildArgv: receipt?.build?.rebuild_argv, paths, env });
  const rebuildFix = 'Rebuild the catalog index with: ' + cmd;
  const indexPath = path.join(catalogDir, 'index.bin');
  let st;
  try { st = fs.lstatSync(indexPath); } catch { st = null; }
  if (!st?.isFile() || st.isSymbolicLink()) {
    throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'Catalog "' + catalogName + '" has no built index at ' + indexPath + '.', {
      side: 'none',
      recovery: READ_ONLY_RECOVERY,
      fix: 'Run ' + cmd + ', or pass --dir <skills-folder>.',
      context: { catalog: catalogName },
    });
  }
  if (st.size < 44 || st.size > INDEX_MAX_BYTES) {
    throw new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', 'Catalog "' + catalogName + '" index.bin has an invalid size (' + st.size + ' bytes).', {
      side: 'none',
      recovery: READ_ONLY_RECOVERY,
      fix: rebuildFix,
      context: { catalog: catalogName },
    });
  }
  if (typeof receipt?.index?.size === 'number' && st.size !== receipt.index.size) {
    throw new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', 'Catalog "' + catalogName + '" index.bin size does not match receipt.json.', {
      side: 'none',
      recovery: READ_ONLY_RECOVERY,
      fix: rebuildFix,
      context: { catalog: catalogName },
    });
  }
  const buf = fs.readFileSync(indexPath);
  const expectedHash = receipt?.index?.index_hash;
  if (typeof expectedHash !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedHash)) {
    throw new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', 'Catalog "' + catalogName + '" receipt.json is missing a valid index_hash.', {
      side: 'none',
      recovery: READ_ONLY_RECOVERY,
      fix: rebuildFix,
      context: { catalog: catalogName },
    });
  }
  const actualHash = createHash('sha256').update(buf).digest('hex');
  if (actualHash !== expectedHash.toLowerCase()) {
    throw new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', 'Catalog "' + catalogName + '" index.bin checksum does not match receipt.json.', {
      side: 'none',
      recovery: READ_ONLY_RECOVERY,
      fix: rebuildFix,
      context: { catalog: catalogName },
    });
  }
  if (buf.subarray(0, 8).toString('ascii') !== INDEX_MAGIC) {
    throw new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', 'Catalog "' + catalogName + '" index.bin has an unrecognized header.', {
      side: 'none',
      recovery: READ_ONLY_RECOVERY,
      fix: rebuildFix,
      context: { catalog: catalogName },
    });
  }
  const headerLen = buf.readUInt32LE(8);
  if (44 + headerLen > buf.length) {
    throw new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', 'Catalog "' + catalogName + '" index.bin header is truncated.', {
      side: 'none',
      recovery: READ_ONLY_RECOVERY,
      fix: rebuildFix,
      context: { catalog: catalogName },
    });
  }
  const headerBytes = buf.subarray(44, 44 + headerLen);
  const digest = createHash('sha256').update(headerBytes).digest();
  if (!digest.equals(buf.subarray(12, 44))) {
    throw new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', 'Catalog "' + catalogName + '" index.bin header checksum failed.', {
      side: 'none',
      recovery: READ_ONLY_RECOVERY,
      fix: rebuildFix,
      context: { catalog: catalogName },
    });
  }
  let header;
  try { header = JSON.parse(headerBytes.toString('utf8')); } catch { header = null; }
  if (!header || header.format !== 1 || !header.sections?.metaOff || !header.sections?.meta) {
    throw new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', 'Catalog "' + catalogName + '" index.bin uses an unsupported format.', {
      side: 'none',
      recovery: READ_ONLY_RECOVERY,
      fix: rebuildFix,
      context: { catalog: catalogName },
    });
  }
  const [moOff, moLen] = header.sections.metaOff;
  const [mOff, mLen] = header.sections.meta;
  const nSkills = Number(header.n_skills ?? 0);
  if (moOff + moLen > buf.length || mOff + mLen > buf.length || moLen < (nSkills + 1) * 4) {
    throw new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', 'Catalog "' + catalogName + '" index.bin metadata table is truncated.', {
      side: 'none',
      recovery: READ_ONLY_RECOVERY,
      fix: rebuildFix,
      context: { catalog: catalogName },
    });
  }
  const metaOff = new Uint32Array(buf.buffer, buf.byteOffset + moOff, nSkills + 1);
  const metas = [];
  for (let i = 0; i < nSkills; i++) {
    const start = metaOff[i];
    const end = metaOff[i + 1];
    if (start > end || end > mLen) {
      throw new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', 'Catalog "' + catalogName + '" index.bin metadata entry ' + i + ' has out-of-bounds offsets.', {
        side: 'none',
        recovery: READ_ONLY_RECOVERY,
        fix: rebuildFix,
        context: { catalog: catalogName, entry: i },
      });
    }
    let parsed;
    try {
      parsed = JSON.parse(buf.subarray(mOff + start, mOff + end).toString('utf8'));
    } catch {
      throw new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', 'Catalog "' + catalogName + '" index.bin metadata entry ' + i + ' is not valid JSON.', {
        side: 'none',
        recovery: READ_ONLY_RECOVERY,
        fix: rebuildFix,
        context: { catalog: catalogName, entry: i },
      });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.id !== 'string' || !parsed.id.trim()) {
      throw new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', 'Catalog "' + catalogName + '" index.bin metadata entry ' + i + ' is malformed.', {
        side: 'none',
        recovery: READ_ONLY_RECOVERY,
        fix: rebuildFix,
        context: { catalog: catalogName, entry: i },
      });
    }
    metas.push(parsed);
  }
  return metas;
}

function loadRecordsFromCatalogIndex(catalogDir, receipt, catalogName, opts = {}) {
  const metas = readCatalogIndexMeta(catalogDir, receipt, catalogName, opts);
  const src = receipt?.catalog?.source ?? {};
  const allowDirectDisk = src.kind === 'dir' || src.kind === 'claude_plugins';
  const jsonDirs = src.kind === 'json' && Array.isArray(src.dirs) && src.dirs.length > 0 ? src.dirs : null;
  const hasComposeMeta = receipt?.catalog?.composes === 1;
  const catalogView = { name: catalogName, receipt, ix: { claudePluginProvidersCache: undefined } };

  const records = [];
  let hasDiskComposes = false;

  for (const m of metas) {
    if (!m || typeof m.id !== 'string' || !m.id) continue;
    const trust = classifySkillTrust(m, catalogView);
    const diskText = allowDirectDisk
      ? readBoundedDiskSkill(m.path)
      : jsonDirs
        ? readBoundedDiskSkill(m.path, jsonDirs)
        : null;
    const diskMeta = diskText !== null
      ? parseSkillComposeMeta(diskText, { filePath: m.path ?? m.id, slug: m.id })
      : null;

    if (diskMeta?.composes?.length > 0) hasDiskComposes = true;

    const indexedComposes = Array.isArray(m.cmp)
      ? m.cmp.map((c) => ({
          skill: c.id,
          mode: c.req === 1 ? 'required' : 'optional',
          sections: Array.isArray(c.sec) ? c.sec : [],
          role: typeof c.role === 'string' ? c.role : null,
        }))
      : [];

    const effectiveComposes = hasComposeMeta
      ? indexedComposes
      : (indexedComposes.length > 0 ? indexedComposes : (diskMeta?.composes ?? []));

    let bodyTokens;
    let bodyTokensEstimated = false;
    if (typeof m.tok === 'number' && Number.isFinite(m.tok) && m.tok >= 0) {
      bodyTokens = m.tok_trunc === 1 ? Math.max(m.tok, UNKNOWN_SKILL_TOKENS_CONSERVATIVE) : m.tok;
      bodyTokensEstimated = m.tok_trunc === 1;
    } else if (diskMeta) {
      bodyTokens = diskMeta.bodyTokens;
      bodyTokensEstimated = false;
    } else {
      bodyTokens = UNKNOWN_SKILL_TOKENS_CONSERVATIVE;
      bodyTokensEstimated = true;
    }

    records.push({
      slug: m.id,
      path: m.path ?? (catalogName + ':' + m.id),
      trusted: trust.trusted,
      source: trust.provider,
      namespace: typeof m.ns === 'string' ? m.ns : (m.id.includes(':') ? m.id.slice(0, m.id.indexOf(':')) : null),
      meta: {
        slug: m.id,
        path: m.path ?? (catalogName + ':' + m.id),
        name: typeof m.name === 'string' ? m.name : m.id,
        body: diskMeta ? diskMeta.body : '',
        bodyTokens,
        bodyTokensEstimated,
        headings: diskMeta ? diskMeta.headings : null,
        composes: effectiveComposes,
        schemaProblems: diskMeta ? diskMeta.schemaProblems : [],
        duplicateProblems: diskMeta ? diskMeta.duplicateProblems : [],
        hasUses: Boolean(diskMeta?.hasUses),
        usesLine: diskMeta?.usesLine ?? 1,
        composesLine: diskMeta?.composesLine ?? 1,
        deprecated: Boolean(m.dep),
        replacedBy: typeof m.rep === 'string' ? m.rep : null,
        ownerOnly: m.aud === 1,
        mutating: m.mut === 1 ? true : (diskMeta?.mutating ?? null),
      },
    });
  }

  return {
    records,
    hasDiskComposes,
    skillDirs: Array.isArray(src.dirs) ? src.dirs : [],
  };
}

function catalogDeclaresComposesOnDisk(receipt, catalogDir, catalogName, preloadedFlag = null) {
  if (typeof preloadedFlag === 'boolean') return preloadedFlag;
  try {
    const loaded = loadRecordsFromCatalogIndex(catalogDir, receipt, catalogName);
    return loaded.hasDiskComposes;
  } catch {
    return false;
  }
}

function inspectLegacyCatalogReceipts(paths, state, requestedCatalog, env, preloadedComposeFlags = null, harness = null) {
  const warnings = [];
  if (!state) return { warnings, catalogs: [], runtime: null };
  const runtime = resolverRuntime(paths, state, env, harness ?? null);
  const stateRoot = runtime.paths.stateRoot;
  let catalogs = [];
  try {
    catalogs = listCatalogs(stateRoot);
  } catch {
    catalogs = [];
  }
  const indexRoot = path.join(stateRoot, 'skill-index');
  const targetCatalogs = requestedCatalog ? [requestedCatalog] : catalogs;

  for (const name of targetCatalogs) {
    if (!SAFE_CATALOG_RE.test(name) || name.includes('..')) continue;
    const catDir = path.join(indexRoot, name);
    const receiptPath = path.join(catDir, 'receipt.json');
    try {
      const receipt = readBoundedJsonFile(receiptPath, { rootDir: stateRoot, maxBytes: RECEIPT_MAX_BYTES });
      if (receipt?.catalog) {
        const linkedOwned = catalogIsLinkedGbrain(name, harness, state, runtime, paths);
        const safeReceipt = sanitizeReceiptForReadOnly(receipt, name, { linkedGbrain: linkedOwned });
        const diag = diagnoseLegacyComposeIndex(safeReceipt, [linkedOwned ? 'gbrain' : 'gskills']);
        if (diag) {
          const flag = preloadedComposeFlags && preloadedComposeFlags.has(name) ? preloadedComposeFlags.get(name) : null;
          if (catalogDeclaresComposesOnDisk(safeReceipt, catDir, name, flag)) {
            const safeFix = catalogRebuildCmd(name, {
              rebuildArgv: safeReceipt?.build?.rebuild_argv,
              linkedGbrain: linkedOwned,
              paths,
              env,
            });
            warnings.push({ ...diag, catalog: name, fix: safeFix });
          }
        }
      }
    } catch {}
  }
  return { warnings, catalogs, runtime };
}

function harnessForCatalog(catalogName, receipt, state) {
  if (typeof receipt?.catalog?.harness === 'string' && receipt.catalog.harness) {
    return receipt.catalog.harness;
  }
  const activeHarnesses = Object.keys(state?.harnesses ?? {}).filter((h) => state.harnesses[h]?.status !== 'failed');
  if (catalogName) {
    const matched = activeHarnesses.find((h) => state.harnesses[h]?.catalog === catalogName)
      ?? Object.keys(state?.harnesses ?? {}).find((h) => state.harnesses[h]?.catalog === catalogName);
    if (matched) return matched;
    if (catalogName === 'claude-code-plugins' || catalogName === 'claude-code-user') return 'claude-code';
    if (catalogName === 'hermes-user') return 'hermes';
    if (catalogName === 'gemini-user') return 'gemini';
    if (catalogName === 'muse-user') return 'muse';
    if (catalogName === 'openclaw-user') return 'openclaw';
    if (catalogName === 'gskills-pi-user') return 'pi';
  }
  const nonGrokActive = activeHarnesses.find((h) => h !== 'grok-bot');
  const nonGrokAny = Object.keys(state?.harnesses ?? {}).find((h) => h !== 'grok-bot');
  return nonGrokActive ?? activeHarnesses[0] ?? nonGrokAny ?? Object.keys(state?.harnesses ?? {})[0] ?? 'codex';
}

function configuredCatalogOwner(catalog, state) {
  if (!catalog || !state?.harnesses) return null;
  return Object.keys(state.harnesses).find((h) => {
    const rec = state.harnesses[h];
    if (!rec || rec.status === 'failed') return false;
    return (rec.catalog ?? catalogFor(h, state)) === catalog;
  }) ?? null;
}

function hasBuiltCatalogFiles(stateRoot, catalogName) {
  if (!stateRoot || !catalogName || !SAFE_CATALOG_RE.test(catalogName) || catalogName.includes('..')) return false;
  const catDir = path.join(stateRoot, 'skill-index', catalogName);
  try {
    assertNoSymlinkSegments(stateRoot, catDir);
    const dirSt = fs.lstatSync(catDir, { throwIfNoEntry: false });
    if (!dirSt || !dirSt.isDirectory() || dirSt.isSymbolicLink()) return false;
    const recSt = fs.lstatSync(path.join(catDir, 'receipt.json'), { throwIfNoEntry: false });
    const idxSt = fs.lstatSync(path.join(catDir, 'index.bin'), { throwIfNoEntry: false });
    return Boolean(recSt?.isFile() && !recSt.isSymbolicLink() && idxSt?.isFile() && !idxSt.isSymbolicLink() && idxSt.size > 0);
  } catch {
    return false;
  }
}

function builtCatalogEntriesForState(paths, state, env, primaryRuntime, explicitHarness = null, excludeCatalog = null) {
  const entries = [];
  const seenCatalogs = new Set();
  const seenRoots = new Set();
  const scan = (rt) => {
    const root = rt?.paths?.stateRoot;
    if (!root || seenRoots.has(root)) return;
    seenRoots.add(root);
    try {
      for (const c of listCatalogs(root)) {
        if (c !== excludeCatalog && !seenCatalogs.has(c) && hasBuiltCatalogFiles(root, c)) {
          seenCatalogs.add(c);
          entries.push({ catalog: c, runtime: rt });
        }
      }
    } catch {}
  };
  scan(primaryRuntime);
  if (state && !explicitHarness) {
    for (const h of Object.keys(state.harnesses ?? {})) {
      if (state.harnesses[h]?.status === 'failed') continue;
      try { scan(resolverRuntime(paths, state, env, h)); } catch {}
    }
  }
  return entries;
}

function builtCatalogsForState(paths, state, env, primaryRuntime, explicitHarness = null, excludeCatalog = null) {
  return builtCatalogEntriesForState(paths, state, env, primaryRuntime, explicitHarness, excludeCatalog)
    .map((e) => e.catalog)
    .toSorted();
}

function requireGrokBotWorkflowsDir(state, { paths = null, env = process.env } = {}) {
  const gbDir = state?.harnesses?.['grok-bot']?.workflows_dir ?? null;
  const gbLst = gbDir ? fs.lstatSync(gbDir, { throwIfNoEntry: false }) : null;
  if (gbDir && gbLst && !gbLst.isSymbolicLink() && gbLst.isDirectory()) return gbDir;
  const repairCmd = checkoutInstallCommand(paths, env, isGrokBotOnlyState(state) ? '--harness grok-bot' : '');
  const reason = !gbDir
    ? 'Grok Bot state is missing workflows_dir.'
    : !gbLst
      ? 'Grok Bot workflows directory is missing: ' + gbDir + '.'
      : 'Grok Bot workflows root is a symlink or non-directory: ' + gbDir + '.';
  throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', reason, {
    side: 'none',
    recovery: READ_ONLY_RECOVERY,
    fix: gbDir
      ? 'Restore ' + gbDir + ' and re-run ' + repairCmd + ', or pass --dir <skills-folder> to inspect a local directory.'
      : 'Re-run ' + repairCmd + ' to repair Grok Bot workflows, or pass --dir <skills-folder>.',
    context: { harness: 'grok-bot', ...(gbDir ? { workflows_dir: gbDir } : {}) },
  });
}

function harnessUsesLocalCatalog(harness, state) {
  if (!hasLocalGbrain(state)) return true;
  if (!harness) return false;
  const rec = state?.harnesses?.[harness];
  if (['gemini', 'pi'].includes(harness)) return true;
  return Boolean(rec?.resolver_only || rec?.gbrain_coexistence === 'gbrain-fallback');
}

function canonicalDir(p) {
  if (!p) return null;
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function catalogIsLinkedGbrain(catalog, harness, state, runtime, paths) {
  if (!hasLocalGbrain(state)) return false;
  const owner = (catalog ? configuredCatalogOwner(catalog, state) : null) ?? harness;
  if (owner) return !harnessUsesLocalCatalog(owner, state);
  const root = runtime?.paths?.stateRoot;
  if (root && paths?.gskills) return canonicalDir(root) !== canonicalDir(paths.gskills);
  return true;
}

function catalogRebuildCmd(catalog, { rebuildArgv = null, linkedGbrain = false, paths = null, env = process.env } = {}) {
  const expectedPrefix = linkedGbrain ? 'gbrain' : 'gskills';
  const fixArgv = isSafeRebuildArgv(rebuildArgv, { expectedCatalog: catalog, expectedPrefix }) ? rebuildArgv : null;
  if (fixArgv) {
    if (fixArgv[0] === 'gskills' && paths?.gskills) {
      return homeCommand(paths, env, fixArgv.slice(1).map((a) => shellQuote(String(a))).join(' '));
    }
    return fixArgv.map((a) => shellQuote(String(a))).join(' ');
  }
  const cat = catalog || '<name>';
  const catArg = cat === '<name>' ? cat : shellQuote(cat);
  if (linkedGbrain) return 'gbrain skills index build --catalog ' + catArg;
  return homeCommand(paths, env, 'skills index build --catalog ' + catArg);
}

function missingCatalogFix(catalog, state, { paths = null, env = process.env } = {}) {
  const owner = configuredCatalogOwner(catalog, state);
  if (!owner) return null;
  const local = harnessUsesLocalCatalog(owner, state);
  return catalogRebuildCmd(catalog, { linkedGbrain: !local, paths, env });
}

function loadInspectionContext(opts, { paths, appDir, env }) {
  if (opts.catalog && opts.dirs.length > 0) {
    throw new GskillsError('GSKILLS_USAGE', '--catalog and --dir cannot be combined for slug/tree inspection.', {
      side: 'none',
      recovery: READ_ONLY_RECOVERY,
      fix: 'Pass either --catalog <name> or --dir <skills-folder>.',
    });
  }
  const srcDir = appDir ?? paths.app;
  let state = null;
  let sets = null;
  let brainModes = null;
  let catalogSkillNames = null;
  if (opts.dirs.length > 0) {
    state = readStateSafe(paths);
  } else {
    const meta = loadInstallMetadata(paths, srcDir, { requireState: false, env });
    state = meta.state;
    sets = meta.sets;
    brainModes = meta.brainModes;
    catalogSkillNames = meta.catalogSkillNames;
  }
  const runtimeHarness = (opts.catalog ? configuredCatalogOwner(opts.catalog, state) : null) ?? opts.harness;
  const runtime = state ? resolverRuntime(paths, state, env, runtimeHarness) : null;
  let catalogs = [];
  if (runtime) {
    try { catalogs = listCatalogs(runtime.paths.stateRoot); } catch { catalogs = []; }
  }
  const validCatalogs = builtCatalogsForState(paths, state, env, runtime, opts.harness ?? null, opts.catalog ?? null);

  let skillDirs = [];
  let records = [];
  let ephemeralView = false;
  let selectedReceipt = null;
  const preloadedComposeFlags = new Map();

  if (opts.dirs.length > 0) {
    for (const d of opts.dirs) {
      if (!fs.existsSync(d)) {
        throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'Skill folder not found: ' + d, {
          side: 'none',
          recovery: READ_ONLY_RECOVERY,
          fix: 'Pass an existing skills directory to --dir.',
        });
      }
      skillDirs.push(d);
    }
    records = loadSkillsFromDirs(skillDirs, {
      rootDir: opts.dirs.length === 1 ? opts.dirs[0] : paths.gskills,
      recursive: true,
      preferFrontmatterName: true,
    });
    ephemeralView = true;
  } else if (opts.catalog) {
    const catalogListMsg = validCatalogs.length ? ' Valid catalogs: ' + validCatalogs.join(', ') + '.' : '';
    const linkedCatalog = catalogIsLinkedGbrain(opts.catalog, opts.harness, state, runtime, paths);
    const catalogFix = validCatalogs.length
      ? 'Use a valid catalog (--catalog ' + validCatalogs[0] + (validCatalogs.length > 1 ? '; valid catalogs: ' + validCatalogs.join(', ') : '') + '), or pass --dir <skills-folder>.'
      : 'Run ' + catalogRebuildCmd(opts.catalog, { linkedGbrain: linkedCatalog, paths, env }) + ', or pass --dir <skills-folder>.';
    if (!runtime || !SAFE_CATALOG_RE.test(opts.catalog) || opts.catalog.includes('..')) {
      throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'Catalog "' + opts.catalog + '" was not found.' + catalogListMsg, {
        side: 'none',
        recovery: READ_ONLY_RECOVERY,
        fix: catalogFix,
        context: { catalog: opts.catalog, valid_catalogs: validCatalogs },
      });
    }
    const catDir = path.join(runtime.paths.stateRoot, 'skill-index', opts.catalog);
    const receiptPath = path.join(catDir, 'receipt.json');
    let receiptPresent = false;
    try {
      assertNoSymlinkSegments(runtime.paths.stateRoot, receiptPath);
      receiptPresent = fs.lstatSync(receiptPath, { throwIfNoEntry: false }) !== undefined;
    } catch (err) {
      const mapped = err?.code === 'ERR_SYMLINK_SEGMENT' || err?.code === 'ERR_PATH_ESCAPE'
        ? new ResolverError('skill_index_corrupt', 'Catalog "' + opts.catalog + '" receipt.json is unsafe (' + err.code + ').', {}, { catalog: opts.catalog })
        : err;
      throw mapResolverErrorToReadOnlyCliError(mapped, {
        command: 'skills inspect',
        catalog: opts.catalog,
        valid_catalogs: validCatalogs,
        is_linked_gbrain: linkedCatalog,
        is_configured_catalog: Boolean(configuredCatalogOwner(opts.catalog, state)),
        paths,
        env,
      });
    }
    if (!receiptPresent) {
      throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'Catalog "' + opts.catalog + '" was not found.' + catalogListMsg, {
        side: 'none',
        recovery: READ_ONLY_RECOVERY,
        fix: missingCatalogFix(opts.catalog, state, { paths, env }) ?? catalogFix,
        context: { catalog: opts.catalog, valid_catalogs: validCatalogs },
      });
    }
    let loaded;
    try {
      selectedReceipt = readBoundedJsonFile(receiptPath, {
        rootDir: runtime.paths.stateRoot,
        maxBytes: RECEIPT_MAX_BYTES,
        throwOnError: true,
        catalog: opts.catalog,
      });
      if (!selectedReceipt || typeof selectedReceipt !== 'object' || Array.isArray(selectedReceipt)) {
        throw new ResolverError('skill_index_corrupt', 'Catalog "' + opts.catalog + '" receipt.json is malformed.', {}, { catalog: opts.catalog });
      }
      const rebuildCmd = catalogRebuildCmd(opts.catalog, {
        rebuildArgv: selectedReceipt?.build?.rebuild_argv,
        linkedGbrain: linkedCatalog,
        paths,
        env,
      });
      loaded = loadRecordsFromCatalogIndex(catDir, selectedReceipt, opts.catalog, { rebuildCmd, paths, env });
    } catch (err) {
      throw mapResolverErrorToReadOnlyCliError(err, {
        command: 'skills inspect',
        catalog: opts.catalog,
        valid_catalogs: validCatalogs,
        is_linked_gbrain: linkedCatalog,
        is_configured_catalog: Boolean(configuredCatalogOwner(opts.catalog, state)),
        rebuild_argv: selectedReceipt?.build?.rebuild_argv,
        paths,
        env,
      });
    }
    records = loaded.records;
    skillDirs = loaded.skillDirs;
    preloadedComposeFlags.set(opts.catalog, loaded.hasDiskComposes);
    ephemeralView = false;
  } else {
    const inspectingGrokBot = opts.harness === 'grok-bot' || (!opts.harness && isGrokBotOnlyState(state));
    let gbDir = null;
    if (inspectingGrokBot) {
      gbDir = requireGrokBotWorkflowsDir(state, { paths, env });
      skillDirs.push(gbDir);
    } else if (fs.existsSync(paths.skills)) {
      skillDirs.push(paths.skills);
    }
    if (!skillDirs.length) {
      throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'No installed skills folder was found at ' + paths.skills + '.', {
        side: 'none',
        recovery: READ_ONLY_RECOVERY,
        fix: 'Install gskills first, or pass --dir <skills-folder> to inspect a local directory.',
      });
    }
    records = loadSkillsFromDirs(skillDirs, { rootDir: gbDir && skillDirs[0] === gbDir ? gbDir : paths.gskills });
    ephemeralView = catalogs.length === 0;
  }

  const { warnings: legacyWarnings } = opts.dirs.length > 0
    ? { warnings: [] }
    : inspectLegacyCatalogReceipts(paths, state, opts.catalog, env, preloadedComposeFlags, runtimeHarness);
  const effectiveHarness = opts.harness ?? harnessForCatalog(opts.catalog, selectedReceipt, state);
  const limits = readComposeLimitsForInspect(paths, state, effectiveHarness, env);

  const inspectStateRoot = runtime?.paths?.stateRoot ?? paths.gskills;
  const inspectCallerScope = resolveCallerScopeForWorkspace(inspectStateRoot, process.cwd(), { env, hostMediated: false }).scope;
  let inspectRevSnap = null;
  const getInspectRev = () => {
    if (!inspectRevSnap) {
      inspectRevSnap = loadRevocationStore(inspectStateRoot, {
        path: inspectCallerScope?.revocations_path,
        maxAgeS: inspectCallerScope?.revocations_max_age_s,
        authorityId: inspectCallerScope?.authority_id,
      });
    }
    return inspectRevSnap;
  };
  const composeRootDir = opts.dirs.length === 1 ? opts.dirs[0] : paths.gskills;
  records = records.filter((rec) => {
    const rawFp = rec?.filePath || rec?.path || null;
    const baseRoot = rec?.source && path.isAbsolute(rec.source) && fs.existsSync(rec.source) ? rec.source : composeRootDir;
    const absFp = rawFp ? (path.isAbsolute(rawFp) ? rawFp : path.resolve(baseRoot, rawFp)) : null;
    const dir = rec?.skillDir || (absFp ? path.dirname(absFp) : null);
    if (!dir) return true;
    const inVault = isPathWithinVault(dir, inspectStateRoot);
    if (!inVault && !fs.existsSync(path.join(dir, 'provenance.json'))) return true;
    const les = readLessonMetaForSkillDir(dir, { stateRoot: inspectStateRoot, skipDigestCheck: true });
    if (!les) return true;
    return evaluateLessonBoundary(
      { id: rec.slug || rec.id || path.basename(dir), path: rec.filePath, les },
      { callerScope: inspectCallerScope, revocations: getInspectRev(), audience: opts.audience, env },
    ).allow;
  });

  const validation = validateComposeGraph(records, {
    aliasMode: 'warn',
    checkDuplication: false,
    mirrorIndexerEligibility: opts.dirs.length > 0,
    limits: {
      maxDepth: limits.disabled ? DEFAULT_COMPOSE_LIMITS.maxDepth : limits.maxDepth,
      maxChildren: limits.maxChildren,
      tokenBudget: limits.tokenBudget,
    },
  });

  const aliasCatalogNames = new Set(validation.skills.keys());
  if (Array.isArray(selectedReceipt?.catalog?.skipped)) {
    for (const s of selectedReceipt.catalog.skipped) {
      if (typeof s?.id === 'string' && s.id) aliasCatalogNames.add(s.id);
    }
  }
  const disabledDirectNames = new Set(
    opts.dirs.length === 0 && Array.isArray(state?.disabled_skills)
      ? state.disabled_skills.map((d) => String(d).toLowerCase())
      : [],
  );

  return {
    paths,
    env,
    state,
    runtime,
    catalogs,
    validCatalogs,
    requestedCatalog: opts.catalog ?? null,
    inspectedView: opts.dirs.length > 0 ? 'dir' : (opts.catalog ? 'catalog' : 'installed'),
    inspectedDirs: opts.dirs,
    skillDirs,
    ephemeralView,
    effectiveHarness,
    limits,
    sets,
    brainModes,
    catalogSkillNames,
    records,
    validation,
    aliasCatalogNames,
    disabledDirectNames,
    legacyWarnings,
  };
}

function summarizeSkillDag(slug, ctx) {
  const { validation, aliasCatalogNames, disabledDirectNames, limits, legacyWarnings, ephemeralView } = ctx;
  let bound = resolveTargetSlug(slug, validation.skills);
  if (!bound.ok) {
    const trimmedSlug = typeof slug === 'string' ? slug.trim() : '';
    const isGskPrefixed = trimmedSlug.toLowerCase().startsWith('gsk:');
    const bareSlug = isGskPrefixed ? trimmedSlug.slice(4) : trimmedSlug;
    const blockedByDisabled = Boolean(disabledDirectNames?.has(bareSlug.toLowerCase()));
    if (!blockedByDisabled) {
      const catalog = aliasCatalogNames ?? validation.skills;
      let aliased = resolveSkillAlias(slug, catalog);
      if (aliased === slug && isGskPrefixed && bareSlug) {
        const bareAliased = resolveSkillAlias(bareSlug, catalog);
        if (bareAliased !== bareSlug) aliased = bareAliased;
      }
      if (aliased !== slug) bound = resolveTargetSlug(aliased, validation.skills);
    }
  }
  if (!bound.ok) {
    const availability = inspectSkillAvailability(slug, {
      state: ctx.state,
      sets: ctx.sets,
      brainModes: ctx.brainModes,
      catalogSkillNames: ctx.catalogSkillNames,
      inspectedView: ctx.inspectedView,
      dirs: ctx.inspectedDirs,
      catalog: ctx.requestedCatalog,
      harness: ctx.effectiveHarness,
      presentInView: false,
      paths: ctx.paths,
      env: ctx.env,
    });
    throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', availability.message, {
      side: 'none',
      retries: 0,
      recovery: READ_ONLY_RECOVERY,
      fix: availability.fix,
      context: {
        skill: slug,
        target: slug,
        ...(availability.harness ? { harness: availability.harness } : {}),
        ...(availability.catalog ? { catalog: availability.catalog } : {}),
        ...(availability.profile ? { profile: availability.profile } : {}),
        availability,
      },
    });
  }
  const resolvedSlug = bound.resolvedSlug;
  const node = bound.target;
  const graph = validation.graphs[resolvedSlug];
  const descBySlug = new Map(graph.descendants.map((d) => [d.slug, d]));

  const relatedSlugs = new Set([resolvedSlug, ...graph.descendants.map((d) => d.slug)]);
  const skillFindings = validation.findings.filter((f) => relatedSlugs.has(f.skill));

  const missing = [];
  const blocked = [];
  const isSourceRequired = (src) => src === resolvedSlug || descBySlug.get(src)?.effectiveMode === 'required';
  const edges = graph.edges.map((e) => {
    const targetDesc = e.to ? descBySlug.get(e.to) : null;
    const effectiveMode = targetDesc
      ? targetDesc.effectiveMode
      : isSourceRequired(e.from) && e.mode === 'required'
        ? 'required'
        : 'optional';
    const edgeOut = {
      from: e.from,
      to: e.to,
      raw: e.raw,
      mode: e.mode,
      effective_mode: effectiveMode,
      depth: targetDesc ? targetDesc.depth : null,
      sections: e.sections,
      ...(e.role ? { role: e.role } : {}),
      status: e.status,
    };
    if (e.status === 'missing') {
      const fix = composeFixFor('compose_missing', e.raw);
      edgeOut.reason = 'compose_missing';
      edgeOut.fix = fix;
      missing.push({ from: e.from, child: e.raw, mode: e.mode, effective_mode: effectiveMode, reason: 'compose_missing', fix });
    } else if (e.status === 'deprecated') {
      const targetNode = validation.skills.get(e.to);
      const fix = composeFixFor('compose_deprecated', e.to, targetNode?.replacedBy ?? undefined);
      edgeOut.reason = 'compose_deprecated';
      edgeOut.fix = fix;
      blocked.push({ from: e.from, child: e.to, mode: e.mode, effective_mode: effectiveMode, code: 'composes/deprecated', reason: 'compose_deprecated', fix });
    }
    return edgeOut;
  });

  for (const f of skillFindings) {
    if (f.code === 'composes/dangling' || f.code === 'composes/deprecated') continue;
    if (f.severity === 'error') {
      const targetDesc = f.child ? descBySlug.get(f.child) : null;
      const sourceRequired = isSourceRequired(f.skill);
      const findingMode = f.mode ?? (targetDesc ? targetDesc.effectiveMode : 'required');
      const effMode = sourceRequired && findingMode === 'required' ? 'required' : 'optional';
      blocked.push({
        from: f.skill,
        child: f.child ?? f.skill,
        effective_mode: effMode,
        code: f.code,
        reason: f.code,
        message: f.message,
        fix: f.fix,
      });
    }
  }

  const diagnostics = [
    ...skillFindings.map((f) => ({
      code: f.code,
      severity: f.severity,
      skill: f.skill,
      ...(f.child ? { child: f.child } : {}),
      message: f.message,
      fix: f.fix,
    })),
    ...legacyWarnings.map((w) => ({
      code: w.code,
      severity: 'warning',
      catalog: w.catalog,
      message: 'Catalog "' + w.catalog + '" was built without composition metadata.',
      fix: w.fix,
    })),
    ...(limits.invalid ? [{
      code: 'compose_config_invalid',
      severity: 'warning',
      message: limits.invalid,
      fix: composeFixFor('compose_config_invalid'),
    }] : []),
  ];

  const hasReqMissing = missing.some((m) => m.effective_mode === 'required');
  const hasOptMissing = missing.some((m) => m.effective_mode === 'optional');
  const hasOptBlocked = blocked.some((b) => b.effective_mode === 'optional');
  const hasOptBudgetExceeded =
    !limits.disabled &&
    graph.requiredClosureTokens <= graph.tokenBudget &&
    graph.totalClosureTokens > graph.tokenBudget;
  if (hasOptBudgetExceeded) {
    diagnostics.push({
      code: 'compose_optional_dropped',
      severity: 'warning',
      skill: resolvedSlug,
      message: 'Optional dependencies push total closure (' + graph.totalClosureTokens + ' tokens) past the ' + graph.tokenBudget + '-token budget and may be omitted at runtime.',
      fix: composeFixFor('compose_optional_dropped'),
    });
  }
  const hasPermBlocked = blocked.some((b) =>
    b.effective_mode === 'required' &&
    ['composes/deprecated', 'composes/schema', 'composes/duplicate', 'composes/audience-closure', 'composes/trust-boundary', 'composes/section-missing', 'composes/set-closure', 'composes/brain-mode-closure'].includes(b.code),
  );
  const hasDeferred = blocked.some((b) => b.effective_mode === 'required' && ['composes/depth', 'composes/children', 'composes/tokens'].includes(b.code));

  let status = 'runnable';
  if (limits.disabled) status = 'disabled';
  else if (hasReqMissing || hasPermBlocked) status = 'incomplete_required';
  else if (hasDeferred) status = 'deferred';
  else if (hasOptMissing || hasOptBlocked || hasOptBudgetExceeded) status = 'optional_omitted';

  const readiness = inspectSkillReadiness(resolvedSlug, { env: ctx.env });
  const presentAvail = ctx.inspectedView !== 'dir'
    ? inspectSkillAvailability(resolvedSlug, {
        state: ctx.state,
        sets: ctx.sets,
        brainModes: ctx.brainModes,
        catalogSkillNames: ctx.catalogSkillNames,
        inspectedView: ctx.inspectedView,
        dirs: ctx.inspectedDirs,
        catalog: ctx.requestedCatalog,
        harness: ctx.effectiveHarness,
        presentInView: true,
        paths: ctx.paths,
        env: ctx.env,
      })
    : null;
  return {
    skill: resolvedSlug,
    path: node.path,
    status,
    ephemeral_view: ephemeralView,
    own_tokens: graph.ownTokens,
    required_closure_tokens: graph.requiredClosureTokens,
    total_closure_tokens: graph.totalClosureTokens,
    token_budget: graph.tokenBudget,
    within_budget: graph.requiredClosureTokens <= graph.tokenBudget,
    limits: {
      max_depth: limits.maxDepth,
      max_children: limits.maxChildren,
      token_budget: limits.tokenBudget,
      disabled: limits.disabled,
    },
    edges,
    resolved: graph.descendants.map((d) => ({
      slug: d.slug,
      depth: d.depth,
      effective_mode: d.effectiveMode,
      sections: d.sections,
      tokens: d.tokens,
      deprecated: d.deprecated,
      owner_only: d.ownerOnly,
      ...(d.set ? { set: d.set } : {}),
      ...(d.brainMode ? { brain_mode: d.brainMode } : {}),
    })),
    missing,
    blocked,
    cycles: graph.cycles,
    diagnostics,
    legacy_warnings: legacyWarnings,
    ...(readiness ? { readiness } : {}),
    ...(presentAvail && presentAvail.status !== 'available' ? { availability: presentAvail } : {}),
  };
}

function buildTreeNode(slug, ctx, ancestorPath = new Set(), depth = 0, expanded = new Set([slug]), shortestDepths = null) {
  const { validation, limits } = ctx;
  const node = validation.skills.get(slug);
  const graph = validation.graphs[slug];
  const minDepths = shortestDepths ?? new Map([
    [slug, 0],
    ...((graph?.descendants ?? []).map((d) => [d.slug, d.depth])),
  ]);
  const nextAncestors = new Set([...ancestorPath, slug]);
  const children = [];

  if (node) {
    for (const entry of node.composes) {
      const bound = resolveTargetSlug(entry.skill, validation.skills, node.namespace);
      if (!bound.ok) {
        children.push({
          slug: entry.skill,
          mode: entry.mode,
          sections: entry.sections ?? [],
          ...(entry.role ? { role: entry.role } : {}),
          status: 'missing',
          fix: composeFixFor('compose_missing', entry.skill),
          children: [],
        });
        continue;
      }
      const childSlug = bound.resolvedSlug;
      const childNode = bound.target;
      if (nextAncestors.has(childSlug)) {
        children.push({
          slug: childSlug,
          mode: entry.mode,
          sections: entry.sections ?? [],
          ...(entry.role ? { role: entry.role } : {}),
          tokens: childNode.bodyTokens,
          status: 'cycle',
          fix: composeFixFor('compose_cycle_broken'),
          children: [],
        });
        continue;
      }
      const nextDepth = depth + 1;
      if (nextDepth > limits.maxDepth && !limits.disabled) {
        children.push({
          slug: childSlug,
          mode: entry.mode,
          sections: entry.sections ?? [],
          ...(entry.role ? { role: entry.role } : {}),
          tokens: childNode.bodyTokens,
          status: 'depth_capped',
          fix: composeFixFor('compose_depth_capped'),
          children: [],
        });
        continue;
      }
      const shortest = minDepths.get(childSlug);
      if (expanded.has(childSlug) || (typeof shortest === 'number' && nextDepth > shortest)) {
        children.push({
          slug: childSlug,
          mode: entry.mode,
          sections: entry.sections ?? [],
          ...(entry.role ? { role: entry.role } : {}),
          tokens: childNode.bodyTokens,
          status: 'shared_ref',
          children: [],
        });
        continue;
      }
      expanded.add(childSlug);
      const status = childNode.deprecated ? 'deprecated' : 'resolved';
      const sub = buildTreeNode(childSlug, ctx, nextAncestors, nextDepth, expanded, minDepths);
      children.push({
        slug: childSlug,
        mode: entry.mode,
        sections: entry.sections ?? [],
        ...(entry.role ? { role: entry.role } : {}),
        tokens: childNode.bodyTokens,
        status,
        children: sub.children,
      });
    }
  }

  return {
    slug,
    tokens: node?.bodyTokens ?? 0,
    required_closure_tokens: graph?.requiredClosureTokens ?? (node?.bodyTokens ?? 0),
    children,
  };
}

function renderTreeLines(treeNode, prefix = '', isRoot = true) {
  const lines = [];
  if (isRoot) {
    lines.push(treeNode.slug + ' (~' + treeNode.tokens + ' tok)');
  }
  const kids = treeNode.children ?? [];
  for (let i = 0; i < kids.length; i++) {
    const child = kids[i];
    const last = i === kids.length - 1;
    const branch = last ? '└── ' : '├── ';
    const tags = ['[' + child.mode + ']'];
    if (child.sections?.length) tags.push('sections: ' + child.sections.join(', '));
    if (typeof child.tokens === 'number') tags.push('~' + child.tokens + ' tok');
    if (child.status === 'shared_ref') tags.push('[see above]');
    else if (child.status && child.status !== 'resolved') tags.push('[' + child.status.replace('_', '-') + ']');
    lines.push(prefix + branch + child.slug + ' ' + tags.join(' '));
    if (child.children?.length) {
      lines.push(...renderTreeLines(child, prefix + (last ? '    ' : '│   '), false));
    }
  }
  return lines;
}

async function runPromptResolve(opts, { paths, appDir, env, json, log }) {
  const srcDir = appDir ?? paths.app;
  let state = null;
  let sets = null;
  let brainModes = null;
  let catalogSkillNames = null;
  if (opts.dirs.length > 0) {
    state = readStateSafe(paths);
  } else {
    const meta = loadInstallMetadata(paths, srcDir, { requireState: false, env });
    state = meta.state;
    sets = meta.sets;
    brainModes = meta.brainModes;
    catalogSkillNames = meta.catalogSkillNames;
  }
  const runtimeHarness = (opts.catalog ? configuredCatalogOwner(opts.catalog, state) : null) ?? opts.harness;
  const { warnings: initialLegacyWarnings, catalogs, runtime: existingRuntime } = opts.dirs.length > 0
    ? { warnings: [], catalogs: [], runtime: state ? resolverRuntime(paths, state, env, runtimeHarness) : null }
    : inspectLegacyCatalogReceipts(paths, state, opts.catalog, env, null, runtimeHarness);
  const validCatalogEntries = builtCatalogEntriesForState(paths, state, env, existingRuntime, opts.harness ?? null, opts.catalog ?? null);
  const validCatalogs = validCatalogEntries.map((e) => e.catalog).toSorted();
  let legacyWarnings = initialLegacyWarnings;

  const readOnlyEnv = {
    ...stripProviderKeyEnvs(env),
    GSKILLS_SKILLS_NO_AUTOREBUILD: '1',
    GBRAIN_SKILLS_NO_AUTOREBUILD: '1',
  };

  let tempRoot = null;
  let resolvedCatalogName = opts.catalog;
  let resolvedReceipt = null;
  let activeRuntime = existingRuntime;
  try {
    let runtime = existingRuntime;
    let catalogName = opts.catalog;
    let harness = opts.harness;
    let ephemeralView = false;

    const grokBotOnly = isGrokBotOnlyState(state);
    const preferredHarnessCatalog = harness ? (state?.harnesses?.[harness]?.catalog ?? catalogFor(harness, state)) : null;
    const hooklessExplicitHarness = Boolean(!catalogName && harness && !preferredHarnessCatalog && EPHEMERAL_NO_CATALOG_HARNESSES.has(harness));
    const useEphemeral = opts.dirs.length > 0 || hooklessExplicitHarness || (!catalogName && !harness && grokBotOnly) || (!catalogName && catalogs.length === 0 && validCatalogEntries.length === 0);
    if (useEphemeral) {
      const inspectingGrokBot = opts.dirs.length === 0 && (harness === 'grok-bot' || (!harness && grokBotOnly));
      const gbDir = inspectingGrokBot ? requireGrokBotWorkflowsDir(state, { paths, env }) : null;
      const dirs = opts.dirs.length > 0
        ? opts.dirs
        : (gbDir ? [gbDir] : (fs.existsSync(paths.skills) ? [paths.skills] : []));
      if (!dirs.length) {
        throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'No skills directory found to resolve against.', {
          side: 'none',
          recovery: READ_ONLY_RECOVERY,
          fix: 'Install gskills first, or pass --dir <skills-folder>.',
        });
      }
      for (const d of dirs) {
        if (!fs.existsSync(d)) {
          throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'Skill folder not found: ' + d, {
            side: 'none',
            recovery: READ_ONLY_RECOVERY,
            fix: 'Pass an existing skills directory to --dir.',
          });
        }
      }
      ephemeralView = true;
      tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-resolve-view-'));
      catalogName = 'ephemeral-local';
      harness = harness ?? harnessForCatalog(null, null, state);
      const buildHarness = toResolverHarness(harness);
      runtime = {
        hostId: 'gskills',
        hostVersion: state?.gskills_version ?? '0.0.0',
        rebuildCommandPrefix: ['gskills'],
        allowedRebuildPrefixes: ['gskills'],
        paths: {
          stateRoot: tempRoot,
          configFile: path.join(tempRoot, 'config.json'),
          skillIndexDir: path.join(tempRoot, 'skill-index'),
        },
      };
      // Write a sanitized offline config carrying compose_* settings while forcing
      // embedding_disabled: true and router: false so buildSkillIndex never sends local
      // skill bodies to an embedding provider.
      const srcConfig = existingRuntime?.paths?.configFile ?? path.join(state?.resolver_state_root ?? paths.gskills, 'config.json');
      writeOfflineMirrorConfig(srcConfig, runtime.paths.configFile);
      await buildSkillIndex({ catalog: catalogName, harness: buildHarness, dirs }, { runtime, env: readOnlyEnv });
    } else {
      if (!runtime) {
        throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'gskills is not installed in ' + paths.gskills + '.', {
          side: 'none',
          recovery: READ_ONLY_RECOVERY,
          fix: 'Run install.mjs first, or pass --dir <skills-folder> to inspect a local directory.',
        });
      }
      if (!catalogName && harness) {
        if (preferredHarnessCatalog && catalogs.includes(preferredHarnessCatalog)) {
          catalogName = preferredHarnessCatalog;
        } else {
          throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'No built catalog found for harness "' + harness + '"' + (preferredHarnessCatalog ? ' (expected "' + preferredHarnessCatalog + '")' : '') + '.', {
            side: 'none',
            recovery: READ_ONLY_RECOVERY,
            fix: preferredHarnessCatalog
              ? 'Build the catalog with: ' + (missingCatalogFix(preferredHarnessCatalog, state, { paths, env }) ?? homeCommand(paths, env, 'skills index build --catalog ' + shellQuote(preferredHarnessCatalog))) + ', or pass --dir <skills-folder>.'
              : 'Pass --catalog <name> or --dir <skills-folder>.',
            context: { harness, ...(preferredHarnessCatalog ? { catalog: preferredHarnessCatalog } : {}) },
          });
        }
      }
      if (!catalogName) {
        const primaryRoot = runtime?.paths?.stateRoot ?? null;
        const primaryEntry = primaryRoot
          ? validCatalogEntries.find((e) => e.runtime?.paths?.stateRoot === primaryRoot && hasBuiltCatalogFiles(primaryRoot, e.catalog))
          : null;
        const chosen = primaryEntry ?? validCatalogEntries[0] ?? null;
        if (chosen) {
          catalogName = chosen.catalog;
          if (chosen.runtime && chosen.runtime.paths?.stateRoot !== runtime?.paths?.stateRoot) {
            runtime = chosen.runtime;
            activeRuntime = chosen.runtime;
            const fbOwner = configuredCatalogOwner(catalogName, state);
            legacyWarnings = inspectLegacyCatalogReceipts(paths, state, catalogName, env, null, fbOwner).warnings;
          }
        } else {
          catalogName = catalogs[0] ?? null;
        }
      }
      resolvedCatalogName = catalogName;
      let catReceipt = null;
      if (catalogName && SAFE_CATALOG_RE.test(catalogName) && !catalogName.includes('..')) {
        const rp = path.join(runtime.paths.stateRoot, 'skill-index', catalogName, 'receipt.json');
        let rpPresent = false;
        try {
          assertNoSymlinkSegments(runtime.paths.stateRoot, rp);
          rpPresent = fs.lstatSync(rp, { throwIfNoEntry: false }) !== undefined;
        } catch (err) {
          throw new ResolverError('skill_index_corrupt', 'Catalog "' + catalogName + '" receipt.json is unsafe (' + (err?.code || 'unreadable') + ').', {}, { catalog: catalogName });
        }
        if (rpPresent) {
          catReceipt = readBoundedJsonFile(rp, { rootDir: runtime.paths.stateRoot, maxBytes: RECEIPT_MAX_BYTES, throwOnError: true, catalog: catalogName });
        } else if (missingCatalogFix(catalogName, state, { paths, env })) {
          const otherValid = validCatalogs.filter((c) => c !== catalogName);
          throw new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', 'Catalog "' + catalogName + '" has no receipt.', {
            fix: missingCatalogFix(catalogName, state, { paths, env }),
            side: 'none',
            recovery: READ_ONLY_RECOVERY,
            context: { catalog: catalogName, valid_catalogs: otherValid },
          });
        }
      }
      resolvedReceipt = catReceipt;
      if (!harness) {
        harness = harnessForCatalog(catalogName, catReceipt, state);
      }
      // Run resolveSkills against a scratch read-only mirror of the selected catalog
      // so turnStaleness (stat-check) or receipt backfill can never write into ~/.gskills/skill-index/.
      tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-resolve-ro-'));
      const srcRoot = runtime.paths.stateRoot;
      const srcConfig = runtime.paths.configFile;
      const mirrorConfig = path.join(tempRoot, 'config.json');
      writeOfflineMirrorConfig(srcConfig, mirrorConfig, srcRoot);
      const mirrorLinkedGbrain = catalogIsLinkedGbrain(catalogName, harness, state, runtime, paths);
      mirrorCatalogDirForReadOnly(srcRoot, tempRoot, catalogName, { linkedGbrain: mirrorLinkedGbrain });
      runtime = {
        ...runtime,
        paths: {
          ...runtime.paths,
          stateRoot: tempRoot,
          configFile: mirrorConfig,
        },
      };
    }

    const turnInput = {
      message: opts.text,
      harness: toResolverHarness(harness),
      ...(opts.topGate !== null ? { top_gate: opts.topGate } : {}),
    };
    const lessonStateRoot = existingRuntime?.paths?.stateRoot ?? paths.gskills;
    const callerScope = resolveCallerScopeForWorkspace(lessonStateRoot, process.cwd(), {
      env: readOnlyEnv,
      hostMediated: false,
    }).scope;
    const resolveOpts = {
      runtime,
      catalogs: catalogName ? [catalogName] : undefined,
      offline: true,
      verifyDigest: !ephemeralView,
      ...(opts.audience ? { audience: opts.audience } : {}),
      ...(opts.applicability ? { applicabilityLayer: opts.applicability } : {}),
      callerScope,
      explainTarget: opts.explainTarget ?? undefined,
      env: readOnlyEnv,
    };
    let res = await resolveSkills(turnInput, resolveOpts);
    const explainFound = (ex) => Boolean(ex && (ex.indexed || ex.skip_reason || ex.excluded));
    if (res.explain && !explainFound(res.explain) && opts.explainTarget) {
      const trimmedExplain = opts.explainTarget.trim();
      const bareExplain = trimmedExplain.toLowerCase().startsWith('gsk:') ? trimmedExplain.slice(4) : trimmedExplain;
      const disabledDirect = new Set(
        opts.dirs.length === 0 && Array.isArray(state?.disabled_skills)
          ? state.disabled_skills.map((d) => String(d).toLowerCase())
          : [],
      );
      if (!disabledDirect.has(bareExplain.toLowerCase())) {
        const catalogIds = new Set();
        if (catalogName && SAFE_CATALOG_RE.test(catalogName) && !catalogName.includes('..')) {
          const catDir = path.join(runtime.paths.stateRoot, 'skill-index', catalogName);
          const catRec = readBoundedJsonFile(path.join(catDir, 'receipt.json'), { rootDir: runtime.paths.stateRoot, maxBytes: RECEIPT_MAX_BYTES });
          if (catRec) {
            if (fs.existsSync(path.join(catDir, 'index.bin'))) {
              let explainRevSnap = null;
              for (const m of readCatalogIndexMeta(catDir, catRec, catalogName, { paths, env })) {
                if (typeof m?.id !== 'string' || !m.id) continue;
                if (opts.audience && opts.audience !== 'owner' && m.aud === 'owner') continue;
                if (m.les) {
                  if (!explainRevSnap) explainRevSnap = loadRevocationStore(lessonStateRoot, { path: callerScope?.revocations_path, maxAgeS: callerScope?.revocations_max_age_s, authorityId: callerScope?.authority_id });
                  if (!evaluateLessonBoundary(m, { callerScope, revocations: explainRevSnap, audience: opts.audience, env: readOnlyEnv }).allow) continue;
                }
                catalogIds.add(m.id);
              }
            }
            if (Array.isArray(catRec?.catalog?.skipped)) {
              for (const s of catRec.catalog.skipped) {
                if (typeof s?.id === 'string' && s.id) catalogIds.add(s.id);
              }
            }
          }
        }
        const aliasedExplain = resolveSkillAlias(opts.explainTarget, catalogIds);
        if (aliasedExplain !== opts.explainTarget) {
          const retry = await resolveSkills(turnInput, { ...resolveOpts, explainTarget: aliasedExplain });
          if (explainFound(retry.explain)) res = retry;
        }
      }
    }
    const out = res.output;
    let explain = res.explain ?? null;
    if (opts.explainTarget) {
      const bareTarget = stripSkillNamespace(opts.explainTarget);
      const prefixedTarget = 'gsk:' + bareTarget;
      const shouldTryPrefixed = Boolean(
        catalogName === 'claude-code-plugins'
        && !String(opts.explainTarget).includes(':')
        && (!explain || !explain.indexed),
      );
      if (shouldTryPrefixed) {
        const prefRes = await resolveSkills(turnInput, { ...resolveOpts, explainTarget: prefixedTarget });
        if (prefRes.explain?.indexed) explain = prefRes.explain;
      }
      if (!explain) {
        let presentInCatalog = (out.suggestions ?? []).some((s) => s.id === opts.explainTarget || s.id === prefixedTarget || stripSkillNamespace(s.id) === bareTarget);
        if (!presentInCatalog && catalogName && runtime?.paths?.stateRoot) {
          try {
            const cDir = path.join(runtime.paths.stateRoot, 'skill-index', catalogName);
            const cRec = readBoundedJsonFile(path.join(cDir, 'receipt.json'), { rootDir: runtime.paths.stateRoot, maxBytes: RECEIPT_MAX_BYTES });
            const metas = readCatalogIndexMeta(cDir, cRec, catalogName, { paths, env });
            let fallbackRevSnap = null;
            presentInCatalog = metas.some((m) => {
              if (!(m.id === opts.explainTarget || (catalogName === 'claude-code-plugins' && m.id === prefixedTarget))) return false;
              if (opts.audience && opts.audience !== 'owner' && m.aud === 'owner') return false;
              if (m.les) {
                if (!fallbackRevSnap) fallbackRevSnap = loadRevocationStore(lessonStateRoot, { path: callerScope?.revocations_path, maxAgeS: callerScope?.revocations_max_age_s, authorityId: callerScope?.authority_id });
                if (!evaluateLessonBoundary(m, { callerScope, revocations: fallbackRevSnap, audience: opts.audience, env: readOnlyEnv }).allow) return false;
              }
              return true;
            });
          } catch {}
        }
        explain = {
          target: opts.explainTarget,
          indexed: presentInCatalog,
          catalog: presentInCatalog ? (catalogName ?? null) : null,
          rank: null,
          score: null,
          fields: {},
          excluded: false,
          deduped: false,
          in_block: (out.suggestions ?? []).some((s) => s.id === opts.explainTarget || (catalogName === 'claude-code-plugins' && s.id === prefixedTarget)),
          skip_reason: out.block_reason ?? null,
          session: null,
        };
      }
      const availability = inspectSkillAvailability(explain?.target ?? opts.explainTarget, {
        state,
        sets,
        brainModes,
        catalogSkillNames,
        inspectedView: opts.dirs.length > 0 ? 'dir' : (opts.catalog ? 'catalog' : 'installed'),
        dirs: opts.dirs,
        catalog: ephemeralView ? null : catalogName,
        harness,
        presentInView: Boolean(explain.indexed),
        paths,
        env,
      });
      const targetReadiness = inspectSkillReadiness(opts.explainTarget, { env });
      explain = {
        ...explain,
        availability,
        ...(targetReadiness ? { readiness: targetReadiness } : {}),
      };
    }
    const suggestionReadiness = [];
    const seenReady = new Set();
    for (const s of out.suggestions ?? []) {
      const r = inspectSkillReadiness(s.id, { env });
      if (r && !seenReady.has(r.skill)) {
        seenReady.add(r.skill);
        suggestionReadiness.push(r);
      }
    }
    const payload = {
      mode: 'prompt',
      catalog: catalogName,
      harness,
      ephemeral_view: ephemeralView,
      query: opts.text,
      block: out.block,
      block_reason: out.block_reason ?? null,
      suggestions: out.suggestions,
      ...(out.vetoes?.length ? { vetoes: out.vetoes } : {}),
      ...(out.opt_in_hint ? { opt_in_hint: out.opt_in_hint } : {}),
      compose: out.compose ?? null,
      explain,
      legacy_warnings: legacyWarnings,
      ...(suggestionReadiness.length ? { readiness: suggestionReadiness } : {}),
    };

    if (json) {
      log(JSON.stringify(payload));
      return 0;
    }

    log('Resolve (' + catalogName + ', ' + harness + (ephemeralView ? ', ephemeral local view' : '') + '):');
    if (out.suggestions.length === 0) {
      const topVeto = out.vetoes?.[0];
      if (out.block_reason === 'domain_abstained' && topVeto) {
        const extraCount = (out.vetoes?.length ?? 1) - 1;
        const extraSuffix = extraCount > 0 ? ' (+' + extraCount + ' more)' : '';
        const matchedStr = topVeto.matched?.length ? ' (' + topVeto.matched.map((m) => '"' + m + '"').join(', ') + ')' : '';
        if (topVeto.reason === 'anti_trigger') {
          log('  No skills matched (domain_abstained): excluded ' + topVeto.id + extraSuffix + ' by anti-trigger' + matchedStr + '. (override: mention ' + topVeto.id + ' by name)');
        } else if (topVeto.reason === 'missing_failure_mode') {
          log('  No skills matched (domain_abstained): ' + topVeto.id + extraSuffix + ' requires a matching failure-mode signal. (override: mention ' + topVeto.id + ' by name)');
        } else {
          log('  No skills matched (domain_abstained): ' + topVeto.id + extraSuffix + ' (' + topVeto.reason + '). (override: mention ' + topVeto.id + ' by name)');
        }
      } else {
        log('  No skills matched' + (out.block_reason ? ' (' + out.block_reason + ')' : '') + '.');
      }
      if (out.opt_in_hint) {
        log('  Opt-in set available: ' + out.opt_in_hint.set + ' — install with: ' + out.opt_in_hint.command);
      }
    } else {
      for (const s of out.suggestions) {
        const roleTag = s.match_strength === 'composed'
          ? ' [composed ' + (s.compose_mode ?? 'required') + ' for ' + (s.composed_for ?? []).join(', ') + ']'
          : ' [' + s.match_strength + ', score ' + Number(s.score ?? 0).toFixed(2) + ']';
        log('  - ' + s.id + roleTag + (s.sections?.length ? ' sections: ' + s.sections.join(', ') : '') + (s.path ? ' -> ' + s.path : ''));
        if (s.reason && /\[matched:/i.test(s.reason)) {
          log('    reason: ' + s.reason);
        }
      }
    }
    if (out.compose?.groups?.length) {
      for (const g of out.compose.groups) {
        log('  group ' + g.primary + ': ' + g.status + ' (required: ' + (g.required_children?.length ?? 0) + ', optional: ' + (g.optional_children?.length ?? 0) + ')');
      }
    }
    for (const d of out.compose?.diagnostics ?? []) {
      log('  diagnostic (' + d.code + '): ' + (d.target ? d.target + ' — ' : '') + d.fix);
    }
    for (const r of suggestionReadiness) {
      log('  readiness (' + r.skill + ', ' + r.status + '): ' + r.message + (r.fix ? ' Fix: ' + r.fix : ''));
    }
    if (explain) {
      const targetLabel = explain.target ?? opts.explainTarget ?? '';
      const statusBits = [
        explain.indexed ? 'indexed' : 'not indexed',
        explain.catalog ? 'catalog=' + explain.catalog : null,
        explain.rank !== null && explain.rank !== undefined ? 'rank=' + explain.rank : null,
        explain.score !== null && explain.score !== undefined ? 'score=' + Number(explain.score).toFixed(2) : null,
        explain.in_block ? 'selected' : null,
        explain.excluded ? 'excluded' : null,
        explain.deduped ? 'deduped' : null,
        explain.skip_reason ? 'skip=' + explain.skip_reason : null,
      ].filter(Boolean);
      log('  explain ' + targetLabel + ': ' + statusBits.join(', '));
      const fieldEntries = Object.entries(explain.fields ?? {}).filter(([, v]) => Array.isArray(v) && v.length > 0);
      if (fieldEntries.length > 0) {
        log('    fields: ' + fieldEntries.map(([k, v]) => k + '=[' + v.join(', ') + ']').join('; '));
      }
      if (explain.failure_mode) {
        log('    failure_mode: ' + explain.failure_mode.id + ' — ' + explain.failure_mode.invariant + ' [matched: ' + (explain.failure_mode.matched ?? []).map((m) => '"' + m + '"').join(', ') + ']');
      }
      if (explain.veto) {
        const mStr = explain.veto.matched?.length ? ' [matched: ' + explain.veto.matched.map((m) => '"' + m + '"').join(', ') + ']' : '';
        log('    veto: ' + explain.veto.reason + mStr + ' (override: mention ' + explain.veto.id + ' by name)');
      }
      if (explain.availability && explain.availability.status !== 'available') {
        log('  availability (' + explain.availability.status + '): ' + explain.availability.message);
        if (explain.availability.fix) log('  fix: ' + explain.availability.fix);
      }
      if (explain.readiness && !seenReady.has(explain.readiness.skill)) {
        log('  readiness (' + explain.readiness.skill + ', ' + explain.readiness.status + '): ' + explain.readiness.message + (explain.readiness.fix ? ' Fix: ' + explain.readiness.fix : ''));
      }
    }
    for (const w of legacyWarnings) {
      log('  warning (' + w.code + '): catalog "' + w.catalog + '" predates composition metadata. Fix: ' + w.fix);
    }
    return 0;
  } catch (err) {
    const targetCatalog = resolvedCatalogName ?? opts.catalog;
    const filteredValid = validCatalogs.filter((c) => c !== targetCatalog);
    throw mapResolverErrorToReadOnlyCliError(err, {
      command: 'skills resolve',
      catalog: targetCatalog,
      ...(filteredValid.length ? { valid_catalogs: filteredValid } : {}),
      is_linked_gbrain: catalogIsLinkedGbrain(targetCatalog, opts.harness, state, activeRuntime, paths),
      is_configured_catalog: Boolean(configuredCatalogOwner(targetCatalog, state)),
      rebuild_argv: resolvedReceipt?.build?.rebuild_argv,
      paths,
      env,
    });
  } finally {
    if (tempRoot) {
      try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
    }
  }
}

export async function skillsResolveCommand(args, { paths, appDir, env, json, log, stdin = process.stdin }) {
  let opts = null;
  try {
    opts = parseInspectArgs(args, { allowText: true, usage: SKILLS_RESOLVE_USAGE });
    if (opts.help) { log(SKILLS_RESOLVE_USAGE); return 0; }
    if (opts.fromStdin && opts.text !== null) {
      throw new GskillsError('GSKILLS_USAGE', 'Cannot combine --stdin (or --text -) with an inline --text query.', {
        side: 'none',
        recovery: READ_ONLY_RECOVERY,
        fix: SKILLS_RESOLVE_USAGE,
      });
    }
    if (opts.fromStdin) {
      opts.text = await readBoundedStdinText(stdin, STDIN_QUERY_CAP_BYTES);
    }
    if (opts.text !== null) {
      return await runPromptResolve(opts, { paths, appDir, env, json, log });
    }
    if (!opts.positional) {
      throw new GskillsError('GSKILLS_USAGE', 'gskills skills resolve requires a skill slug or --text "<query>".', {
        side: 'none',
        recovery: READ_ONLY_RECOVERY,
        fix: SKILLS_RESOLVE_USAGE,
      });
    }
    const ctx = loadInspectionContext(opts, { paths, appDir, env });
    const summary = summarizeSkillDag(opts.positional, ctx);
    const payload = { mode: 'skill', ...summary };
    if (json) {
      log(JSON.stringify(payload));
      return 0;
    }
    log('Skill: ' + summary.skill + ' (' + summary.status + (summary.ephemeral_view ? ', ephemeral local view' : '') + ')');
    log('  Token budget: ' + summary.required_closure_tokens + ' / ' + summary.token_budget + ' required tok (own: ' + summary.own_tokens + ' tok; total incl. optional: ' + summary.total_closure_tokens + ' tok)');
    if (summary.resolved.length === 0 && summary.missing.length === 0) {
      log('  Dependencies: none');
    } else {
      log('  Resolved dependencies (' + summary.resolved.length + '):');
      for (const d of summary.resolved) {
        const parts = ['[' + d.effective_mode + ']', 'depth ' + d.depth, '~' + d.tokens + ' tok'];
        if (d.sections.length) parts.push('sections: ' + d.sections.join(', '));
        if (d.deprecated) parts.push('[deprecated]');
        log('    - ' + d.slug + ' ' + parts.join(' '));
      }
    }
    for (const m of summary.missing) {
      log('  Missing (' + m.mode + '): ' + m.from + ' -> ' + m.child + ' | fix: ' + m.fix);
    }
    for (const b of summary.blocked) {
      log('  Blocked (' + b.code + '): ' + b.from + ' -> ' + b.child + ' | fix: ' + b.fix);
    }
    if (summary.readiness) {
      log('  Readiness (' + summary.readiness.status + '): ' + summary.readiness.message + (summary.readiness.fix ? ' Fix: ' + summary.readiness.fix : ''));
    }
    if (summary.availability && summary.availability.status !== 'available') {
      log('  Availability (' + summary.availability.status + '): ' + summary.availability.message + (summary.availability.fix ? ' Fix: ' + summary.availability.fix : ''));
    }
    for (const w of summary.legacy_warnings) {
      log('  Warning (' + w.code + '): catalog "' + w.catalog + '" predates composition metadata. Fix: ' + w.fix);
    }
    return 0;
  } catch (err) {
    const catchState = readStateSafe(paths);
    const catchCat = (typeof err?.context?.catalog === 'string' && err.context.catalog) || opts?.catalog || null;
    const catchLinked = catchState
      ? catalogIsLinkedGbrain(catchCat, opts?.harness ?? null, catchState, null, paths)
      : undefined;
    throw mapResolverErrorToReadOnlyCliError(err, {
      command: 'skills resolve',
      ...(catchCat ? { catalog: catchCat } : {}),
      ...(catchLinked !== undefined ? { is_linked_gbrain: catchLinked } : {}),
      paths,
      env,
    });
  }
}

export async function skillsTreeCommand(args, { paths, appDir, env, json, log }) {
  let opts = null;
  try {
    opts = parseInspectArgs(args, { allowText: false, usage: SKILLS_TREE_USAGE });
    if (opts.help) { log(SKILLS_TREE_USAGE); return 0; }
    const ctx = loadInspectionContext(opts, { paths, appDir, env });

    if (opts.positional) {
      const summary = summarizeSkillDag(opts.positional, ctx);
      const tree = buildTreeNode(summary.skill, ctx);
      const payload = { mode: 'tree', ...summary, tree };
      if (json) {
        log(JSON.stringify(payload));
        return 0;
      }
      for (const line of renderTreeLines(tree)) log(line);
      log('Status: ' + summary.status + ' | required tokens: ' + summary.required_closure_tokens + ' / ' + summary.token_budget + ' (total: ' + summary.total_closure_tokens + ' tok)' + (summary.ephemeral_view ? ' [ephemeral local view]' : ''));
      for (const m of summary.missing) log('  missing (' + m.mode + '): ' + m.from + ' -> ' + m.child + ' | fix: ' + m.fix);
      for (const b of summary.blocked) log('  blocked (' + b.code + '): ' + b.from + ' -> ' + b.child + ' | fix: ' + b.fix);
      for (const w of summary.legacy_warnings) log('  warning (' + w.code + '): catalog "' + w.catalog + '" predates composition metadata. Fix: ' + w.fix);
      return 0;
    }

    const sortedSlugs = [...ctx.validation.skills.keys()].sort();
    const parents = sortedSlugs.filter((s) => {
      const n = ctx.validation.skills.get(s);
      return n.composes.length > 0 || n.hasComposes || n.hasUses;
    });
    const composedTargets = new Set();
    const roots = parents.map((slug) => {
      const summary = summarizeSkillDag(slug, ctx);
      for (const d of summary.resolved) composedTargets.add(d.slug);
      return { ...summary, tree: buildTreeNode(slug, ctx) };
    });

    const payload = {
      mode: 'forest',
      ephemeral_view: ctx.ephemeralView,
      total_skills: sortedSlugs.length,
      composable_parents: roots.length,
      composed_targets: composedTargets.size,
      issues_count: ctx.validation.findings.length,
      roots,
      legacy_warnings: ctx.legacyWarnings,
      diagnostics: ctx.validation.findings.map((f) => ({
        code: f.code,
        severity: f.severity,
        skill: f.skill,
        ...(f.child ? { child: f.child } : {}),
        message: f.message,
        fix: f.fix,
      })),
    };

    if (json) {
      log(JSON.stringify(payload));
      return 0;
    }

    if (roots.length === 0) {
      log('No composable skills found (' + sortedSlugs.length + ' skills inspected' + (ctx.ephemeralView ? ', ephemeral local view' : '') + ').');
    } else {
      for (const r of roots) {
        for (const line of renderTreeLines(r.tree)) log(line);
        log('  [' + r.status + '] required tokens: ' + r.required_closure_tokens + ' / ' + r.token_budget);
      }
      log('Summary: ' + roots.length + ' composable parent(s), ' + composedTargets.size + ' target(s), ' + sortedSlugs.length + ' total skill(s)' + (ctx.validation.findings.length ? ', ' + ctx.validation.findings.length + ' issue(s)' : '') + '.');
    }
    for (const w of ctx.legacyWarnings) {
      log('Warning (' + w.code + '): catalog "' + w.catalog + '" predates composition metadata. Fix: ' + w.fix);
    }
    return 0;
  } catch (err) {
    const catchState = readStateSafe(paths);
    const catchCat = (typeof err?.context?.catalog === 'string' && err.context.catalog) || opts?.catalog || null;
    const catchLinked = catchState
      ? catalogIsLinkedGbrain(catchCat, opts?.harness ?? null, catchState, null, paths)
      : undefined;
    throw mapResolverErrorToReadOnlyCliError(err, {
      command: 'skills tree',
      ...(catchCat ? { catalog: catchCat } : {}),
      ...(catchLinked !== undefined ? { is_linked_gbrain: catchLinked } : {}),
      paths,
      env,
    });
  }
}
