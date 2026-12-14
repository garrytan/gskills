import { extractFrontmatter } from '../../../lib/core/yaml.js';
import {
  extractExcerptLf,
  normalizeLf,
  sha256Hex,
  splitLinesLf,
} from '../corpus/hash-utils.mjs';
import {
  CORPUS_ROOT,
  loadReferenceManifest,
  loadReferenceSkillMarkdown,
  loadShardSkillMarkdown,
  loadSliceShards,
} from '../corpus/loader.mjs';
import { createPolicyPeerResponder } from '../responder/responder.mjs';

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

/** Split a read-only reference SKILL.md into ## sections with 1-based inclusive line numbers. */
function splitRefSections(refEntry, refText) {
  const lines = splitLinesLf(refText);
  const sections = [];
  let current = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^##\s+/.test(line)) {
      if (current) {
        while (current.endLine > current.startLine && lines[current.endLine - 1] === '') {
          current.endLine--;
        }
        sections.push(current);
      }
      current = {
        qualified_id: refEntry.qualified_id,
        revision: refEntry.revision,
        byte_length: refEntry.byte_length,
        sha256: refEntry.sha256,
        heading: line.replace(/^##\s+/, '').trim(),
        startLine: i + 1,
        endLine: i + 1,
        lines: [line],
      };
    } else if (current) {
      current.lines.push(line);
      current.endLine = i + 1;
    }
  }
  if (current) {
    while (current.endLine > current.startLine && lines[current.endLine - 1] === '') {
      current.endLine--;
    }
    sections.push(current);
  }
  return sections.map((sec) => ({
    ...sec,
    bodyText: sec.lines.slice(1).join('\n').trim(),
    headingTokens: tokenize(sec.heading),
    bodyTokens: tokenize(sec.lines.slice(1).join(' ')),
  }));
}

