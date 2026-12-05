// Preloaded into a run.mjs child by one test: the VERDICT line is written,
// then its append fails, as if the lock could not be released, so the test can
// see that a logged decision keeps its staged verdict.
import fs from 'node:fs';
import { plugin } from 'bun';

plugin({
  name: 'verdict-late',
  setup(build) {
    build.onLoad({ filter: /tools\/custody\/log\.mjs$/ }, ({ path }) => {
      const src = fs.readFileSync(path, 'utf8').replace('export function append(', 'function appendLine(');
      const wrap = "\nexport function append(root, entry, ...rest) {\n  const out = appendLine(root, entry, ...rest);\n  if (entry.kind === 'VERDICT') throw Object.assign(new Error('unlock failed'), { code: 'EIO' });\n  return out;\n}\n";
      return { loader: 'js', contents: src + wrap };
    });
  },
});
