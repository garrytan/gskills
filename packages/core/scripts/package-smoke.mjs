import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtime, skills } from '../test/runtime.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const tarball = `./gskills-core-${pkg.version}.tgz`;
const temp = mkdtempSync(join(tmpdir(), 'core-package-'));
const flags = ['--no-env-file', '--config=' + (process.platform === 'win32' ? 'NUL' : '/dev/null')];
const run = (cwd, command, args) => execFileSync(command, args, { cwd, stdio: 'inherit', timeout: 120_000 });
try {
  const packed = join(temp, 'packed'), copy = join(temp, 'standalone');
  for (const cwd of [packed, copy]) mkdirSync(cwd);
  const distDir = join(root, 'dist');
  rmSync(distDir, { recursive: true, force: true });
  assert.equal(existsSync(distDir), false, 'dist/ should be absent before clean-checkout pack');
  const packOut = execFileSync('npm', ['pack', '--pack-destination', packed, '--json', '--silent'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 120_000,
  });
  const [packInfo] = JSON.parse(packOut);
  assert.equal(existsSync(distDir), true, 'prepack must build dist/ from a clean checkout');
  assert.equal(packInfo.version, pkg.version);
  const packedPaths = new Set(packInfo.files.map(f => f.path));
  assert.ok(packedPaths.size > 50, 'clean-checkout pack must include compiled dist/ files, got ' + packedPaths.size);
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    for (const field of ['import', 'types']) {
      const rel = target[field].replace(/^\.\//, '');
      assert.ok(packedPaths.has(rel), 'packed tarball missing ' + field + ' target for ' + subpath + ': ' + rel);
    }
  }
  assert.ok(!packInfo.files.some(f => f.path.startsWith('test/') || f.path.startsWith('src/') || f.path.startsWith('scripts/')));
  const staged = join(temp, 'staged'), stagedPkg = join(staged, 'vendor/core'), stagedOutside = join(staged, 'lib/core');
  mkdirSync(stagedPkg, { recursive: true });
  mkdirSync(stagedOutside, { recursive: true });
  writeFileSync(join(stagedOutside, 'keep.txt'), 'keep');
  for (const name of ['LICENSE', 'README.md', 'package.json', 'tsconfig.json', 'src', 'scripts']) {
    cpSync(join(root, name), join(stagedPkg, name), { recursive: true });
  }
  symlinkSync(join(root, '../../node_modules'), join(staged, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const stagedPack = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--silent'], {
    cwd: stagedPkg, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 120_000,
  }))[0];
  assert.ok(stagedPack.files.some(f => f.path === 'dist/resolver/index.js'), 'staged prepack must compile dist/');
  assert.equal(readFileSync(join(stagedOutside, 'keep.txt'), 'utf8'), 'keep', 'prepack must not touch ../../lib/core');
  writeFileSync(join(packed, 'package.json'), '{"private":true,"type":"module"}');
  run(packed, 'npm', ['install', tarball, '--ignore-scripts', '--no-audit', '--no-fund']);
  cpSync(join(root, '../../lib/core'), join(copy, 'core'), { recursive: true });
  for (const cwd of [packed, copy]) {
    const isPacked = cwd === packed;
    const spec = name => JSON.stringify(isPacked ? '@gskills/core/' + name : './core/' + name + '.js');
    const host = JSON.stringify(runtime(join(cwd, 'state')));
    const packedImports = isPacked ? `
import * as resolverConfig from '@gskills/core/resolver/config';
import * as resolverPaths from '@gskills/core/resolver/paths';
import * as resolverLimits from '@gskills/core/resolver/limits';
import * as resolverCatalogFiles from '@gskills/core/resolver/catalog-files';
import * as resolverDailyLog from '@gskills/core/resolver/daily-log';
import * as resolverFrontmatter from '@gskills/core/resolver/frontmatter';
import * as resolverPinnedBlock from '@gskills/core/resolver/pinned-block';
import { PickerHttpError as RouterPickerHttpError, readRouterSpend } from '@gskills/core/resolver/router';
import * as resolverSources from '@gskills/core/resolver/sources';
import * as resolverBuild from '@gskills/core/resolver/build';
import * as resolverIndexFormat from '@gskills/core/resolver/index-format';
import * as resolverTokenize from '@gskills/core/resolver/tokenize';
import * as resolverFsutil from '@gskills/core/resolver/fsutil';
import * as resolverAll from '@gskills/core/resolver';
import { __setPickerTransportForTests, __setEmbedTransportForTests, __setVectorFloorForTests, __setBudgetLedgerStageHookForTests, sessionGcSettled, PickerHttpError as TestingPickerHttpError, runCredentialProviderContractTests } from '@gskills/core/testing';
` : '';
    const packedChecks = isPacked ? `
assert.equal(typeof resolverConfig.routerSettings, 'function');
assert.equal(typeof resolverPaths.gbrainStateRoot, 'function');
assert.equal(typeof resolverLimits.warmDeadlineMs, 'function');
assert.equal(typeof resolverCatalogFiles.readReceipt, 'function');
assert.equal(typeof resolverDailyLog.readRecentDailyLog, 'function');
assert.equal(typeof resolverFrontmatter.yamlFields, 'function');
assert.equal(typeof resolverPinnedBlock.parsePins, 'function');
assert.equal(typeof resolverSources.readDirSources, 'function');
assert.equal(typeof resolverBuild.buildSkillIndex, 'function');
assert.equal(typeof resolverIndexFormat.IndexReader, 'function');
assert.equal(resolverIndexFormat.RANKER_VERSION, 4);
assert.deepEqual([...resolverIndexFormat.SUPPORTED_READ_RANKER_VERSIONS], [3, 4]);
assert.equal(typeof resolverTokenize.splitWords, 'function');
assert.equal(typeof resolverFsutil.writeFileDurable, 'function');
assert.equal(typeof __setPickerTransportForTests, 'function');
assert.equal(typeof __setEmbedTransportForTests, 'function');
assert.equal(typeof __setVectorFloorForTests, 'function');
assert.equal(typeof __setBudgetLedgerStageHookForTests, 'function');
assert.equal(typeof sessionGcSettled, 'function');
assert.equal(typeof runCredentialProviderContractTests, 'function');
const contractRes = await runCredentialProviderContractTests((scenario) => {
  const env = {};
  for (const [p, v] of Object.entries(scenario.configured)) if (scenario.envVarByProvider[p]) env[scenario.envVarByProvider[p]] = v;
  for (const [p, v] of Object.entries(scenario.blank ?? {})) if (scenario.envVarByProvider[p]) env[scenario.envVarByProvider[p]] = v;
  const accountByEnvVar = Object.fromEntries(Object.entries(scenario.accountByProvider ?? {}).map(
    ([provider, account]) => [scenario.envVarByProvider[provider], account],
  ));
  return new EnvCredentialProvider({ env, accountByEnvVar });
});
assert.equal(contractRes.providerName, 'env');
assert.equal(typeof resolverAll.createBudgetLedger, 'function');
assert.equal('__setBudgetLedgerStageHookForTests' in resolverAll, false);
assert.equal(PickerHttpError, RouterPickerHttpError);
assert.equal(PickerHttpError, TestingPickerHttpError);
assert.ok(new RouterPickerHttpError(403) instanceof PickerHttpError);
assert.equal((await readRouterSpend(join(runtime.paths.stateRoot, 'clean-spend'))).charged_usd, 0);
if (!compiled) {
  for (const denied of ['dist/resolver/router-http.js', 'resolver/router-http', 'resolver/vectors', 'resolver/session', 'dist/host.js']) {
    let err;
    try { await import(['@gskills/core', denied].join('/')); } catch (e) { err = e; }
    assert.ok(err, 'expected unexported path to fail: ' + denied);
    const expectedCodes = process.versions.bun ? ['ERR_PACKAGE_PATH_NOT_EXPORTED', 'ERR_MODULE_NOT_FOUND'] : ['ERR_PACKAGE_PATH_NOT_EXPORTED'];
    assert.ok(expectedCodes.includes(err.code), 'unexpected error for ' + denied + ': ' + err.code + ' ' + err.message);
  }
}
` : '';
    writeFileSync(join(cwd, 'consumer.mjs'), `
import assert from 'node:assert/strict';
import { buildSkillIndexOffThread, parseComposes, PickerHttpError, RESOLVER_FEATURES, resolveSkills } from ${spec('resolver')};
import { startLaneWorker } from ${spec('lane-worker')};
import { startLaneWorker as hookLaneStartWorker } from ${spec('hook-lane')};
import { startHookWorker } from ${spec('hook-worker')};
import { createInprocResolverWorker } from ${spec('inproc-worker')};
import { HOOK_FIELD_CAP, readHookFields } from ${spec('hook-input')};
import { gbrainStateRoot, gskillsStateRoot, skillIndexRoot } from ${spec('paths')};
import { isSkillResolverCommand } from ${spec('hooks')};
import { assessSkillSafetyDiff, serializeOptMemoryRecord } from ${spec('safety')};
import { readJsonSource } from ${spec('packs')};
import { readSurfaced } from ${spec('dormancy')};
import { EnvCredentialProvider, GBrainCliCredentialProvider } from ${spec('credentials')};
import { loadBoundedYaml, parseSkillDoc } from ${spec('yaml')};
import { PRIORITY_OVERRIDE, DocumentConverterRegistry, DocumentConversionError, EpubConverter, PdfOcrConverter, probeIngestionTools, createDefaultConverterRegistry, writeZipArchive } from ${spec('converters')};
${packedImports}
import { once } from 'node:events';
import { dirname, join } from 'node:path';
const runtime = ${host}, compiled = process.argv.includes('--compiled');
const skills = ${JSON.stringify(skills)};
assert.equal(typeof startHookWorker, 'function');
assert.equal(startLaneWorker, hookLaneStartWorker);
assert.equal(typeof gbrainStateRoot, 'function');
assert.equal(typeof gskillsStateRoot, 'function');
assert.equal(typeof skillIndexRoot, 'function');
assert.equal(readSurfaced(runtime.paths.stateRoot), null);
assert.equal(assessSkillSafetyDiff('', '').safe, true);
assert.ok(!serializeOptMemoryRecord({
  schema_version: 1, ts: '2026-01-01T00:00:00Z', source: 'gskills-mine', skill: '<REDACTED:email>',
  root_cause: 'r', edit: 'e', rationale: 'why', predicted_outcome: 'p', observed_outcome: null, model: 'user', benchmark: null,
}).endsWith('\\n'));
assert.ok(isSkillResolverCommand('GSKILLS_HOOK_LANE=skill-resolver gskills hook user-prompt'));
assert.equal(readJsonSource(JSON.stringify(skills)).skills.length, skills.length);
assert.equal(RESOLVER_FEATURES.includes('composes'), true);
assert.equal(RESOLVER_FEATURES.includes('path_routed'), true);
assert.equal(RESOLVER_FEATURES.includes('inproc_worker'), true);
assert.equal(RESOLVER_FEATURES.includes('applicability_layer'), true);
assert.equal(typeof createInprocResolverWorker, 'function');
assert.equal(typeof readHookFields, 'function');
assert.equal(HOOK_FIELD_CAP, 8192);
assert.equal(parseComposes(['open-drafting-standard']).composes[0].mode, 'required');
const parsedDoc = parseSkillDoc(['---', 'name: cred-smoke', 'description: Standalone credential check.', 'mutating: false', 'env:', '  - EXA_API_KEY', 'credentials:', '  - provider: exa', '    kind: api_key', '    scopes: [search:read]', '    mutating: false', '    offline_capable: true', '    via: direct', '    env_fallback: EXA_API_KEY', '---', 'Body'].join(String.fromCharCode(10)));
assert.equal(parsedDoc.credentials?.length, 1);
assert.equal(loadBoundedYaml('ok: true').ok, true);
assert.equal(PRIORITY_OVERRIDE, -1.0);
assert.equal(typeof DocumentConverterRegistry, 'function');
assert.equal(typeof EpubConverter, 'function');
assert.equal(typeof PdfOcrConverter, 'function');
assert.ok(new DocumentConversionError('document_unreadable', 'm', 's', 'r') instanceof Error);
const convProbe = probeIngestionTools({ env: { PATH: '' }, cache: false });
assert.equal(convProbe.text_ready, false);
assert.equal(convProbe.ocr_ready, false);
const convReg = createDefaultConverterRegistry({ pdf: { env: { PATH: '' } } });
const epubSample = writeZipArchive([
  ['mimetype', 'application/epub+zip'],
  ['META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
  ['OEBPS/content.opf', '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Smoke Book</dc:title></metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>'],
  ['OEBPS/ch1.xhtml', '<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter&nbsp;1</h1><p>Alpha&mdash;Beta</p></body></html>'],
]);
const epubConv = await convReg.convert(epubSample, { filename: 'smoke.epub' });
assert.equal(epubConv.title, 'Smoke Book');
assert.ok(epubConv.markdown.includes('Chapter 1'));
assert.ok(epubConv.markdown.includes('Alpha\u2014Beta'));
const envCredReport = await new EnvCredentialProvider({ env: { EXA_API_KEY: 'smoke-val' } }).checkReadiness(parsedDoc.credentials);
assert.equal(envCredReport.readiness, 'ready');
assert.equal(JSON.stringify(envCredReport).includes('smoke-val'), false);
const unavailableCli = await new GBrainCliCredentialProvider({ gbrainBin: 'nonexistent-gbrain-bin-smoke' }).checkReadiness(parsedDoc.credentials);
assert.equal(unavailableCli.readiness, 'backend_unavailable');
${packedChecks}
if (!compiled) {
  const receipt = await buildSkillIndexOffThread({ catalog: 'books', fromJson: JSON.stringify(skills), fromJsonStdin: true }, {runtime});
  assert.equal(receipt.ranker.version, 4);
  assert.equal(receipt.ranker.params.w.body, 0.2);
  // Dual-read v3 smoke fixture derived from the built v4 index (strips additive v4 n-gram sections)
  const { createHash } = await import('node:crypto');
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  const v4Dir = join(runtime.paths.stateRoot, 'skill-index', 'books');
  const v3Dir = join(runtime.paths.stateRoot, 'skill-index', 'books-v3');
  mkdirSync(v3Dir, { recursive: true });
  const raw = readFileSync(join(v4Dir, 'index.bin'));
  const hLen = raw.readUInt32LE(8);
  const hdr = JSON.parse(raw.subarray(44, 44 + hLen).toString('utf8'));
  const oldBase = (44 + hLen + 7) & ~7;
  const v3End = hdr.sections.ngramOff[0];
  const body = raw.subarray(oldBase, v3End);
  hdr.ranker.version = 3;
  hdr.ranker.params.w.body = 0.35;
  delete hdr.n_ngram_postings;
  for (const k of ['ngramOff', 'ngramDoc', 'ngramTf', 'ngramNorm']) delete hdr.sections[k];
  const shift = (base) => {
    const out = { ...hdr, sections: {} };
    for (const [k, [off, len]] of Object.entries(hdr.sections)) out.sections[k] = [off - oldBase + base, len];
    return out;
  };
  let hBytes = Buffer.from(JSON.stringify(shift(oldBase)));
  let newBase = (44 + hBytes.length + 7) & ~7;
  for (let i = 0; i < 4; i++) {
    hBytes = Buffer.from(JSON.stringify(shift(newBase)));
    const nextBase = (44 + hBytes.length + 7) & ~7;
    if (nextBase === newBase) break;
    newBase = nextBase;
  }
  const v3Bin = Buffer.alloc(newBase + body.length);
  raw.copy(v3Bin, 0, 0, 8);
  v3Bin.writeUInt32LE(hBytes.length, 8);
  createHash('sha256').update(hBytes).digest().copy(v3Bin, 12);
  hBytes.copy(v3Bin, 44);
  body.copy(v3Bin, newBase);
  writeFileSync(join(v3Dir, 'index.bin'), v3Bin);
  const v3Rec = JSON.parse(readFileSync(join(v4Dir, 'receipt.json'), 'utf8'));
  v3Rec.catalog.name = 'books-v3';
  delete v3Rec.catalog.applicability;
  v3Rec.ranker.version = 3;
  v3Rec.ranker.params.w.body = 0.35;
  v3Rec.index.size = v3Bin.length;
  v3Rec.index.index_hash = createHash('sha256').update(v3Bin).digest('hex');
  writeFileSync(join(v3Dir, 'receipt.json'), JSON.stringify(v3Rec));
}
const input = { message: '/catalog books' };
const result = await resolveSkills(input, { runtime, catalogs: ['books'], offline: true });
assert.equal(result.output.suggestions[0].id, 'catalog');
assert.equal(result.output.ranker.version, 4);
const v3Result = await resolveSkills(input, { runtime, catalogs: ['books-v3'], offline: true });
assert.equal(v3Result.output.suggestions[0].id, 'catalog');
assert.equal(v3Result.output.ranker.version, 3);
const worker = startLaneWorker(compiled ? join(dirname(Bun.main), 'worker.mjs') : new URL('./worker.mjs', import.meta.url));
assert.ok(worker);
try {
  const wait = () => once(worker, 'message', { signal: AbortSignal.timeout(5000) });
  assert.deepEqual((await wait())[0], {ready:true});
  worker.postMessage({ input, runtime, catalogs: ['books'], deadlineMs: 2000, router:false });
  assert.equal((await wait())[0].output.suggestions[0].id, 'catalog');
} finally { await worker.terminate(); }
if (!compiled) {
  const inproc = createInprocResolverWorker({
    runtime: { ...runtime, pathRouted: true },
    catalogs: ['books'],
    harness: 'openclaw',
    deadlineMs: 2000,
  });
  try {
    const res = await inproc.resolve({ message: '/catalog books' });
    assert.equal(res.failedOpen, false);
    assert.equal(res.suggestions[0].id, 'catalog');
    assert.ok(res.block.includes('gskills_read({id})'), 'expected OpenClaw path-routed load line, got: ' + res.block);
    await inproc.flushCommits();
    assert.equal(readSurfaced(runtime.paths.stateRoot)?.skills?.catalog?.days, 1);
  } finally {
    await inproc.close();
    const { rmSync: rmFile } = await import('node:fs');
    rmFile(join(runtime.paths.stateRoot, 'skill-surfaced.json'), { force: true });
  }
}
`);
    writeFileSync(join(cwd, 'worker.mjs'), `import { startHookWorker } from ${spec('hook-worker')}; await startHookWorker({});\n`);
    run(cwd, process.execPath, ['consumer.mjs']);
    run(cwd, 'bun', [...flags, 'consumer.mjs']);
    if (cwd === packed) {
      run(cwd, 'bun', [...flags, 'build', '--compile', '--format=esm', '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig', 'consumer.mjs', 'worker.mjs', '--outfile', 'consumer']);
      rmSync(join(cwd, 'worker.mjs'));
      rmSync(join(cwd, 'node_modules'), { recursive: true });
      run(cwd, join(cwd, 'consumer'), ['--compiled']);
    }
  }
  console.log('Packed, standalone and compiled consumer imports and worker turns passed.');
} finally { rmSync(temp, { recursive: true, force: true }); }