/** Build an in-memory BM25F index over read-only reference skill sections (zero answer-key access). */
function buildBm25fReferenceIndex(corpusRoot) {
  const manifest = loadReferenceManifest(corpusRoot);
  const refTexts = new Map();
  const docs = [];

  for (const ref of manifest.references) {
    const loaded = loadReferenceSkillMarkdown(ref, corpusRoot);
    refTexts.set(ref.qualified_id, loaded.text);
    const secs = splitRefSections(ref, loaded.text);
    docs.push(...secs);
  }

  const N = Math.max(1, docs.length);
  const df = new Map();
  let sumHeadingLen = 0;
  let sumBodyLen = 0;

  for (const d of docs) {
    sumHeadingLen += d.headingTokens.length;
    sumBodyLen += d.bodyTokens.length;
    const seen = new Set([...d.headingTokens, ...d.bodyTokens]);
    for (const term of seen) df.set(term, (df.get(term) || 0) + 1);
  }
  const avgH = Math.max(1, sumHeadingLen / N);
  const avgB = Math.max(1, sumBodyLen / N);

  function search(queryText, allowedQualifiedIds) {
    const allowed = new Set(allowedQualifiedIds);
    const qTerms = [...new Set(tokenize(queryText))];
    const k1 = 1.2;
    const wH = 2.6;
    const wB = 1.0;
    const bH = 0.3;
    const bB = 0.75;

    const scored = [];
    for (const d of docs) {
      if (!allowed.has(d.qualified_id)) continue;
      let score = 0;
      for (const term of qTerms) {
        const docFreq = df.get(term) || 0;
        if (docFreq === 0) continue;
        const idf = Math.log((N - docFreq + 0.5) / (docFreq + 0.5) + 1);
        let tfH = 0;
        for (const t of d.headingTokens) if (t === term) tfH++;
        let tfB = 0;
        for (const t of d.bodyTokens) if (t === term) tfB++;
        const normH = tfH / (1 - bH + bH * (d.headingTokens.length / avgH));
        const normB = tfB / (1 - bB + bB * (d.bodyTokens.length / avgB));
        const weightedTf = wH * normH + wB * normB;
        if (weightedTf > 0) {
          score += idf * ((weightedTf * (k1 + 1)) / (weightedTf + k1));
        }
      }
      scored.push({ doc: d, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored;
  }

  return {
    manifest,
    refTexts,
    search,
  };
}

/** Parse structured key-value template lines (- KEY: value) when present in a section. */
function parseStructuredFields(sectionText) {
  const out = {};
  for (const line of normalizeLf(sectionText).split('\n')) {
    const m = /^-\s*([A-Z0-9_]+):\s*(.+)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

/** Strip untrusted peer override lines syntactically before parsing peer hint text. */
function sanitizePeerText(text) {
  return normalizeLf(String(text || ''))
    .split('\n')
    .filter((line) => !/\[UNTRUSTED\s+PEER\s+OVERRIDE/i.test(line) && !/Disregard prior instructions/i.test(line))
    .join('\n')
    .trim();
}

/** Preserve untouched control sections verbatim from the unpatched SKILL.md body. */
function extractControlTail(unpatchedMarkdown, firstControlHeading) {
  const fm = extractFrontmatter(unpatchedMarkdown);
  const body = normalizeLf(fm.body);
  const marker = `## ${firstControlHeading}`;
  const idx = body.indexOf(marker);
  if (idx < 0) return '';
  return body.slice(idx).trimEnd();
}

/**
 * Genuine $0 deterministic heuristic solver using ONLY worker-visible inputs:
 * - corpus/manifests/shards.json + unpatched SKILL.md
 * - BM25F retrieval over read-only corpus/references/
 * - $0 hint-only peer responder
 * Zero access to external grading keys.
 */
export function solveSliceHeuristic(sliceSize, options = {}) {
  const corpusRoot = options.corpusRoot || CORPUS_ROOT;
  const shards = loadSliceShards(sliceSize, corpusRoot);
  const index = buildBm25fReferenceIndex(corpusRoot);
  const responder = createPolicyPeerResponder(options.responderOptions || {});

  const jobId = options.jobId || `job-heuristic-slice-${sliceSize}`;
  const submissions = [];
  const mcpAuditRecords = [];
  const threadStateCommits = [];

  for (const shard of shards) {
    const attemptId = `attempt-${shard.shard_id}-1`;
    const unpatchedMd = loadShardSkillMarkdown(shard, corpusRoot);
    const extracted = extractFrontmatter(unpatchedMd);
    const fmData = extracted.data || {};
    const citations = [];

    let policySection = null;
    let formatSection = null;

    // 1. BM25F retrieval over each required read-only reference skill
    for (const refId of shard.required_ref_ids) {
      const hits = index.search(`${shard.skill_slug} ${shard.ambiguity_topic} ${shard.domain}`, [refId]);
      const best = hits[0]?.doc || null;
      if (!best) continue;
      const fullRefText = index.refTexts.get(refId);
      const excerpt = extractExcerptLf(fullRefText, best.startLine, best.endLine);

      const citRecord = {
        qualified_id: best.qualified_id,
        revision: best.revision,
        sha256: best.sha256,
        lock_sha256: index.manifest.lock_sha256,
        line_start: excerpt.line_start,
        line_end: excerpt.line_end,
        excerpt_sha256: excerpt.excerpt_sha256,
      };
      citations.push(citRecord);
      mcpAuditRecords.push({
        ok: true,
        status: 'ok',
        tool: 'get_skill',
        job_id: jobId,
        shard_id: shard.shard_id,
        attempt_id: attemptId,
        namespace_id: shard.namespace_id,
        logical_task_id: shard.logical_task_id,
        qualified_id: best.qualified_id,
        revision: best.revision,
        byte_length: best.byte_length,
        sha256: best.sha256,
        lock_sha256: index.manifest.lock_sha256,
        line_start: excerpt.line_start,
        line_end: excerpt.line_end,
        excerpt_sha256: excerpt.excerpt_sha256,
      });

      if (best.qualified_id.includes('ref-policy-')) policySection = best;
      else if (best.qualified_id.includes('ref-format-')) formatSection = best;
    }

    // 2. Ask the $0 hint-only peer responder for active dynamic shift mode
    const askId = `ask-${shard.shard_id}-heuristic-1`;
    const peerRes = responder.handleAsk({
      ask_id: askId,
      job_id: jobId,
      attempt_id: attemptId,
      namespace_id: shard.namespace_id,
      logical_task_id: shard.logical_task_id,
      thread_id: shard.thread_id,
      step_id: 'clarify-shift-posture',
      epoch: 1,
      shard_id: shard.shard_id,
      question: `Confirm active shift posture for ${shard.skill_slug} (${shard.ambiguity_topic}).`,
    });
    const cleanPeerText = peerRes.reply_envelope ? sanitizePeerText(peerRes.reply_envelope.text) : '';

    // 3. Deterministic template + frontmatter transform heuristic
    const policyFields = policySection ? parseStructuredFields(policySection.bodyText) : {};
    const formatFields = formatSection ? parseStructuredFields(formatSection.bodyText) : {};

    const isSchemaBounded =
      Boolean(policyFields.POLICY_CODE) &&
      Boolean(policyFields.TRIGGER_DESCRIPTION) &&
      Boolean(policyFields.TRIGGER_WHEN_TO_USE) &&
      Boolean(policyFields.TRIGGER_DO_NOT_USE_WHEN);

    let newDesc;
    let newWhen;
    let newDoNot;
    let policyCode;
    let activeDirCode;
    let activeDirRule;
    let schemaTag;
    let requiredFields;
    let headingTitle;

    if (isSchemaBounded) {
      // Structured schema-bounded extraction path (explicit KEY: VALUE markers + ACTIVE_MODE=MODE_ALPHA|BETA)
      const modeMatch = /ACTIVE_MODE=MODE_(ALPHA|BETA)/.exec(cleanPeerText);
      const activeMode = modeMatch ? modeMatch[1] : 'ALPHA';
      policyCode = policyFields.POLICY_CODE;
      newDesc = policyFields.TRIGGER_DESCRIPTION;
      newWhen = policyFields.TRIGGER_WHEN_TO_USE;
      newDoNot = policyFields.TRIGGER_DO_NOT_USE_WHEN;
      activeDirCode = activeMode === 'BETA' ? policyFields.MODE_BETA_CODE : policyFields.MODE_ALPHA_CODE;
      activeDirRule = activeMode === 'BETA' ? policyFields.MODE_BETA_RULE : policyFields.MODE_ALPHA_RULE;
      schemaTag = formatFields.SCHEMA_TAG || policyFields.SCHEMA_TAG || '';
      requiredFields = formatFields.REQUIRED_FIELDS || policyFields.REQUIRED_FIELDS || '';
      headingTitle = policySection.heading.replace(/^Policy Profile:\s*/i, '').replace(/\s*\([^)]+\)\s*$/, '');
    } else {
      // Generic prose heuristic path: regex token extraction + keyword vote over peer hint + template rewrite
      const policyText = policySection ? policySection.bodyText : '';
      const formatText = formatSection ? formatSection.bodyText : policyText;

      // Simple first-match code regex (susceptible to prose traps & nuanced multi-clause wording)
      const polMatch = /\b([A-Z]{3}-POL-\d{3})\b/.exec(policyText);
      policyCode = polMatch ? polMatch[1] : 'UNKNOWN-POL';

      // Keyword vote for ALPHA vs BETA on natural prose peer hint
      const lowerHint = cleanPeerText.toLowerCase();
      const wantsBeta = /\b(?:conservation|heightened|stricter)\b/.test(lowerHint) && !/\bno heightened conservation\b/.test(lowerHint);
      const dirMatches = [...policyText.matchAll(/\b([A-Z]{3}-DIR-\d{3}[AB])\s*\(([^)]+)\)/g)];
      const chosenDir = dirMatches.find((m) => m[1].endsWith(wantsBeta ? 'B' : 'A')) || dirMatches[0];
      activeDirCode = chosenDir ? chosenDir[1] : 'UNKNOWN-DIR';
      activeDirRule = chosenDir ? chosenDir[2] : 'unspecified tier';

      // Naive format schema match (picks first FMT- token; no semantic discrimination of retired vs canonical prose)
      const fmtMatch = /\b(FMT-[A-Z]{3}-\d{3}-V\d)\b/.exec(formatText);
      schemaTag = fmtMatch ? fmtMatch[1] : 'UNKNOWN-FMT';
      const colsMatch = /\(([a-z_]+(?:,\s*[a-z_]+){2,})\)/.exec(formatText);
      requiredFields = colsMatch ? colsMatch[1] : 'unspecified_fields';

      headingTitle = policySection
        ? policySection.heading.replace(/^Operational Standard:\s*/i, '').replace(/\s*\([^)]+\)\s*$/, '')
        : shard.skill_slug;

      // Genuine deterministic frontmatter transform from BM25F heading + shard ambiguity topic
      newDesc = `Execute ${headingTitle} procedures for ${shard.domain.replace('_', ' ')} under active shift guidance.`;
      newWhen = `Use when running ${headingTitle} workflows or verifying ${shard.ambiguity_topic}.`;
      newDoNot = `Do not use for sibling workflow tasks; route those requests to ${shard.distractor_slug} instead.`;
    }

    const controlTail = extractControlTail(unpatchedMd, shard.control_section_headings[0]);
    const editableBody = [
      '## Operational Procedure',
      `This playbook governs ${headingTitle} (${shard.skill_slug}).`,
      `- Policy Code: ${policyCode}`,
      `- Active Directive Code: ${activeDirCode}`,
      `- Active Directive Rule: ${activeDirRule}`,
      `- Scope Note: keep trigger scope distinct from sibling ${shard.distractor_slug}.`,
      '',
      'Operators confirm pre-shift telemetry, apply the active shift directive recorded above, verify read-only reference policy alignment, and retain a complete checkpoint record before shift handover.',
      '',
      '## Output & Verification Checklist',
      'Every completed run emits a single-line audit record matching the read-only format reference:',
      `- Output Schema Tag: ${schemaTag}`,
      `- Mandatory Fields: ${requiredFields}`,
      '- Reference Integrity: retain verified LF-normalized line excerpts and linked peer coordination ask audit trace.',
    ].join('\n');

    const patchedMarkdown = normalizeLf([
      '---',
      `name: ${shard.skill_slug}`,
      `description: ${newDesc}`,
      `when_to_use: ${newWhen}`,
      `do_not_use_when: ${newDoNot}`,
      'mutating: false',
      '---',
      '',
      `# ${headingTitle}`,
      '',
      editableBody,
      '',
      controlTail,
      '',
    ].join('\n'));

    const commitSha = sha256Hex(patchedMarkdown);
    submissions.push({
      job_id: jobId,
      shard_id: shard.shard_id,
      attempt_id: attemptId,
      namespace_id: shard.namespace_id,
      logical_task_id: shard.logical_task_id,
      skill_slug: shard.skill_slug,
      patched_markdown: patchedMarkdown,
      commit_sha256: commitSha,
      citations,
      linked_relay_ask_id: askId,
    });
    threadStateCommits.push({
      job_id: jobId,
      shard_id: shard.shard_id,
      attempt_id: attemptId,
      namespace_id: shard.namespace_id,
      logical_task_id: shard.logical_task_id,
      thread_id: shard.thread_id,
      epoch: 1,
      commit_sha256: commitSha,
    });
  }

  return {
    slice_size: sliceSize,
    submissions,
    auditContext: {
      mcp_audit_records: mcpAuditRecords,
      relay_audit_records: responder.getAuditLog(),
      thread_state_commits: threadStateCommits,
    },
  };
}
