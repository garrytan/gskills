import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { detectHarness } from '../follow/harness.mjs';
import { GateError } from '../gate/cases.mjs';
import { auditLayer1 } from '../gate/safety-diff.mjs';
import {
  isVerifiedPublicRelease,
  loadRedactionDenylist,
  normalizeDenylist,
  PROPOSAL_DIGEST_MARKER_RE,
  scanProposalBytes,
  scanProposalFilename,
  scanProposalText,
} from '../outbound-firewall.mjs';
import { EXITS, GskillsError, scrubErrorText } from './errors.mjs';
import { underOwnName } from './loaded-name.mjs';
import { GBRAIN_ISSUES_URL, isLockedUpstreamGbrainSkill } from './locked-upstream.mjs';
import { validSkillName } from './merge-core.mjs';
import {
  evaluateDiffability,
  isManagedMirrorGroup,
  readSkillSnapshot,
  reconcileStatus,
  takeScanBracket,
  verifyInstallCoherence,
} from './reconcile-status.mjs';
import {
  assertNoSymlinkSegments,
  EXCLUDED_REPO_SKILL_DIRS,
  homeCommand,
  readRegularFileBounded,
  sha256,
  shellQuote,
} from './util.mjs';

export const URL_LIMIT = 7_500;
export const MAX_PROPOSAL_CHARS = 60_000;
export const ISSUE_NEW_URL = 'https://github.com/garrytan/gskills/issues/new';
export const SECURITY_ADVISORY_URL = 'https://github.com/garrytan/gskills/security/advisories/new';
export const ISSUE_TEMPLATE_NAME = 'skill-proposal.yml';

// MANAGED_MIRROR_ROOTS and isManagedMirrorGroup are shared from reconcile-status.mjs.
const KNOWN_HARNESS_ID_RE = /^[a-z0-9-]+$/;
const SECURITY_PROSE_RE = /\b(?:cve-\d{4}-\d+|0-?day|zero-?day|vulnerability|vuln\b|exploit(?:able|ation)?|rce\b|remote code execution|privilege escalation|ssrf\b|csrf\b|xss\b|sql injection|command injection|path traversal|sandbox escape|arbitrary code execution|credential leak|secret leak|security (?:bug|flaw|issue|hole|advisory|bypass|vulnerability))\b/i;
const OPT_OUT_UNVERIFIED_CODES = new Set([
  'private_dir_unreadable',
  'host_roots_corrupt',
  'mine_repo_unreadable',
  'mine_records_unreadable',
  'private_sources_unmapped',
]);

export const AGENT_DRAFTING_DISCLOSURE =
  'Your configured AI provider may process private skill content to draft this proposal. Nothing is published until you approve the exact text.';

const PRIVACY_BOUNDARY_NOTICE =
  'Privacy boundary: gskills propose ran mechanical offline checks (zero network calls) and cannot guarantee every domain-specific identifier was caught. Review every line before submitting this public GitHub issue.';

const PROPOSE_HELP =
  'Usage:\n' +
  '  gskills propose --list [--json]\n' +
  '  gskills propose <slug> [--from <skill-dir>] --summary "<what changed & why>" [--repro "<invented repro>"] [--dry-run] [--allow-diverged] [--ack-safety-review] [--security | --not-a-security-report] [--json]\n\n' +
  'Zero-network, privacy-firewalled upstream skill proposal drafter.\n' +
  'When drafting with an agent, your existing authorized agent uses its configured AI provider to extract the\n' +
  'reusable lesson; publishing is strictly separate. gskills propose itself makes zero network calls, runs\n' +
  'mechanical offline checks, stages a scrubbed local bundle under ~/.gskills/proposals/, and prints a clickable\n' +
  'prefilled GitHub Issue link (or paste_prepared with exit 0 when over 7,500 chars or on non-release installs).\n\n' +
  'Disclosure (agent-assisted drafting):\n' +
  '  ' + AGENT_DRAFTING_DISCLOSURE + '\n\n' +
  'Exits: 0 url_prepared/paste_prepared/list, 2 usage/ambiguous, 5 refused, 6 security confirmation, 7 stale mid-scan change, 1 error.';

const tryRealPath = (p) => { if (!p) return null; try { return fs.realpathSync(p); } catch { return null; } };
const lstatSafe = (p) => { try { return { ok: true, st: fs.lstatSync(p) }; } catch (e) { return e?.code === 'ENOENT' ? { ok: true, st: null } : { ok: false, st: null, code: e?.code ?? 'EACCES' }; } };
const proposalsDirOf = (paths) => path.join(paths.gskills, 'proposals');

function hasOptOutUnverifiedWarning(scan) {
  for (const w of scan?.warnings ?? []) {
    const c = String(w?.code ?? '');
    if (OPT_OUT_UNVERIFIED_CODES.has(c) || c.startsWith('host_keep_local_') || c.startsWith('private_sources_')) return true;
  }
  return false;
}

function sanitizeVersion(raw) {
  const s = String(raw ?? '').trim();
  return /^[A-Za-z0-9._+-]{1,64}$/.test(s) ? s : 'unknown';
}

function sanitizeCommit(raw) {
  const s = String(raw ?? '').trim();
  return /^[0-9a-f]{7,40}$/i.test(s) ? s : 'unknown';
}

function formatHarnessLabel(state) {
  const ids = Object.entries(state?.harnesses ?? {})
    .filter(([id, rec]) => KNOWN_HARNESS_ID_RE.test(id) && rec && rec.status !== 'failed')
    .map(([id]) => id)
    .sort();
  const base = ids.length ? ids.join(', ') : 'none';
  return base + ' (' + process.platform + ')';
}

