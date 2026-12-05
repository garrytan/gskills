# Resolver bench: run

GBrain 0.60.773.0, top_k 5, top_gate 0.6, engine lib. The openclaw setups send top_k 3 and min_match_strength description, with top_gate 0.6. openclaw+crowded also has 700 distractor skills in its catalog.

| Setup | Skills present (GBrain, gskills) | Rows left out (skill absent) | Right skill in block (held-out) | 95% CI | Block on no-skill rows | 95% CI | Paired change vs previous run (wave gate) | Release bars |
|---|---|---|---|---|---|---|---|---|
| openclaw | 50, 54 | 35 | 163/455 (35.8%) | 31.5% to 40.4% | 185/422 (43.9%) | 39.1% to 48.7% | no previous run | fail: right skill in block on 163/455 held-out skill rows, under 70%; block on 185/422 held-out no-skill rows; 95% upper bound above 20% |
| openclaw+crowded | 50, 54 | 35 | 73/455 (16.0%) | 12.9% to 19.7% | 37/422 (8.8%) | 6.4% to 11.9% | no previous run | fail: right skill in block on 73/455 held-out skill rows, under 70% |

Counted: yes (first counted run, no previous run). Previous run: none.
Setups left out: claude-code (not chosen with --setups); claude-code+gstack (not chosen with --setups); codex (not chosen with --setups); codex+gstack (not chosen with --setups).
Rows: bench/rows/gbrain.jsonl (sha256 e4f03e46afef)
Rows: bench/rows/no-skill.jsonl (sha256 ee576f3c4a36)
Kept GBrain skills: /workspace/gskills/coverage/gbrain-skills.json (sha256 22a84e0f5fcd, 50 names)
Sets: /workspace/gskills/sets.json (sha256 127405e4e2b1, default set 54 skills); the gated table is the default set
