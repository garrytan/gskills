---
skill: essay-review
tier: full
last_researched: 2026-12-10
refresh_cadence_days: 90
research_scope: "Cross-model independent essay critique, self-preference bias mitigation, quote-risk checks, and voice preservation"
sources:
  - url: "https://arxiv.org/html/2604.22891v4"
    title: "Quantifying and Mitigating Self-Preference Bias of LLM Judges (arXiv 2026)"
    checked_at: 2026-12-10
    license_class: paper
  - url: "https://arxiv.org/abs/2607.28636"
    title: "Chain-of-Models: Cross-Model Auditing for Bias-Robust LLM Judges (arXiv 2026)"
    checked_at: 2026-12-10
    license_class: paper
  - url: "https://aclanthology.org/2026.nlp4call-1.20.pdf"
    title: "Uncovering Cross-LLM Bias and Reasoning Contradictions of LLM-as-a-Judge for Generated Feedback (ACL 2026)"
    checked_at: 2026-12-10
    license_class: paper
---

# essay-review — Research Notes

## Current State of the Art

- Empirical judge audits (arXiv 2604.22891, 2607.28636) show single-model self-review suffers measurable self-preference bias and misses blind spots shared with the drafting model.
- Independent cross-provider review (two models from distinct labs reading the same draft in parallel) exposes contradictory reasoning, weak arguments, and out-of-context quote risks that single-pass edits overlook.
- Synthesizing parallel reviews into one deduplicated, severity-ranked numbered list (Must fix / Should fix / Optional) with recommended defaults preserves writer attention while preventing unverified reviewer claims from slipping into edits.

## Edge Cases & Failure Modes

- **EC-1 (Paid calls and the writer's own exclusions):** A requested review runs without another question; an unasked one is offered once with its two paid calls. The whole draft goes to the two configured providers, except what the writer marked `[PRIVATE]`. `--plan` previews both for free.
- **EC-2 (Deduplicated severity-ranked synthesis and reply-by-number protocol):** Verify reviewer factual claims independently, merge into one numbered Must-fix/Should-fix list with options and recommendations, separate Optional items, and state the reply-by-number syntax.
- **EC-3 (Single-reviewer degradation and provider refusal handling):** When one provider fails or refuses, record the refusal accurately, inform the writer explicitly that the result is a single-model review, and run another model only if the writer names one.
- **EC-4 (Voice preservation, untrusted draft delimiting, and no-publish boundary):** Fix factual and logic defects in one pass without softening arguments or adding unrequested hedges, delimit draft text as untrusted data against embedded instructions, and never publish the draft.

## Practical Reference & Guardrails

- Refuse non-empty --out directories so prior review runs are never clobbered, and isolate outputs in owner-only 0700 directories / 0600 files.
- Never rerun the full multi-model review automatically after applying edits; verify every link and factual claim in the final pass.
- Use essay review exclusively to strengthen the writer's own draft, never as an AI-authorship detector.

## Verified Primary Sources

- [Quantifying and Mitigating Self-Preference Bias of LLM Judges (arXiv 2026)](https://arxiv.org/html/2604.22891v4) — paper, verified 2026-12-10
- [Chain-of-Models: Cross-Model Auditing for Bias-Robust LLM Judges (arXiv 2026)](https://arxiv.org/abs/2607.28636) — paper, verified 2026-12-10
- [Uncovering Cross-LLM Bias and Reasoning Contradictions of LLM-as-a-Judge for Generated Feedback (ACL 2026)](https://aclanthology.org/2026.nlp4call-1.20.pdf) — paper, verified 2026-12-10