function computeFence(text) {
  const runs = String(text ?? '').match(/`+/g) ?? [];
  let maxLen = 0;
  for (const r of runs) if (r.length > maxLen) maxLen = r.length;
  return '`'.repeat(Math.max(3, maxLen + 1));
}

function buildTitle(slug, summary) {
  const firstLine = String(summary ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? 'Update skill';
  const clipped = firstLine.length > 90 ? firstLine.slice(0, 87).trimEnd() + '...' : firstLine;
  return '[skill-proposal] ' + slug + ': ' + clipped;
}

function assertBracketsMatch(startBracket, paths, env) {
  const endBracket = takeScanBracket(paths);
  const changed = [
    startBracket.appReal !== endBracket.appReal && 'app',
    startBracket.manifestSha !== endBracket.manifestSha && 'manifest',
    startBracket.unfinished !== endBracket.unfinished && 'unfinished install',
  ].filter(Boolean);
  if (changed.length) {
    throw new GskillsError('GSKILLS_RECONCILE_STALE', 'The gskills install (' + changed.join(', ') + ') changed while gskills propose was running, so nothing was staged.', {
      side: 'none',
      retries: 1,
      exit: EXITS.stale,
      outcome: 'stale',
      recovery: 'Nothing was written or staged. Re-run gskills propose once the concurrent install or update finishes.',
      fix: 'Wait for the active install or update to finish, then re-run ' + homeCommand(paths, env, 'propose'),
      context: { changed },
    });
  }
}

function readManifestMap(paths) {
  const raw = readRegularFileBounded(paths.manifest, { maxBytes: 32 << 20, encoding: 'utf8' });
  if (!raw.ok) return new Map();
  try {
    const doc = JSON.parse(raw.text);
    return new Map((Array.isArray(doc?.skills) ? doc.skills : []).filter((s) => s && typeof s.name === 'string').map((s) => [s.name, s]));
  } catch {
    return new Map();
  }
}

function inspectProposalsDir(paths) {
  const dir = proposalsDirOf(paths);
  const res = lstatSafe(dir);
  if (!res.ok) return { status: 'unreadable', dir, code: res.code };
  if (!res.st) return { status: 'missing', dir };
  if (res.st.isSymbolicLink()) return { status: 'symlink', dir };
  if (!res.st.isDirectory()) return { status: 'not_directory', dir };
  return { status: 'ok', dir };
}

export function listStagedProposals(paths, env = process.env, { maxEntries = Infinity } = {}) {
  const insp = inspectProposalsDir(paths);
  if (insp.status === 'missing') {
    return { schema_version: 1, outcome: 'success', exit_code: EXITS.success, proposals: [], warnings: [] };
  }
  if (insp.status !== 'ok') {
    throw new GskillsError('GSKILLS_PROPOSE_BUNDLE_WRITE_FAILED', 'Cannot read ' + insp.dir + ' (' + insp.status + '); expected a plain directory.', {
      side: 'none',
      fix: 'Replace or remove the invalid ' + shellQuote(insp.dir) + ' entry and retry.',
      context: { path: insp.dir, reason: insp.status },
    });
  }
  const manifestByName = readManifestMap(paths);
  const snapCache = new Map();
  const proposals = [];
  const warnings = [];
  let entries = [];
  try {
    entries = fs.readdirSync(insp.dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch (e) {
    throw new GskillsError('GSKILLS_PROPOSE_BUNDLE_WRITE_FAILED', 'Could not list staged proposals in ' + insp.dir + '.', {
      cause: e,
      side: 'none',
      fix: 'Check permissions on ' + shellQuote(insp.dir) + ' and retry.',
    });
  }
  let scanned = 0;
  for (const ent of entries) {
    if (ent.name.startsWith('.tmp-')) continue;
    if (++scanned > maxEntries) break;
    const entryDir = path.join(insp.dir, ent.name);
    const st = lstatSafe(entryDir);
    if (!st.ok || !st.st || st.st.isSymbolicLink() || !st.st.isDirectory()) {
      warnings.push({ path: entryDir, reason: st.st?.isSymbolicLink() ? 'symlink_skipped' : 'not_a_bundle_dir' });
      continue;
    }
    const bundlePath = path.join(entryDir, 'bundle.json');
    const raw = readRegularFileBounded(bundlePath, { maxBytes: 1 << 20, encoding: 'utf8' });
    if (!raw.ok) {
      warnings.push({ path: bundlePath, reason: raw.reason });
      continue;
    }
    let doc;
    try {
      doc = JSON.parse(raw.text);
    } catch {
      warnings.push({ path: bundlePath, reason: 'invalid_json' });
      continue;
    }
    if (!doc || typeof doc !== 'object' || typeof doc.slug !== 'string' || !validSkillName(doc.slug) || typeof doc.content_digest !== 'string') {
      warnings.push({ path: bundlePath, reason: 'invalid_bundle_shape' });
      continue;
    }
    const upstreamDigest = manifestByName.get(doc.slug)?.distribution_digest ?? null;
    const stagedUpstream = doc.upstream_digest ?? doc.base_digest ?? null;
    const copyPath = typeof doc.source_path === 'string' && doc.source_path ? doc.source_path : path.join(paths.skills, doc.slug);
    let copySnap = snapCache.get(copyPath);
    if (!copySnap) { copySnap = readSkillSnapshot(copyPath); snapCache.set(copyPath, copySnap); }
    const copyDigest = copySnap.ok ? copySnap.digest : null;
    const stagedCopyDigest = typeof doc.copy_digest === 'string' ? doc.copy_digest : null;
    const upstreamUpdated = Boolean(upstreamDigest && stagedUpstream && upstreamDigest !== stagedUpstream);
    const converged = Boolean(upstreamDigest && copyDigest && copyDigest === upstreamDigest);
    const needsReconcile = Boolean(upstreamUpdated && copyDigest && !converged);
    const localCopyChanged = Boolean(stagedCopyDigest && copyDigest && copyDigest !== stagedCopyDigest && !converged);
    const rootKind = doc.root_kind ?? 'unknown';
    const fromSuffix = rootKind !== 'installed' && copyPath ? ' --from ' + shellQuote(copyPath) : '';
    const nextAction = needsReconcile
      ? homeCommand(paths, env, 'reconcile status ' + shellQuote(doc.slug) + ' --diff' + fromSuffix)
      : localCopyChanged
        ? homeCommand(paths, env, 'propose ' + shellQuote(doc.slug) + fromSuffix + ' --summary "Describe updated change"')
        : null;
    proposals.push({
      slug: doc.slug,
      bundle_dir: entryDir,
      proposal_path: path.join(entryDir, 'proposal.md'),
      patch_path: path.join(entryDir, 'patch.diff'),
      content_digest: doc.content_digest,
      copy_digest: stagedCopyDigest,
      base_digest: doc.base_digest ?? null,
      upstream_digest: stagedUpstream,
      base_status: doc.base_status ?? 'unknown',
      root_kind: rootKind,
      source_path: copyPath,
      created_at: doc.created_at ?? null,
      upstream_updated: upstreamUpdated,
      local_copy_changed: localCopyChanged,
      converged,
      needs_reconcile: needsReconcile,
      ...(nextAction ? { next_action: nextAction } : {}),
    });
  }
  proposals.sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')) || a.slug.localeCompare(b.slug));
  return { schema_version: 1, outcome: 'success', exit_code: EXITS.success, proposals, warnings };
}

// Decoupled 1-line steady-state summary routed from cli.mjs after status/sync.
// Reads ~/.gskills/proposals/*/bundle.json directly (never filed.json) and clears
// convergence hints automatically once copy.digest === upstream.digest.
export function summarizeStagedProposals(paths, env = process.env) {
  try {
    const insp = inspectProposalsDir(paths);
    if (insp.status !== 'ok') return { count: 0, proposals: [], convergence_hints: [], line: null };
    const listed = listStagedProposals(paths, env, { maxEntries: 50 });
    if (!listed.proposals.length) return { count: 0, proposals: [], convergence_hints: [], line: null };
    const latestBySlug = new Map();
    for (const p of listed.proposals) {
      if (!latestBySlug.has(p.slug)) latestBySlug.set(p.slug, p);
    }
    const hintProposals = [];
    for (const p of latestBySlug.values()) {
      if (p.needs_reconcile) hintProposals.push(p);
    }
    hintProposals.sort((a, b) => a.slug.localeCompare(b.slug));
    const hints = hintProposals.map((p) => p.slug);
    const count = listed.proposals.length;
    const listCmd = homeCommand(paths, env, 'propose --list');
    const firstAction = hintProposals[0]?.next_action ?? (hints[0] ? homeCommand(paths, env, 'reconcile status ' + shellQuote(hints[0]) + ' --diff') : '');
    const line = hints.length
      ? 'proposals: ' + count + ' staged; upstream changed for ' + hints.join(', ') + ' — run ' + firstAction + ' or ' + listCmd
      : 'proposals: ' + count + ' staged (' + listCmd + ')';
    return { count, proposals: listed.proposals.map((p) => ({ slug: p.slug, content_digest: p.content_digest, needs_reconcile: p.needs_reconcile, converged: p.converged })), convergence_hints: hints, line };
  } catch {
    return { count: 0, proposals: [], convergence_hints: [], line: null };
  }
}

function stageBundleAtomically(paths, { slug, contentDigest, proposalMd, patchDiff, bundleMeta }) {
  const proposalsDir = proposalsDirOf(paths);
  const insp = inspectProposalsDir(paths);
  if (insp.status === 'symlink' || insp.status === 'not_directory' || insp.status === 'unreadable') {
    throw new GskillsError('GSKILLS_PROPOSE_BUNDLE_WRITE_FAILED', 'Refusing to stage proposal under ' + proposalsDir + ' (' + insp.status + ').', {
      side: 'none',
      fix: 'Ensure ' + shellQuote(proposalsDir) + ' is a plain user-owned directory (not a symbolic link) and retry.',
      context: { path: proposalsDir, reason: insp.status },
    });
  }
  try {
    assertNoSymlinkSegments(paths.gskills, proposalsDir);
  } catch (err) {
    throw new GskillsError('GSKILLS_PROPOSE_BUNDLE_WRITE_FAILED', 'Refusing symbolic link segment in ' + proposalsDir + '.', {
      cause: err,
      side: 'none',
      fix: 'Ensure ' + shellQuote(proposalsDir) + ' and its parents under ' + shellQuote(paths.gskills) + ' contain no symbolic links.',
    });
  }
  try {
    if (insp.status === 'missing') fs.mkdirSync(proposalsDir, { recursive: true, mode: 0o700 });
    const postDir = lstatSafe(proposalsDir);
    if (!postDir.ok || !postDir.st || postDir.st.isSymbolicLink() || !postDir.st.isDirectory()) {
      throw new Error('proposals directory is not a plain directory');
    }
    try { fs.chmodSync(proposalsDir, 0o700); } catch {}
  } catch (err) {
    throw new GskillsError('GSKILLS_PROPOSE_BUNDLE_WRITE_FAILED', 'Could not prepare ' + proposalsDir + ' for staging.', {
      cause: err,
      side: 'none',
      fix: 'Check directory permissions on ' + shellQuote(proposalsDir) + ' and retry.',
    });
  }

  const shortDigest = contentDigest.slice(0, 12);
  const finalDir = path.join(proposalsDir, slug + '-' + shortDigest);
  const tmpDir = path.join(proposalsDir, '.tmp-' + slug + '-' + process.pid + '-' + randomBytes(4).toString('hex'));
  try {
    fs.mkdirSync(tmpDir, { mode: 0o700 });
    try { fs.chmodSync(tmpDir, 0o700); } catch {}
    const writeStrict = (name, body) => {
      const p = path.join(tmpDir, name);
      fs.writeFileSync(p, body, { flag: 'wx', mode: 0o600 });
      try { fs.chmodSync(p, 0o600); } catch {}
    };
    writeStrict('proposal.md', proposalMd);
    writeStrict('patch.diff', patchDiff);
    writeStrict('bundle.json', JSON.stringify(bundleMeta, null, 2) + '\n');
    const isMatchingBundle = () => {
      const ex = lstatSafe(finalDir);
      if (!ex.ok || !ex.st || ex.st.isSymbolicLink() || !ex.st.isDirectory()) return false;
      const prevBundle = readRegularFileBounded(path.join(finalDir, 'bundle.json'), { maxBytes: 1 << 20, encoding: 'utf8' });
      const prevMd = readRegularFileBounded(path.join(finalDir, 'proposal.md'), { maxBytes: 1 << 20, encoding: 'utf8' });
      const prevDiff = readRegularFileBounded(path.join(finalDir, 'patch.diff'), { maxBytes: 1 << 20, encoding: 'utf8' });
      if (!prevBundle.ok || !prevMd.ok || !prevDiff.ok) return false;
      if (prevMd.text !== proposalMd || prevDiff.text !== patchDiff) return false;
      let prev = null;
      try { prev = JSON.parse(prevBundle.text); } catch { return false; }
      if (!prev || prev.content_digest !== contentDigest || prev.slug !== bundleMeta.slug) return false;
      const metaMatches = prev.source_path === bundleMeta.source_path
        && prev.root_kind === bundleMeta.root_kind
        && prev.copy_digest === bundleMeta.copy_digest
        && prev.upstream_digest === bundleMeta.upstream_digest
        && prev.base_digest === bundleMeta.base_digest;
      if (!metaMatches) {
        fs.renameSync(path.join(tmpDir, 'bundle.json'), path.join(finalDir, 'bundle.json'));
      }
      return true;
    };
    const existing = lstatSafe(finalDir);
    if (existing.ok && existing.st) {
      if (isMatchingBundle()) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        return finalDir;
      }
      throw new Error('conflicting directory exists at ' + finalDir);
    }
    try {
      fs.renameSync(tmpDir, finalDir);
      return finalDir;
    } catch (renameErr) {
      if ((renameErr?.code === 'EEXIST' || renameErr?.code === 'ENOTEMPTY' || renameErr?.code === 'EACCES') && isMatchingBundle()) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        return finalDir;
      }
      throw renameErr;
    }
  } catch (err) {
    let cleanupFailed = false;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { cleanupFailed = true; }
    throw new GskillsError('GSKILLS_PROPOSE_BUNDLE_WRITE_FAILED', 'Failed to atomically stage proposal bundle at ' + finalDir + '.', {
      cause: err,
      side: cleanupFailed ? 'partial' : 'none',
      fix: 'Inspect or remove ' + shellQuote(finalDir) + ' and check permissions under ' + shellQuote(proposalsDir) + ', then retry.',
      context: { path: finalDir },
    });
  }
}

export function proposeSkill(paths, env = process.env, opts = {}) {
  const {
    slug,
    from = null,
    summary,
    repro = '',
    dryRun = false,
    allowDiverged = false,
    ackSafetyReview = false,
    notASecurityReport = false,
    _afterStartHook = null,
  } = opts;

  if (!validSkillName(slug)) {
    throw new GskillsError('GSKILLS_USAGE', '"' + slug + '" is not a valid skill name.', {
      side: 'none',
      fix: 'Pass a lowercase kebab-case skill slug.',
    });
  }

  const startBracket = takeScanBracket(paths);
  const coherence = verifyInstallCoherence(paths, env);
  if (typeof _afterStartHook === 'function') _afterStartHook();
  if (!coherence.install_coherent) {
    assertBracketsMatch(startBracket, paths, env);
    throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Cannot verify installed upstream baseline (' + coherence.coherence_reason + ').', {
      side: 'none',
      retries: coherence.retries_safe,
      fix: coherence.coherence_next_action,
      context: { coherence_reason: coherence.coherence_reason, retries_safe: coherence.retries_safe },
    });
  }

  const scan = reconcileStatus(paths, env, { skill: slug, from });
  assertBracketsMatch(startBracket, paths, env);
  if (!scan.install_coherent) {
    throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Cannot verify installed upstream baseline (' + scan.coherence_reason + ').', {
      side: 'none',
      fix: scan.coherence_next_action,
      context: { coherence_reason: scan.coherence_reason },
    });
  }

  const optOutsUnverified = hasOptOutUnverifiedWarning(scan);
  const rows = scan.skills ?? [];
  if (!rows.length) {
    if (isLockedUpstreamGbrainSkill(slug)) {
      throw new GskillsError('GSKILLS_PROPOSE_LOCKED_UPSTREAM', 'Skill "' + slug + '" is maintained upstream in GBrain, not garrytan/gskills.', {
        side: 'none',
        fix: 'Report upstream at ' + GBRAIN_ISSUES_URL,
        context: { slug, upstream_url: GBRAIN_ISSUES_URL },
      });
    }
    if (!scan.complete) {
      throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Skill "' + slug + '" was not found and the scan was incomplete (' + scan.unread_roots.length + ' unread root(s)).', {
        side: 'none',
        fix: homeCommand(paths, env, 'reconcile status'),
        context: { slug, unread_roots: scan.unread_roots },
      });
    }
    const inCatalog = (coherence.manifest?.skills ?? []).some((s) => s?.name === slug);
    if (!inCatalog) {
      throw new GskillsError('GSKILLS_PROPOSE_NOT_UPSTREAM', 'Skill "' + slug + '" is not in the installed gskills catalog.', {
        side: 'none',
        fix: homeCommand(paths, env, 'reconcile status'),
        context: { slug },
      });
    }
    throw new GskillsError('GSKILLS_PROPOSE_NO_CHANGES', 'No local copy of "' + slug + '" was found to propose.', {
      side: 'none',
      fix: homeCommand(paths, env, 'reconcile status'),
      context: { slug },
    });
  }

  const differing = rows.filter((r) => r.state !== 'in_sync');
  if (!differing.length) {
    if (rows[0].locked_upstream) {
      throw new GskillsError('GSKILLS_PROPOSE_LOCKED_UPSTREAM', 'Skill "' + slug + '" is maintained upstream in GBrain, not garrytan/gskills.', {
        side: 'none',
        fix: 'Report upstream at ' + GBRAIN_ISSUES_URL,
        context: { slug, upstream_url: GBRAIN_ISSUES_URL },
      });
    }
    if (rows.some((r) => r.kept_local_or_excluded) || optOutsUnverified) {
      throw new GskillsError('GSKILLS_PROPOSE_KEPT_LOCAL', 'Skill "' + slug + '" is kept local or excluded from upstream sharing.', {
        side: 'none',
        fix: 'Keep it local-only, or remove its local-only/exclude opt-out before proposing.',
        context: { slug, opt_outs_unverified: optOutsUnverified },
      });
    }
    throw new GskillsError('GSKILLS_PROPOSE_NO_CHANGES', 'Skill "' + slug + '" is already in sync with verified upstream.', {
      side: 'none',
      fix: 'Edit the local copy first, or inspect status with ' + homeCommand(paths, env, 'reconcile status ' + shellQuote(slug)),
      context: { slug, state: 'in_sync' },
    });
  }

  if (!from && differing.length > 1 && !isManagedMirrorGroup(differing)) {
    const copyPaths = differing.map((r) => r.path);
    throw new GskillsError('GSKILLS_PROPOSE_AMBIGUOUS_COPY', 'Found ' + differing.length + ' differing copies of "' + slug + '"; pass --from <skill-dir> to pick one.', {
      side: 'none',
      fix: homeCommand(paths, env, 'propose ' + shellQuote(slug) + ' --from ' + shellQuote(copyPaths[0]) + " --summary '<your summary>'"),
      context: { slug, copies: copyPaths },
    });
  }

  const target = differing.find((r) => r.root_kind === 'installed') ?? differing[0];
  if (target.locked_upstream) {
    throw new GskillsError('GSKILLS_PROPOSE_LOCKED_UPSTREAM', 'Skill "' + slug + '" is maintained upstream in GBrain, not garrytan/gskills.', {
      side: 'none',
      fix: 'Report upstream at ' + GBRAIN_ISSUES_URL,
      context: { slug, upstream_url: GBRAIN_ISSUES_URL },
    });
  }
  if (target.kept_local_or_excluded || optOutsUnverified || target.non_proposable_reason === 'privacy_opt_outs_unverified') {
    throw new GskillsError('GSKILLS_PROPOSE_KEPT_LOCAL', optOutsUnverified ? 'Could not verify local-only/exclude privacy opt-outs; refusing to propose "' + slug + '".' : 'Skill "' + slug + '" is kept local or excluded from upstream sharing.', {
      side: 'none',
      fix: optOutsUnverified ? 'Inspect and repair metadata under ~/.gskills/private/ or ~/.gskills/mine, then re-run ' + homeCommand(paths, env, 'reconcile status') : 'Keep it local-only, or remove its local-only/exclude opt-out before proposing.',
      context: { slug, opt_outs_unverified: optOutsUnverified },
    });
  }
  if (target.state === 'untracked_local') {
    throw new GskillsError('GSKILLS_PROPOSE_NOT_UPSTREAM', 'Skill "' + slug + '" is an untracked local skill, not part of the installed gskills catalog.', {
      side: 'none',
      fix: 'Open a new-skill design issue directly in garrytan/gskills instead.',
      context: { slug, state: target.state },
    });
  }
  if (target.state === 'broken_or_symlinked') {
    throw new GskillsError('GSKILLS_PROPOSE_INVALID_COPY', 'Skill copy for "' + slug + '" cannot be proposed (' + (target.non_proposable_reason ?? 'broken_or_symlinked') + ').', {
      side: 'none',
      fix: 'Repair the local skill folder (' + (target.non_proposable_reason ?? 'broken') + ') and retry.',
      context: { slug, reason: target.non_proposable_reason ?? 'broken_or_symlinked' },
    });
  }
  if (!target.upstream_verified) {
    throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Installed upstream copy of "' + slug + '" did not match the verified release manifest.', {
      side: 'none',
      fix: homeCommand(paths, env, 'doctor'),
      context: { slug, reason: 'upstream_unverified' },
    });
  }
  if (target.state === 'upstream_ahead') {
    throw new GskillsError('GSKILLS_PROPOSE_DIVERGED', 'Local copy of "' + slug + '" is behind upstream and has no new local edits to propose.', {
      side: 'none',
      fix: homeCommand(paths, env, 'sync'),
      context: { slug, state: target.state, base_status: target.base_status },
    });
  }
  if (target.state === 'diverged' && !allowDiverged) {
    const fromFlag = target.root_kind !== 'installed' ? ' --from ' + shellQuote(target.path) : '';
    throw new GskillsError('GSKILLS_PROPOSE_DIVERGED', 'Skill "' + slug + '" has diverged from upstream (' + (target.non_proposable_reason ?? 'diverged') + '); proposing directly could revert newer upstream changes.', {
      side: 'none',
      fix: 'Review ' + homeCommand(paths, env, 'reconcile status ' + shellQuote(slug) + ' --diff' + fromFlag) + ', or re-run with --allow-diverged to proceed with a warning banner.',
      context: { slug, state: target.state, base_status: target.base_status, reason: target.non_proposable_reason },
    });
  }

  const appReal = tryRealPath(paths.app);
  if (!appReal) {
    throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Installed runtime directory ' + paths.app + ' could not be resolved.', {
      side: 'none',
      fix: homeCommand(paths, env, 'doctor'),
    });
  }
  const upstreamDir = path.join(appReal, 'skills', slug);
  const managedRootsReal = [tryRealPath(paths.skills), tryRealPath(path.join(appReal, 'skills'))].filter(Boolean);
  const copyManaged = (target.root_kind === 'explicit-from' || target.root_kind === 'installed') ? [] : managedRootsReal;
  const upstreamSnap = readSkillSnapshot(upstreamDir, { loadText: true, excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS });
  const rawSnap = readSkillSnapshot(target.path, { loadText: true, managedRootsReal: copyManaged, slug });
  if (!upstreamSnap.ok || upstreamSnap.digest !== target.upstream_digest || rawSnap.skipped_managed_pointer || !rawSnap.ok || rawSnap.digest !== target.digest) {
    throw new GskillsError('GSKILLS_RECONCILE_STALE', 'Skill files changed while gskills propose was reading them, so nothing was staged.', {
      side: 'none',
      retries: 1,
      exit: EXITS.stale,
      outcome: 'stale',
      fix: 'Re-run ' + homeCommand(paths, env, 'propose ' + shellQuote(slug)),
      context: { changed: ['skill_tree'] },
    });
  }

  const copySnap = underOwnName(rawSnap, slug);
  const diffable = evaluateDiffability(upstreamSnap, copySnap, slug);
  if (!diffable.ok) {
    if (diffable.reason === 'whitespace_or_eol_only') {
      throw new GskillsError('GSKILLS_PROPOSE_NO_CHANGES', 'Skill "' + slug + '" differs only in line endings or trailing whitespace.', {
        side: 'none',
        fix: 'Make a substantive text edit before proposing.',
        context: { slug, reason: diffable.reason },
      });
    }
    if (diffable.reason === 'diff_too_large') {
      throw new GskillsError('GSKILLS_PROPOSE_TOO_LARGE', 'Changes to "' + slug + '" exceed proposal size caps (48 KiB per changed text file, 52,000-char diff).', {
        side: 'none',
        fix: 'Split or trim the edits so every changed file is <= 48 KiB and the diff is <= 52,000 characters.',
        context: { slug, reason: diffable.reason },
      });
    }
    if (diffable.reason === 'upstream_unverified') {
      throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Upstream copy of "' + slug + '" could not be verified.', {
        side: 'none',
        fix: homeCommand(paths, env, 'doctor'),
        context: { slug, reason: diffable.reason },
      });
    }
    throw new GskillsError('GSKILLS_PROPOSE_INVALID_COPY', 'Skill copy for "' + slug + '" is not diffable (' + diffable.reason + ').', {
      side: 'none',
      fix: 'Fix the issue (' + diffable.reason + ') in the local skill folder and retry.',
      context: { slug, reason: diffable.reason },
    });
  }

  const cleanSummary = String(summary ?? '').trim();
  const cleanRepro = String(repro ?? '').trim();
  if (!notASecurityReport && SECURITY_PROSE_RE.test(cleanSummary + '\n' + cleanRepro)) {
    throw new GskillsError('GSKILLS_PROPOSE_SECURITY_CONFIRM', 'Your summary or reproduction text mentions security-vulnerability terms. Security bugs must not be filed in public issues.', {
      side: 'none',
      fix: 'Re-run with --security (redirects to ' + SECURITY_ADVISORY_URL + '), or pass --not-a-security-report if this is a normal public skill improvement.',
      context: { slug, advisory_url: SECURITY_ADVISORY_URL },
    });
  }

  const denylistRes = loadRedactionDenylist(paths.gskills);
  if (!denylistRes.ok) {
    const fix = denylistRes.reason === 'denylist_permissions'
      ? 'chmod 600 ' + shellQuote(denylistRes.path)
      : denylistRes.reason === 'denylist_symlink'
        ? (denylistRes.path === path.join(paths.gskills, 'private')
          ? 'Replace symbolic link or non-directory at ' + shellQuote(denylistRes.path) + ' with a 0700 directory (or remove it) and retry.'
          : 'Replace symbolic link at ' + shellQuote(denylistRes.path) + ' with a regular 0600 file (or remove it) and retry.')
        : 'Check permissions and size of ' + shellQuote(denylistRes.path) + ' (<= 256 KiB, regular 0600 file) and retry.';
    throw new GskillsError('GSKILLS_PROPOSE_PRIVACY_BLOCKED', 'Refused to load private redaction denylist (' + denylistRes.reason + ').', {
      side: 'none',
      fix,
      context: { reason: denylistRes.reason, path: denylistRes.path },
    });
  }
  const denylist = denylistRes.terms;
  const denylistNormalized = normalizeDenylist(denylist);

  // Deterministic filename redaction map so secret-bearing filenames are never echoed.
  const redactedFileMap = new Map();
  let redactedFileCounter = 0;
  const privacyFindings = [];
  const maskFile = (rel) => {
    if (!rel) return '<unknown>';
    return redactedFileMap.get(rel) ?? rel;
  };
  const allCandidatePaths = [...new Set([...diffable.diff.files.map((f) => f.path), ...Object.keys(copySnap.files)])].sort();
  for (const rel of allCandidatePaths) {
    const fnScan = scanProposalFilename(rel, { denylist, denylistNormalized });
    if (!fnScan.ok) {
      const alias = '[redacted-file-#' + (++redactedFileCounter) + ']';
      redactedFileMap.set(rel, alias);
      for (const h of fnScan.findings) {
        privacyFindings.push({ file: alias, line: 0, kind: h.kind, label: h.label });
      }
    }
  }

  const title = buildTitle(slug, cleanSummary);
  for (const [labelName, text] of [['<title>', title], ['<summary>', cleanSummary], ...(cleanRepro ? [['<repro>', cleanRepro]] : [])]) {
    const res = scanProposalText(text, { denylist, denylistNormalized, file: labelName, stripLeadingBom: false });
    if (!res.ok) privacyFindings.push(...res.findings);
  }

  const scanContiguousBlock = (displayFile, entries) => {
    if (!entries.length) return;
    const blockText = entries.map((e) => e.text).join('\n');
    const r = scanProposalText(blockText, { denylist, denylistNormalized, file: displayFile, stripLeadingBom: entries[0].stripBom });
    if (!r.ok) {
      for (const h of r.findings) {
        const entry = entries[Math.max(0, Math.min(entries.length - 1, (h.line || 1) - 1))];
        privacyFindings.push({ file: displayFile, line: entry.line, kind: h.kind, label: h.label });
      }
    }
  };

  const publicRelease = isVerifiedPublicRelease(coherence.receipt);
  if (publicRelease) {
    for (const fd of diffable.diff.files) {
      const displayFile = maskFile(fd.path);
      if (fd.status === 'added') {
        const addedBuf = Buffer.from(copySnap.files[fd.path]?.text ?? '', 'utf8');
        const byteScan = scanProposalBytes(displayFile, addedBuf, { denylist, denylistNormalized });
        if (!byteScan.ok) privacyFindings.push(...byteScan.findings);
      } else if (fd.status === 'modified') {
        const fullModifiedText = copySnap.files[fd.path]?.text ?? '';
        if (PROPOSAL_DIGEST_MARKER_RE.test(fullModifiedText)) {
          const m = PROPOSAL_DIGEST_MARKER_RE.exec(fullModifiedText);
          const lineNum = m ? fullModifiedText.slice(0, m.index).split(/\r?\n/).length : 1;
          privacyFindings.push({ file: displayFile, line: lineNum, kind: 'digest-marker-spoof', label: 'a reserved gskills proposal digest marker' });
        }
        let run = [];
        for (const a of fd.added) {
          if (run.length && a.line !== run[run.length - 1].line + 1) {
            scanContiguousBlock(displayFile, run);
            run = [];
          }
          run.push({ line: a.line, text: a.text, stripBom: a.line === 1 });
        }
        scanContiguousBlock(displayFile, run);
      }
    }
  } else {
    // Non-release / derived / fork install: scan EVERY structured hunk line (added, context, removed)
    // in contiguous same-prefix blocks, check upstream digest-marker spans
    // overlapping removed/context lines, plus all snapshot bytes of added/modified files (zero TOCTOU re-reads).
    for (const fd of diffable.diff.files) {
      const displayFile = maskFile(fd.path);
      const touchedALines = new Set();
      let lineCursor = 0;
      for (const hunk of (fd.hunks ?? [])) {
        let aLine = hunk.aStart || 1;
        let bLine = hunk.bStart || 1;
        let runPrefix = null;
        let run = [];
        for (const hl of (hunk.lines ?? [])) {
          lineCursor++;
          const prefix = hl[0];
          const isFileLine1 = prefix === '-' ? aLine === 1 : prefix === '+' ? bLine === 1 : (aLine === 1 || bLine === 1);
          if (prefix === ' ' || prefix === '-') {
            touchedALines.add(aLine);
            aLine++;
          }
          if (prefix === ' ' || prefix === '+') bLine++;
          const inner = hl.length > 0 ? hl.slice(1) : '';
          if (run.length && prefix !== runPrefix) {
            scanContiguousBlock(displayFile, run);
            run = [];
          }
          runPrefix = prefix;
          run.push({ line: lineCursor, text: inner, stripBom: isFileLine1 });
        }
        scanContiguousBlock(displayFile, run);
      }
      if (fd.status !== 'added') {
        const upstreamText = upstreamSnap.files[fd.path]?.text ?? '';
        for (const dm of upstreamText.matchAll(new RegExp(PROPOSAL_DIGEST_MARKER_RE.source, 'gi'))) {
          const dmLine = upstreamText.slice(0, dm.index).split(/\r?\n/).length;
          if (fd.status === 'removed' || touchedALines.has(dmLine)) {
            privacyFindings.push({ file: displayFile, line: dmLine, kind: 'digest-marker-spoof', label: 'a reserved gskills proposal digest marker' });
          }
        }
      }
      if (fd.status !== 'removed') {
        const snapBuf = Buffer.from(copySnap.files[fd.path]?.text ?? '', 'utf8');
        const byteScan = scanProposalBytes(displayFile, snapBuf, { denylist, denylistNormalized });
        if (!byteScan.ok) privacyFindings.push(...byteScan.findings);
      }
    }
  }

  if (privacyFindings.length) {
    const dedup = [];
    const seenKey = new Set();
    for (const f of privacyFindings) {
      const k = f.file + ':' + f.line + ':' + f.kind;
      if (seenKey.has(k)) continue;
      seenKey.add(k);
      dedup.push({ file: f.file, line: f.line, kind: f.kind, label: f.label });
    }
    const summaryKinds = [...new Set(dedup.map((f) => f.kind))].join(', ');
    throw new GskillsError('GSKILLS_PROPOSE_PRIVACY_BLOCKED', 'Outbound firewall blocked "' + slug + '" (' + dedup.length + ' finding(s): ' + summaryKinds + '). Matched text is never printed.', {
      side: 'none',
      fix: 'Remove or replace the flagged lines/filenames with synthetic values, then re-run ' + homeCommand(paths, env, 'propose ' + shellQuote(slug)),
      context: { slug, findings: dedup },
    });
  }

  // In-memory Layer-1 safety-diff audit over filtered UTF-8 maps (never raw dir paths, never .git/ or upstream repo evals/).
  const baseTextMap = Object.create(null);
  for (const [rel, f] of Object.entries(upstreamSnap.files)) {
    if (!f.binary && typeof f.text === 'string') baseTextMap[rel] = f.text;
  }
  const candTextMap = Object.create(null);
  for (const [rel, f] of Object.entries(copySnap.files)) {
    if (!f.binary && typeof f.text === 'string') candTextMap[rel] = f.text;
  }
  let layer1;
  try {
    layer1 = auditLayer1(baseTextMap, candTextMap);
  } catch (err) {
    if (err instanceof GateError || err?.name === 'GateError') {
      throw new GskillsError('GSKILLS_PROPOSE_INVALID_COPY', 'Safety-diff check rejected skill copy for "' + slug + '".', {
        cause: err,
        side: 'none',
        fix: 'Verify the local skill files are valid UTF-8 text within limits and retry.',
        context: { slug },
      });
    }
    throw err;
  }

  // Map using real auditLayer1 fields { rule, category, kind, file, lines } and ALWAYS strip raw detail.
  // Keep auditLayer1's exfiltration/secret_added active alongside hidden_instruction as a hard block.
  const mappedLayer1 = (layer1?.findings ?? []).map((f) => ({
    rule: f.rule,
    category: f.category,
    kind: f.kind,
    file: maskFile(f.file),
    lines: Array.isArray(f.lines) ? f.lines : [],
  }));
  const isHardLayer1 = (f) => f.category === 'hidden_instruction' || f.rule === 'exfiltration/secret_added';
  const hardLayer1 = mappedLayer1.filter(isHardLayer1);
  if (hardLayer1.length) {
    throw new GskillsError('GSKILLS_PROPOSE_PRIVACY_BLOCKED', 'Outbound safety gate blocked restricted content in "' + slug + '" (' + [...new Set(hardLayer1.map((f) => f.rule))].join(', ') + ').', {
      side: 'none',
      fix: 'Remove secrets, hidden/bidi characters, or comment directives and retry.',
      context: { slug, findings: hardLayer1 },
    });
  }
  const advisoryLayer1 = mappedLayer1.filter((f) => !isHardLayer1(f));
  if (advisoryLayer1.length && !ackSafetyReview) {
    const fromFlag = target.root_kind !== 'installed' ? ' --from ' + shellQuote(target.path) : '';
    const divFlag = allowDiverged ? ' --allow-diverged' : '';
    const reproFlag = cleanRepro ? ' --repro ' + shellQuote(cleanRepro) : '';
    const notSecFlag = notASecurityReport ? ' --not-a-security-report' : '';
    const dryFlag = dryRun ? ' --dry-run' : '';
    throw new GskillsError('GSKILLS_PROPOSE_SAFETY_BLOCKED', 'Safety-diff check flagged ' + advisoryLayer1.length + ' advisory rule(s) in "' + slug + '" (' + [...new Set(advisoryLayer1.map((f) => f.rule))].join(', ') + ').', {
      side: 'none',
      fix: 'Review the flagged rules and re-run with --ack-safety-review if intentional: ' + homeCommand(paths, env, 'propose ' + shellQuote(slug) + fromFlag + divFlag + ' --summary ' + shellQuote(cleanSummary) + reproFlag + notSecFlag + dryFlag + ' --ack-safety-review'),
      context: { slug, findings: advisoryLayer1 },
    });
  }

  const ackedSafetyRules = advisoryLayer1.length ? [...new Set(advisoryLayer1.map((f) => f.rule))].sort() : [];
  const gskillsVersion = sanitizeVersion(coherence.manifest?.version ?? coherence.receipt?.source?.tag ?? 'unknown');
  const rawCommit = coherence.receipt?.source?.manifest_origin === 'release'
    ? (coherence.receipt?.source?.release_commit ?? coherence.receipt?.source?.commit ?? coherence.manifest?.commit)
    : (coherence.receipt?.source?.commit ?? coherence.manifest?.commit);
  const releaseCommit = sanitizeCommit(rawCommit);
  const harnessLabel = formatHarnessLabel(coherence.state);
  const divergedWarning = allowDiverged && target.state === 'diverged';
  const divergedBanner = divergedWarning
    ? '> **Warning (may-revert-upstream):** Proposed with `--allow-diverged` (`base_status: ' + target.base_status + '`, reason: `' + (target.non_proposable_reason ?? 'diverged') + '`). Verify this diff does not revert newer upstream changes.\n\n'
    : '';

  const diffText = diffable.diff.text;
  const fence = computeFence(diffText);
  const fencedDiff = fence + 'diff\n' + diffText + (diffText.endsWith('\n') ? '' : '\n') + fence;
  const summaryLines = [cleanSummary];
  if (divergedWarning) {
    summaryLines.push('', 'Warning (may-revert-upstream): proposed with --allow-diverged (base_status: ' + target.base_status + ', reason: ' + (target.non_proposable_reason ?? 'diverged') + ').');
  }
  if (ackedSafetyRules.length) {
    summaryLines.push('', 'Safety review acknowledged (--ack-safety-review): ' + ackedSafetyRules.join(', '));
  }
  const summaryField = summaryLines.join('\n');
  const reproField = cleanRepro || 'No separate reproduction example provided.';

  const proposalBodyWithoutMarker = [
    '# ' + title,
    '',
    '- **Skill:** `' + slug + '`',
    '- **gskills version:** `' + gskillsVersion + '`',
    '- **Release commit:** `' + releaseCommit + '`',
    '- **Harness / OS:** `' + harnessLabel + '`',
    '- **Base status:** `' + target.base_status + '`',
    ...(publicRelease ? [] : ['- **Install origin:** non-release (`paste_prepared` only)']),
    ...(ackedSafetyRules.length ? ['- **Safety review acknowledged:** `' + ackedSafetyRules.join('`, `') + '`'] : []),
    '',
    '## What changed and why',
    '',
    summaryField,
    '',
    '## Invented reproduction or verification example',
    '',
    reproField,
    '',
    '## Unified diff',
    '',
    divergedBanner + fencedDiff,
    '',
    '> ' + PRIVACY_BOUNDARY_NOTICE,
  ].join('\n');

  const contentDigest = sha256(proposalBodyWithoutMarker);
  const digestMarker = '<!-- gskills-proposal-digest: ' + contentDigest + ' -->';
  const proposalMd = proposalBodyWithoutMarker + '\n\n' + digestMarker + '\n';

  if (proposalMd.length > MAX_PROPOSAL_CHARS) {
    throw new GskillsError('GSKILLS_PROPOSE_TOO_LARGE', 'Rendered proposal.md (' + proposalMd.length + ' chars) exceeds the ' + MAX_PROPOSAL_CHARS + '-char cap (below GitHub\'s 65,536-char issue limit).', {
      side: 'none',
      fix: 'Trim the diff or summary so the rendered proposal stays <= ' + MAX_PROPOSAL_CHARS + ' characters.',
      context: { slug, length: proposalMd.length, limit: MAX_PROPOSAL_CHARS },
    });
  }

  // Final defense-in-depth scan over rendered non-diff metadata & prose before staging or printing.
  for (const [labelName, text] of [['<metadata>', gskillsVersion + ' ' + releaseCommit + ' ' + harnessLabel], ['<title>', title], ['<summary>', summaryField], ['<repro>', reproField]]) {
    const finalCheck = scanProposalText(text, { denylist, file: labelName, stripLeadingBom: false });
    if (!finalCheck.ok) {
      throw new GskillsError('GSKILLS_PROPOSE_PRIVACY_BLOCKED', 'Final outbound check blocked sensitive data in ' + labelName + '.', {
        side: 'none',
        fix: 'Remove sensitive data from the proposal text and retry.',
        context: { slug, findings: finalCheck.findings },
      });
    }
  }

  const diffFieldForIssue = divergedBanner + fencedDiff + '\n\n' + digestMarker;
  const metaParams = {
    template: ISSUE_TEMPLATE_NAME,
    title,
    skill: slug,
    gskills_version: gskillsVersion,
    release_commit: releaseCommit,
    harness: harnessLabel,
    summary: summaryField,
    repro: reproField,
  };
  const fullUrl = ISSUE_NEW_URL + '?' + new URLSearchParams({ ...metaParams, diff: diffFieldForIssue }).toString();
  const formParams = { ...metaParams };
  const omittedFormFields = [];
  let issueFormUrl = ISSUE_NEW_URL + '?' + new URLSearchParams(formParams).toString();
  if (issueFormUrl.length > URL_LIMIT && formParams.repro) {
    delete formParams.repro;
    omittedFormFields.push('"Invented reproduction or verification example"');
    issueFormUrl = ISSUE_NEW_URL + '?' + new URLSearchParams(formParams).toString();
  }
  if (issueFormUrl.length > URL_LIMIT && formParams.summary) {
    delete formParams.summary;
    omittedFormFields.push('"What changed and why"');
    issueFormUrl = ISSUE_NEW_URL + '?' + new URLSearchParams(formParams).toString();
  }
  const urlPrepared = publicRelease && fullUrl.length <= URL_LIMIT;
  const status = urlPrepared ? 'url_prepared' : 'paste_prepared';
  const pasteReason = urlPrepared ? null : (!publicRelease ? 'non_release_install' : 'url_too_long');

  assertBracketsMatch(startBracket, paths, env);

  let proposalPath = null;
  let bundleDir = null;
  let patchPath = null;
  if (!dryRun) {
    bundleDir = stageBundleAtomically(paths, {
      slug,
      contentDigest,
      proposalMd,
      patchDiff: diffText + (diffText.endsWith('\n') ? '' : '\n'),
      bundleMeta: {
        schema_version: 1,
        slug,
        content_digest: contentDigest,
        base_digest: target.base_digest,
        upstream_digest: target.upstream_digest,
        copy_digest: target.digest,
        source_path: target.path,
        root_kind: target.root_kind,
        base_status: target.base_status,
        status,
        public_release: publicRelease,
        created_at: new Date().toISOString(),
      },
    });
    proposalPath = path.join(bundleDir, 'proposal.md');
    patchPath = path.join(bundleDir, 'patch.diff');
  }

  const pasteFieldsLabel = omittedFormFields.length
    ? omittedFormFields.join(', ') + ', and "Unified diff"'
    : '"Unified diff"';
  const pasteInstructions = status === 'paste_prepared' ? [
    '1. Open the metadata-prefilled issue form: ' + issueFormUrl,
    '2. Paste the corresponding sections from ' + (proposalPath ?? 'the printed proposal body above') + ' into ' + pasteFieldsLabel + '.',
    '3. Review every line for privacy, check the confirmation boxes, and click "Create".',
  ] : [];

  return {
    schema_version: 1,
    outcome: 'success',
    exit_code: EXITS.success,
    status,
    dry_run: Boolean(dryRun),
    slug,
    title,
    body: proposalMd,
    url: urlPrepared ? fullUrl : null,
    url_length: fullUrl.length,
    url_limit: URL_LIMIT,
    issue_form_url: issueFormUrl,
    paste_reason: pasteReason,
    paste_instructions: pasteInstructions,
    proposal_path: proposalPath,
    patch_path: patchPath,
    bundle_dir: bundleDir,
    content_digest: contentDigest,
    base_digest: target.base_digest,
    upstream_digest: target.upstream_digest,
    base_status: target.base_status,
    root_kind: target.root_kind,
    public_release: publicRelease,
    diverged_warning: divergedWarning,
    acked_safety_rules: ackedSafetyRules,
    agent_drafting_disclosure: AGENT_DRAFTING_DISCLOSURE,
    privacy_notice: PRIVACY_BOUNDARY_NOTICE,
    metadata: {
      skill: slug,
      gskills_version: gskillsVersion,
      release_commit: releaseCommit,
      harness: harnessLabel,
      base_status: target.base_status,
    },
  };
}

