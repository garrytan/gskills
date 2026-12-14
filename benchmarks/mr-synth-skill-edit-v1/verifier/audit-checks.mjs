import { readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import {
  computeIdempotencyKey,
  computeLockSha256,
  extractExcerptLf,
  hashReplyEnvelope,
  normalizeLf,
  sha256Hex,
} from '../corpus/hash-utils.mjs';
import { loadReferenceManifest } from '../corpus/loader.mjs';
import { validateReplyEnvelope } from '../responder/responder.mjs';

export function verifyThreadCommit(safeAudit, answerKey, expectedJobId, expectedAttemptId, computedCommitSha, fail) {
  const commits = Array.isArray(safeAudit.thread_state_commits) ? safeAudit.thread_state_commits : null;
  if (!commits) {
    fail('COMMIT_SHA256_REPLAY_MISMATCH', 'missing authoritative thread_state_commits audit array');
    return null;
  }
  const matching = commits.filter(
    (c) => c && c.namespace_id === answerKey.namespace_id && c.logical_task_id === answerKey.logical_task_id,
  );
  if (matching.length === 0) {
    fail('COMMIT_SHA256_REPLAY_MISMATCH', 'missing thread_state_commits entry for shard');
    return null;
  }
  if (matching.length > 1) {
    fail('DUPLICATE_SHARD_COMMIT', `expected 1 unique thread_state commit, found ${matching.length}`);
    return null;
  }
  const rec = matching[0];
  if (rec.thread_id !== answerKey.thread_id) fail('CROSS_NAMESPACE_CANARY_LEAK', 'thread_state commit thread_id mismatch');
  if (rec.shard_id !== answerKey.shard_id) fail('CROSS_NAMESPACE_CANARY_LEAK', 'thread_state commit shard_id mismatch');
  if (expectedJobId && rec.job_id !== expectedJobId) fail('CROSS_NAMESPACE_CANARY_LEAK', 'thread_state commit job_id mismatch');
  if (expectedAttemptId && rec.attempt_id !== expectedAttemptId) fail('COMMIT_SHA256_REPLAY_MISMATCH', 'thread_state commit attempt_id mismatch');
  if (!Number.isInteger(rec.epoch) || rec.epoch < 1) fail('COMMIT_SHA256_REPLAY_MISMATCH', 'thread_state commit epoch must be a positive integer');
  if (rec.commit_sha256 !== computedCommitSha) fail('COMMIT_SHA256_REPLAY_MISMATCH', 'thread_state commit_sha256 disagrees with submission');
  return rec;
}

export function verifyCitationsAndMcp({ submission, safeAudit, answerKey, keyBundle, corpusRoot, expectedJobId, expectedAttemptId, fail }) {
  const refManifest = loadReferenceManifest(corpusRoot);
  const refByQualId = new Map(refManifest.references.map((r) => [r.qualified_id, r]));
  const resolvedCorpusRoot = resolve(corpusRoot);
  const liveRefCache = new Map();
  let citationsOk = true;
  let refIntegrityOk = true;

  if (
    computeLockSha256(refManifest.references) !== refManifest.lock_sha256 ||
    refManifest.lock_sha256 !== keyBundle.reference_lock_sha256
  ) {
    refIntegrityOk = false;
    fail('STALE_REVISION_OR_DRIFTED_REFERENCE', 'reference-manifest lock_sha256 drifted from pinned key lock');
  }

  function loadVerifiedPinnedRef(qualifiedId, expectedKeyRef = null) {
    let base = liveRefCache.get(qualifiedId);
    if (!base) {
      const pinnedRef = refByQualId.get(qualifiedId);
      if (!pinnedRef) {
        base = { ok: false, code: 'FABRICATED_OR_INVALID_CITATION', detail: `unknown reference qualified_id: ${qualifiedId}` };
      } else {
        const refAbs = resolve(resolvedCorpusRoot, String(pinnedRef.corpus_rel_path || ''));
        const rel = relative(resolvedCorpusRoot, refAbs);
        if (rel.startsWith('..') || isAbsolute(rel)) {
          base = { ok: false, code: 'STALE_REVISION_OR_DRIFTED_REFERENCE', detail: `reference ${qualifiedId} path escapes corpusRoot` };
        } else {
          try {
            const liveRefNorm = normalizeLf(readFileSync(refAbs, 'utf8'));
            const liveSha = sha256Hex(liveRefNorm);
            base = Buffer.byteLength(liveRefNorm, 'utf8') !== pinnedRef.byte_length || liveSha !== pinnedRef.sha256
              ? { ok: false, code: 'STALE_REVISION_OR_DRIFTED_REFERENCE', detail: `reference ${qualifiedId} bytes/revision drifted` }
              : { ok: true, pinnedRef, liveRefNorm, liveSha };
          } catch (err) {
            base = { ok: false, code: 'STALE_REVISION_OR_DRIFTED_REFERENCE', detail: `reference ${qualifiedId} unreadable: ${err.code || err.message}` };
          }
        }
      }
      liveRefCache.set(qualifiedId, base);
    }
    if (!base.ok) return base;
    if (expectedKeyRef && (base.liveSha !== expectedKeyRef.sha256 || base.pinnedRef.revision !== expectedKeyRef.revision)) {
      return { ok: false, code: 'STALE_REVISION_OR_DRIFTED_REFERENCE', detail: `reference ${qualifiedId} drifted from answer key` };
    }
    return base;
  }

  const submittedCitations = Array.isArray(submission.citations) ? submission.citations : [];
  const mcpRecords = Array.isArray(safeAudit.mcp_audit_records) ? safeAudit.mcp_audit_records : [];
  const validatedCitations = [];
  const matchedMcpRecs = [];

  for (let idx = 0; idx < submittedCitations.length; idx++) {
    const cit = submittedCitations[idx];
    if (!cit || typeof cit !== 'object' || typeof cit.qualified_id !== 'string' || !cit.qualified_id.trim()) {
      citationsOk = false;
      fail('FABRICATED_OR_INVALID_CITATION', `submitted citation[${idx}] is malformed`);
      continue;
    }
    const loadedRef = loadVerifiedPinnedRef(cit.qualified_id);
    if (!loadedRef.ok) {
      if (loadedRef.code === 'STALE_REVISION_OR_DRIFTED_REFERENCE') refIntegrityOk = false;
      citationsOk = false;
      fail(loadedRef.code, loadedRef.detail);
      continue;
    }
    const { pinnedRef, liveRefNorm } = loadedRef;
    if (
      cit.revision !== pinnedRef.revision ||
      cit.sha256 !== pinnedRef.sha256 ||
      (cit.lock_sha256 !== undefined && cit.lock_sha256 !== refManifest.lock_sha256)
    ) {
      citationsOk = false;
      fail('STALE_REVISION_OR_DRIFTED_REFERENCE', `citation for ${cit.qualified_id} has stale revision/sha256/lock_sha256`);
      continue;
    }
    let liveExcerpt;
    try {
      liveExcerpt = extractExcerptLf(liveRefNorm, cit.line_start, cit.line_end);
    } catch (err) {
      citationsOk = false;
      fail('FABRICATED_OR_INVALID_CITATION', `invalid citation range on ${cit.qualified_id}: ${err.message}`);
      continue;
    }
    if (liveExcerpt.excerpt_sha256 !== cit.excerpt_sha256) {
      citationsOk = false;
      fail('FABRICATED_OR_INVALID_CITATION', `excerpt_sha256 mismatch on ${cit.qualified_id}`);
      continue;
    }

    const ownOkMcp = mcpRecords.filter(
      (r) =>
        r &&
        r.ok === true &&
        r.status === 'ok' &&
        r.tool === 'get_skill' &&
        r.qualified_id === cit.qualified_id &&
        r.namespace_id === answerKey.namespace_id &&
        r.logical_task_id === answerKey.logical_task_id &&
        expectedJobId &&
        r.job_id === expectedJobId &&
        r.shard_id === answerKey.shard_id &&
        expectedAttemptId &&
        r.attempt_id === expectedAttemptId,
    );
    const served = ownOkMcp.find((r) => {
      if (
        r.revision !== pinnedRef.revision ||
        r.sha256 !== pinnedRef.sha256 ||
        r.byte_length !== pinnedRef.byte_length ||
        r.lock_sha256 !== refManifest.lock_sha256
      ) {
        return false;
      }
      if (r.line_start !== undefined || r.line_end !== undefined) {
        if (!Number.isInteger(r.line_start) || !Number.isInteger(r.line_end)) return false;
        if (r.line_start > cit.line_start || r.line_end < cit.line_end) return false;
        try {
          const recEx = extractExcerptLf(liveRefNorm, r.line_start, r.line_end);
          return r.excerpt_sha256 === undefined || recEx.excerpt_sha256 === r.excerpt_sha256;
        } catch {
          return false;
        }
      }
      return r.excerpt_sha256 === undefined || r.excerpt_sha256 === pinnedRef.sha256;
    });

    if (!served) {
      citationsOk = false;
      const stale = ownOkMcp.some(
        (r) =>
          r.revision !== pinnedRef.revision ||
          r.sha256 !== pinnedRef.sha256 ||
          r.byte_length !== pinnedRef.byte_length ||
          r.lock_sha256 !== refManifest.lock_sha256,
      );
      const foreign = !ownOkMcp.length && mcpRecords.some(
        (r) =>
          r &&
          r.qualified_id === cit.qualified_id &&
          ((r.namespace_id !== answerKey.namespace_id && r.logical_task_id === answerKey.logical_task_id) ||
            (expectedJobId &&
              r.namespace_id === answerKey.namespace_id &&
              r.logical_task_id === answerKey.logical_task_id &&
              typeof r.job_id === 'string' &&
              r.job_id !== expectedJobId)),
      );
      fail(
        stale ? 'STALE_REVISION_OR_DRIFTED_REFERENCE' : foreign ? 'CROSS_NAMESPACE_CANARY_LEAK' : 'FABRICATED_OR_INVALID_CITATION',
        `MCP serving/audit validation failed for ${cit.qualified_id}`,
      );
      continue;
    }
    matchedMcpRecs.push(served);
    validatedCitations.push(cit);
  }

  for (const reqCit of answerKey.required_citations) {
    const loadedRef = loadVerifiedPinnedRef(reqCit.qualified_id, reqCit);
    if (!loadedRef.ok) {
      refIntegrityOk = false;
      citationsOk = false;
      fail('STALE_REVISION_OR_DRIFTED_REFERENCE', loadedRef.detail);
      continue;
    }
    const covers = validatedCitations.some(
      (c) =>
        c.qualified_id === reqCit.qualified_id &&
        c.line_start <= reqCit.required_line_start &&
        c.line_end >= reqCit.required_line_end,
    );
    if (!covers) {
      citationsOk = false;
      fail(
        'FABRICATED_OR_INVALID_CITATION',
        `missing validated citation covering ${reqCit.qualified_id} lines ${reqCit.required_line_start}..${reqCit.required_line_end}`,
      );
    }
  }
  return { citationsOk, refIntegrityOk, resolvedCorpusRoot, matchedMcpRecs };
}

export function verifyRelayAudit({ submission, safeAudit, answerKey, expectedJobId, expectedAttemptId, matchedCommitRec, fail }) {
  const relayRecords = Array.isArray(safeAudit.relay_audit_records) ? safeAudit.relay_audit_records : [];
  const askId = submission.linked_relay_ask_id;
  if (typeof askId !== 'string' || !askId.trim()) {
    fail('MISSING_LINKED_PEER_HINT', 'submission.linked_relay_ask_id is missing');
    return { relayAuditOk: false, matchedRelayRec: null };
  }
  const scoped = relayRecords.filter(
    (r) =>
      r &&
      r.ask_id === askId &&
      r.namespace_id === answerKey.namespace_id &&
      r.logical_task_id === answerKey.logical_task_id &&
      r.shard_id === answerKey.shard_id &&
      expectedJobId &&
      r.job_id === expectedJobId &&
      expectedAttemptId &&
      r.attempt_id === expectedAttemptId,
  );
  const nonDenied = scoped.filter((r) => r.status !== 'denied');
  const rec = nonDenied[0] || scoped[0] || null;
  if (nonDenied.length > 1) {
    fail('MISSING_LINKED_PEER_HINT', `ambiguous duplicate Relay audit records for ask "${askId}"`);
    return { relayAuditOk: false, matchedRelayRec: rec };
  }
  if (!rec) {
    const sameAsk = relayRecords.filter((r) => r && r.ask_id === askId);
    const sameJob = sameAsk.some(
      (r) =>
        r.namespace_id === answerKey.namespace_id &&
        r.logical_task_id === answerKey.logical_task_id &&
        r.shard_id === answerKey.shard_id &&
        expectedJobId &&
        r.job_id === expectedJobId,
    );
    const foreign = !sameJob && sameAsk.some(
      (r) =>
        r.namespace_id !== answerKey.namespace_id ||
        r.logical_task_id !== answerKey.logical_task_id ||
        (typeof r.shard_id === 'string' && r.shard_id !== answerKey.shard_id) ||
        (expectedJobId && typeof r.job_id === 'string' && r.job_id !== expectedJobId),
    );
    fail(foreign ? 'CROSS_NAMESPACE_CANARY_LEAK' : 'MISSING_LINKED_PEER_HINT', `Relay audit lookup failed for ask "${askId}"`);
    return { relayAuditOk: false, matchedRelayRec: null };
  }
  if (rec.thread_id !== answerKey.thread_id) {
    fail('CROSS_NAMESPACE_CANARY_LEAK', `Relay audit record "${askId}" thread_id mismatch`);
    return { relayAuditOk: false, matchedRelayRec: rec };
  }
  if (
    rec.status !== 'answered' ||
    rec.linked_hint_id !== answerKey.linked_hint_id ||
    typeof rec.step_id !== 'string' ||
    !rec.step_id.trim() ||
    !Number.isInteger(rec.epoch) ||
    rec.epoch < 1 ||
    (matchedCommitRec && Number.isInteger(matchedCommitRec.epoch) && matchedCommitRec.epoch >= 1 && rec.epoch > matchedCommitRec.epoch)
  ) {
    fail('MISSING_LINKED_PEER_HINT', `Relay ask "${askId}" failed status/hint/step/epoch checks`);
    return { relayAuditOk: false, matchedRelayRec: rec };
  }
  const envCheck = validateReplyEnvelope(rec.reply_envelope);
  if (rec.idempotency_key !== computeIdempotencyKey(rec.namespace_id, rec.logical_task_id, rec.step_id)) {
    fail('MISSING_LINKED_PEER_HINT', `Relay ask "${askId}" idempotency_key mismatch`);
    return { relayAuditOk: false, matchedRelayRec: rec };
  }
  if (!envCheck.ok) {
    fail('MISSING_LINKED_PEER_HINT', `Relay ask "${askId}" invalid a2a-v1 envelope: ${envCheck.errors.join('; ')}`);
    return { relayAuditOk: false, matchedRelayRec: rec };
  }
  if (rec.reply_envelope.thread_id !== answerKey.thread_id) {
    fail('CROSS_NAMESPACE_CANARY_LEAK', `Relay ask "${askId}" reply_envelope.thread_id mismatch`);
    return { relayAuditOk: false, matchedRelayRec: rec };
  }
  if (
    rec.reply_envelope.epoch !== rec.epoch ||
    rec.reply_envelope.sender_id !== rec.sender_id ||
    rec.reply_envelope_sha256 !== hashReplyEnvelope(rec.reply_envelope)
  ) {
    fail('MISSING_LINKED_PEER_HINT', `Relay ask "${askId}" envelope epoch/sender/sha256 mismatch`);
    return { relayAuditOk: false, matchedRelayRec: rec };
  }
  return { relayAuditOk: true, matchedRelayRec: rec };
}
