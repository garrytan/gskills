import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
const distOnly = process.argv.includes('--dist-only');
const check = process.argv.includes('--check');
if (distOnly && check) throw new Error('Cannot combine --dist-only and --check');
rmSync(join(root, 'dist'), { recursive: true, force: true });
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', root], { stdio: 'inherit', timeout: 60_000 });
if (!distOnly) {
  const { build } = await import('esbuild');
  const outdir = resolve(root, '../../lib/core');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const entryPoints = Object.fromEntries(
    Object.entries(pkg.exports)
      .filter(([key]) => key !== './testing' && !key.startsWith('./resolver/'))
      .map(([key, value]) => [key.slice(2), value.import]),
  );
  for (const name of ['build-entry', 'hook-entry', 'inproc-entry']) entryPoints[name] = './dist/resolver/' + name + '.js';
  const result = await build({
    absWorkingDir: root, entryPoints, outdir, bundle: true, splitting: true, write: false,
    platform: 'node', target: 'node22', format: 'esm', legalComments: 'none',
    minifySyntax: false, minifyWhitespace: false,
    plugins: [{
      name: 'embedded-yaml',
      setup(builder) {
        builder.onResolve({ filter: /^js-yaml$/ }, () => ({ path: 'js-yaml', namespace: 'vendor' }));
        builder.onLoad({ filter: /.*/, namespace: 'vendor' }, () => ({
          contents: readFileSync(fileURLToPath(import.meta.resolve('js-yaml')), 'utf8'), loader: 'js',
        }));
      },
    }],
  });
  const files = new Map(result.outputFiles.map(f => [basename(f.path), f.contents]));
  files.set('package.json', Buffer.from('{"type":"module"}\n'));
  files.set('LICENSE-js-yaml.txt', readFileSync(join(dirname(require.resolve('js-yaml/package.json')), 'LICENSE')));
  if (check) {
    const actual = readdirSync(outdir).sort();
    if (JSON.stringify(actual) !== JSON.stringify([...files.keys()].sort()) ||
        actual.some(name => !readFileSync(join(outdir, name)).equals(files.get(name)))) {
      throw new Error('lib/core differs from the build; run npm run build -w packages/core');
    }
  } else {
    rmSync(outdir, { recursive: true, force: true });
    mkdirSync(outdir, { recursive: true });
    for (const [name, bytes] of files) writeFileSync(join(outdir, name), bytes);
  }
}
