# Schemas, Templates & Evaluation Commands

Reference schemas and reusable templates for `mega-skillify`.

## 1. Run State Schema (`<eval-root>/<run-id>/state.json`)

Write atomically (`write .tmp && mv`) in Phase 0 and update at every phase/cycle boundary:

```json
{
  "run_id": "2026-01-15-grid-storage-brief-a7f2",
  "route": "A",
  "genre": "policy-brief",
  "domain_skill": "energy-policy-brief",
  "artifact_slug": "grid-storage-brief",
  "audience": "state-energy-regulators",
  "phase": 0,
  "disclosure": "CLEAR",
  "skill_dims": [
    "CLARITY",
    "OPERATIONAL_PRECISION",
    "EDGE_CASE_RESILIENCE",
    "ANTI_PATTERNS",
    "ACTIONABILITY"
  ],
  "artifact_dims": [
    { "name": "EMPIRICAL_RIGOR", "protected": true },
    { "name": "PERSUASIVE_STRUCTURE", "protected": false },
    { "name": "STEELMANNING_HONESTY", "protected": false },
    { "name": "CLARITY_ZERO_JARGON", "protected": false },
    { "name": "POLICY_ACTIONABILITY", "protected": false }
  ],
  "compendium_sha256": null,
  "best_skill_cycle": null,
  "best_skill_sha": null,
  "skill_receipt": null,
  "best_artifact_cycle": null,
  "best_artifact_sha": null,
  "rehydrated_final_sha256": null,
  "law_audit_passed": false,
  "integrity_audit_passed": false,
  "worker_outputs": {},
  "landing_shas": {
    "kb": null,
    "workspace": null
  }
}
```

Allowed enum values: `route` is `A`, `B`, or `C`; `disclosure` is `CLEAR` (including authorized evaluation), `REDACTED`, or `BLOCKED`.

