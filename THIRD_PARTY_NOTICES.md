# Third-party notices

## Optional local checks

The local CSS and video checks are original scripts. The encoder probe asks the
host media encoder for its feature lists and does not bundle any encoder binary.

## GBrain

These folders and files are copied unchanged from GBrain (https://github.com/garrytan/gbrain) and are covered by GBrain's licence below:

- `skills/academic-verify/`
- `skills/article-enrichment/`
- `skills/ask-user/`
- `skills/blog-ingest/`
- `skills/brain-pdf/`
- `skills/briefing/`
- `skills/bulk-ingestion/`
- `skills/citation-graph-ingest/`
- `skills/cold-start/`
- `skills/company-brainify/`
- `skills/conversation-archive/`
- `skills/daily-task-manager/`
- `skills/daily-task-prep/`
- `skills/fact-check/`
- `skills/meeting-ingestion/`
- `skills/perplexity-research/`
- `skills/research-compendium/`
- `skills/two-tier-extraction/`
- `skills/voice-note-ingest/`
- `skills/webhook-transforms/`
- `skills/_brain-filing-rules.md`
- `skills/conventions/brain-first.md`
- `skills/conventions/cron-via-minions.md`
- `skills/conventions/cross-modal.yaml`
- `skills/conventions/model-routing.md`
- `skills/conventions/quality.md`
- `skills/conventions/regex-discipline.md`
- `skills/conventions/subagent-routing.md`
- `skills/conventions/test-before-bulk.md`
- `skills/conventions/untrusted-content.md`

The release the copies come from is named in [gskills.json](gskills.json) (`requires.gbrain.copies_tag`). It can be newer than the oldest GBrain release gskills supports. The coverage check (`coverage/identity.ts`) confirms that each listed folder and file matches GBrain's copy byte for byte.

`skills/book-mirror/` was adapted from GBrain release v0.60.781.0 and is maintained in gskills (`maintained_in: "gskills"` in `coverage/gbrain-skills.json`), covered by GBrain's MIT licence below.

`@gskills/core` (`packages/core/` and its bundled copy in `lib/core/`) adapts skill-resolver, tokenizer, pricing, and hook utilities originally written for GBrain, under the same MIT licence below.

```text
MIT License

Copyright (c) 2026 Garry Tan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## GOV.UK style guide

`skills/govuk-style/` restates rules from the GOV.UK style guide and content design guidance, published by the Government Digital Service (https://www.gov.uk/guidance/style-guide), in gskills' own words. Contains public sector information licensed under the Open Government Licence v3.0 (https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/).

The optional plain-English checks address writing patterns also covered by
[humanizer](https://github.com/blader/humanizer) and
[stop-slop](https://github.com/hardikpandya/stop-slop) (both MIT). The checks,
phrase list and examples were written independently. No code or rule text
from either project is included.

## Inter and Source Serif 4 fonts

`skills/page-layout/assets/fonts/` holds unmodified font files copied from each family's own release, under the SIL Open Font License 1.1. Each family's licence file is copied unchanged beside its fonts: `LICENSE-Inter.txt` is Inter's LICENSE.txt and `LICENSE-SourceSerif4.txt` is Source Serif's LICENSE.md. Source Serif carries the Reserved Font Name "Source", so its files are never modified here.

- **Inter 4.1** (https://github.com/rsms/inter/releases/tag/v4.1, `Inter-4.1.zip`, folder `extras/ttf/`), copyright 2016 The Inter Project Authors: Inter-Regular.ttf, Inter-Italic.ttf, Inter-Medium.ttf, Inter-Bold.ttf, InterDisplay-Regular.ttf, InterDisplay-Bold.ttf, InterDisplay-ExtraBold.ttf.
- **Source Serif 4, version 4.005** (https://github.com/adobe-fonts/source-serif/releases/tag/4.005R, `source-serif-4.005_Desktop.zip`, folder `TTF/`), copyright 2014 - 2023 Adobe, with Reserved Font Name "Source": SourceSerif4-Regular.ttf, SourceSerif4-It.ttf, SourceSerif4-Semibold.ttf, SourceSerif4-Bold.ttf, SourceSerif4Display-It.ttf, SourceSerif4Display-Semibold.ttf, SourceSerif4Display-Black.ttf.

The SHA-256 of each file, which matches the same file in the release:

```text
40d692fce188e4471e2b3cba937be967878f631ad3ebbbdcd587687c7ebe0c82  Inter-Regular.ttf
bbc051dd204b5019a1aa0bc0ae2aa8a05ab13e7a3f979fa357631dc7feb6833a  Inter-Italic.ttf
97ad806f526e41546d46365bb3a393145f75b7b1568913db74549ad8b8dba872  Inter-Medium.ttf
288316099b1e0a47a4716d159098005eef7c0066921f34e3200393dbdb01947f  Inter-Bold.ttf
99614bda7ff423aaf470990692dd93613a5971ab4446e4a6d5a83b3d74865074  InterDisplay-Regular.ttf
b74c8e0dd744b3347faca4c96bc7b2e32f7d6f62300a79b1d1a99331e44a5bc4  InterDisplay-Bold.ttf
776d88313defcd42d33bc43bddcba6fc1e93ee3eaeca1c1ded2eacf2baec9d24  InterDisplay-ExtraBold.ttf
e5a4ee6a3d87bb9024796be390c6771e2a0eb1883dae25effaf57ca01668e24b  SourceSerif4-Regular.ttf
9d2950a8f1da66e21502c35d646a1d2148e79f9ea43fd2158cf02f5232e7f430  SourceSerif4-It.ttf
36db62940cb5728b12b1802476dc7fcf4c6c519a7bdd476ba23a4e555fc4655f  SourceSerif4-Semibold.ttf
7cf4f4e1ad74f45058d5bc61716b82560442fbdcd9d3654d2dea96bf6c683d86  SourceSerif4-Bold.ttf
7f0a515865cf4caae88931e12264dfa2180ac58be5a1997a5633049e84010e21  SourceSerif4Display-It.ttf
ba711c7443224e9c95bc5fcd24a98f3d921e50b3873c27667884351067927a03  SourceSerif4Display-Semibold.ttf
bb82537dd5a4ddf033bc2625a2e1d6ecf7b201ad597bec540b9dcc8be90f0737  SourceSerif4Display-Black.ttf
```

`skills/web-artifact/style/` holds three Inter 4.1 fonts cut down to the Latin characters a web page needs and saved as WOFF2, so a page can carry them inside its own file. They come from the files above, stay under the SIL Open Font License 1.1 and have `LICENSE-Inter.txt` beside them. Because they are modified, their SHA-256 differs from the release:

```text
cf83b940c04b80d29d52af5f823657a4fd7fdb73edddd4f76fafeb1d46682039  Inter-Medium.woff2
8049584f4b0a871ce5440e3bc59bdb6de71a791648bd63f10b4370d8818fed33  Inter-Bold.woff2
a6e48fb1a1f24184713bde5a673428d1a6ca43142df6b358774fa086632cb879  InterDisplay-ExtraBold.woff2
```

## QR Code generator library (Project Nayuki)

`skills/qr-code/scripts/qr.mjs` is a port of parts of Project Nayuki's QR Code generator library (https://github.com/nayuki/QR-Code-generator, TypeScript edition): its version tables, its count of raw data modules, its Reed-Solomon divisor and remainder, the block split and interleaving, the alignment pattern positions, the format and version bits and the zigzag placement. It is covered by that library's licence:

```text
QR Code generator library (TypeScript)

Copyright (c) Project Nayuki. (MIT License)
https://www.nayuki.io/page/qr-code-generator-library

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:
- The above copyright notice and this permission notice shall be included in
  all copies or substantial portions of the Software.
- The Software is provided "as is", without warranty of any kind, express or
  implied, including but not limited to the warranties of merchantability,
  fitness for a particular purpose and noninfringement. In no event shall the
  authors or copyright holders be liable for any claim, damages or other
  liability, whether in an action of contract, tort or otherwise, arising from,
  out of or in connection with the Software or the use or other dealings in the
  Software.
```

## parcha-skills (Parcha Labs)

Three skills are adapted from skills in parcha-skills (https://github.com/Parcha-ai/parcha-skills): `skills/code-pr/` takes its proof ladder from the blast-radius skill and its symptomatic-or-fundamental label from the systems-thinking notes, `skills/precap/` takes the structure and modes of the precap skill, and `skills/verify-release/` takes the method and some of the wording of the verify-release skill. Each names its source. `skills/recall/` takes only an idea from parcha-skills' recall and recap skills, searching past sessions before starting again; its text and script are written fresh. parcha-skills is covered by this licence:

```text
MIT License

Copyright (c) 2026 Parcha Labs, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## awesome-seedance (LearnPrompt)

The beat structure in `skills/comedy-video-skit/` is adapted from the seedance-meme-comedy skill in awesome-seedance (https://github.com/LearnPrompt/awesome-seedance), rewritten here in gskills' own words. awesome-seedance is covered by this licence:

```text
MIT License

Copyright (c) 2026 LearnPrompt

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## js-yaml

The bundled copy distribution under `lib/core/` embeds `js-yaml` (https://github.com/nodeca/js-yaml, MIT licence; notice also shipped at [lib/core/LICENSE-js-yaml.txt](lib/core/LICENSE-js-yaml.txt)). The `@gskills/core` package tarball imports `js-yaml` as a declared dependency rather than bundling it.

```text
(The MIT License)

Copyright (C) 2011-2015 by Vitaly Puzrin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## Legal contract triage and diligence patterns (anthropics/claude-for-legal and anthropics/knowledge-work-plugins)

`skills/nda-triage/`, `skills/contract-review/`, and `skills/diligence-table/` are clean-room Node.js implementations inspired by legal review and diligence workflow patterns from anthropics/claude-for-legal (https://github.com/anthropics/claude-for-legal, commit `4a6c651889c9`, Apache License 2.0) and anthropics/knowledge-work-plugins (https://github.com/anthropics/knowledge-work-plugins, commit `93a4bd1e3f6d`, Apache License 2.0). No upstream source code or files were copied.

## Local SQL, EDA, statistical verification, and chart audit patterns (duckdb/duckdb-skills, K-Dense-AI/scientific-agent-skills, and anthropics/knowledge-work-plugins)

`skills/duckdb-sql/`, `skills/local-eda/`, `skills/statistical-analysis/`, and `skills/data-viz-audit/` are clean-room Node.js implementations inspired by local analytical query, exploratory profiling, statistical verification, and visualization audit patterns from duckdb/duckdb-skills (https://github.com/duckdb/duckdb-skills, commit `44dfbbb414e5`, MIT License), K-Dense-AI/scientific-agent-skills (https://github.com/K-Dense-AI/scientific-agent-skills, commit `06ce43d05936`, MIT License), and anthropics/knowledge-work-plugins (https://github.com/anthropics/knowledge-work-plugins, commit `93a4bd1e3f6d`, Apache License 2.0). No upstream source code or files were copied.

## GTM audit patterns (coreyhaines31/marketingskills and coreyhaines31/makerskills)

`skills/pricing-model/`, `skills/landing-page-cro/`, `skills/technical-seo-audit/`, and `skills/decision-matrix/` are clean-room Node.js implementations inspired by domain checklist concepts from coreyhaines31/marketingskills (https://github.com/coreyhaines31/marketingskills, commit `b985a4d73074`, MIT License) and coreyhaines31/makerskills (https://github.com/coreyhaines31/makerskills, commit `cd56b1742f4a`, MIT License). No upstream source code or files were copied.

## Last-30-days public-API topic pulse patterns (mvanhorn/last30days-skill)

`skills/last30days-pulse/` is a clean-room Node.js implementation inspired by recent-topic aggregation concepts from mvanhorn/last30days-skill (https://github.com/mvanhorn/last30days-skill, commit `7b4eb89f7497`, MIT License), built strictly on official public APIs and DNS-pinned fetching with zero cookie or browser-session scraping. No upstream source code or files were copied.