function parseProposeArgs(argv, paths, env) {
  const usage = (msg, fix = homeCommand(paths, env, 'propose --help')) => new GskillsError('GSKILLS_USAGE', msg, { side: 'none', fix });
  if (!argv.length) throw usage('gskills propose expects a <slug> or --list.', homeCommand(paths, env, 'propose --help'));
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') return { help: true };
  let list = false;
  let from = null;
  let summary = null;
  let repro = null;
  let dryRun = false;
  let allowDiverged = false;
  let ackSafetyReview = false;
  let security = false;
  let notASecurityReport = false;
  const positionals = [];

  const takeVal = (flag, inlineVal, nextVal) => {
    const v = inlineVal !== undefined ? inlineVal : nextVal;
    if (v === undefined || v === null || (inlineVal === undefined && v.startsWith('-'))) {
      throw usage(flag + ' requires a value.');
    }
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') continue;
    if (a === '--list') { list = true; continue; }
    if (a === '--dry-run') { dryRun = true; continue; }
    if (a === '--allow-diverged') { allowDiverged = true; continue; }
    if (a === '--ack-safety-review') { ackSafetyReview = true; continue; }
    if (a === '--security') { security = true; continue; }
    if (a === '--not-a-security-report') { notASecurityReport = true; continue; }
    if (a === '--from' || a.startsWith('--from=')) {
      if (from !== null) throw usage('--from may only be passed once.');
      from = a === '--from' ? takeVal('--from', undefined, argv[++i]) : takeVal('--from', a.slice(7));
      if (!from.trim()) throw usage('--from requires a non-empty path.');
      continue;
    }
    if (a === '--summary' || a.startsWith('--summary=')) {
      if (summary !== null) throw usage('--summary may only be passed once.');
      summary = a === '--summary' ? takeVal('--summary', undefined, argv[++i]) : takeVal('--summary', a.slice(10));
      continue;
    }
    if (a === '--repro' || a.startsWith('--repro=')) {
      if (repro !== null) throw usage('--repro may only be passed once.');
      repro = a === '--repro' ? takeVal('--repro', undefined, argv[++i]) : takeVal('--repro', a.slice(8));
      continue;
    }
    if (a.startsWith('-')) throw usage('Unknown option "' + a + '" for gskills propose.');
    positionals.push(a);
  }

  if (security && notASecurityReport) {
    throw usage('Cannot combine --security with --not-a-security-report.');
  }
  if (list) {
    if (positionals.length || from !== null || summary !== null || repro !== null || dryRun || allowDiverged || ackSafetyReview || security || notASecurityReport) {
      throw usage('--list cannot be combined with a skill slug or proposal drafting flags.', homeCommand(paths, env, 'propose --list'));
    }
    return { help: false, list: true };
  }
  if (security) {
    throw new GskillsError('GSKILLS_PROPOSE_SECURITY_REDIRECT', 'Security vulnerabilities must be reported privately, not via public skill proposals.', {
      side: 'none',
      fix: 'Open a private GitHub Security Advisory at ' + SECURITY_ADVISORY_URL,
      context: { advisory_url: SECURITY_ADVISORY_URL },
    });
  }
  if (!positionals.length) throw usage('gskills propose requires a <slug> name (or --list).', homeCommand(paths, env, 'propose <slug> --summary "Describe your change"'));
  if (positionals.length > 1) throw usage('Too many arguments to gskills propose.');
  const slug = positionals[0];
  if (!validSkillName(slug)) throw usage('"' + slug + '" is not a valid skill name.', 'Pass a lowercase kebab-case skill slug.');

  if (from !== null) {
    const absFrom = path.resolve(from);
    let st;
    try { st = fs.statSync(absFrom); } catch {
      throw usage('--from path "' + from + '" does not exist or cannot be opened.', 'Pass an existing skill folder containing SKILL.md.');
    }
    const smRes = lstatSafe(path.join(absFrom, 'SKILL.md'));
    if (!st.isDirectory() || !smRes.ok || !smRes.st) {
      throw usage('--from path "' + from + '" must be a readable skill directory containing SKILL.md.', 'Pass a single skill folder containing SKILL.md.');
    }
  }

  return { help: false, list: false, slug, from, summary, repro: repro ?? '', dryRun, allowDiverged, ackSafetyReview, notASecurityReport };
}

