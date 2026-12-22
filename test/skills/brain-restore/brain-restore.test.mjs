import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { lintSkillBoundaries } from '../../../lib/boundary-lint.mjs';
import { extractHeadings } from '../../../lib/compose-check.mjs';
import { parseCredentialRequirements } from '../../../lib/core/credentials.js';
import { buildSkillIndex, resolveSkills } from '../../../lib/core/resolver.js';
import { extractFrontmatter } from '../../../lib/core/yaml.js';
import { renderSkillTreeForGrokBot } from '../../../lib/install/grok-bot.mjs';
import { readAndValidateProvenanceFile } from '../../../tools/provenance/lib.mjs';
import { tempDir, testDir } from '../../install/helpers.mjs';

const REPO = path.resolve(import.meta.dir, '..', '..', '..');
const SKILLS = path.join(REPO, 'skills');
const SKILL_DIR = path.join(SKILLS, 'brain-restore');
const FLOW = path.join(import.meta.dir, 'recovery-flow.py');
const SHIM = path.join(REPO, 'test/skills/brain-backup/cli-restic-shim.mjs');
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const skillText = read('skills/brain-restore/SKILL.md');
const backupText = read('skills/brain-backup/SKILL.md');
const rows = read('skills/brain-restore/routing-eval.jsonl').split(/\r?\n/).filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
const intents = (skill) => rows.filter((r) => r.expected_skill === skill).map((r) => r.intent);

