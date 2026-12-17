# Mega-Skillify Error Codes

Canonical `GSKILLS_MS_*` reference. Format: **what** | **side_effects** | **fix** | **recovery**.
Include `context`: `skill_version`, `overrides`, `env_vars` (names only), `tool_exit`, `cause`.

### GSKILLS_MS_OK
Clean run | assets verified | none | none

### GSKILLS_MS_INVALID_SLUG
Bad slug `^[a-z0-9]+(?:-[a-z0-9]+)*$` | none | lowercase-hyphen slug | rerun 0

### GSKILLS_MS_CONFLICT
Target exists (`abort`/declined) | none | `new-slug`, `out_dir`, overwrite | rerun 0

### GSKILLS_MS_PRIVACY_HOLD
Private unattended | none sent | `RESEARCH_ONLY`/interactive | `BLOCKED` if `hardened`, else `RESEARCH_ONLY`

### GSKILLS_MS_THIN_CORPUS
<5 exemplars | none written | add sources or `allow_small_corpus: true` | rerun 1

### GSKILLS_MS_SKILL_GATE
Failed `mine lint` or Layer-1 `check` (2x) | draft in `<run-dir>` | fix errors/warnings/refusals | `INCOMPLETE`

### GSKILLS_MS_THREAT_SCAN_FAILED
Layer-2 `audit-skill.mjs` non-zero (except 3) or `ok!==true` | blocked | fix target/findings | fail closed

### GSKILLS_MS_INSTALL_REFUSED
`mine add --local-only` non-zero | partial on exit 3 (installed, reindex degraded); else none | relay `reindex[].fix/error` (3) or `fix:` | fix refresh/admission

### GSKILLS_MS_KLAW_FAIL
Failed K-Laws (2x) | 0 judge calls | satisfy checks | `INCOMPLETE`

### GSKILLS_MS_EVAL_MISSING
`cross-modal-eval` absent | none | `gskills add publishing-checks` or `RESEARCH_ONLY` | optional

### GSKILLS_MS_EVAL_KEYS_MISSING
`eval.mjs --plan` exit 1 | none | set keys or `--judges` (`>=2` labs, `panel_reduced`) | subset/`RESEARCH_ONLY`

### GSKILLS_MS_EVAL_USAGE
`eval.mjs` exit 4 (usage/resume/`plan_sha256`) | none | inspect stderr; re-`--plan` | no silent downgrade

### GSKILLS_MS_EVAL_TOO_LARGE
Deliverable >400k chars unattended | 0 judge calls | trim or `RESEARCH_ONLY` | `BLOCKED`

### GSKILLS_MS_PANEL_INCOMPLETE
`aggregate.complete === false` | partial receipt | 1 retry `-retry1.json` (transient HTTP) | halt `INCOMPLETE` on refusal/JSON/exhausted retry; never baseline incomplete `C0`

### GSKILLS_MS_BASELINE_DRIFT
`compareBaseline` drift | receipt saved | ask once interactively; unattended halt | `INCOMPLETE`

### GSKILLS_MS_REGRESSION
Overall/dim drop >0.5 | receipt saved | promote first pass w/o drift; else keep prior | within `max_cycles`

### GSKILLS_MS_BELOW_BAR
Panel `pass === false` | receipt saved | revise; never promote over `pass: true` | final -> `FAILED_BAR`

### GSKILLS_MS_LIVE_LINKS_SKIPPED
Offline links (`live_links: off`/private unconfirmed) | 0 HTTP | `live_links: on` when safe | `PASSED_LINKS_UNCONFIRMED` if eval passed (keep `RESEARCH_ONLY`/`FAILED_BAR`)

### GSKILLS_MS_LINKS_BLOCKING
`check-links.mjs` exit 1 (2x) | freeze aborted | fix/remove bad links | `INCOMPLETE`

### GSKILLS_MS_LINK_GATE_MISSING
`check-links.mjs`/`cite.mjs` missing/exit 2 | freeze aborted | `gskills doctor` | `BLOCKED`

### GSKILLS_MS_DIGEST_MISMATCH
Live SHA-256 != `final-manifest.json` | halted | print SHA-256s; recopy `final/` | `ERROR`