export async function proposeCommand(argv, { paths, env = process.env, json = false, log = (s) => process.stdout.write(s + '\n'), terminal = { isTTY: false, ask: null } } = {}) {
  let isReadOnly = argv.includes('--list') || argv.includes('--dry-run') || argv.includes('--help') || argv.includes('-h');
  try {
    const parsed = parseProposeArgs(argv, paths, env);
    if (parsed.help) { log(PROPOSE_HELP); return EXITS.success; }
    if (parsed.list) {
      isReadOnly = true;
      const res = listStagedProposals(paths, env);
      if (json) { log(JSON.stringify(res)); return res.exit_code; }
      if (!res.proposals.length) {
        log('No staged skill proposals under ' + proposalsDirOf(paths) + '.');
      } else {
        log('Staged skill proposals (' + res.proposals.length + '):');
        for (const p of res.proposals) {
          const badge = p.needs_reconcile
            ? ' [upstream updated — reconcile]'
            : p.local_copy_changed
              ? ' [local edit changed — re-stage & re-review]'
              : p.converged
                ? ' [converged]'
                : '';
          log('  ' + p.slug + '  ' + p.content_digest.slice(0, 12) + '  ' + p.proposal_path + badge);
          if (p.next_action) log('    next: ' + p.next_action);
        }
      }
      if (res.warnings?.length) {
        log('Warnings (' + res.warnings.length + '):');
        for (const w of res.warnings) log('  - ' + (w.name || w.path || 'entry') + ': ' + w.reason);
      }
      return res.exit_code;
    }

    isReadOnly = Boolean(parsed.dryRun);
    let summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
    if (!summary) {
      const agent = detectHarness(env);
      if (json || agent || !terminal?.isTTY || typeof terminal.ask !== 'function') {
        throw new GskillsError('GSKILLS_USAGE', 'gskills propose requires --summary "<what changed & why>" in non-interactive, JSON, or agent shells.', {
          side: 'none',
          fix: homeCommand(paths, env, 'propose ' + shellQuote(parsed.slug) + (parsed.from ? ' --from ' + shellQuote(parsed.from) : '') + (parsed.dryRun ? ' --dry-run' : '') + ' --summary "Describe what changed and why"'),
        });
      }
      log(AGENT_DRAFTING_DISCLOSURE);
      summary = String((await terminal.ask('Short summary of what changed and why: ')) ?? '').trim();
      if (!summary) {
        throw new GskillsError('GSKILLS_USAGE', 'Proposal summary cannot be empty.', {
          side: 'none',
          fix: homeCommand(paths, env, 'propose ' + shellQuote(parsed.slug) + ' --summary "Describe what changed and why"'),
        });
      }
    }

    const res = proposeSkill(paths, env, { ...parsed, summary });
    if (json) { log(JSON.stringify(res)); return res.exit_code; }

    log('Prepared skill proposal for ' + res.slug + ' (' + res.status + ', digest ' + res.content_digest.slice(0, 12) + ').');
    if (res.diverged_warning) {
      log('Warning (may-revert-upstream): proposed with --allow-diverged (base_status: ' + res.base_status + ').');
    }
    if (!res.public_release) {
      log('Note: this install is not a verified public garrytan/gskills release, so all outbound diff lines were scanned and only paste instructions are emitted.');
    }
    if (res.dry_run) {
      log('Dry run: nothing was written to disk.');
      log('');
      log(res.body);
    } else {
      log('Staged bundle: ' + res.proposal_path);
    }
    log('');
    if (res.url) {
      log('Open this prefilled GitHub Issue link to review and submit (opening the link sends the prefilled draft to github.com; nothing is published until you submit):');
      log('  ' + res.url);
    } else {
      const reasonMsg = res.paste_reason === 'non_release_install'
        ? 'Non-release install: prefilled diff URL withheld.'
        : 'Prefilled URL (' + res.url_length + ' chars) exceeds the ' + res.url_limit + '-char browser ceiling.';
      log(reasonMsg);
      for (const step of res.paste_instructions) log('  ' + step);
    }
    log('');
    log(res.agent_drafting_disclosure);
    log(res.privacy_notice);
    return res.exit_code;
  } catch (err) {
    if (err instanceof GskillsError) throw err;
    const excerpt = scrubErrorText(String(err?.stack ?? err?.message ?? err ?? '')).split(/\r?\n/).slice(0, 5).join('\n');
    throw new GskillsError('GSKILLS_PROPOSE_UNEXPECTED', 'gskills propose hit an unexpected error.', {
      cause: err,
      side: isReadOnly ? 'none' : 'unknown',
      retries: 0,
      fix: 'Inspect the scrubbed trace or error detail, then retry.',
      context: excerpt ? { trace_excerpt: excerpt } : {},
    });
  }
}
