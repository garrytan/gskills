import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ALL_HARNESS_BINS, filteredPath, install, jsonError, makeEnv, makeSource, REPO, run, shimBin, tempDir } from './helpers.mjs';

setDefaultTimeout(120_000);

function convertBinToV3(catDir, { ownerPrefix = 'gskills' } = {}) {
  const raw = fs.readFileSync(path.join(catDir, 'index.bin'));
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
  fs.writeFileSync(path.join(catDir, 'index.bin'), v3Bin);

  const rec = JSON.parse(fs.readFileSync(path.join(catDir, 'receipt.json'), 'utf8'));
  rec.ranker.version = 3;
  rec.ranker.params.w.body = 0.35;
  rec.index.size = v3Bin.length;
  rec.index.index_hash = createHash('sha256').update(v3Bin).digest('hex');
  if (Array.isArray(rec.build?.rebuild_argv) && rec.build.rebuild_argv.length > 0) {
    rec.build.rebuild_argv[0] = ownerPrefix;
  }
  fs.writeFileSync(path.join(catDir, 'receipt.json'), JSON.stringify(rec, null, 2));
}

function patchRankerVersion(catDir, badVersion) {
  const binPath = path.join(catDir, 'index.bin');
  const raw = fs.readFileSync(binPath);
  const hLen = raw.readUInt32LE(8);
  const hdr = JSON.parse(raw.subarray(44, 44 + hLen).toString('utf8'));
  const oldBase = (44 + hLen + 7) & ~7;
  const body = raw.subarray(oldBase);
  hdr.ranker.version = badVersion;
  const shift = (base) => {
    const out = structuredClone(hdr);
    for (const [k, [off, len]] of Object.entries(out.sections)) out.sections[k] = [off - oldBase + base, len];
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
  const out = Buffer.alloc(newBase + body.length);
  raw.copy(out, 0, 0, 8);
  out.writeUInt32LE(hBytes.length, 8);
  createHash('sha256').update(hBytes).digest().copy(out, 12);
  hBytes.copy(out, 44);
  body.copy(out, newBase);
  fs.writeFileSync(binPath, out);
  const rec = JSON.parse(fs.readFileSync(path.join(catDir, 'receipt.json'), 'utf8'));
  rec.ranker.version = badVersion;
  rec.index.size = out.length;
  rec.index.index_hash = createHash('sha256').update(out).digest('hex');
  fs.writeFileSync(path.join(catDir, 'receipt.json'), JSON.stringify(rec, null, 2));
}

describe('router v4 CLI diagnostics and doctor integration', () => {
  let root;
  let src;
  beforeAll(() => {
    root = tempDir('router-v4-cli');
    src = makeSource(root, 'skills-v1');
    const slugs = fs.readdirSync(path.join(src, 'skills')).filter((n) => fs.existsSync(path.join(src, 'skills', n, 'SKILL.md')));
    const modes = Object.fromEntries(slugs.map((s) => [s, { brain_mode: 'none' }]));
    fs.writeFileSync(path.join(src, 'brain-modes.json'), JSON.stringify({ skills: modes }, null, 2) + '\n');
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  test('skills resolve maps incompatible and corrupt indexes distinctly without leaking prompt text, and doctor surfaces standalone v3 catalogs', () => {
    const binDir = shimBin(root, { codex: 'echo "codex-cli 0.117.0"' });
    const env = makeEnv(path.join(root, 'standalone'), { PATH: binDir + ':' + filteredPath(process.env.PATH || '', ALL_HARNESS_BINS) });
    const inst = install(src, ['--harness', 'codex', '--yes', '--json'], env);
    expect(inst.status).toBe(0);

    const cli = path.join(env.HOME, '.gskills', 'app', 'lib', 'install', 'cli.mjs');
    const catDir = path.join(env.HOME, '.gskills', 'skill-index', 'codex-user');
    expect(fs.existsSync(path.join(catDir, 'index.bin'))).toBe(true);

    const origBin = fs.readFileSync(path.join(catDir, 'index.bin'));
    const origRec = fs.readFileSync(path.join(catDir, 'receipt.json'));
    const origAppPath = path.join(catDir, 'skills-applicability.json');
    const origApp = fs.existsSync(origAppPath) ? fs.readFileSync(origAppPath) : null;

    // 1. Convert standalone catalog to v3: skills resolve works cleanly via dual-read AND doctor reports stale_ranker
    convertBinToV3(catDir, { ownerPrefix: 'gskills' });
    const resV3 = run(process.execPath, [cli, 'skills', 'resolve', '--catalog', 'codex-user', '--text', 'qr code', '--json'], env);
    expect(resV3.status).toBe(0);

    const docV3 = run(process.execPath, [cli, 'doctor', '--json'], env);
    expect(docV3.status).toBe(0);
    const docJson = JSON.parse(docV3.stdout);
    expect(Array.isArray(docJson.doctor.resolver_indexes)).toBe(true);
    const entry = docJson.doctor.resolver_indexes.find((x) => x.catalog === 'codex-user');
    expect(entry).toBeDefined();
    expect(entry.status).toBe('stale_ranker');
    expect(entry.owner).toBe('gskills');
    expect(entry.found_version).toBe(3);
    expect(entry.current_version).toBe(4);
    expect(entry.fix).toContain('gskills skills index build');
    expect(entry.fix).not.toContain('gskills rollback');

    // 2. Patch catalog to unsupported ranker v2 with space-containing --dir ->
    //    skills resolve fails with shell-quoted fix AND doctor exits nonzero with status=mismatch!
    const secretPrompt = 'CONFIDENTIAL_PROMPT_MARKER_987654';
    patchRankerVersion(catDir, 2);
    const recWithSpace = JSON.parse(fs.readFileSync(path.join(catDir, 'receipt.json'), 'utf8'));
    recWithSpace.build.rebuild_argv = ['gskills', 'skills', 'index', 'build', '--catalog', 'codex-user', '--dir', '/tmp/My Skills Dir'];
    fs.writeFileSync(path.join(catDir, 'receipt.json'), JSON.stringify(recWithSpace, null, 2));

    const rInc = run(process.execPath, [cli, 'skills', 'resolve', '--catalog', 'codex-user', '--text', secretPrompt, '--json'], env);
    expect(rInc.status).toBe(1);
    const eInc = jsonError(rInc);
    expect(eInc.code).toBe('GSKILLS_INDEX_INCOMPATIBLE');
    expect(eInc.side_effects).toBe('none');
    expect(eInc.context.catalog).toBe('codex-user');
    expect(eInc.context.found_version).toBe(2);
    expect(eInc.context.supported_versions).toEqual([3, 4]);
    expect(eInc.context.docs).toBe('docs/skill-resolver.md#index-compatibility');
    expect(rInc.stderr).not.toContain(secretPrompt);
    expect(eInc.fix).toContain("'/tmp/My Skills Dir'");
    expect(eInc.fix).not.toContain('gskills rollback');

    const docInc = run(process.execPath, [cli, 'doctor', '--json'], env);
    expect(docInc.status).toBe(1);
    const docIncJson = JSON.parse(docInc.stdout);
    expect(docIncJson.doctor.status).toBe('mismatch');
    expect(docIncJson.doctor.code).toBe('GSKILLS_INDEX_INCOMPATIBLE');
    const incEntry = docIncJson.doctor.resolver_indexes.find((x) => x.catalog === 'codex-user');
    expect(incEntry.status).toBe('incompatible_ranker');
    expect(incEntry.fix).toContain("'/tmp/My Skills Dir'");

    // 3. Restore v4 receipt & corrupt index.bin bytes -> GSKILLS_INDEX_CORRUPT in BOTH skills resolve AND doctor!
    const binPath = path.join(catDir, 'index.bin');
    const recPath = path.join(catDir, 'receipt.json');
    fs.writeFileSync(recPath, origRec);
    const corruptBytes = Buffer.from(origBin);
    corruptBytes[0] = 0x00;
    fs.writeFileSync(binPath, corruptBytes);
    const rCor = run(process.execPath, [cli, 'skills', 'resolve', '--catalog', 'codex-user', '--text', secretPrompt, '--json'], env);
    expect(rCor.status).toBe(1);
    const eCor = jsonError(rCor);
    expect(eCor.code).toBe('GSKILLS_INDEX_CORRUPT');
    expect(eCor.side_effects).toBe('none');
    expect(eCor.context.catalog).toBe('codex-user');
    expect(eCor.context.reason).toBe('corrupt');
    expect(eCor.context.docs).toBe('docs/skill-resolver.md#index-compatibility');
    expect(rCor.stderr).not.toContain(secretPrompt);

    const docCor = run(process.execPath, [cli, 'doctor', '--json'], env);
    expect(docCor.status).toBe(1);
    const docCorJson = JSON.parse(docCor.stdout);
    expect(docCorJson.doctor.status).toBe('mismatch');
    expect(docCorJson.doctor.code).toBe('GSKILLS_INDEX_CORRUPT');
    expect(docCorJson.doctor.resolver_indexes.find((x) => x.catalog === 'codex-user')?.status).toBe('corrupt');

    // 4. Linked GBrain-owned corrupt index never advises deleting from gskills or running gskills skills index build
    const statePath = path.join(env.HOME, '.gskills', 'state.json');
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    st.install_profile = 'gbrain';
    st.resolver_state_root = path.join(env.HOME, '.gskills');
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
    const rec = JSON.parse(fs.readFileSync(recPath, 'utf8'));
    rec.build.rebuild_argv = ['gbrain', 'skills', 'index', 'build', '--catalog', 'codex-user'];
    fs.writeFileSync(recPath, JSON.stringify(rec, null, 2));
    const rLinkedCor = run(process.execPath, [cli, 'skills', 'resolve', '--catalog', 'codex-user', '--text', secretPrompt, '--json'], env);
    expect(rLinkedCor.status).toBe(1);
    const eLinkedCor = jsonError(rLinkedCor);
    expect(eLinkedCor.code).toBe('GSKILLS_INDEX_CORRUPT');
    expect(eLinkedCor.fix).toContain('gbrain skills index build');
    expect(eLinkedCor.fix).not.toContain('gskills skills index build');
    expect(rLinkedCor.stderr).not.toContain(secretPrompt);

    // 5. Hermes gbrain-fallback root: doctor inspects BOTH primary GBrain root AND local ~/.gskills root!
    fs.writeFileSync(binPath, origBin);
    fs.writeFileSync(recPath, origRec);
    const gbrainStateRoot = path.join(env.HOME, '.gbrain');
    fs.mkdirSync(path.join(gbrainStateRoot, 'skill-index'), { recursive: true });
    st.install_profile = 'gbrain';
    st.resolver_state_root = gbrainStateRoot;
    st.harnesses.hermes = {
      home: path.join(env.HOME, '.hermes'),
      config_file: path.join(env.HOME, '.hermes', 'config.yaml'),
      gbrain_coexistence: 'gbrain-fallback',
      hooks_disabled: true,
    };
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
    const hermesCatDir = path.join(env.HOME, '.gskills', 'skill-index', 'hermes-user');
    fs.mkdirSync(hermesCatDir, { recursive: true });
    fs.writeFileSync(path.join(hermesCatDir, 'index.bin'), origBin);
    fs.writeFileSync(path.join(hermesCatDir, 'receipt.json'), origRec);
    patchRankerVersion(hermesCatDir, 2);

    const docFallback = run(process.execPath, [cli, 'doctor', '--json'], env);
    expect(docFallback.status).toBe(1);
    const docFbJson = JSON.parse(docFallback.stdout);
    const fbEntry = docFbJson.doctor.resolver_indexes?.find((x) => x.catalog === 'hermes-user');
    expect(fbEntry).toBeDefined();
    expect(fbEntry.status).toBe('incompatible_ranker');
    expect(fbEntry.active).toBe(true);

    // 6. Orphaned/unconfigured catalog (e.g. leftover unused v2 catalog) stays advisory (active: false) and does NOT fail doctor!
    fs.rmSync(hermesCatDir, { recursive: true, force: true });
    delete st.harnesses.hermes;
    st.install_profile = 'standalone';
    delete st.resolver_state_root;
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
    const orphanDir = path.join(env.HOME, '.gskills', 'skill-index', 'legacy-unused-catalog');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, 'index.bin'), origBin);
    fs.writeFileSync(path.join(orphanDir, 'receipt.json'), origRec);
    patchRankerVersion(orphanDir, 2);

    const docOrphan = run(process.execPath, [cli, 'doctor', '--json'], env);
    expect(docOrphan.status).toBe(0);
    const docOrphanJson = JSON.parse(docOrphan.stdout);
    expect(docOrphanJson.doctor.status).toBe('ok');
    const orphanEntry = docOrphanJson.doctor.resolver_indexes?.find((x) => x.catalog === 'legacy-unused-catalog');
    expect(orphanEntry).toBeDefined();
    expect(orphanEntry.active).toBe(false);
    expect(orphanEntry.status).toBe('incompatible_ranker');
    fs.rmSync(orphanDir, { recursive: true, force: true });

    // 7. Half-present active catalog (missing index.bin OR missing receipt.json) and body checksum mismatch all fail doctor!
    fs.rmSync(binPath, { force: true });
    const docNoBin = run(process.execPath, [cli, 'doctor', '--json'], env);
    expect(docNoBin.status).toBe(1);
    expect(JSON.parse(docNoBin.stdout).doctor.code).toBe('GSKILLS_INDEX_CORRUPT');

    fs.writeFileSync(binPath, origBin);
    fs.rmSync(recPath, { force: true });
    const docNoRec = run(process.execPath, [cli, 'doctor', '--json'], env);
    expect(docNoRec.status).toBe(1);
    expect(JSON.parse(docNoRec.stdout).doctor.code).toBe('GSKILLS_INDEX_CORRUPT');

    // Body byte corruption (checksum mismatch with intact header) fails doctor!
    fs.writeFileSync(recPath, origRec);
    const bodyMut = Buffer.from(origBin);
    const hdrObj = JSON.parse(bodyMut.subarray(44, 44 + bodyMut.readUInt32LE(8)).toString('utf8'));
    bodyMut.writeUInt32LE(0, hdrObj.sections.termDf[0]);
    fs.writeFileSync(binPath, bodyMut);
    const docBodyCor = run(process.execPath, [cli, 'doctor', '--json'], env);
    expect(docBodyCor.status).toBe(1);
    expect(JSON.parse(docBodyCor.stdout).doctor.code).toBe('GSKILLS_INDEX_CORRUPT');

    // 8. Per-root activity + linked GBrain v1/v2 advisory:
    //    Linked Codex uses ~/.gbrain (with GBrain-owned v1 index -> advisory linked_incompatible, exit 0),
    //    while Hermes gbrain-fallback uses ~/.gskills (healthy hermes-user; obsolete local codex-user stays active: false -> exit 0)!
    fs.writeFileSync(binPath, origBin);
    fs.writeFileSync(recPath, origRec);
    patchRankerVersion(catDir, 2); // obsolete local codex-user in ~/.gskills
    fs.mkdirSync(hermesCatDir, { recursive: true });
    fs.writeFileSync(path.join(hermesCatDir, 'index.bin'), origBin);
    fs.writeFileSync(path.join(hermesCatDir, 'receipt.json'), origRec);
    if (origApp) fs.writeFileSync(path.join(hermesCatDir, 'skills-applicability.json'), origApp);
    const gbCodexDir = path.join(gbrainStateRoot, 'skill-index', 'codex-user');
    fs.mkdirSync(gbCodexDir, { recursive: true });
    fs.writeFileSync(path.join(gbCodexDir, 'index.bin'), origBin);
    const gbRec = JSON.parse(origRec.toString('utf8'));
    gbRec.build.rebuild_argv = ['gbrain', 'skills', 'index', 'build', '--catalog', 'codex-user'];
    fs.writeFileSync(path.join(gbCodexDir, 'receipt.json'), JSON.stringify(gbRec, null, 2));
    patchRankerVersion(gbCodexDir, 1); // simulates GBrain floor v0.60.781.0 ranker v1!

    st.install_profile = 'gbrain';
    st.resolver_state_root = gbrainStateRoot;
    const hermesHomeDir = path.join(env.HOME, '.hermes');
    fs.mkdirSync(hermesHomeDir, { recursive: true });
    fs.writeFileSync(path.join(hermesHomeDir, 'config.yaml'), 'skills:\n  external_dirs:\n    - ' + path.join(env.HOME, '.gskills', 'skills') + '\n', 'utf8');
    st.harnesses.hermes = {
      home: hermesHomeDir,
      config_file: path.join(hermesHomeDir, 'config.yaml'),
      gbrain_coexistence: 'gbrain-fallback',
      hooks_disabled: true,
    };
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
    const docLinkedMixed = run(process.execPath, [cli, 'doctor', '--json'], env);
    expect(docLinkedMixed.status).toBe(0);
    const docMixedJson = JSON.parse(docLinkedMixed.stdout);
    expect(docMixedJson.doctor.status).toBe('ok');
    const gbEntry = docMixedJson.doctor.resolver_indexes.find((x) => x.catalog === 'codex-user' && x.owner === 'gbrain');
    expect(gbEntry?.status).toBe('linked_incompatible');
    const localCodexEntry = docMixedJson.doctor.resolver_indexes.find((x) => x.catalog === 'codex-user' && x.owner === 'gskills');
    expect(localCodexEntry?.active).toBe(false);

    // 9. Pre-v1.1.0 doctor & offline resolve hardening on standalone codex-user:
    //    (a) same-size body tamper caught by offline skills resolve --text (without leaking prompt)
    //    (b) missing/empty receipt.index.index_hash fails doctor as GSKILLS_INDEX_CORRUPT
    //    (c) unsupported receipt.schema_version or ranker.id fails doctor as GSKILLS_INDEX_INCOMPATIBLE
    //    (d) completely deleted configured standalone catalog directory fails doctor as GSKILLS_INDEX_CORRUPT
    delete st.harnesses.hermes;
    st.install_profile = 'standalone';
    delete st.resolver_state_root;
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
    fs.rmSync(hermesCatDir, { recursive: true, force: true });
    fs.writeFileSync(binPath, origBin);
    fs.writeFileSync(recPath, origRec);

    const sameSizeMut = Buffer.from(origBin);
    sameSizeMut[sameSizeMut.length - 1] ^= 0xff;
    fs.writeFileSync(binPath, sameSizeMut);
    const resSameSize = run(process.execPath, [cli, 'skills', 'resolve', '--catalog', 'codex-user', '--text', 'SECRET_SAME_SIZE_TOKEN', '--json'], env);
    expect(resSameSize.status).toBe(1);
    expect(resSameSize.stdout + resSameSize.stderr).not.toContain('SECRET_SAME_SIZE_TOKEN');
    expect(jsonError(resSameSize).code).toBe('GSKILLS_INDEX_CORRUPT');

    fs.writeFileSync(binPath, origBin);
    const badSizeRec = JSON.parse(origRec.toString('utf8'));
    badSizeRec.index.size = origBin.length + 123;
    fs.writeFileSync(recPath, JSON.stringify(badSizeRec, null, 2));
    const docBadSize = run(process.execPath, [cli, 'doctor', '--json'], env);
    expect(docBadSize.status).toBe(1);
    expect(JSON.parse(docBadSize.stdout).doctor.code).toBe('GSKILLS_INDEX_CORRUPT');

    const strippedHash = JSON.parse(origRec.toString('utf8'));
    strippedHash.index.index_hash = '';
    fs.writeFileSync(recPath, JSON.stringify(strippedHash, null, 2));
    const docNoHash = run(process.execPath, [cli, 'doctor', '--json'], env);
    expect(docNoHash.status).toBe(1);
    expect(JSON.parse(docNoHash.stdout).doctor.code).toBe('GSKILLS_INDEX_CORRUPT');

    const badSchema = JSON.parse(origRec.toString('utf8'));
    badSchema.schema_version = 9;
    fs.writeFileSync(recPath, JSON.stringify(badSchema, null, 2));
    const docBadSchema = run(process.execPath, [cli, 'doctor', '--json'], env);
    expect(docBadSchema.status).toBe(1);
    expect(JSON.parse(docBadSchema.stdout).doctor.code).toBe('GSKILLS_INDEX_INCOMPATIBLE');

    const badRankerId = JSON.parse(origRec.toString('utf8'));
    badRankerId.ranker.id = 'other-ranker';
    fs.writeFileSync(recPath, JSON.stringify(badRankerId, null, 2));
    const docBadRanker = run(process.execPath, [cli, 'doctor', '--json'], env);
    expect(docBadRanker.status).toBe(1);
    expect(JSON.parse(docBadRanker.stdout).doctor.code).toBe('GSKILLS_INDEX_INCOMPATIBLE');

    fs.rmSync(catDir, { recursive: true, force: true });
    const docMissingCat = run(process.execPath, [cli, 'doctor', '--json'], env);
    expect(docMissingCat.status).toBe(1);
    const docMissingJson = JSON.parse(docMissingCat.stdout);
    expect(docMissingJson.doctor.code).toBe('GSKILLS_INDEX_CORRUPT');
    expect(docMissingJson.doctor.resolver_indexes.some((x) => x.catalog === 'codex-user' && x.status === 'corrupt')).toBe(true);
  });
});
