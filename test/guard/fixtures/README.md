# Guard fixtures

These files back [guard.json](../../../guard.json), the list of tools gskills makes ask first. The `guard` public check (`node tools/check/run.mjs --only guard`) reads them.

- `families/<family>.json` is the full tool list of one MCP server package, read on the date in `captured` from the published package named there (`method: source` reads the tool definitions in its built code, `method: manifest` the tool list file it loads). Every name guard.json gives for that family, guarded, never or proxy, must be in this list, at the same version.
- `classes/<class>.json` is one call per action class (send, spend, delete, publish) that must ask first, and one nearby call on the same server that must keep running as before. Every address, id and text in them is made up: addresses use example.com and ids say `example`.

To move a family to a newer release, read its tool list again from that release, update its file here and its `version` in guard.json together, then run `node tools/guard/build.mjs` to regenerate [docs/guarded-tools.md](../../../docs/guarded-tools.md).
