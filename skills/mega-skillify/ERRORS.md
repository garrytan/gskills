# Mega-Skillify Error Codes

Canonical `GSKILLS_MS_*` reference. Format: **what** | **side_effects** | **fix** | **recovery**.
Include `context`: `skill_version`, `overrides`, `env_vars` (names only), `tool_exit`, `cause`.

### GSKILLS_MS_OK
Clean run | assets verified | none | none

### GSKILLS_MS_INVALID_SLUG
Bad slug `^[a-z0-9]+(?:-[a-z0-9]+)*$` | none | lowercase-hyphen slug | rerun Phase 0

### GSKILLS_MS_CONFLICT
Target exists (`abort`/declined) | none | `new-slug`, `out_dir`, or overwrite | rerun Phase 0

### GSKILLS_MS_PRIVACY_HOLD
Private input unattended | none sent | `RESEARCH_ONLY` or interactive | `RESEARCH_ONLY`

### GSKILLS_MS_THIN_CORPUS
<5 full-text exemplars | none written | add sources or `allow_small_corpus: true` | rerun Phase 1

### GSKILLS_MS_SKILL_GATE
Failed `mine lint` or Layer-1 `gskills check` (2 repairs) | draft in `<run-dir>` | fix errors/warnings/refusals | `INCOMPLETE`

### GSKILLS_MS_THREAT_SCAN_FAILED
Layer-2 `audit-skill.mjs` non-zero exit (except 3) or `ok!==true` | blocked | fix target/findings | fail closed

### GSKILLS_MS_INSTALL_REFUSED
`gskills mine add --local-only` non-zero exit | none | relay CLI `fix:` | fix admission/collision error

### GSKILLS_MS_KLAW_FAIL
Failed binary K-Laws (2 repairs) | 0 judge calls | satisfy failing checks | `INCOMPLETE`

### GSKILLS_MS_EVAL_MISSING
`cross-modal-eval` missing | none | `gskills add publishing-checks` + restart or `RESEARCH_ONLY` | downgrade optional

### GSKILLS_MS_EVAL_KEYS_MISSING
`eval.mjs --plan` exit 1 | none | set keys or `--judges <subset>` (`>=2` labs, `panel_reduced`) | subset/`RESEARCH_ONLY`

### GSKILLS_MS_EVAL_USAGE
`eval.mjs` exit 4 (usage/resume key/`plan_sha256`) | none | inspect stderr; re-`--plan` snapshot | never silently downgrade

### GSKILLS_MS_EVAL_TOO_LARGE
Deliverable >400,000 chars unattended | 0 judge calls | trim or `RESEARCH_ONLY` | `BLOCKED`

### GSKILLS_MS_PANEL_INCOMPLETE
`aggregate.complete === false` | partial receipt | 1 retry `-retry1.json` on transient network/HTTP only | never retry refusal/bad JSON or baseline `C0`

### GSKILLS_MS_BASELINE_DRIFT
`compareBaseline` revision/config drift | receipt saved | interactive ask once; unattended halt | `INCOMPLETE`

### GSKILLS_MS_REGRESSION
Overall/dim drop >0.5 | receipt saved | promote if first pass w/o drift, else keep prior | within `max_cycles`

### GSKILLS_MS_BELOW_BAR
Complete panel `pass === false` | receipt saved | revise; never promote over `pass: true` | final -> `FAILED_BAR`

### GSKILLS_MS_LIVE_LINKS_SKIPPED
Offline link check (`live_links: off` or private unattended) | 0 HTTP | `live_links: on` when safe | `PASSED_LINKS_UNCONFIRMED`

### GSKILLS_MS_LINKS_BLOCKING
`check-links.mjs` exit 1 (2 repairs) | freeze aborted | fix/remove bad links | `INCOMPLETE`

### GSKILLS_MS_LINK_GATE_MISSING
Mandatory `check-links.mjs`/`cite.mjs` missing or exit 2 | freeze aborted | `gskills doctor` | `BLOCKED`

### GSKILLS_MS_DIGEST_MISMATCH
Live SHA-256 != `final-manifest.json` | halted | print expected/actual SHA-256; recopy `final/` | `ERROR`