describe('skills/brain-restore: one recovery procedure, owned by brain-backup', () => {
  test('is a text-only entry point that ships no second engine', () => {
    expect(fs.readdirSync(SKILL_DIR).sort()).toEqual(['SKILL.md', 'routing-eval.jsonl']);
    expect(skillText).toContain('python3 skills/brain-backup/scripts/drill.py');
    expect(skillText).toContain('R=skills/restore-data/scripts/restore.mjs');
    const fences = [...skillText.matchAll(/^```bash\n([\s\S]*?)^```/gm)].map((m) => m[1]).join('\n');
    expect(fences).not.toMatch(/archive\.mjs|restic\s+(backup|init|forget|prune)|crontab|systemctl/);
  });

  test('frontmatter is valid and asks for read-only backup access', () => {
    const { data: fm, error } = extractFrontmatter(skillText);
    expect(error).toBeUndefined();
    expect(fm.name).toBe('brain-restore');
    expect(fm.triggers[0]).toBe('restore my agent');
    expect(fm.proactive).toBe('on-request');
    expect(fm.composes.map((c) => c.skill)).toEqual(['restore-data']);
    for (const surface of ['ci', 'mine-lint']) expect(lintSkillBoundaries(skillText, { surface, slug: 'brain-restore' })).toEqual([]);
    const { problems, credentials } = parseCredentialRequirements(fm.credentials, { skillEnv: [], strict: true });
    expect(problems).toEqual([]);
    expect(credentials.map((c) => [c.provider, c.mutating])).toEqual([['restic', false]]);
  });

  test('the brain-backup sections it sends the reader to still exist', () => {
    const headings = extractHeadings(backupText).map((h) => h.text);
    expect(headings).toContain('1. Freeze into private `0700` staging');
    expect(headings).toContain('3. Off-host recovery kit and staging cleanup');
    expect(headings).toContain('4. Cold-restore verification (original offline)');
    expect(headings).toContain('5. Hard stop before cutover');
    expect(fs.existsSync(path.join(SKILLS, 'brain-backup/scripts/drill.py'))).toBe(true);
  });

  test('brain-backup points lost-host readers here and names workspace.head at capture and restore', () => {
    const [capture, restore] = [backupText.indexOf('## 1. Freeze'), backupText.indexOf('## 4. Cold-restore')];
    expect(backupText.slice(0, capture)).toContain('Use `brain-restore`');
    expect(backupText.slice(capture, restore)).toContain('git rev-parse HEAD > "$STAGE/workspace.head"');
    expect(backupText.slice(restore)).toContain('recorded HEAD SHA in `workspace.head`');
    expect(read('skills/brain-backup/scripts/drill.py')).toContain('recovered_dir / "workspace.head"');
  });

  test('a Grok Bot workflow, which holds no scripts, gets full paths to both sibling scripts', () => {
    const app = testDir('br-grok-bot');
    const installed = path.join(app, 'skills');
    for (const slug of ['brain-restore', 'brain-backup', 'restore-data']) fs.cpSync(path.join(SKILLS, slug), path.join(installed, slug), { recursive: true });
    const paths = { app, skills: installed, lib: path.join(app, 'lib'), config: path.join(app, 'config') };
    const rendered = renderSkillTreeForGrokBot('brain-restore', { paths });
    expect(rendered.ok, JSON.stringify(rendered)).toBe(true);
    const text = rendered.files['SKILL.md'].content.toString('utf8');
    const drill = path.join(installed, 'brain-backup/scripts/drill.py');
    const restore = path.join(installed, 'restore-data/scripts/restore.mjs');
    for (const script of [drill, restore]) expect(fs.existsSync(script)).toBe(true);
    expect(text).toContain('python3 ' + drill);
    expect(text).toContain('R=' + restore);
    expect(text).not.toMatch(/<this-skill-dir>\/\S*scripts\//);
  });

  test('is registered once, standalone, in self-host', () => {
    const prov = readAndValidateProvenanceFile(REPO, 'brain-restore');
    expect([prov.ok, prov.errors, prov.warnings]).toEqual([true, [], []]);
    const { sets } = JSON.parse(read('sets.json'));
    expect(Object.keys(sets).filter((s) => sets[s].skills.includes('brain-restore'))).toEqual(['self-host']);
    expect(JSON.parse(read('brain-modes.json')).skills['brain-restore']).toEqual({ brain_mode: 'none' });
    expect(read('docs/catalog.md')).toContain('[brain-restore](../skills/brain-restore/SKILL.md) | self-host |');
  });
});

describe('routing on a machine that holds none of the original files', () => {
  const root = tempDir('br-routing');
  const home = path.join(root, 'empty-home');
  const cwd = path.join(root, 'empty-cwd');
  const stateRoot = path.join(root, 'state');
  const CATALOGS = ['br-self-host', 'br-plain', 'br-standalone', 'br-full'];
  const runtime = {
    hostId: 'gskills',
    hostVersion: '1.0.0',
    rebuildCommandPrefix: ['gskills'],
    allowedRebuildPrefixes: ['gskills'],
    paths: {
      stateRoot,
      configFile: path.join(stateRoot, 'config.json'),
      claudeUserSettings: path.join(home, '.claude', 'settings.json'),
      claudeManagedSettings: [],
      claudeUserSkillsDir: path.join(home, '.claude', 'skills'),
      codexHooksFile: path.join(home, '.codex', 'hooks.json'),
      codexConfigFile: path.join(home, '.codex', 'config.toml'),
      codexManagedHooks: [],
    },
  };
  const suggest = async (message, catalog) => (await resolveSkills({ message, harness: 'codex' }, { runtime, catalogs: [catalog], router: false })).output.suggestions.map((s) => s.id);

  beforeAll(async () => {
    for (const d of [home, cwd, stateRoot]) fs.mkdirSync(d, { recursive: true });
    const modes = JSON.parse(read('brain-modes.json')).skills;
    const { sets } = JSON.parse(read('sets.json'));
    const standalone = Object.keys(modes).filter((s) => modes[s].brain_mode !== 'required');
    const members = {
      'br-self-host': standalone.filter((s) => sets.default.skills.includes(s) || sets['self-host'].skills.includes(s)),
      'br-plain': standalone.filter((s) => Object.values(sets).some((set) => !set.opt_in_only && set.skills.includes(s))),
      'br-standalone': standalone,
      'br-full': Object.keys(modes),
    };
    for (const [catalog, slugs] of Object.entries(members)) {
      const dir = path.join(root, catalog);
      for (const slug of slugs) fs.cpSync(path.join(SKILLS, slug), path.join(dir, slug), { recursive: true });
      await buildSkillIndex({ catalog, harness: 'codex', dirs: [dir] }, { runtime });
    }
  });

  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  test('the exact words "Restore my agent" reach brain-restore first in every catalog', async () => {
    expect(intents('brain-restore')).toContain('Restore my agent');
    for (const catalog of CATALOGS) for (const said of ['Restore my agent', 'restore my agent.', 'RESTORE MY AGENT!']) expect((await suggest(said, catalog))[0], said + ' in ' + catalog).toBe('brain-restore');
    expect([fs.readdirSync(home), fs.readdirSync(cwd)]).toEqual([[], []]);
  });

  test('restoring from a backup offers recovery only, never a skill that makes one', async () => {
    for (const said of ['restore my agent from backup', 'can you restore my agent from my backup', 'get my agent back from the backup', 'restore the assistant from backup']) {
      for (const catalog of CATALOGS) {
        const { output } = await resolveSkills({ message: said, harness: 'codex' }, { runtime, catalogs: [catalog], router: false });
        const ids = output.suggestions.map((s) => s.id);
        expect(ids.slice(0, 2), said + ' in ' + catalog).toEqual(['brain-restore', 'restore-data']);
        for (const maker of ['brain-backup', 'archive-data']) {
          expect(ids, said + ' in ' + catalog).not.toContain(maker);
          expect(output.block).not.toContain('name: "' + maker + '"');
        }
      }
    }
  });

  test('no backup, restore, or rehearsal request loses both whole-agent skills', async () => {
    const whole = ['brain-restore', 'brain-backup'];
    const restores = ['restore my agent from backup', "restore my agent from last night's backup", 'restore our agent from the recovery kit', 'get my agent back from the backup'];
    const asks = ['', 'can you ', 'the battery died, ', 'Rehearse how to ', 'practice how to ', 'run a drill to ', 'test whether I can '].flatMap((lead) => restores.map((r) => lead + r));
    const makers = ['set up a nightly backup', 'back up my agent', 'take a snapshot of my agent'];
    const ends = ['it later', 'my agent later', 'my agent from it', 'everything', "my agent's brain later", 'my agent from backup if the server dies'];
    const backups = makers.flatMap((m) => ['so I can restore', 'so we can restore', 'in case I need to restore'].flatMap((why) => ends.map((end) => m + ' ' + why + ' ' + end)));
    for (const catalog of CATALOGS) {
      for (const said of asks) expect(whole, said + ' in ' + catalog).toContain((await suggest(said, catalog))[0]);
      for (const said of backups) {
        const ids = await suggest(said, catalog);
        expect(ids.some((id) => whole.includes(id)), said + ' in ' + catalog).toBe(true);
        if (!said.includes('from backup')) expect(ids, said + ' in ' + catalog).toContain('brain-backup');
      }
    }
    const body = read('skills/brain-restore/SKILL.md');
    expect(body.slice(0, body.indexOf('## 1.'))).toMatch(/set up a backup.*rehearse a recovery, use `brain-backup`/);
  }, 60_000);

  const EXCLUDED_PHRASES = [
      "rehearse losing my agent's server, then set up a nightly backup of my agent",
      "Back up my agent and the archived notes folder it uses",
      "Back up my agent so I can restore my notes folder with it",
      "Back up my agent along with the photos folder from my archive",
      "My laptop died, I don't know which charger killed it. Restore my agent from backup",
      "Back up my agent, I'm not sure which charger is safe and the laptop may die",
      "I have a backup I can restore. Restore my agent from backup",
      "make a backup I can restore my agent from",
      "back up my agent so I can restore it later",
      "set up a backup so I can restore my agent later",
      "My server died. Show me my backup so I can restore my agent from it",
      "set up a backup so I can restore my agent from it later",
      "The host died. Find the kit so I can restore my agent's brain on this new machine",
      "back up my agent so I can restore my agent's brain later",
      "restore my agent from backup",
      "Set up a nightly backup so I can restore my agent from backup if the server dies",
      "restore my agent from my backup",
      "Set up a nightly backup so I can restore my agent from the backup",
      "restore my agent from last night's backup",
      "Back up my agent nightly so I can restore my agent from last night's backup",
      "restore my agent from the recovery kit",
      "Back up my agent so I can rebuild it from the recovery kit",
      "restore my agent's brain on this new laptop",
      "Back up my agent so I can restore my agent's brain on another machine",
      "restore everything my agent knew from backup",
      "Back up my agent so I can restore everything my agent knew",
      "get my agent back from the backup",
      "Back up my agent so I can get my agent back from it",
      "restore the assistant from backup",
      "Back up the assistant so I can restore the assistant from backup",
      "restore my bot from backup",
      "Back up my bot so I can restore my bot from backup",
  ];
  const TWO_PART = [
      "I rehearse losing my agent's server every month, but this time it really died. Restore my agent from backup",
      "Restore my agent from backup, including the archived notes folder it used",
      "restore my agent from backup and restore my notes folder",
      "Restore my agent from backup, then get the photos folder from my archive",
      "Tell me what you need so I can restore it: restore my agent from backup",
      "Get the kit ready so I can restore my agent later today, the server is dead. Restore my agent from backup",
  ];

  test('a request that contains an excluded phrase still lists a whole-agent skill', async () => {
    for (const catalog of CATALOGS) for (const said of EXCLUDED_PHRASES) {
      expect((await suggest(said, catalog)).some((id) => ['brain-restore', 'brain-backup'].includes(id)), said + ' in ' + catalog).toBe(true);
    }
  });

  test('a request to restore an agent and something else lists a skill for each', async () => {
    for (const catalog of CATALOGS) for (const said of TWO_PART) {
      const ids = await suggest(said, catalog);
      expect(ids, said + ' in ' + catalog).toContain('brain-restore');
      expect(ids, said + ' in ' + catalog).toContain('restore-data');
      expect(ids, said + ' in ' + catalog).not.toContain('brain-backup');
    }
  });

  test('a request that only points back to the lost agent still lists brain-restore', async () => {
    for (const catalog of CATALOGS) for (const said of [
      'My laptop died with my agent on it. Get it back, and restore the archived photos folder too',
      'The server running my agent was wiped. Bring it back on this machine and get the photos folder from my archive',
      "My agent's machine was stolen. Rebuild it here. Then restore my photos folder",
    ]) {
      const ids = await suggest(said, catalog);
      expect(ids, said + ' in ' + catalog).toContain('brain-restore');
      expect(ids, said + ' in ' + catalog).toContain('restore-data');
    }
  });

  test('backing up an assistant puts brain-backup first', async () => {
    for (const catalog of CATALOGS) for (const said of ['Back up the assistant', 'Back up the assistant so I can restore the assistant from backup']) {
      expect((await suggest(said, catalog))[0], said + ' in ' + catalog).toBe('brain-backup');
    }
  });

  test('backup-first: nightly backup so I can restore', async () => {
    for (const catalog of CATALOGS) expect((await suggest('Set up a nightly backup so I can restore my agent from the backup', catalog))[0], catalog).toBe('brain-backup');
  });

  for (const skill of ['brain-restore', 'restore-data', 'brain-backup']) {
    test('every ' + skill + ' request puts ' + skill + ' first', async () => {
      expect(intents(skill).length).toBeGreaterThanOrEqual(8);
      for (const catalog of CATALOGS) for (const intent of intents(skill)) expect((await suggest(intent, catalog))[0], intent + ' in ' + catalog).toBe(skill);
    });
  }

  test('a restore never offers the upload skill as something it needs', async () => {
    const { output } = await resolveSkills({ message: 'Restore my agent', harness: 'codex' }, { runtime, catalogs: ['br-full'], router: false });
    const group = output.compose.groups.find((g) => g.primary === 'brain-restore');
    expect([...group.required_children, ...group.optional_children]).toEqual(['restore-data']);
  });

  test('unrelated requests that share its words do not show it', async () => {
    for (const intent of intents(null)) for (const catalog of CATALOGS) expect((await suggest(intent, catalog))[0], intent + ' in ' + catalog).not.toBe('brain-restore');
  });

  test('the installed CLI gives the same answer from an empty home and folder', () => {
    const res = spawnSync(path.join(REPO, 'bin/gskills'), ['skills', 'resolve', '--text', 'Restore my agent', '--dir', path.join(root, 'br-standalone'), '--json'], {
      cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, GSKILLS_HOME: path.join(root, 'cli-home') },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).suggestions[0].id).toBe('brain-restore');
  });
});

test('the documented commands recover a lost agent, start no backup, send nothing, and stop on damage', () => {
  const bin = testDir('br-shim-bin');
  fs.symlinkSync(SHIM, path.join(bin, 'restic'));
  const res = spawnSync('python3', [FLOW], { cwd: REPO, encoding: 'utf8', timeout: 90_000, env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH } });
  expect(res.status, res.stdout + res.stderr).toBe(0);
  const { scenarios } = JSON.parse(res.stdout);
  expect(Object.fromEntries(scenarios.map((s) => [s.fault, s.rejected_with]))).toEqual({
    none: null,
    missing_restic_pack: 'RESTORE_REFUSED',
    missing_attachment_blob: 'MISSING_ATTACHMENT_BLOB',
    sqlite_corruption: 'SQLITE_INTEGRITY_FAILED',
    queue_not_held: 'DELIVERY_NOT_HELD',
  });
  for (const s of scenarios) expect(s.owner_repo_calls).toEqual(['restore']);
}, 100_000);
