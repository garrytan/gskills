# Check editorial proposals offline

This repository-only tool turns one synthetic stage request into one untrusted proposal response. It does not install a skill, call a model, assign identity, grant access, or publish anything.

Run the local controls in a clean checkout with `bun test test/tools/proposals.test.mjs`. They use an original field guide passage. No external files or package install are needed.

For contract checks, supply the exact matching v1 schema and vectors as local files. The tool pins both RFC 8785 digests in `contract.mjs`; changing either requires a new agreement and independent checks on both sides. Install the isolated development dependencies once, then run offline with Node 22 or 24:

```sh
npm ci --prefix tools/proposals --ignore-scripts
node tools/proposals/check.mjs "$SCHEMA" "$VECTORS"
node tools/proposals/stage.mjs "$SCHEMA" "$VECTORS" < request.json
```

`check.mjs` reports the request, response, book and social cases individually. It tests exact byte ranges against the supplied text and its mapping to the source. `otherDefinitions` counts the host-only cases outside this check. A clean run is not proof of stored record integrity or permission to read an idea.

`stage.mjs` uses a deterministic exercise, not a quality model. Extraction selects the first bounded single-sentence line ending in a period. Rewrite changes the title and keeps evidence. Rating returns fixed calibration components and reasons, never a total. Review the quoted bytes and context independently before relying on a proposal.

`render.mjs` checks private test documents separately from parsed contract inputs. It compares one complete book chunk with its chapter, pages and exact quote, or checks a short-form card with the native section parser and the shared atom vocabulary. The book helper preserves numeric score in frontmatter. The card check supports the simple single-line fields and ordered private sections in the test, not arbitrary Markdown. Neither format can stand in for the other. A valid input may still be too short for its native format. Installed validators are unchanged.