- Eval snapshots are immutable `<eval-root>/<run-id>/<track>/snapshots/c{N}.md`. In `CLEAR` these are also the canonical snapshots; the canonical track root is their parent track directory.
- In `REDACTED` use an opaque public-safe `<run-id>` (`YYYY-MM-DD-r-<8hex>`, matching `^[a-z0-9-]+$`, never embedding confidential slugs) and `<private> = ${XDG_CACHE_HOME:-$HOME/.cache}/redaction-state/<run-id>` strictly outside git (directories 700, files 600). Resolve private working assets, worker outputs, full ledger and audits under this root, mirroring logical paths below. Freeze private candidates under `<private>/<track>/snapshots/c{N}.md` before deriving reversible redacted eval snapshots under opaque public-safe runner paths (including opaque reference copies such as `skill/snapshots/references/ref-01.md`) so `eval.mjs`'s `### File: <path>` headers never expose confidential slugs; leak-check the complete framed runner payload (headers, file/packet bodies, and `--task`) before every call and retry. The canonical track root is `<private>/<track>`; keep pre-draft, pre-revert, pre-audit, and pre-resume backups there. For rehydration verify that reversing the tokens with the private map reproduces the private candidate byte-for-byte; use only those verified private bytes. Stop on missing or inconsistent inputs.
- `canonical(N)` means `snapshots/c{N}.md` under the canonical track root. Pin its plain `canonical_sha256` at capture; both `best_*_sha` fields use that digest. Before artifact Integrity Audit verify live bytes equal `canonical(best)` (`best_artifact_sha`) in `CLEAR` (or verified rehydrated `canonical(best)` in `REDACTED`); on mismatch back up unexpected live bytes to `backups/pre-audit-<timestamp>.md` under the canonical track root, warn, and pause. Also require a passing `law-audit` receipt (`all_passed: true`, `failed_laws: []`) whose `artifact_sha256` equals `best_artifact_sha` (never reusing an earlier cycle's pass for changed text). On both audits passing, recheck live unchanged, then store plain `rehydrated_final_sha256` (also in `CLEAR`), `law_audit_passed: true`, and `integrity_audit_passed: true`; invalidate both on change.
- Before skill `C0` freeze `references_manifest`: all `references/*.md` sorted by skill-relative path mapped to plain canonical SHA-256 (`{}` if none). Append one post-C3 `event: "skill_receipt"` record, not a cycle decision, and mirror it in `state.json.skill_receipt`. Include the frozen manifest, `evaluated_sha256` of the retained or confirmed canonical skill, `stamped_sha256` after optional metadata-only stamping, `panel_size`, `date` and `receipt_path`. For Route B verify the passing receipt, age `<= 180d`, both plain hashes and actual metadata-only diff against the saved evaluated bytes. Recompute and require exact path and digest equality, including no additions or deletions. Missing proof or any mismatch forces Route C.

## 2. Parallel Worker Schemas

### Exemplar Worker Record (`$TMPDIR/<run-id>-exemplars-{a,b}.json`)

Reject `abstract_only` and `excerpt` records from the primary 8–10 exemplar count (excerpts are secondary context only).

```json
{
  "exemplar_id": "EX-01",
  "title": "Example Landmark Report",
  "author_org": "Example Research Institute",
  "year": 2024,
  "primary_url": "https://example.org/reports/landmark-2024",
  "local_text_path": "$TMPDIR/run-id-ex01.txt",
  "access_scope": "full_text",
  "selection_score": 10,
  "impact_evidence_url": "https://example.org/citations/landmark-impact",
  "six_field_notes": {},
  "verification_status": "VERIFIED"
}
```

Allowed enum values: `access_scope` is `full_text`, `excerpt`, or `abstract_only`; `verification_status` is `VERIFIED` or `UNAVAILABLE`.

### Claim-Ledger Worker Record (`$TMPDIR/<run-id>-data-<track>.json`)

Merge all tracks into durable `<eval-root>/<run-id>/artifact/claim-ledger.json`:

```json
{
  "claims": [
    {
      "claim_id": "T1-C01",
      "claim": "Grid-scale storage additions rose year over year",
      "value": "42.3",
      "unit": "percent",
      "reporting_period": "FY2025",
      "primary_url": "https://example.org/data/fy2025-table3",
      "locator": "Table 3, p.14",
      "quote": "<=25 words verbatim from source",
      "content_sha256": "<sha256-of-extracted-source>",
      "retrieved_at": "2026-01-15T12:00:00Z",
      "access_method": "web_fetch",
      "verification_status": "VERIFIED",
      "conflict_with": null,
      "resolution_note": null,
      "caveat": "denominator and scope boundary"
    }
  ],
  "derived_claims": [
    {
      "claim_id": "T1-D01",
      "formula": "(T1-C02 - T1-C01) / T1-C01",
      "inputs": ["T1-C01", "T1-C02"],
      "value": "11.4",
      "unit": "percent"
    }
  ]
}
```

Allowed enum values: `access_method` is `web_fetch`, `alt_fetch`, or `pdf_extract`; `verification_status` is `VERIFIED`, `UNAVAILABLE`, or `CONFLICT`.

## 3. 6-Field Exemplar Dissection Template

Require at least one exact locator or verbatim quote per field (except Field 6 when documenting unverified impact queries):

```markdown
### Exemplar N: <Title> (<Author/Org>, <Year>)
- **Citation & Primary URL:** <Citation> — <verified URL> (Score: <X>/12; Access: full_text)
- **Headline Hook / Signature Number:** <Quotable thesis or metric + exact locator>
- **Data Sources & Proof Strategy:** <Primary datasets, sample, causal or evidentiary method + exact locator>
- **Structural & Craft Techniques:** <Opening, plain-English framing, visual hooks + exact locator>
- **Steelmanning & Counterarguments:** <Strongest opposing objection + how disarmed + exact locator>
- **Real-World Impact:** <Documented outcome + verified URL, or "Impact not established (queries: ...)">
```

## 4. Exemplar-by-Law Matrix & Skill Traceability Matrix

### Exemplar-by-Law Matrix (Phase 1 Compendium)

Mark each cell `supported`, `contradicted`, `not_observed`, or `n/a` with locator notes beneath the matrix:

| Law # | EX-01 | EX-02 | EX-03 | Prevalence | Boundary / Exception |
| :--- | :--- | :--- | :--- | :--- | :--- |
| L1 | supported (p.4) | supported (Sec.2) | contradicted (p.11) | 2/3 observed | Omit when dataset is single-period |

### Domain Skill Traceability Matrix (Phase 2 `SKILL.md`)

Every K law distilled in Phase 1 must appear in the domain skill's Traceability Matrix and stay intact across `C1..C3`:

| Law # | Exemplars | Skill Section | Artifact Dimension | Binary Acceptance Test |
| :--- | :--- | :--- | :--- | :--- |
| L1 | EX-01, EX-02 | Evidence Rules | EMPIRICAL_RIGOR | Every numeric claim cites denominator, period, and verified ledger ID |

## 5. Evaluation Commands, Receipt Schemas & Dimension Presets

Verify every locked evaluation command before `C0` using `--plan` (dry-run preflight with zero paid calls) so dimension syntax, panel labs, and artifact paths are validated upfront. Pass pipe-separated dimension keys (`|`, matching `cross-modal-eval`'s `eval.mjs`).

Include every frozen skill reference in manifest order with repeated `--work` flags on immutable copies under `skill/snapshots/references/` (redacted with opaque public-safe filenames such as `ref-01.md` in `REDACTED`). Keep those files and recorded paths fixed across attempts.

### Locked Skill Eval Command (Phase 2, `C0..C3`)

```bash
# Preflight once before C0 (append --plan; omit --receipt):
<eval-runner> \
  --task "Evaluate this domain skill for flagship <genre> deliverables against K-Law fidelity (laws: <compact-K-law-list>)" \
  --output "<eval-root>/<run-id>/skill/snapshots/c<N>.md" \
  --dimensions "CLARITY|OPERATIONAL_PRECISION|EDGE_CASE_RESILIENCE|ANTI_PATTERNS|ACTIONABILITY" \
  --receipt "<eval-root>/<run-id>/skill/c<N>.raw.json"
```

### Locked Artifact Eval Command (Phase 3, `C0..C3`)

Pass the 5 locked dimensions pipe-separated (`D1|D2|D3|D4|D5`). For Packet A+B run once per immutable `snapshots/c<N>.a.md` and `snapshots/c<N>.b.md` with correspondingly suffixed raw receipts; freeze and leak-check the complete framed redacted payload (including `### File: <path>` headers, file/packet bodies, and `--task`) in `REDACTED`.

```bash
<eval-runner> \
  --task "Evaluate flagship <genre> deliverable for <audience> against K-Law tests (<compact-tests>) and verified Claim-Ledger boundaries (do not penalize DATA_GAPs: <gaps>)" \
  --output "<eval-root>/<run-id>/artifact/snapshots/c<N>.md" \
  --dimensions "<D1|D2|D3|D4|D5>" \
  --receipt "<eval-root>/<run-id>/artifact/c<N>.raw.json"
```

### Fallback Artifact Dimension Presets (5 Pipe-Separated Dimensions)

Use the 5 dimensions distilled in Phase 2 first; fall back to these pipe-separated `--dimensions` presets when appropriate (mark the first evidence/authority dimension `protected: true`):

- **Economic / Policy:** `EMPIRICAL_RIGOR|PERSUASIVE_STRUCTURE|STEELMANNING_HONESTY|CLARITY_ZERO_JARGON|POLICY_ACTIONABILITY`
- **Legal Brief:** `AUTHORITY_ACCURACY|ARGUMENT_STRUCTURE|COUNTERARGUMENT_HANDLING|PROCEDURAL_COMPLIANCE|REMEDY_CLARITY`
- **Technical RFC:** `SPECIFICATION_PRECISION|BACKWARD_COMPATIBILITY|SECURITY_CONSIDERATIONS|IMPLEMENTABILITY|CLARITY`
- **Investigative Report:** `PRIMARY_SOURCE_PROVENANCE|CHRONOLOGY_AND_ATTRIBUTION|COUNTER_HYPOTHESIS_TESTING|NARRATIVE_CLARITY|LEGAL_AND_ETHICAL_RIGOR`

### Raw-to-Canonical Receipt Normalization (`c{N}.raw.json` -> `c{N}.json`)

The default `cross-modal-eval` runner (`cross-modal-eval` CLI, `eval.mjs`) writes immutable new-only (`wx`) raw receipts containing `artifact.sha256`, `judges[]` (`judge`, `provider`, `ok`, `scores[KEY].score`, `improvements`), and `aggregate`. Never hand-edit raw receipts or overwrite them on retry; run a deterministic normalization script over `c{N}.raw.json` (and any retry raw files `c{N}.retry1.raw.json`, `c{N}.retry2.raw.json`) to produce canonical `c{N}.json`:

1. **Two Distinct Hash Locks (Plain Snapshot vs. Framed Runner Digest):**
   - Record `file_sha256` as plain `sha256(snapshots/c{N}.md)` of the full eval copy. Only `canonical_sha256` identifies live candidate bytes in `REDACTED`.
   - Record `runner_artifact_sha256` as `raw.artifact.sha256`. Because `cross-modal-eval`'s `eval.mjs` hashes framed UTF-8 inputs (`raw.artifact.files.map(f => "### File: " + f + "\n\n" + content).join("\n\n")`), verify `raw.artifact.sha256` separately by reconstructing that exact framed payload from the recorded `raw.artifact.files` path(s) and immutable snapshot contents (never comparing `raw.artifact.sha256` directly against plain `sha256(snapshots/c{N}.md)`). Abort if any attempt for the same target/packet disagrees on `runner_artifact_sha256`.
2. **Per-Judge Mapping & Deduplication:** Iterate raw receipts in chronological order (`c{N}.raw.json`, then `c{N}.retry1.raw.json`, etc.). For each entry `j` in `raw.judges`:
   - If `models[j.judge]` already has `status: "ok"`, keep that first valid verdict (do not overwrite with a later retry).
   - Otherwise, when `j.ok === true`, map `dims = Object.fromEntries(Object.entries(j.scores).map(([k, v]) => [k, v.score]))`, compute per-judge `overall` as the unweighted arithmetic mean of `Object.values(dims)` across all 5 locked dimensions, and set `status: "ok"`, `improvements: j.improvements ?? []`.
   - When `j.ok !== true`, record `status: "error"` (with `error: j.error ?? "failed"`) unless a subsequent retry supplies an `ok: true` verdict for `j.judge`.
3. **Supported Retry Panels & Oversized A+B Packet Splits:** Because `cross-modal-eval`'s `eval.mjs` requires models from at least two distinct labs and refuses to overwrite an existing receipt, never retry a single judge alone or reuse `c{N}.raw.json`. Write each retry to a fresh path (`c{N}.retry1.raw.json`, `c{N}.retry2.raw.json`) using a `>= 2`-lab panel (the failed judge(s) paired with a healthy anchor judge from another lab, or a full fresh panel), then re-run normalization so only missing/errored judges are filled in. For oversized Packet A+B splits, keep attempt paths, framed `runner_artifact_sha256` checks, and judge deduplication separate per packet (`c{N}.a.raw.json` / `c{N}.a.retry*.raw.json` and `c{N}.b.raw.json` / `c{N}.b.retry*.raw.json`) before combining length-weighted per-judge scores into canonical `c{N}.json`. Only judges valid on both packets count. Store the framed digest as a map keyed by packet for split cycles.

### Canonical Cycle Receipt (`c{N}.json`)

```json
{
  "cycle": 1,
  "file_sha256": "<plain-sha256-of-snapshots/c1.md>",
  "canonical_sha256": "<plain-sha256-of-canonical-c1>",
  "runner_artifact_sha256": "<framed-sha256-from-raw.artifact.sha256>",
  "raw_receipts": ["c1.raw.json"],
  "models": {
    "<judge-id>": {
      "status": "ok",
      "overall": 8.2,
      "dims": { "D1": 8.5 },
      "improvements": ["Concrete critique item"]
    }
  }
}
```

### Decision Log Line (`decisions.jsonl`)

Append non-terminal `AUDIT_REJECTED` or `INCOMPLETE` entries as needed and exactly one terminal decision per quorum-evaluated cycle in `<eval-root>/<run-id>/<track>/decisions.jsonl`. Snapshot paths identify eval copies; resolve restores by cycle via `canonical(N)`. Skill receipt events are separate.

```json
{
  "cycle": 1,
  "candidate_snapshot": "snapshots/c1.md",
  "canonical_sha256": "<plain-sha256-of-canonical-c1>",
  "panel_quorum": true,
  "compared_models": ["<judge-a>", "<judge-b>", "<judge-c>"],
  "overall": 8.2,
  "dims": { "D1": 8.5 },
  "decision": "APPLIED",
  "kept_snapshot": "snapshots/c1.md",
  "applied_critique_ids": ["CR-C0-01", "CR-C0-02"],
  "rejected_critique_ids": []
}
```

Allowed `decision` values: `APPLIED`, `APPLIED_P0_OVERRIDE`, `KEPT_PREVIOUS`, `AUDIT_REJECTED`, or `INCOMPLETE`.

### Cycle Binary K-Law Audit (`law-audit-c{N}.json`)

Bind every cycle (and any post-C3 confirmation) binary K-Law audit to the exact plain `canonical_sha256` of `canonical(N)`; never reuse an earlier cycle's pass for changed text:

```json
{
  "cycle": 0,
  "artifact_sha256": "<plain-canonical-sha256-of-canonical-c0>",
  "all_passed": true,
  "failed_laws": []
}
```

### Post-C3 Integrity Audit (`integrity-audit.json`)

```json
{
  "unmapped_numbers": [],
  "unverified_urls": [],
  "pass": true
}
```

## 6. Ranked Receipt Delivery Template (Phase 4)

```markdown
### 6x Research-Loop Delivery: <Artifact Title>
1. **Artifact:** [<Title>](<verified-kb-url>) — 3x-hardened deliverable
2. **Compendium:** [<Genre>](<verified-compendium-url>) — <N> exemplars + <K>-Law Playbook
3. **Skill:** `$SKILLS_DIR/<domain-skill>/SKILL.md` (v<ver>, <bytes>B, 0 lint blockers)

**Eval Trajectories (1-10, matched intersection, dynamic panel):**
- **Skill (`<domain-skill>`):** C0 (<x.x>) -> C1 (<x.x>) -> C2 (<x.x> [<tag>]) -> C3 (<x.x>) [Retained: C<k>] | `<eval-root>/<run-id>/skill/`
- **Artifact (`<artifact-slug>`):** C0 (<x.x>) -> C1 (<x.x>) -> C2 (<x.x> [<tag>]) -> C3 (<x.x>) [Retained: C<k>] | `<eval-root>/<run-id>/artifact/`
*(Route B: "4/4 artifact evals; skill reused at <sha>". Add "+ k confirm" if a confirmation eval ran.)*

Stage: live-verified | LOCAL_VERIFIED | PARTIALLY_LANDED | LOOP_INCOMPLETE k/8 | BELOW_BAR
Tested: <link-verifier> OK; <landing-verifier> LANDED (KB <sha1>, Workspace <sha2>); Integrity OK; lints 0
Changes committed ([<sha>](<commit-url>)):
- <path> (new/edit) — <brief description>
```
