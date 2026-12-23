import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { extractFrontmatter } from '../core/yaml.js';
import { GskillsError } from './errors.mjs';
import {
  assertSlotContained,
  atomicReplaceSlot,
  claimNewSlot,
  FOLDER_HOST_DIGEST_V2,
  folderInventoryDigest,
  inspectFolderInventory,
  inventoryDigest,
  inventoryDigestFromFilesMap,
  isSlotContained,
  realPath,
  removeManagedSlotIfUnedited,
  resolveSafeHostRoot,
} from './folder-host.mjs';
import { redactText } from './sync-context.mjs';
import { gbrainCwd, gbrainEnv, notJunk, parseFrontmatter, sha256, shellQuote, which } from './util.mjs';

export const DEFAULT_GROK_BOT_DIR = '/home/box/agent-data/workflows';

export const BUILTIN_RESERVED_NAMES = Object.freeze([
  'add-connector',
  'canvas',
  'routines',
  'meetings',
  'scheduling',
  'shopping',
  'slides',
  'voice',
  'vault',
  'sign-in',
  'skill-authoring',
  'code-changes',
  'source-control',
  'box-desktop',
  'purchases',
  'channels',
  'recent-changes',
  'unblock-research',
]);

export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const EXCLUDED_COMPANION_ENTRIES = new Set(['scripts', 'evals', 'routing-eval.jsonl']);

const DIRECT_WRITE_OPS = new Set(['put_page', 'edit_page', 'append_page']);
const ALL_WRITE_OPS = new Set([
  'put_page',
  'edit_page',
  'append_page',
  'capture',
  'add_timeline_entry',
  'add_link',
  'remember',
  'forget',
  'extract_entities',
  'extract_facts',
  'write_request',
  'cancel_write_request',
]);

const MAX_CAPABILITIES_OPS = 50;
const PROBE_TIMEOUT_MS = 5000;

export function stripUrlSecrets(raw) {
  return String(raw ?? '').replace(
    /\b(https?:\/\/)([^\s/@]+@)?([^\s/?#]+)([^\s#?]*)(?:\?[^\s#]*)?(?:#[^\s]*)?/gi,
    (_m, proto, _userinfo, host, pathname) => proto + host + (pathname ?? ''),
  );
}

export function sanitizeDiagnosticText(raw, maxLen = 240) {
  const stripped = stripUrlSecrets(raw);
  const red = redactText(stripped, 'diagnostic').text;
  const flat = red.replace(/\s+/g, ' ').trim();
  return flat.length > maxLen ? flat.slice(0, maxLen) + '...' : flat;
}

export function validateReservedSlugs(rawValue) {
  if (rawValue === '') return [];
  const items = String(rawValue)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const invalid = items.filter((s) => !SLUG_RE.test(s));
  if (invalid.length) {
    throw new GskillsError(
      'GSKILLS_USAGE',
      'Invalid slug(s) in --grok-bot-reserved: ' + invalid.join(', ') + '.',
      { fix: 'Pass lowercase hyphenated slugs (e.g. --grok-bot-reserved my-flow,team-ops) or "" to clear extra reserved names.' },
    );
  }
  return [...new Set(items)].sort();
}

export function effectiveReservedSet(extraReserved = []) {
  return new Set([...BUILTIN_RESERVED_NAMES, ...(Array.isArray(extraReserved) ? extraReserved : [])]);
}

export function resolveGrokBotDir({ cliDir = null, env = process.env, priorGrokBot = null } = {}) {
  const envDir = typeof env.GSKILLS_GROK_BOT_DIR === 'string' && env.GSKILLS_GROK_BOT_DIR.trim()
    ? env.GSKILLS_GROK_BOT_DIR.trim()
    : null;
  if (cliDir) return { dir: cliDir, source: 'cli' };
  if (priorGrokBot?.workflows_dir) {
    if (envDir) {
      const storedReal = realPath(priorGrokBot.workflows_dir);
      const envReal = realPath(envDir);
      if (storedReal !== envReal) {
        throw new GskillsError(
          'GSKILLS_USAGE',
          'GSKILLS_GROK_BOT_DIR (' + envDir + ') differs from the installed Grok Bot workflows directory (' + priorGrokBot.workflows_dir + '); refusing to silently relocate.',
          {
            side: 'none',
            fix: 'Unset GSKILLS_GROK_BOT_DIR to keep ' + priorGrokBot.workflows_dir + ', or detach first with "gskills uninstall --harness grok-bot --yes" before targeting ' + envDir + '.',
            context: { workflows_dir: priorGrokBot.workflows_dir, env_dir: envDir },
          },
        );
      }
    }
    return { dir: priorGrokBot.workflows_dir, source: 'state' };
  }
  if (envDir) return { dir: envDir, source: 'env' };
  return { dir: DEFAULT_GROK_BOT_DIR, source: 'default' };
}

export function detectGrokBotTarget({
  cliDir = null,
  env = process.env,
  priorGrokBot = null,
  paths,
  srcDir = null,
  dryRun = false,
} = {}) {
  const { dir, source } = resolveGrokBotDir({ cliDir, env, priorGrokBot });
  const missingFix =
    'Pass --grok-bot-dir <dir> (or set GSKILLS_GROK_BOT_DIR), skip with --skip-harness grok-bot, or detach with: gskills uninstall --harness grok-bot';
  const unsafeFix =
    'Choose a real workflows directory outside $GSKILLS_HOME and the gskills checkout (or detach first with: gskills uninstall --harness grok-bot --yes).';

  const resolved = resolveSafeHostRoot(dir, {
    forbidOverlap: [
      { path: paths.gskills, label: '$GSKILLS_HOME' },
      ...(srcDir ? [{ path: srcDir, label: 'source checkout' }] : []),
    ],
    label: 'Grok Bot workflows',
    source,
    missingCode: 'GSKILLS_GROK_BOT_DIR_MISSING',
    unsafeCode: 'GSKILLS_GROK_BOT_PATH_UNSAFE',
    missingFix,
    unsafeFix,
    createMode: source === 'cli' ? 'recursive' : 'if-parent-exists',
    dryRun,
  });

  if (
    priorGrokBot?.workflows_dir_real &&
    resolved.real !== priorGrokBot.workflows_dir_real &&
    Object.keys(priorGrokBot.installed ?? {}).length > 0
  ) {
    throw new GskillsError(
      'GSKILLS_GROK_BOT_PATH_UNSAFE',
      'Grok Bot already owns ' + Object.keys(priorGrokBot.installed).length + ' workflow(s) in ' + priorGrokBot.workflows_dir + '; refusing to relocate to ' + resolved.abs + ' while managed workflows exist.',
      {
        side: 'none',
        fix: 'Detach first with "gskills uninstall --harness grok-bot --yes", then re-install into ' + resolved.abs + '.',
        context: {
          workflows_dir: resolved.abs,
          source,
          component: 'relocation',
          cause: 'active_owned_slots',
        },
      },
    );
  }

  return resolved;
}

/**
 * Normalizes ONLY the top-level YAML description: span in SKILL.md to a single
 * valid JSON-quoted YAML line while keeping every other frontmatter key
 * byte-for-byte in original order, then verifies round-trip equality with
 * lib/core/yaml.js extractFrontmatter() and util.mjs parseFrontmatter().
 */
export function normalizeGrokBotFrontmatter(skillMdText) {
  const eol = skillMdText.includes('\r\n') ? '\r\n' : '\n';
  const orig = extractFrontmatter(skillMdText);
  if (!orig.present || !orig.data || typeof orig.data !== 'object') {
    throw new Error('SKILL.md is missing valid YAML frontmatter');
  }
  if (typeof orig.data.description !== 'string' || !orig.data.description.trim()) {
    throw new Error('SKILL.md frontmatter is missing a non-empty description');
  }

  const collapsed = orig.data.description.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  const replacementLine = 'description: ' + JSON.stringify(collapsed);

  const fenceMatch = skillMdText.match(/^---\r?\n([\s\S]*?)\r?\n---([\s\S]*)$/);
  if (!fenceMatch) {
    throw new Error('Could not locate YAML frontmatter delimiters');
  }

  const rawFmLines = fenceMatch[1].split(/\r?\n/);
  let descStart = -1;
  let descEnd = -1;
  for (let i = 0; i < rawFmLines.length; i++) {
    if (/^description\s*:/.test(rawFmLines[i])) {
      descStart = i;
      descEnd = i + 1;
      while (descEnd < rawFmLines.length) {
        const line = rawFmLines[descEnd];
        if (/^[A-Za-z0-9_-]+\s*:/.test(line)) break;
        descEnd++;
      }
      break;
    }
  }
  if (descStart < 0) {
    throw new Error('Could not find top-level description: key in frontmatter');
  }

  const nextFmLines = [
    ...rawFmLines.slice(0, descStart),
    replacementLine,
    ...rawFmLines.slice(descEnd),
  ];
  const rendered = '---' + eol + nextFmLines.join(eol) + eol + '---' + fenceMatch[2];

  const parsedNext = extractFrontmatter(rendered);
  if (!parsedNext.present || !parsedNext.data) {
    throw new Error('Normalized SKILL.md failed YAML round-trip parsing');
  }
  if (parsedNext.data.description !== collapsed) {
    throw new Error('Normalized description did not round-trip identically');
  }
  const origKeys = Object.keys(orig.data).sort();
  const nextKeys = Object.keys(parsedNext.data).sort();
  if (!isDeepStrictEqual(origKeys, nextKeys)) {
    throw new Error('Normalized frontmatter keys diverged from source');
  }
  for (const key of origKeys) {
    if (key === 'description') continue;
    if (!isDeepStrictEqual(orig.data[key], parsedNext.data[key])) {
      throw new Error('Normalized frontmatter key "' + key + '" mutated during rewrite');
    }
  }
  const quickFm = parseFrontmatter(rendered);
  if (quickFm.description !== collapsed) {
    throw new Error('Normalized description did not round-trip through util.parseFrontmatter');
  }

  return { text: rendered, description: collapsed };
}

function formatMdPath(absPath, prevChar, { isLinkTarget = false, isLinkLabel = false } = {}) {
  if (isLinkTarget) {
    return /\s/.test(absPath) ? '<' + absPath + '>' : absPath;
  }
  if (isLinkLabel || prevChar === '"' || prevChar === "'" || prevChar === '`') {
    return absPath;
  }
  if (/[\s"'`$\\]/.test(absPath)) {
    return shellQuote(absPath);
  }
  return absPath;
}

function listScriptRelFiles(scriptsDir) {
  const files = new Set();
  if (!scriptsDir || !fs.existsSync(scriptsDir)) return files;
  const walk = (cur, rel) => {
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!notJunk(e.name)) continue;
      const full = path.join(cur, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(full, r);
      else if (e.isFile()) files.add(r);
    }
  };
  walk(scriptsDir, '');
  return files;
}

/**
 * Resolves canonical backing paths for a skill slug.
 * Live runs prefer paths.skills/<slug> when present and fall back to canonical
 * paths.app/skills/<slug> (which holds all unmodified skills).
 * Dry-runs before any install exists read from srcDir while projecting target
 * absolute paths under paths.skills / paths.app.
 */
export function resolveBackingPaths({
  slug,
  paths,
  srcDir = null,
  dryRun = false,
  installedInPathsSkills = null,
}) {
  const isInstalledInSkills = installedInPathsSkills !== null
    ? installedInPathsSkills.has(slug)
    : fs.existsSync(path.join(paths.skills, slug, 'SKILL.md'));

  const targetSkillBase = isInstalledInSkills
    ? path.join(paths.skills, slug)
    : path.join(paths.app, 'skills', slug);
  const targetLib = isInstalledInSkills ? paths.lib : path.join(paths.app, 'lib');
  const targetConfig = isInstalledInSkills ? paths.config : path.join(paths.app, 'config');
  const targetConventions = (dryRun || fs.existsSync(path.join(paths.skills, 'conventions')))
    ? path.join(paths.skills, 'conventions')
    : path.join(paths.app, 'skills', 'conventions');
  const targetBrainFiling = (dryRun || fs.existsSync(path.join(paths.skills, '_brain-filing-rules.md')))
    ? path.join(paths.skills, '_brain-filing-rules.md')
    : path.join(paths.app, 'skills', '_brain-filing-rules.md');

  const readSkillBase = (() => {
    if (!dryRun) {
      if (fs.existsSync(path.join(paths.skills, slug, 'SKILL.md'))) return path.join(paths.skills, slug);
      if (fs.existsSync(path.join(paths.app, 'skills', slug, 'SKILL.md'))) return path.join(paths.app, 'skills', slug);
    }
    if (srcDir && fs.existsSync(path.join(srcDir, 'skills', slug, 'SKILL.md'))) return path.join(srcDir, 'skills', slug);
    if (fs.existsSync(path.join(paths.skills, slug, 'SKILL.md'))) return path.join(paths.skills, slug);
    return path.join(paths.app, 'skills', slug);
  })();

  const readLib = !dryRun && fs.existsSync(targetLib) ? targetLib : (srcDir ? path.join(srcDir, 'lib') : targetLib);
  const readConfig = !dryRun && fs.existsSync(targetConfig) ? targetConfig : (srcDir ? path.join(srcDir, 'config') : targetConfig);
  const readConventions = !dryRun && fs.existsSync(targetConventions)
    ? targetConventions
    : (srcDir ? path.join(srcDir, 'skills', 'conventions') : targetConventions);
  const readBrainFiling = !dryRun && fs.existsSync(targetBrainFiling)
    ? targetBrainFiling
    : (srcDir ? path.join(srcDir, 'skills', '_brain-filing-rules.md') : targetBrainFiling);

  return {
    targetSkillBase,
    targetLib,
    targetConfig,
    targetConventions,
    targetBrainFiling,
    readSkillBase,
    readLib,
    readConfig,
    readConventions,
    readBrainFiling,
  };
}

/**
 * Rewrites script/lib/config/conventions/_brain-filing-rules references in a
 * rendered .md or .json file to exact absolute paths and verifies every
 * rewritten target exists in the backing inventory.
 */
export function rewriteGrokBotFileContent(text, {
  slug,
  relFile,
  backing,
  paths,
  srcDir = null,
  dryRun = false,
  installedInPathsSkills = null,
  selfScripts,
}) {
  const isJson = relFile.toLowerCase().endsWith('.json');
  const missingTargets = [];
  const rewrittenTargets = [];

  const resolveOtherSkill = (otherSlug) => resolveBackingPaths({
    slug: otherSlug,
    paths,
    srcDir,
    dryRun,
    installedInPathsSkills,
  });

  const checkTarget = (readPath, targetPath, label) => {
    if (!fs.existsSync(readPath)) {
      missingTargets.push({ label, target: targetPath, readPath });
      return false;
    }
    rewrittenTargets.push({ target: targetPath, readPath });
    return true;
  };

  if (isJson) {
    const out = text.replace(
      /(?<![A-Za-z0-9_/.~$-])(?:\.\/)?scripts\/([A-Za-z0-9._/-]+)/g,
      (match, relScript) => {
        if (!selfScripts.has(relScript)) return match;
        const absTarget = path.join(backing.targetSkillBase, 'scripts', ...relScript.split('/'));
        const absRead = path.join(backing.readSkillBase, 'scripts', ...relScript.split('/'));
        checkTarget(absRead, absTarget, match);
        return absTarget.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      },
    );
    try {
      JSON.parse(out);
    } catch (err) {
      return { ok: false, text: out, missingTargets, error: 'rewritten JSON failed to parse: ' + (err?.message ?? String(err)) };
    }
    return { ok: missingTargets.length === 0, text: out, missingTargets, rewrittenTargets };
  }

  let out = text;

  // 1 & 2. skills/<any-slug>/scripts[/<rel>]
  out = out.replace(
    /(?<![A-Za-z0-9_/.~$-])skills\/([a-z0-9-]+)\/scripts(?:\/([A-Za-z0-9._/-]*))?/g,
    (match, targetSlug, relScript, offset, whole) => {
      const prevChar = offset > 0 ? whole[offset - 1] : '';
      const isLinkTarget = offset >= 2 && whole.slice(offset - 2, offset) === '](';
      const isLinkLabel = prevChar === '[';
      const b = targetSlug === slug ? backing : resolveOtherSkill(targetSlug);
      const trailingSlash = match.endsWith('/') && !relScript;
      const cleanRel = relScript ? relScript.replace(/[.,;:]+$/, '') : '';
      const punctSuffix = relScript ? relScript.slice(cleanRel.length) : '';
      const targetPath = cleanRel
        ? path.join(b.targetSkillBase, 'scripts', ...cleanRel.split('/'))
        : path.join(b.targetSkillBase, 'scripts') + (trailingSlash ? '/' : '');
      const readPath = cleanRel
        ? path.join(b.readSkillBase, 'scripts', ...cleanRel.split('/'))
        : path.join(b.readSkillBase, 'scripts');
      checkTarget(readPath, targetPath, match);
      return formatMdPath(targetPath, prevChar, { isLinkTarget, isLinkLabel }) + punctSuffix;
    },
  );

  // 3. <this skill's folder>/scripts[/<rel>] and <this-skill-dir>/scripts[/<rel>]
  out = out.replace(
    /<this[- ]skill(?:'s)?[- ](?:folder|dir)>\/scripts(?:\/([A-Za-z0-9._/-]*))?/gi,
    (match, relScript, offset, whole) => {
      const prevChar = offset > 0 ? whole[offset - 1] : '';
      const isLinkTarget = offset >= 2 && whole.slice(offset - 2, offset) === '](';
      const isLinkLabel = prevChar === '[';
      const trailingSlash = match.endsWith('/') && !relScript;
      const cleanRel = relScript ? relScript.replace(/[.,;:]+$/, '') : '';
      const punctSuffix = relScript ? relScript.slice(cleanRel.length) : '';
      const targetPath = cleanRel
        ? path.join(backing.targetSkillBase, 'scripts', ...cleanRel.split('/'))
        : path.join(backing.targetSkillBase, 'scripts') + (trailingSlash ? '/' : '');
      const readPath = cleanRel
        ? path.join(backing.readSkillBase, 'scripts', ...cleanRel.split('/'))
        : path.join(backing.readSkillBase, 'scripts');
      checkTarget(readPath, targetPath, match);
      return formatMdPath(targetPath, prevChar, { isLinkTarget, isLinkLabel }) + punctSuffix;
    },
  );

  // 4. [scripts/<rel>](scripts/<rel>) AND bare ./scripts/<rel> or scripts/<rel>
  // ONLY when <rel> is an existing file in selfScripts, NOT preceded by an
  // external path prefix, and NOT inside a user-copied local JS import snippet.
  out = out.replace(
    /\[((?:\.\/)?scripts\/([A-Za-z0-9._/-]+))\]\(((?:\.\/)?scripts\/([A-Za-z0-9._/-]+))\)/g,
    (match, _lbl, relA, _href, relB) => {
      if (relA !== relB || !selfScripts.has(relA)) return match;
      const targetPath = path.join(backing.targetSkillBase, 'scripts', ...relA.split('/'));
      const readPath = path.join(backing.readSkillBase, 'scripts', ...relA.split('/'));
      checkTarget(readPath, targetPath, match);
      const hrefFmt = formatMdPath(targetPath, '(', { isLinkTarget: true });
      return '[' + targetPath + '](' + hrefFmt + ')';
    },
  );

  out = out.replace(
    /(?<![A-Za-z0-9_/.~$-])(?:\.\/)?scripts\/([A-Za-z0-9._/-]+)/g,
    (match, relScript, offset, whole) => {
      const cleanRel = relScript.replace(/[.,;:]+$/, '');
      const punctSuffix = relScript.slice(cleanRel.length);
      if (!selfScripts.has(cleanRel)) return match;
      const lineStart = whole.lastIndexOf('\n', offset) + 1;
      const prefixOnLine = whole.slice(lineStart, offset);
      if (/\bfrom\s+["']$/.test(prefixOnLine) || /\bimport\s*\(\s*["']$/.test(prefixOnLine)) {
        return match;
      }
      const prevChar = offset > 0 ? whole[offset - 1] : '';
      const isLinkTarget = offset >= 2 && whole.slice(offset - 2, offset) === '](';
      const isLinkLabel = prevChar === '[';
      const targetPath = path.join(backing.targetSkillBase, 'scripts', ...cleanRel.split('/'));
      const readPath = path.join(backing.readSkillBase, 'scripts', ...cleanRel.split('/'));
      checkTarget(readPath, targetPath, match);
      return formatMdPath(targetPath, prevChar, { isLinkTarget, isLinkLabel }) + punctSuffix;
    },
  );

  // 5. ../conventions/<file>
  out = out.replace(
    /(?<![A-Za-z0-9_/.~$-])\.\.\/conventions\/([A-Za-z0-9._/-]+)/g,
    (match, relFileMatch, offset, whole) => {
      const cleanRel = relFileMatch.replace(/[.,;:]+$/, '');
      const punctSuffix = relFileMatch.slice(cleanRel.length);
      const prevChar = offset > 0 ? whole[offset - 1] : '';
      const isLinkTarget = offset >= 2 && whole.slice(offset - 2, offset) === '](';
      const isLinkLabel = prevChar === '[';
      const targetPath = path.join(backing.targetConventions, ...cleanRel.split('/'));
      const readPath = path.join(backing.readConventions, ...cleanRel.split('/'));
      if (fs.existsSync(readPath)) {
        rewrittenTargets.push({ target: targetPath, readPath });
      }
      return formatMdPath(targetPath, prevChar, { isLinkTarget, isLinkLabel }) + punctSuffix;
    },
  );

  // 6. parent brain-filing-rules reference
  out = out.replace(
    /(?<![A-Za-z0-9_/.~$-])\.\.\/_brain-filing-rules\.md/g,
    (_match, offset, whole) => {
      const prevChar = offset > 0 ? whole[offset - 1] : '';
      const isLinkTarget = offset >= 2 && whole.slice(offset - 2, offset) === '](';
      const isLinkLabel = prevChar === '[';
      if (fs.existsSync(backing.readBrainFiling)) {
        rewrittenTargets.push({ target: backing.targetBrainFiling, readPath: backing.readBrainFiling });
      }
      return formatMdPath(backing.targetBrainFiling, prevChar, { isLinkTarget, isLinkLabel });
    },
  );

  // 7. ../../config/<file> and bare config/models.json
  out = out.replace(
    /(?<![A-Za-z0-9_/.~$-])\.\.\/\.\.\/config\/([A-Za-z0-9._/-]+)/g,
    (match, relCfg, offset, whole) => {
      const cleanRel = relCfg.replace(/[.,;:]+$/, '');
      const punctSuffix = relCfg.slice(cleanRel.length);
      const prevChar = offset > 0 ? whole[offset - 1] : '';
      const isLinkTarget = offset >= 2 && whole.slice(offset - 2, offset) === '](';
      const isLinkLabel = prevChar === '[';
      const targetPath = path.join(backing.targetConfig, ...cleanRel.split('/'));
      const readPath = path.join(backing.readConfig, ...cleanRel.split('/'));
      checkTarget(readPath, targetPath, match);
      return formatMdPath(targetPath, prevChar, { isLinkTarget, isLinkLabel }) + punctSuffix;
    },
  );
  out = out.replace(
    /(?<![A-Za-z0-9_/.~$-])config\/models\.json\b/g,
    (match, offset, whole) => {
      const prevChar = offset > 0 ? whole[offset - 1] : '';
      const isLinkTarget = offset >= 2 && whole.slice(offset - 2, offset) === '](';
      const isLinkLabel = prevChar === '[';
      const targetPath = path.join(backing.targetConfig, 'models.json');
      const readPath = path.join(backing.readConfig, 'models.json');
      checkTarget(readPath, targetPath, match);
      return formatMdPath(targetPath, prevChar, { isLinkTarget, isLinkLabel });
    },
  );

  // 8. ~/.gskills/skills/<concrete-slug>/... and $GSKILLS_HOME/skills/<concrete-slug>/...
  out = out.replace(
    /(?:~\/\.gskills|\$GSKILLS_HOME)\/skills\/([a-z0-9-]+)\/([A-Za-z0-9._/-]+)/g,
    (match, targetSlug, relTail, offset, whole) => {
      if (!SLUG_RE.test(targetSlug)) return match;
      const b = targetSlug === slug ? backing : resolveOtherSkill(targetSlug);
      if (!fs.existsSync(path.join(b.readSkillBase, 'SKILL.md'))) return match;
      const cleanRel = relTail.replace(/[.,;:]+$/, '');
      const punctSuffix = relTail.slice(cleanRel.length);
      const prevChar = offset > 0 ? whole[offset - 1] : '';
      const isLinkTarget = offset >= 2 && whole.slice(offset - 2, offset) === '](';
      const isLinkLabel = prevChar === '[';
      const targetPath = path.join(b.targetSkillBase, ...cleanRel.split('/'));
      const readPath = path.join(b.readSkillBase, ...cleanRel.split('/'));
      if (fs.existsSync(readPath)) {
        rewrittenTargets.push({ target: targetPath, readPath });
      }
      return formatMdPath(targetPath, prevChar, { isLinkTarget, isLinkLabel }) + punctSuffix;
    },
  );

  // 9. process.cwd() + "/lib/note-links.mjs"
  out = out.replace(
    /process\.cwd\(\)\s*\+\s*["']\/lib\/note-links\.mjs["']/g,
    () => {
      const targetPath = path.join(backing.targetLib, 'note-links.mjs');
      const readPath = path.join(backing.readLib, 'note-links.mjs');
      checkTarget(readPath, targetPath, 'lib/note-links.mjs');
      return JSON.stringify(targetPath);
    },
  );

  return { ok: missingTargets.length === 0, text: out, missingTargets, rewrittenTargets };
}

/**
 * Reverse residual-reference lint: verifies ZERO unrewritten relative script,
 * lib, config, conventions, _brain-filing-rules, or <this-skill-dir>/scripts
 * references survive in a rendered workflow file.
 */
export function lintRenderedGrokBotFile(text, { relFile, selfScripts = new Set() } = {}) {
  const issues = [];
  const lines = text.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const lineNo = idx + 1;
    if (/(?<![A-Za-z0-9_/.~$-])skills\/[a-z0-9-]+\/scripts\b/.test(line)) {
      issues.push({ file: relFile, line: lineNo, kind: 'residual_skills_scripts', snippet: line.trim().slice(0, 120) });
    }
    if (/<this[- ]skill(?:'s)?[- ](?:folder|dir)>\/scripts/i.test(line)) {
      issues.push({ file: relFile, line: lineNo, kind: 'residual_this_skill_scripts', snippet: line.trim().slice(0, 120) });
    }
    if (/(?<![A-Za-z0-9_/.~$-])\.\.\/conventions\//.test(line)) {
      issues.push({ file: relFile, line: lineNo, kind: 'residual_conventions', snippet: line.trim().slice(0, 120) });
    }
    if (/(?<![A-Za-z0-9_/.~$-])\.\.\/_brain-filing-rules\.md/.test(line)) {
      issues.push({ file: relFile, line: lineNo, kind: 'residual_brain_filing_rules', snippet: line.trim().slice(0, 120) });
    }
    if (/(?<![A-Za-z0-9_/.~$-])\.\.\/\.\.\/config\//.test(line)) {
      issues.push({ file: relFile, line: lineNo, kind: 'residual_config', snippet: line.trim().slice(0, 120) });
    }
    if (/(?<![A-Za-z0-9_/.~$-])\.\.\/(?:\.\.\/)*lib\//.test(line)) {
      issues.push({ file: relFile, line: lineNo, kind: 'residual_parent_lib', snippet: line.trim().slice(0, 120) });
    }
    if (/process\.cwd\(\)\s*\+\s*["']\/lib\//.test(line)) {
      issues.push({ file: relFile, line: lineNo, kind: 'residual_cwd_lib', snippet: line.trim().slice(0, 120) });
    }
    for (const m of line.matchAll(/(?<![A-Za-z0-9_/.~$-])(?:\.\/)?scripts\/([A-Za-z0-9._/-]+)/g)) {
      const cleanRel = m[1].replace(/[.,;:]+$/, '');
      if (!selfScripts.has(cleanRel)) continue;
      const prefix = line.slice(0, m.index);
      if (/\bfrom\s+["']$/.test(prefix) || /\bimport\s*\(\s*["']$/.test(prefix)) continue;
      issues.push({ file: relFile, line: lineNo, kind: 'residual_rel_scripts', snippet: line.trim().slice(0, 120) });
    }
  }
  return issues;
}

function injectRemotePreamble(skillMdText, { brainMode, adapter, env = process.env }) {
  if (brainMode !== 'required' || !adapter || adapter.kind === 'none') return skillMdText;

  let block = null;
  if (adapter.kind === 'mcp-bridge' && adapter.bridge) {
    const bridgeCmd = shellQuote(adapter.bridge);
    block = [
      '## Remote GBrain Bridge',
      '',
      'This workflow runs against a remote GBrain host through the configured bridge executable:',
      '`' + bridgeCmd + ' <tool_name> \'<json_args>\'` (for example `' + bridgeCmd + ' query \'{"query":"..."}\'`).',
      'Use this bridge for every GBrain operation below; do not look for a local `~/.gbrain` database.',
      '',
    ].join('\n');
  } else if (adapter.kind === 'gbrain-remote' && adapter.bin) {
    const launcherDir = path.dirname(adapter.bin);
    const dirExpr = shellQuote(launcherDir);
    block = [
      '## Remote GBrain Launcher',
      '',
      'Before running any `gbrain` command or helper script in this workflow, prepend the configured remote launcher directory to `PATH` so every `gbrain` invocation uses the remote thin client instead of `~/.gbrain`:',
      '```bash',
      'export PATH=' + dirExpr + ':"$PATH"',
      '```',
      '',
    ].join('\n');
  }
  if (!block) return skillMdText;

  const fenceMatch = skillMdText.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n)(\s*)([\s\S]*)$/);
  if (!fenceMatch) return skillMdText;
  return fenceMatch[1] + '\n' + block + '\n' + fenceMatch[3];
}

/**
 * Renders one skill folder in memory into a complete files map ready for
 * projection into workflows/<slug>/, excluding scripts/, evals/,
 * routing-eval.jsonl, and OS junk.
 */
export function renderSkillTreeForGrokBot(
  slug,
  {
    paths,
    srcDir = null,
    dryRun = false,
    installedInPathsSkills = null,
    brainMode = 'none',
    adapter = null,
    env = process.env,
  },
) {
  const backing = resolveBackingPaths({ slug, paths, srcDir, dryRun, installedInPathsSkills });
  const skillRoot = backing.readSkillBase;
  const skillMdPath = path.join(skillRoot, 'SKILL.md');
  if (!fs.existsSync(skillMdPath)) {
    return { ok: false, reason: 'render_failed', detail: 'missing source SKILL.md at ' + skillMdPath };
  }

  const selfScriptsDir = path.join(skillRoot, 'scripts');
  const selfScripts = listScriptRelFiles(selfScriptsDir);
  const scriptsDigest = fs.existsSync(selfScriptsDir)
    ? folderInventoryDigest(selfScriptsDir).digest
    : null;

  const files = Object.create(null);
  const lintIssues = [];
  const missingTargets = [];

  const walk = (cur, relPrefix) => {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!notJunk(entry.name)) continue;
      if (!relPrefix && EXCLUDED_COMPANION_ENTRIES.has(entry.name)) continue;
      const full = path.join(cur, entry.name);
      const rel = relPrefix ? relPrefix + '/' + entry.name : entry.name;
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        return { ok: false, reason: 'render_failed', detail: 'symlink refused in skill source at ' + rel };
      } else if (lst.isDirectory()) {
        const nested = walk(full, rel);
        if (nested) return nested;
        continue;
      } else if (!lst.isFile()) {
        continue;
      }

      const mode = fs.statSync(full).mode & 0o777;
      if (/\.(md|json)$/i.test(entry.name)) {
        let text = fs.readFileSync(full, 'utf8');
        if (rel === 'SKILL.md') {
          try {
            text = normalizeGrokBotFrontmatter(text).text;
          } catch (err) {
            return { ok: false, reason: 'render_failed', detail: 'frontmatter normalization failed: ' + (err?.message ?? String(err)) };
          }
          text = injectRemotePreamble(text, { brainMode, adapter, env });
        }
        const rw = rewriteGrokBotFileContent(text, {
          slug,
          relFile: rel,
          backing,
          paths,
          srcDir,
          dryRun,
          installedInPathsSkills,
          selfScripts,
        });
        if (!rw.ok) {
          if (rw.error) return { ok: false, reason: 'render_failed', detail: rw.error };
          missingTargets.push(...rw.missingTargets);
        }
        const issues = lintRenderedGrokBotFile(rw.text, { relFile: rel, selfScripts });
        if (issues.length) lintIssues.push(...issues);
        files[rel] = { content: Buffer.from(rw.text, 'utf8'), mode: mode || 0o644 };
      } else {
        files[rel] = { content: fs.readFileSync(full), mode: mode || 0o644 };
      }
    }
    return null;
  };

  const earlyFail = walk(skillRoot, '');
  if (earlyFail) return earlyFail;

  if (missingTargets.length) {
    return {
      ok: false,
      reason: 'render_failed',
      detail: 'missing backing target(s): ' + missingTargets.slice(0, 3).map((m) => m.label).join(', '),
      missingTargets,
    };
  }
  if (lintIssues.length) {
    return {
      ok: false,
      reason: 'render_failed',
      detail: 'residual relative reference(s): ' + lintIssues.slice(0, 3).map((i) => i.file + ':' + i.line + ' (' + i.kind + ')').join(', '),
      lintIssues,
    };
  }

  const desiredDigest = inventoryDigestFromFilesMap(files);
  return {
    ok: true,
    files,
    desiredDigest,
    scriptsDigest,
    backing,
  };
}

function isExecutableRegularFile(p) {
  const lst = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isExecutablePath(p) {
  const st = fs.statSync(p, { throwIfNoEntry: false });
  if (!st || !st.isFile()) return false;
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function collectKnownRemoteOps(brainModes) {
  const ops = new Set();
  for (const entry of Object.values(brainModes ?? {})) {
    for (const op of entry?.remote_mcp?.required_ops ?? []) {
      ops.add(op);
    }
  }
  return [...ops].sort().slice(0, MAX_CAPABILITIES_OPS);
}

function runAllowlistedProbe(bin, args, env) {
  const res = spawnSync(bin, args, {
    env: gbrainEnv(env),
    cwd: gbrainCwd(),
    encoding: 'utf8',
    timeout: PROBE_TIMEOUT_MS,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 1024 * 1024,
  });
  if (res.error) {
    const isTimeout = res.error.code === 'ETIMEDOUT';
    return {
      ok: false,
      reason: isTimeout ? 'timeout' : 'spawn_failed',
      exit_code: null,
      doc: null,
    };
  }
  if (res.status !== 0) {
    const stderrLower = String(res.stderr ?? '').toLowerCase();
    const runtimeMissing = stderrLower.includes('gbrain runtime is missing');
    return {
      ok: false,
      reason: runtimeMissing ? 'runtime_missing' : 'exit_nonzero',
      exit_code: res.status,
      doc: null,
    };
  }
  let doc = null;
  try {
    doc = JSON.parse(String(res.stdout ?? '').trim());
  } catch {
    return { ok: false, reason: 'invalid_json', exit_code: 0, doc: null };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, reason: 'invalid_json', exit_code: 0, doc: null };
  }
  return { ok: true, reason: null, exit_code: 0, doc };
}

/**
 * Resolves and probes the remote GBrain adapter (primary remote gbrain launcher
 * OR fallback --brain-bridge executable) with strict allowlist-only diagnostics
 * (never serializing raw stdout/stderr/tokens/URLs into errors or traces).
 * In dryRun mode, NEVER spawns subprocesses and marks cold/cached results as
 * provisional.
 */
export function detectRemoteBrainAdapter({
  withBrain = false,
  brainBridge = null,
  gbrainBin = null,
  gbrainRoot = null,
  priorGrokBot = null,
  brainModes = {},
  paths,
  env = process.env,
  dryRun = false,
} = {}) {
  if (!withBrain) {
    return {
      kind: 'none',
      probe_status: 'not_applicable',
      provisional: false,
      bin: null,
      bridge: null,
      gbrain_root: null,
      transport: null,
      scopes: [],
      write_source: null,
      direct_write_prefixes: null,
      available_operations: null,
      capabilities_status: 'not_applicable',
      probed_at: null,
    };
  }

  const effectiveBridge = brainBridge
    ?? (typeof env.GSKILLS_BRAIN_BRIDGE === 'string' && env.GSKILLS_BRAIN_BRIDGE.trim() ? env.GSKILLS_BRAIN_BRIDGE.trim() : null)
    ?? (priorGrokBot?.brain_adapter === 'mcp-bridge' && !gbrainBin && !gbrainRoot ? priorGrokBot.brain_bridge ?? null : null);

  const cliGbrainBin = typeof gbrainBin === 'string' && gbrainBin.trim() ? gbrainBin.trim() : null;
  const cliGbrainRoot = typeof gbrainRoot === 'string' && gbrainRoot.trim() ? gbrainRoot.trim() : null;
  const envGbrainBin = typeof env.GBRAIN_BIN === 'string' && env.GBRAIN_BIN.trim() ? env.GBRAIN_BIN.trim() : null;
  const envGbrainRoot = typeof env.GBRAIN_ROOT === 'string' && env.GBRAIN_ROOT.trim() ? env.GBRAIN_ROOT.trim() : null;
  const hasCliGbrain = Boolean(cliGbrainBin || cliGbrainRoot);

  const BRIDGE_ALLOWED_TRANSPORTS = new Set(['oauth', 'legacy', 'mcp-bridge', 'http', 'https', 'sse', 'streamable-http']);

  const todayFix =
    'Pass a valid --brain-bridge <executable>, configure a remote gbrain launcher (--gbrain-root <dir> or --gbrain-bin <path>), or omit --with-brain for the standalone skills.';

  // Fallback path: --brain-bridge <executable> (CLI flag / recorded bridge wins over ambient GBRAIN_BIN/GBRAIN_ROOT env)
  if (effectiveBridge && !hasCliGbrain) {
    const bridgeAbs = path.resolve(effectiveBridge);
    if (!isExecutableRegularFile(bridgeAbs)) {
      throw new GskillsError(
        'GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE',
        'Configured --brain-bridge executable is missing, is a symlink, or is not executable: ' + bridgeAbs + '.',
        {
          side: 'none',
          fix: todayFix,
          context: { adapter: 'mcp-bridge', bridge: bridgeAbs, reason: 'not_executable' },
        },
      );
    }
    if (dryRun) {
      const hasCached = priorGrokBot?.brain_adapter === 'mcp-bridge'
        && priorGrokBot?.brain_bridge === bridgeAbs
        && Array.isArray(priorGrokBot?.brain_ops);
      return {
        kind: 'mcp-bridge',
        probe_status: hasCached ? 'cached' : 'not_run',
        provisional: true,
        bin: null,
        bridge: bridgeAbs,
        gbrain_root: null,
        transport: priorGrokBot?.brain_transport ?? 'mcp-bridge',
        scopes: Array.isArray(priorGrokBot?.brain_scopes) ? priorGrokBot.brain_scopes : [],
        write_source: priorGrokBot && 'brain_write_source' in priorGrokBot ? priorGrokBot.brain_write_source : undefined,
        direct_write_prefixes: priorGrokBot?.brain_direct_write_prefixes ?? null,
        available_operations: hasCached ? priorGrokBot.brain_ops : null,
        capabilities_status: hasCached ? 'known' : 'provisional_cold',
        probed_at: priorGrokBot?.brain_probed_at ?? null,
      };
    }

    const probe = runAllowlistedProbe(bridgeAbs, ['whoami', '{}'], env);
    if (!probe.ok) {
      throw new GskillsError(
        'GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE',
        'Remote brain bridge probe failed (' + probe.reason + (probe.exit_code !== null ? ', exit ' + probe.exit_code : '') + ').',
        {
          side: 'none',
          fix: todayFix,
          context: { adapter: 'mcp-bridge', bridge: bridgeAbs, reason: probe.reason, exit_code: probe.exit_code },
        },
      );
    }
    const doc = probe.doc;
    const rawTransport = typeof doc.transport === 'string' ? doc.transport.trim() : null;
    const transport = rawTransport && BRIDGE_ALLOWED_TRANSPORTS.has(rawTransport) ? rawTransport : null;
    if (!transport) {
      throw new GskillsError(
        'GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE',
        'Remote brain bridge returned an unsupported or missing transport.',
        {
          side: 'none',
          fix: todayFix,
          context: { adapter: 'mcp-bridge', bridge: bridgeAbs, reason: 'unsupported_transport', transport_present: Boolean(rawTransport) },
        },
      );
    }
    const scopes = Array.isArray(doc.scopes) ? doc.scopes.filter((x) => typeof x === 'string') : [];
    const ops = Array.isArray(doc.available_operations)
      ? doc.available_operations.filter((x) => typeof x === 'string')
      : null;
    if (!ops && !scopes.length) {
      throw new GskillsError(
        'GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE',
        'Remote brain bridge whoami response did not report available_operations or scopes.',
        {
          side: 'none',
          fix: todayFix,
          context: { adapter: 'mcp-bridge', bridge: bridgeAbs, reason: 'invalid_whoami_payload' },
        },
      );
    }
    return {
      kind: 'mcp-bridge',
      probe_status: 'probed',
      provisional: false,
      bin: null,
      bridge: bridgeAbs,
      gbrain_root: null,
      transport,
      scopes,
      write_source: 'write_source' in doc ? doc.write_source : undefined,
      direct_write_prefixes: doc.direct_write && typeof doc.direct_write === 'object' && 'prefixes' in doc.direct_write
        ? doc.direct_write.prefixes
        : null,
      available_operations: ops,
      capabilities_status: ops ? 'known' : 'unknown',
      probed_at: new Date().toISOString(),
    };
  }

  // Primary path: remote gbrain launcher (--gbrain-bin > --gbrain-root > GBRAIN_BIN > GBRAIN_ROOT > prior > PATH)
  let launcherBin = null;
  let resolvedRoot = null;
  if (cliGbrainBin) {
    launcherBin = path.resolve(cliGbrainBin);
    resolvedRoot = cliGbrainRoot ? path.resolve(cliGbrainRoot) : null;
    if (!isExecutablePath(launcherBin)) {
      throw new GskillsError(
        'GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE',
        'Configured remote gbrain launcher is missing or not executable: ' + launcherBin + '.',
        {
          side: 'none',
          fix: todayFix,
          context: { adapter: 'gbrain-remote', bin: launcherBin, reason: 'not_executable' },
        },
      );
    }
  } else if (cliGbrainRoot) {
    resolvedRoot = path.resolve(cliGbrainRoot);
    launcherBin = path.join(resolvedRoot, 'bin', 'gbrain');
    if (!isExecutablePath(launcherBin)) {
      throw new GskillsError(
        'GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE',
        'Remote gbrain launcher was not found at ' + launcherBin + '.',
        {
          side: 'none',
          fix: todayFix,
          context: { adapter: 'gbrain-remote', gbrain_root: resolvedRoot, bin: launcherBin, reason: 'missing_executable' },
        },
      );
    }
  } else if (envGbrainBin) {
    launcherBin = path.resolve(envGbrainBin);
    resolvedRoot = envGbrainRoot ? path.resolve(envGbrainRoot) : null;
    if (!isExecutablePath(launcherBin)) {
      throw new GskillsError(
        'GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE',
        'Configured remote gbrain launcher is missing or not executable: ' + launcherBin + '.',
        {
          side: 'none',
          fix: todayFix,
          context: { adapter: 'gbrain-remote', bin: launcherBin, reason: 'not_executable' },
        },
      );
    }
  } else if (envGbrainRoot) {
    resolvedRoot = path.resolve(envGbrainRoot);
    launcherBin = path.join(resolvedRoot, 'bin', 'gbrain');
    if (!isExecutablePath(launcherBin)) {
      throw new GskillsError(
        'GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE',
        'Remote gbrain launcher was not found at ' + launcherBin + '.',
        {
          side: 'none',
          fix: todayFix,
          context: { adapter: 'gbrain-remote', gbrain_root: resolvedRoot, bin: launcherBin, reason: 'missing_executable' },
        },
      );
    }
  } else if (priorGrokBot?.brain_adapter === 'gbrain-remote' && priorGrokBot?.gbrain_bin) {
    launcherBin = path.resolve(priorGrokBot.gbrain_bin);
    resolvedRoot = priorGrokBot.gbrain_root ?? null;
    if (!isExecutablePath(launcherBin)) {
      throw new GskillsError(
        'GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE',
        'Recorded remote gbrain launcher is no longer executable at ' + launcherBin + '.',
        {
          side: 'none',
          fix: todayFix,
          context: { adapter: 'gbrain-remote', bin: launcherBin, reason: 'not_executable' },
        },
      );
    }
  } else {
    const candidate = which('gbrain', env) ?? (isExecutablePath(path.join(paths.bunBin, 'gbrain')) ? path.join(paths.bunBin, 'gbrain') : null);
    if (candidate && isExecutablePath(candidate)) launcherBin = candidate;
  }

  if (!launcherBin) {
    throw new GskillsError(
      'GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE',
      'No remote gbrain launcher or --brain-bridge executable was found for --with-brain.',
      {
        side: 'none',
        fix: todayFix,
        context: { adapter: 'none', reason: 'missing_executable' },
      },
    );
  }

  const launcherBase = path.basename(launcherBin);
  if (launcherBase !== 'gbrain' && launcherBase !== 'gbrain.exe') {
    throw new GskillsError(
      'GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE',
      'Remote gbrain launcher executable must be named "gbrain" (got "' + launcherBase + '") so helper scripts invoking gbrain on PATH bind to the probed binary.',
      {
        side: 'none',
        fix: 'Rename or symlink a "gbrain" executable inside its directory, pass --gbrain-root <dir>, or use --brain-bridge <executable> for custom bridge wrappers.',
        context: { adapter: 'gbrain-remote', bin: launcherBin, reason: 'unsupported_launcher_name' },
      },
    );
  }

  if (!resolvedRoot && path.basename(path.dirname(launcherBin)) === 'bin') {
    const maybeRoot = path.dirname(path.dirname(launcherBin));
    if (fs.existsSync(path.join(maybeRoot, '.gbrain', 'config.json'))) {
      resolvedRoot = maybeRoot;
    }
  }

  if (dryRun) {
    const hasCached = priorGrokBot?.brain_adapter === 'gbrain-remote'
      && priorGrokBot?.gbrain_bin === launcherBin
      && Array.isArray(priorGrokBot?.brain_ops);
    return {
      kind: 'gbrain-remote',
      probe_status: hasCached ? 'cached' : 'not_run',
      provisional: true,
      bin: launcherBin,
      bridge: null,
      gbrain_root: resolvedRoot,
      transport: priorGrokBot?.brain_transport ?? null,
      scopes: Array.isArray(priorGrokBot?.brain_scopes) ? priorGrokBot.brain_scopes : [],
      write_source: priorGrokBot && 'brain_write_source' in priorGrokBot ? priorGrokBot.brain_write_source : undefined,
      direct_write_prefixes: priorGrokBot?.brain_direct_write_prefixes ?? null,
      available_operations: hasCached ? priorGrokBot.brain_ops : null,
      capabilities_status: hasCached ? 'known' : 'provisional_cold',
      probed_at: priorGrokBot?.brain_probed_at ?? null,
    };
  }

  const probe = runAllowlistedProbe(launcherBin, ['whoami', '--json'], env);
  if (!probe.ok) {
    throw new GskillsError(
      'GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE',
      'Remote gbrain whoami probe failed (' + probe.reason + (probe.exit_code !== null ? ', exit ' + probe.exit_code : '') + ').',
      {
        side: 'none',
        fix: todayFix,
        context: {
          adapter: 'gbrain-remote',
          bin: launcherBin,
          reason: probe.reason,
          exit_code: probe.exit_code,
        },
      },
    );
  }

  const doc = probe.doc;
  const transport = typeof doc.transport === 'string' ? doc.transport : null;
  if (transport !== 'oauth' && transport !== 'legacy') {
    throw new GskillsError(
      'GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE',
      'Remote gbrain launcher returned an unsupported transport (expected "oauth" or "legacy").',
      {
        side: 'none',
        fix: todayFix,
        context: { adapter: 'gbrain-remote', bin: launcherBin, reason: 'unsupported_transport', transport_present: Boolean(transport) },
      },
    );
  }

  const scopes = Array.isArray(doc.scopes) ? doc.scopes.filter((x) => typeof x === 'string') : [];
  const writeSource = 'write_source' in doc ? doc.write_source : undefined;
  const directWritePrefixes = doc.direct_write && typeof doc.direct_write === 'object' && 'prefixes' in doc.direct_write
    ? doc.direct_write.prefixes
    : null;

  let availableOps = Array.isArray(doc.available_operations)
    ? doc.available_operations.filter((x) => typeof x === 'string')
    : null;
  let capabilitiesStatus = availableOps ? 'known' : 'unknown';

  // Older-host fallback: if whoami omits available_operations, call capabilities --ops <needed> --json
  if (!availableOps) {
    const needed = collectKnownRemoteOps(brainModes);
    if (needed.length > 0) {
      const capProbe = runAllowlistedProbe(
        launcherBin,
        ['capabilities', '--ops', needed.join(','), '--json'],
        env,
      );
      if (capProbe.ok && Array.isArray(capProbe.doc?.ops)) {
        availableOps = capProbe.doc.ops
          .filter((o) => o && typeof o.op === 'string' && o.callable === true)
          .map((o) => o.op);
        capabilitiesStatus = 'known';
      } else {
        capabilitiesStatus = 'unknown';
      }
    }
  }

  return {
    kind: 'gbrain-remote',
    probe_status: 'probed',
    provisional: false,
    bin: launcherBin,
    bridge: null,
    gbrain_root: resolvedRoot,
    transport,
    scopes,
    write_source: writeSource,
    direct_write_prefixes: directWritePrefixes,
    available_operations: availableOps,
    capabilities_status: capabilitiesStatus,
    probed_at: new Date().toISOString(),
  };
}

/**
 * Fail-closed eligibility evaluation for brain_mode: required skills.
 */
export function evaluateRemoteSkillEligibility(slug, modeEntry, adapter) {
  const rm = modeEntry?.remote_mcp;
  if (!rm || typeof rm !== 'object' || Array.isArray(rm)) {
    return {
      ok: false,
      reason: 'unaudited_remote_mcp',
      detail: 'skill has no audited remote_mcp metadata in brain-modes.json',
      fix: null,
    };
  }
  if (rm.supported !== true) {
    return {
      ok: false,
      reason: 'unsupported_remote_mcp',
      detail: rm.reason || 'requires host-only GBrain commands',
      fix: null,
    };
  }
  if (adapter.kind === 'mcp-bridge' && rm.requires_gbrain_cli === true) {
    return {
      ok: false,
      reason: 'requires_gbrain_cli_for_scripts',
      detail: 'skill scripts spawn the gbrain CLI and require a remote gbrain launcher instead of --brain-bridge',
      fix: 'Configure a remote gbrain launcher (--gbrain-root / --gbrain-bin) to enable this skill.',
    };
  }
  if (adapter.capabilities_status === 'provisional_cold') {
    return {
      ok: true,
      provisional: true,
      detail: 'provisional (dry-run; live remote probe skipped)',
    };
  }
  if (adapter.capabilities_status !== 'known' || !Array.isArray(adapter.available_operations)) {
    return {
      ok: false,
      reason: 'missing_brain_ops',
      detail: 'remote host did not advertise callable operations (capabilities unknown)',
      fix: 'Upgrade the remote GBrain host or check grant scopes, then run gskills sync.',
    };
  }

  const reqOps = Array.isArray(rm.required_ops) ? rm.required_ops : [];
  const availSet = new Set(adapter.available_operations);
  const missingOps = reqOps.filter((op) => !availSet.has(op));
  if (missingOps.length) {
    return {
      ok: false,
      reason: 'missing_brain_ops',
      detail: 'missing required operation(s): ' + missingOps.join(', '),
      fix: 'Expand the remote grant operations to include ' + missingOps.join(', ') + ', then run gskills sync.',
    };
  }

  const needsAnyWrite = reqOps.some((op) => ALL_WRITE_OPS.has(op));
  if (needsAnyWrite) {
    if (Array.isArray(adapter.scopes) && adapter.scopes.length > 0 && !adapter.scopes.includes('write')) {
      return {
        ok: false,
        reason: 'missing_brain_ops',
        detail: 'grant is missing write scope',
        fix: 'Grant write scope on the remote GBrain connection, then run gskills sync.',
      };
    }
    if (adapter.write_source === null) {
      return {
        ok: false,
        reason: 'missing_brain_ops',
        detail: 'read-only grant (write_source is null)',
        fix: 'Use a writer profile (e.g. memory-writer) on the remote GBrain grant, then run gskills sync.',
      };
    }
    if ((!Array.isArray(adapter.scopes) || adapter.scopes.length === 0) && adapter.write_source === undefined) {
      return {
        ok: false,
        reason: 'missing_brain_ops',
        detail: 'grant did not advertise write scope or write_source',
        fix: 'Use a writer profile with write scope on the remote GBrain grant, then run gskills sync.',
      };
    }
  }

  const needsDirectWrite = reqOps.some((op) => DIRECT_WRITE_OPS.has(op)) && rm.requires_unconstrained_write !== false;
  if (needsDirectWrite && adapter.direct_write_prefixes !== null && adapter.direct_write_prefixes !== undefined) {
    return {
      ok: false,
      reason: 'missing_brain_ops',
      detail: 'grant restricts direct_write.prefixes',
      fix: 'Use an unconstrained write grant (direct_write.prefixes = null), then run gskills sync.',
    };
  }

  return { ok: true, provisional: Boolean(adapter.provisional), detail: adapter.provisional ? 'provisional (cached remote probe)' : null };
}

/**
 * Full-universe deterministic planner over (catalog ∪ priorGrokBot.installed).
 * Never mutates disk or spawns subprocesses.
 */
function resolveSetAsideDest(asideRoot, slug, nowIso = new Date().toISOString()) {
  let asideDest = path.join(asideRoot, slug);
  if (fs.lstatSync(asideDest, { throwIfNoEntry: false })) {
    const stamp = nowIso.replace(/[:.]/g, '-');
    asideDest = path.join(asideRoot, slug + '-' + stamp);
    let suffix = 2;
    while (fs.lstatSync(asideDest, { throwIfNoEntry: false })) {
      asideDest = path.join(asideRoot, slug + '-' + stamp + '-' + suffix++);
    }
  }
  return asideDest;
}

function isPartialOfRendered(liveInv, renderedFiles) {
  if (!liveInv || liveInv.kind !== 'directory' || liveInv.hasSymlink || liveInv.unreadable || !liveInv.entries || !renderedFiles) return false;
  const renderedDirs = new Set();
  for (const rel of Object.keys(renderedFiles)) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) renderedDirs.add(parts.slice(0, i).join('/'));
  }
  for (const [rel, entry] of Object.entries(liveInv.entries)) {
    if (entry.type === 'dir') {
      if (!renderedDirs.has(rel)) return false;
    } else if (entry.type === 'file') {
      const expected = renderedFiles[rel];
      if (!expected) return false;
      const buf = Buffer.isBuffer(expected.content) ? expected.content : Buffer.from(String(expected.content), 'utf8');
      if (entry.sha256 !== sha256(buf)) return false;
    } else {
      return false;
    }
  }
  return true;
}

export function planGrokBotSync({
  catalog,
  brainModes,
  sets,
  setOfFn,
  selectedSets = null,
  disabledSet = new Set(),
  extraReserved = [],
  withBrain = false,
  adapter,
  workflowsDir,
  workflowsDirReal,
  priorGrokBot = null,
  priorIntents = null,
  paths,
  srcDir = null,
  dryRun = false,
  installedInPathsSkills = null,
  takeUpstreamSkills = new Set(),
  conflict = null,
  env = process.env,
}) {
  const reserved = effectiveReservedSet(extraReserved);
  const catalogBySlug = new Map(catalog.map((s) => [s.name, s]));
  const priorInstalled = priorGrokBot?.installed && typeof priorGrokBot.installed === 'object'
    ? priorGrokBot.installed
    : {};
  const priorRenderedFor = priorGrokBot?.rendered_for ?? null;
  const selectedSetLookup = Array.isArray(selectedSets) ? new Set(selectedSets) : null;

  const universe = [...new Set([...catalogBySlug.keys(), ...Object.keys(priorInstalled)])].sort();
  const rows = [];
  const renderCache = new Map();

  for (const slug of universe) {
    const inCatalog = catalogBySlug.has(slug);
    const priorRec = priorInstalled[slug] ?? null;
    const modeEntry = brainModes?.[slug] ?? null;
    const brainMode = modeEntry?.brain_mode ?? null;
    const dest = path.join(workflowsDir, slug);

    let skipReason = null;
    let skipDetail = null;
    let skipFix = null;
    let provisional = false;

    if (!inCatalog) {
      skipReason = 'removed_upstream';
      skipDetail = 'skill is no longer in the gskills catalog';
    } else if (reserved.has(slug)) {
      skipReason = 'reserved_name';
      skipDetail = BUILTIN_RESERVED_NAMES.includes(slug)
        ? 'conflicts with built-in Grok Bot host workflow name'
        : 'excluded via --grok-bot-reserved';
      skipFix = BUILTIN_RESERVED_NAMES.includes(slug) ? null : 'Clear with --grok-bot-reserved "" to allow.';
    } else if (disabledSet.has(slug)) {
      skipReason = 'disabled';
      skipDetail = 'disabled via gskills skills off';
      skipFix = 'gskills skills on ' + slug;
    } else if (brainMode === 'required') {
      if (!withBrain) {
        skipReason = 'requires_brain';
        skipDetail = 'brain_mode: required (pass --with-brain to include remote-compatible brain skills)';
        skipFix = 'Pass --with-brain with a remote gbrain launcher or --brain-bridge <executable>.';
      } else {
        const evalRes = evaluateRemoteSkillEligibility(slug, modeEntry, adapter);
        if (!evalRes.ok) {
          skipReason = evalRes.reason;
          skipDetail = evalRes.detail;
          skipFix = evalRes.fix;
        } else {
          provisional = Boolean(evalRes.provisional);
          if (evalRes.detail) skipDetail = evalRes.detail;
        }
      }
    } else if (brainMode !== 'none' && brainMode !== 'optional') {
      skipReason = 'unaudited_remote_mcp';
      skipDetail = 'missing valid brain_mode classification';
    }

    if (!skipReason && inCatalog && selectedSetLookup) {
      const skillSet = setOfFn(sets, slug);
      if (!selectedSetLookup.has(skillSet)) {
        skipReason = 'not_in_selected_sets';
        skipDetail = 'belongs to set "' + skillSet + '" which is not selected';
        skipFix = 'gskills add ' + skillSet;
      }
    }

    if (skipReason) {
      if (priorRec) {
        const inv = inspectFolderInventory(dest);
        if (inv.kind === 'missing') {
          rows.push({ slug, action: 'prune_record', reason: skipReason, detail: skipDetail, fix: skipFix });
        } else if (inv.kind === 'symlink' || inv.hasSymlink || !isSlotContained(workflowsDir, workflowsDirReal, dest)) {
          rows.push({
            slug,
            action: 'skip',
            reason: 'symlink_unsafe',
            detail: 'symlink detected at ' + dest + '; refusing to modify or delete',
            fix: 'Remove the symlink at ' + dest + ' and run gskills sync.',
          });
        } else {
          const liveDigest = inventoryDigest(inv);
          if (liveDigest && liveDigest === priorRec.rendered_digest) {
            rows.push({ slug, action: 'remove', reason: skipReason, detail: skipDetail, fix: skipFix });
          } else if (skipReason === 'requires_brain') {
            const asideDest = resolveSetAsideDest(path.join(paths.gskills, 'set-aside', 'grok-bot'), slug);
            rows.push({
              slug,
              action: 'set_aside_edited',
              reason: 'edited_locally_withdrawn',
              asideDest,
              detail: 'locally edited remote workflow will move to ' + asideDest,
              fix: 'Inspect the preserved copy under ' + asideDest + '.',
            });
          } else {
            rows.push({
              slug,
              action: 'keep_edited',
              reason: 'edited_locally_withdrawn',
              detail: 'locally edited workflow kept instead of removing (' + skipReason + ')',
              fix: 'Inspect ' + dest + ' or remove it manually if no longer needed.',
            });
          }
        }
      } else {
        rows.push({ slug, action: 'skip', reason: skipReason, detail: skipDetail, fix: skipFix });
      }
      continue;
    }

    const rendered = renderSkillTreeForGrokBot(slug, {
      paths,
      srcDir,
      dryRun,
      installedInPathsSkills,
      brainMode,
      adapter,
      env,
    });
    if (!rendered.ok) {
      rows.push({
        slug,
        action: 'error',
        reason: 'render_failed',
        detail: rendered.detail,
        fix: 'Fix the skill source or backing script reference, then run gskills sync.',
      });
      continue;
    }
    renderCache.set(slug, { ...rendered, brainMode });

    const destLst = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (!priorRec) {
      if (!destLst) {
        rows.push({
          slug,
          action: 'install',
          reason: provisional ? 'provisional_remote' : 'new',
          detail: provisional ? skipDetail : null,
          fix: null,
          ...(provisional ? { provisional: true } : {}),
        });
        continue;
      }
      const installIntent = priorIntents?.[slug];
      const matchesIntent = Boolean(
        installIntent &&
        installIntent.kind === 'install' &&
        installIntent.dest &&
        path.resolve(installIntent.dest) === path.resolve(dest),
      );
      if (!matchesIntent) {
        rows.push({
          slug,
          action: 'skip',
          reason: 'preexisting_folder',
          detail: 'an unmanaged entry already exists at ' + dest + '; never overwritten',
          fix: 'Move or rename ' + dest + ' if you want gskills to manage "' + slug + '", then re-run install.mjs --harness grok-bot --yes.',
        });
        continue;
      }
      if (destLst.isSymbolicLink() || !isSlotContained(workflowsDir, workflowsDirReal, dest)) {
        rows.push({
          slug,
          action: 'skip',
          reason: 'symlink_unsafe',
          detail: 'symlink detected at ' + dest + '; refusing to modify or delete',
          fix: 'Remove the symlink at ' + dest + ' and re-run install.mjs --harness grok-bot --yes.',
        });
        continue;
      }
      const renderedKeys = Object.keys(rendered.files);
      const renderedTotalBytes = renderedKeys.reduce((acc, k) => {
        const c = rendered.files[k]?.content;
        return acc + (Buffer.isBuffer(c) ? c.length : Buffer.byteLength(String(c ?? ''), 'utf8'));
      }, 0);
      const liveInv = inspectFolderInventory(dest, {
        maxFiles: Math.max(renderedKeys.length + 16, 64),
        maxBytes: Math.max(renderedTotalBytes * 2 + 1024 * 1024, 16 * 1024 * 1024),
      });
      if (liveInv.kind === 'symlink' || liveInv.hasSymlink) {
        rows.push({
          slug,
          action: 'skip',
          reason: 'symlink_unsafe',
          detail: 'symlink detected at ' + dest + '; refusing to modify or delete',
          fix: 'Remove the symlink at ' + dest + ' and re-run install.mjs --harness grok-bot --yes.',
        });
        continue;
      }
      const liveDigest = inventoryDigest(liveInv);
      if (installIntent.state === 'claimed' && liveDigest && liveDigest === installIntent.desired_digest) {
        if (liveDigest === rendered.desiredDigest) {
          rows.push({ slug, action: 'unchanged', reason: 'resumed_claimed', detail: null, fix: null });
        } else {
          rows.push({ slug, action: 'update', reason: 'resumed_claimed', expectedBeforeDigest: liveDigest, detail: null, fix: null });
        }
        continue;
      }
      if (installIntent.state === 'claiming' && isPartialOfRendered(liveInv, rendered.files)) {
        rows.push({ slug, action: 'update', reason: 'resumed_partial_install', forceReplace: true, detail: null, fix: null });
        continue;
      }
      rows.push({
        slug,
        action: 'skip',
        reason: 'preexisting_folder',
        detail: 'an unmanaged entry already exists at ' + dest + '; never overwritten',
        fix: 'Move or rename ' + dest + ' if you want gskills to manage "' + slug + '", then re-run install.mjs --harness grok-bot --yes.',
      });
      continue;
    }

    if (!destLst) {
      rows.push({
        slug,
        action: 'install',
        reason: 'recreate_missing',
        detail: 'managed workflow was missing on disk and will be restored',
        fix: null,
      });
      continue;
    }
    if (destLst.isSymbolicLink() || !isSlotContained(workflowsDir, workflowsDirReal, dest)) {
      rows.push({
        slug,
        action: 'skip',
        reason: 'symlink_unsafe',
        detail: 'symlink detected at ' + dest + '; refusing to follow or overwrite',
        fix: 'Remove the symlink at ' + dest + ' and re-run install.mjs --harness grok-bot --yes.',
      });
      continue;
    }
    const liveInv = inspectFolderInventory(dest);

    if (liveInv.kind === 'missing') {
      rows.push({
        slug,
        action: 'install',
        reason: 'recreate_missing',
        detail: 'managed workflow was missing on disk and will be restored',
        fix: null,
      });
      continue;
    }
    if (liveInv.kind === 'symlink' || liveInv.hasSymlink || !isSlotContained(workflowsDir, workflowsDirReal, dest)) {
      rows.push({
        slug,
        action: 'skip',
        reason: 'symlink_unsafe',
        detail: 'symlink detected at ' + dest + '; refusing to follow or overwrite',
        fix: 'Remove the symlink at ' + dest + ' and run gskills sync.',
      });
      continue;
    }

    const liveDigest = inventoryDigest(liveInv);
    const sameRenderedFor = priorRenderedFor === paths.gskills;
    const sameScripts = (priorRec.scripts_digest ?? null) === (rendered.scriptsDigest ?? null);
    const priorIntent = priorIntents?.[slug] ?? null;
    const sameIntentDest = !priorIntent?.dest || path.resolve(priorIntent.dest) === path.resolve(dest);
    const intentAfterDigest = sameIntentDest && priorIntent && (priorIntent.state === 'committed' || priorIntent.state === 'prepared')
      ? (priorIntent.final_digest ?? priorIntent.desired_digest ?? null)
      : null;
    const matchesPriorIntent = Boolean(intentAfterDigest && liveDigest && liveDigest === intentAfterDigest);
    const recoveredCommitted = Boolean(matchesPriorIntent && liveDigest === rendered.desiredDigest && sameRenderedFor && sameScripts);
    if ((liveDigest === rendered.desiredDigest && sameRenderedFor && sameScripts) || recoveredCommitted) {
      rows.push({
        slug,
        action: 'unchanged',
        reason: recoveredCommitted ? 'recovered_committed' : 'up_to_date',
        detail: provisional ? skipDetail : null,
        fix: null,
      });
      continue;
    }

    const isUnedited = liveDigest === priorRec.rendered_digest || matchesPriorIntent;
    const forceUpstream = conflict === 'take-upstream' || takeUpstreamSkills.has(slug);
    if (isUnedited || forceUpstream) {
      rows.push({
        slug,
        action: 'update',
        reason: forceUpstream && !isUnedited ? 'take_upstream' : (!sameRenderedFor ? 'root_changed' : (matchesPriorIntent ? 'recovered_committed' : 'updated')),
        ...(matchesPriorIntent ? { expectedBeforeDigest: liveDigest } : {}),
        detail: forceUpstream && !isUnedited ? 'replacing local workflow edit (--take-upstream)' : null,
        fix: null,
      });
    } else {
      const diffPath = path.join(paths.diffs, 'grok-bot', slug + '.patch');
      rows.push({
        slug,
        action: 'keep_edited',
        reason: 'edited_locally',
        detail: 'local edits preserved (diff: ' + diffPath + ')',
        fix: 'Keep your edits or pass --take-upstream-skill ' + slug + ' to replace with upstream.',
      });
    }
  }

  const counts = {
    install: 0,
    update: 0,
    unchanged: 0,
    remove: 0,
    keep_edited: 0,
    set_aside_edited: 0,
    prune_record: 0,
    skip: 0,
    error: 0,
  };
  for (const r of rows) {
    if (r.action in counts) counts[r.action]++;
  }

  return {
    schema_version: 1,
    harness: 'grok-bot',
    workflows_dir: workflowsDir,
    workflows_dir_real: workflowsDirReal,
    with_brain: Boolean(withBrain),
    adapter: {
      kind: adapter.kind,
      probe_status: adapter.probe_status,
      provisional: Boolean(adapter.provisional),
      ...(adapter.transport ? { transport: adapter.transport } : {}),
    },
    counts,
    rows,
    renderCache,
  };
}

export function findGrokBotLocalEdits(priorGrokBot) {
  const edited = new Set();
  const dir = priorGrokBot?.workflows_dir;
  const dirReal = priorGrokBot?.workflows_dir_real;
  if (!dir || !priorGrokBot?.installed || typeof priorGrokBot.installed !== 'object') return edited;
  for (const [slug, rec] of Object.entries(priorGrokBot.installed)) {
    const dest = path.join(dir, slug);
    if (dirReal && !isSlotContained(dir, dirReal, dest)) continue;
    const inv = inspectFolderInventory(dest);
    if (inv.kind !== 'directory' || inv.hasSymlink || inv.unreadable) continue;
    const liveDigest = inventoryDigest(inv);
    if (rec?.rendered_digest && liveDigest && liveDigest !== rec.rendered_digest) {
      edited.add(slug);
    }
  }
  return edited;
}

function writeGrokBotDiff(paths, slug, liveDir, desiredFiles) {
  const diffRoot = path.join(paths.diffs, 'grok-bot');
  const diffsLst = fs.lstatSync(paths.diffs, { throwIfNoEntry: false });
  if (diffsLst?.isSymbolicLink()) return null;
  const subLst = fs.lstatSync(diffRoot, { throwIfNoEntry: false });
  if (subLst?.isSymbolicLink()) return null;
  fs.mkdirSync(diffRoot, { recursive: true, mode: 0o700 });
  const patchPath = path.join(diffRoot, slug + '.patch');
  const liveMdPath = path.join(liveDir, 'SKILL.md');
  const liveText = fs.existsSync(liveMdPath) ? fs.readFileSync(liveMdPath, 'utf8') : '';
  const desiredText = desiredFiles['SKILL.md']?.content
    ? desiredFiles['SKILL.md'].content.toString('utf8')
    : '';
  const body = [
    '--- a/' + slug + '/SKILL.md (local)',
    '+++ b/' + slug + '/SKILL.md (upstream)',
    '@@ local vs upstream @@',
    ...liveText.split('\n').slice(0, 60).map((l) => '-' + l),
    ...desiredText.split('\n').slice(0, 60).map((l) => '+' + l),
    '',
  ].join('\n');
  const tmpPath = path.join(diffRoot, '.' + slug + '.patch.tmp-' + process.pid + '-' + randomBytes(4).toString('hex'));
  try {
    fs.writeFileSync(tmpPath, body, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmpPath, patchPath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
  return patchPath;
}

export function formatGrokBotDryRunText(plan) {
  const lines = [];
  lines.push('Grok Bot dry-run plan for ' + plan.workflows_dir + ' (with_brain=' + plan.with_brain + ', adapter=' + plan.adapter.kind + ', probe=' + plan.adapter.probe_status + (plan.adapter.provisional ? ' [provisional]' : '') + '):');
  lines.push(
    '  Summary: install=' + plan.counts.install +
    ', update=' + plan.counts.update +
    ', unchanged=' + plan.counts.unchanged +
    ', remove=' + plan.counts.remove +
    ', keep_edited=' + plan.counts.keep_edited +
    (plan.counts.set_aside_edited ? ', set_aside_edited=' + plan.counts.set_aside_edited : '') +
    ', skip=' + plan.counts.skip +
    (plan.counts.error ? ', error=' + plan.counts.error : ''),
  );
  for (const r of plan.rows) {
    if (r.action === 'prune_record') continue;
    const parts = ['  ' + r.action.toUpperCase().padEnd(16) + ' ' + r.slug];
    if (r.reason) parts.push('(' + r.reason + ')');
    if (r.detail) parts.push('- ' + r.detail);
    if (r.fix) parts.push('[fix: ' + r.fix + ']');
    lines.push(parts.join(' '));
  }
  return lines;
}

export function toGrokBotDryRunJson(plan) {
  return {
    schema_version: plan.schema_version,
    harness: plan.harness,
    workflows_dir: plan.workflows_dir,
    with_brain: plan.with_brain,
    adapter: plan.adapter,
    counts: plan.counts,
    rows: plan.rows.map(({ slug, action, reason, detail, fix, provisional }) => ({
      slug,
      action,
      reason: reason ?? null,
      detail: detail ?? null,
      fix: fix ?? null,
      ...(provisional ? { provisional: true } : {}),
    })),
  };
}

export function applyGrokBotPlan(plan, {
  paths,
  journal,
  priorGrokBot = null,
  adapter,
  extraReserved = [],
  selectedSets = null,
  log = () => {},
  onBeforeSwap = null,
}) {
  const renderErrors = plan.rows.filter((r) => r.action === 'error');
  if (renderErrors.length) {
    throw new GskillsError(
      'GSKILLS_GROK_BOT_RENDER_FAILED',
      'Grok Bot rendering failed for ' + renderErrors.length + ' skill(s): ' + renderErrors.slice(0, 5).map((r) => r.slug + ' (' + r.detail + ')').join('; ') + '.',
      {
        side: 'none',
        fix: 'Fix the failing skill source or backing script reference, then run gskills sync.',
        context: { failed_skills: renderErrors.map((r) => ({ slug: r.slug, detail: r.detail })) },
      },
    );
  }

  const workflowsDir = plan.workflows_dir;
  const workflowsDirReal = plan.workflows_dir_real;
  const externalParent = path.dirname(path.resolve(workflowsDir));
  const priorInstalled = priorGrokBot?.installed && typeof priorGrokBot.installed === 'object'
    ? priorGrokBot.installed
    : {};
  const priorIntents = journal?.data?.folder_host_intents ?? {};

  const nextInstalled = {};
  const nextSkipped = {};
  const nowIso = new Date().toISOString();

  for (const row of plan.rows) {
    const slug = row.slug;
    const dest = path.join(workflowsDir, slug);
    const rendered = plan.renderCache.get(slug);

    if (row.action === 'skip') {
      nextSkipped[slug] = row.reason;
      if (row.reason === 'symlink_unsafe' && priorInstalled[slug]) {
        nextInstalled[slug] = priorInstalled[slug];
      }
      continue;
    }

    if (row.action === 'prune_record') {
      nextSkipped[slug] = row.reason;
      continue;
    }

    if (row.action === 'unchanged') {
      nextInstalled[slug] = {
        ...priorInstalled[slug],
        rendered_digest: rendered.desiredDigest,
        scripts_digest: rendered.scriptsDigest,
        brain_mode: rendered.brainMode,
        installed_at: priorInstalled[slug]?.installed_at ?? nowIso,
      };
      continue;
    }

    if (row.action === 'keep_edited') {
      if (priorInstalled[slug]) nextInstalled[slug] = priorInstalled[slug];
      if (rendered) {
        try { writeGrokBotDiff(paths, slug, dest, rendered.files); } catch {}
      }
      log('Keeping locally edited Grok Bot workflow "' + slug + '" at ' + dest + '.');
      continue;
    }

    if (row.action === 'set_aside_edited') {
      const asideRoot = path.join(paths.gskills, 'set-aside', 'grok-bot');
      const asideDest = row.asideDest && !fs.lstatSync(row.asideDest, { throwIfNoEntry: false })
        ? row.asideDest
        : resolveSetAsideDest(asideRoot, slug, nowIso);
      journal.touch(dest, { externalRestoreParent: externalParent });
      journal.touch(asideDest);
      assertSlotContained(workflowsDir, workflowsDirReal, dest, {
        label: 'Grok Bot workflows',
        errorCode: 'GSKILLS_GROK_BOT_PATH_UNSAFE',
      });
      fs.mkdirSync(path.dirname(asideDest), { recursive: true, mode: 0o700 });
      fs.cpSync(dest, asideDest, { recursive: true, verbatimSymlinks: true });
      fs.rmSync(dest, { recursive: true, force: true });
      journal.stamp(dest);
      journal.stamp(asideDest);
      nextSkipped[slug] = row.reason;
      log('Preserved locally edited remote workflow "' + slug + '" outside discovery at ' + asideDest + '.');
      continue;
    }

    if (row.action === 'remove') {
      journal.touch(dest, { externalRestoreParent: externalParent });
      const rmRes = removeManagedSlotIfUnedited(dest, {
        rootAbs: workflowsDir,
        rootReal: workflowsDirReal,
        expectedDigest: priorInstalled[slug]?.rendered_digest ?? null,
        digestVersion: FOLDER_HOST_DIGEST_V2,
      });
      if (rmRes.status === 'removed' || rmRes.status === 'already_missing') {
        journal.stamp(dest);
        nextSkipped[slug] = row.reason;
      } else {
        if (priorInstalled[slug]) nextInstalled[slug] = priorInstalled[slug];
        log('Kept modified Grok Bot workflow "' + slug + '" at ' + dest + ' instead of removing it.');
      }
      continue;
    }

    if (row.action === 'install') {
      const hadJournalTouch = Boolean(journal?.hasTouched?.(dest));
      const hadPriorInstallIntent = Boolean(priorIntents?.[slug]?.kind === 'install');
      journal.touch(dest, { externalRestoreParent: externalParent });
      if (journal?.data) {
        journal.data.folder_host_intents ??= {};
        journal.data.folder_host_intents[slug] = {
          slug,
          dest: path.resolve(dest),
          kind: 'install',
          desired_digest: rendered.desiredDigest,
          state: 'claiming',
        };
        journal.save();
      }
      const claim = claimNewSlot(dest, rendered.files, {
        rootAbs: workflowsDir,
        rootReal: workflowsDirReal,
        label: 'Grok Bot workflows',
        errorCode: 'GSKILLS_GROK_BOT_PATH_UNSAFE',
      });
      if (claim.status === 'preexisting_folder') {
        if (!hadJournalTouch) journal.untouch?.(dest);
        if (!hadPriorInstallIntent && journal?.data?.folder_host_intents) {
          delete journal.data.folder_host_intents[slug];
          journal.save();
        }
        nextSkipped[slug] = 'preexisting_folder';
        log('Skipped Grok Bot workflow "' + slug + '": folder appeared at ' + dest + ' during install (never overwritten).');
        continue;
      }
      if (journal?.data?.folder_host_intents) {
        journal.data.folder_host_intents[slug] = {
          slug,
          dest: path.resolve(dest),
          kind: 'install',
          desired_digest: claim.digest,
          state: 'claimed',
        };
        journal.save();
      }
      journal.stamp(dest, claim.digest);
      nextInstalled[slug] = {
        rendered_digest: claim.digest,
        scripts_digest: rendered.scriptsDigest,
        brain_mode: rendered.brainMode,
        installed_at: nowIso,
      };
      continue;
    }

    if (row.action === 'update') {
      const priorIntent = priorIntents[slug];
      const forceReplace = Boolean(row.forceReplace || row.reason === 'take_upstream');
      const sameIntentDest = !priorIntent?.dest || path.resolve(priorIntent.dest) === path.resolve(dest);
      if (!forceReplace && sameIntentDest && priorIntent && (priorIntent.state === 'prepared' || priorIntent.state === 'committed')) {
        const liveInv = inspectFolderInventory(dest);
        const liveD = inventoryDigest(liveInv);
        const expectedAfter = priorIntent.final_digest ?? priorIntent.desired_digest;
        const matchesKnown = priorIntent.state === 'committed'
          ? Boolean(expectedAfter && liveD === expectedAfter)
          : Boolean(liveD === priorIntent.before_digest || (expectedAfter && liveD === expectedAfter));
        if (liveInv.kind === 'directory' && !liveInv.hasSymlink && !matchesKnown) {
          if (priorInstalled[slug]) nextInstalled[slug] = priorInstalled[slug];
          try { writeGrokBotDiff(paths, slug, dest, rendered.files); } catch {}
          log('Preserved post-crash edit to Grok Bot workflow "' + slug + '" at ' + dest + '.');
          continue;
        }
      }

      journal.touch(dest, { externalRestoreParent: externalParent });
      const swap = atomicReplaceSlot(dest, rendered.files, {
        rootAbs: workflowsDir,
        rootReal: workflowsDirReal,
        fallbackStageParent: paths.gskills,
        expectedBeforeDigest: row.expectedBeforeDigest ?? priorInstalled[slug]?.rendered_digest ?? null,
        force: Boolean(row.forceReplace || row.reason === 'take_upstream'),
        journal,
        slug,
        label: 'Grok Bot workflows',
        errorCode: 'GSKILLS_GROK_BOT_PATH_UNSAFE',
        onBeforeSwap,
      });
      if (swap.status === 'edited_during_sync') {
        if (priorInstalled[slug]) nextInstalled[slug] = priorInstalled[slug];
        try { writeGrokBotDiff(paths, slug, dest, rendered.files); } catch {}
        log('Preserved concurrent edit to Grok Bot workflow "' + slug + '" at ' + dest + '.');
        continue;
      }
      if (swap.status === 'symlink_unsafe') {
        if (priorInstalled[slug]) nextInstalled[slug] = priorInstalled[slug];
        nextSkipped[slug] = 'symlink_unsafe';
        continue;
      }
      journal.stamp(dest, swap.digest);
      nextInstalled[slug] = {
        rendered_digest: swap.digest,
        scripts_digest: rendered.scriptsDigest,
        brain_mode: rendered.brainMode,
        installed_at: priorInstalled[slug]?.installed_at ?? nowIso,
      };
    }
  }

  return {
    status: 'installed',
    digest_v: FOLDER_HOST_DIGEST_V2,
    workflows_dir: workflowsDir,
    workflows_dir_real: workflowsDirReal,
    rendered_for: paths.gskills,
    with_brain: Boolean(plan.with_brain),
    brain_adapter: adapter.kind,
    brain_bridge: adapter.bridge ?? null,
    gbrain_bin: adapter.bin ?? null,
    gbrain_root: adapter.gbrain_root ?? null,
    brain_transport: adapter.transport ?? null,
    brain_scopes: adapter.scopes ?? [],
    ...(adapter.write_source !== undefined ? { brain_write_source: adapter.write_source } : {}),
    brain_direct_write_prefixes: adapter.direct_write_prefixes ?? null,
    brain_ops: Array.isArray(adapter.available_operations) ? [...adapter.available_operations].sort() : null,
    brain_probed_at: adapter.probed_at ?? null,
    extra_reserved: [...extraReserved].sort(),
    ...(Array.isArray(selectedSets) ? { selected_sets: [...selectedSets].sort() } : {}),
    installed: nextInstalled,
    skipped: nextSkipped,
  };
}

export function buildGrokBotReceiptSummary(grokBotState) {
  if (!grokBotState || grokBotState.status === 'failed') return null;
  const renderedDigests = {};
  for (const slug of Object.keys(grokBotState.installed ?? {}).sort()) {
    const d = grokBotState.installed[slug]?.rendered_digest;
    if (d) renderedDigests[slug] = d;
  }
  const canonical = JSON.stringify(Object.entries(renderedDigests).sort(([a], [b]) => a.localeCompare(b)));
  return {
    workflows_dir: grokBotState.workflows_dir,
    installed_count: Object.keys(renderedDigests).length,
    rendered_digests_sha256: sha256(canonical),
    rendered_digests: renderedDigests,
  };
}

export function inspectGrokBotHealth(paths, state, _env = process.env) {
  const rec = state?.harnesses?.['grok-bot'];
  if (!rec) return null;
  const problems = [];
  const warnings = [];
  const installedHarnesses = Object.keys(state?.harnesses ?? {}).filter(Boolean).sort();
  const repairCmd = 'install.mjs --harness ' + (installedHarnesses.length ? installedHarnesses.join(',') : 'grok-bot') + ' --yes';
  if (rec.status === 'failed') {
    problems.push({
      code: 'GSKILLS_DOCTOR_GROK_BOT',
      kind: 'sync_failed',
      message: 'Last Grok Bot sync failed (' + (rec.last_error ?? 'unknown error') + ').',
      fix: 'Re-run ' + repairCmd + ' from your gskills checkout to repair Grok Bot workflows.',
    });
  }
  const workflowsDir = rec.workflows_dir;
  const expectedReal = rec.workflows_dir_real;
  const installed = rec.installed && typeof rec.installed === 'object' ? rec.installed : {};

  if (!workflowsDir) {
    problems.push({
      code: 'GSKILLS_DOCTOR_GROK_BOT',
      kind: 'missing_root',
      message: 'Grok Bot state is missing workflows_dir.',
      fix: 'Re-run ' + repairCmd + ' to repair Grok Bot workflows.',
    });
    return {
      status: 'mismatch',
      workflows_dir: null,
      with_brain: Boolean(rec.with_brain),
      brain_adapter: rec.brain_adapter ?? 'none',
      installed_count: 0,
      problems,
      warnings,
    };
  }

  const rootLst = fs.lstatSync(workflowsDir, { throwIfNoEntry: false });
  if (!rootLst) {
    problems.push({
      code: 'GSKILLS_DOCTOR_GROK_BOT',
      kind: 'missing_root',
      message: 'Grok Bot workflows directory is missing: ' + workflowsDir + '.',
      fix: 'Restore ' + workflowsDir + ' and re-run ' + repairCmd + ', or detach with gskills uninstall --harness grok-bot.',
    });
  } else if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    problems.push({
      code: 'GSKILLS_DOCTOR_GROK_BOT',
      kind: 'symlink_unsafe',
      message: 'Grok Bot workflows root is a symlink or non-directory: ' + workflowsDir + '.',
      fix: 'Replace ' + workflowsDir + ' with a real directory and re-run ' + repairCmd + '.',
    });
  } else if (expectedReal && fs.realpathSync(workflowsDir) !== expectedReal) {
    problems.push({
      code: 'GSKILLS_DOCTOR_GROK_BOT',
      kind: 'stale_root',
      message: 'Grok Bot workflows directory resolved to ' + fs.realpathSync(workflowsDir) + ' instead of recorded ' + expectedReal + '.',
      fix: 'Restore the original directory or run gskills uninstall --harness grok-bot --yes before reinstalling.',
    });
  }

  if (rec.rendered_for && path.resolve(rec.rendered_for) !== path.resolve(paths.gskills)) {
    problems.push({
      code: 'GSKILLS_DOCTOR_GROK_BOT',
      kind: 'stale_root',
      message: 'Grok Bot workflows were rendered for ' + rec.rendered_for + ', but GSKILLS_HOME is now ' + paths.gskills + '.',
      fix: 'Re-run ' + repairCmd + ' to re-render absolute script paths for ' + paths.gskills + '.',
    });
  }

  if (rootLst && rootLst.isDirectory() && !rootLst.isSymbolicLink()) {
    const liveRootReal = fs.realpathSync(workflowsDir);
    for (const slug of Object.keys(installed).sort()) {
      const entry = installed[slug];
      const dest = path.join(workflowsDir, slug);
      const inv = inspectFolderInventory(dest);
      const backing = resolveBackingPaths({ slug, paths });
      const scriptsDir = path.join(backing.readSkillBase, 'scripts');
      const liveScriptsDigest = fs.existsSync(scriptsDir) ? folderInventoryDigest(scriptsDir).digest : null;
      const scriptsMissing = Boolean(entry?.scripts_digest && !fs.existsSync(scriptsDir));
      const scriptsChanged = Boolean(entry?.scripts_digest && liveScriptsDigest && liveScriptsDigest !== entry.scripts_digest);

      if (inv.kind === 'missing') {
        problems.push({
          code: 'GSKILLS_DOCTOR_GROK_BOT',
          kind: 'missing',
          slug,
          message: 'Managed Grok Bot workflow "' + slug + '" is missing from ' + dest + '.',
          fix: 'Re-run ' + repairCmd + ' from your gskills checkout to restore it (same-commit gskills sync is a no-op).',
        });
        continue;
      }
      if (inv.kind === 'symlink' || inv.hasSymlink || !isSlotContained(workflowsDir, liveRootReal, dest)) {
        problems.push({
          code: 'GSKILLS_DOCTOR_GROK_BOT',
          kind: 'symlink_unsafe',
          slug,
          message: 'Symlink detected inside managed Grok Bot workflow "' + slug + '" (' + dest + ').',
          fix: 'Remove the symlink in ' + dest + ' and re-run ' + repairCmd + '.',
        });
        continue;
      }
      const liveDigest = inventoryDigest(inv);
      if (entry?.rendered_digest && liveDigest !== entry.rendered_digest) {
        const diffPath = path.join(paths.diffs, 'grok-bot', slug + '.patch');
        if (scriptsChanged || scriptsMissing) {
          problems.push({
            code: 'GSKILLS_DOCTOR_GROK_BOT',
            kind: 'edited_scripts_changed',
            slug,
            message: 'Grok Bot workflow "' + slug + '" was edited locally and its backing scripts in ' + paths.gskills + ' also changed.',
            fix: 'Inspect ' + dest + ' (diff: ' + diffPath + ') or run install.mjs --take-upstream-skill ' + slug + ' to refresh.',
          });
        } else {
          problems.push({
            code: 'GSKILLS_DOCTOR_GROK_BOT',
            kind: 'edited',
            slug,
            message: 'Grok Bot workflow "' + slug + '" differs from the rendered release copy at ' + dest + '.',
            fix: 'Keep your edits or pass --take-upstream-skill ' + slug + ' (diff path on sync: ' + diffPath + ').',
          });
        }
        continue;
      }
      if (scriptsMissing) {
        problems.push({
          code: 'GSKILLS_DOCTOR_GROK_BOT',
          kind: 'dangling_script_target',
          slug,
          message: 'Backing scripts for Grok Bot workflow "' + slug + '" are missing at ' + scriptsDir + '.',
          fix: 'Re-run ' + repairCmd + ' from your gskills checkout to restore backing runtime files.',
        });
      } else if (scriptsChanged) {
        warnings.push({
          code: 'GSKILLS_DOCTOR_GROK_BOT',
          kind: 'stale_scripts',
          slug,
          message: 'Backing scripts for Grok Bot workflow "' + slug + '" changed since it was rendered.',
          fix: 'Re-run ' + repairCmd + ' from your gskills checkout to refresh metadata.',
        });
      }
    }
  }

  if (rec.with_brain) {
    if (rec.brain_adapter === 'mcp-bridge') {
      if (!rec.brain_bridge || !isExecutableRegularFile(rec.brain_bridge)) {
        problems.push({
          code: 'GSKILLS_DOCTOR_GROK_BOT',
          kind: 'brain_adapter_unavailable',
          message: 'Configured Grok Bot --brain-bridge executable is missing or not executable: ' + (rec.brain_bridge ?? '(none)') + '.',
          fix: 'Restore ' + (rec.brain_bridge ?? 'the bridge executable') + ' or disable remote brain mode with --no-with-brain.',
        });
      }
    } else if (rec.brain_adapter === 'gbrain-remote') {
      if (!rec.gbrain_bin || !isExecutablePath(rec.gbrain_bin)) {
        problems.push({
          code: 'GSKILLS_DOCTOR_GROK_BOT',
          kind: 'brain_adapter_unavailable',
          message: 'Configured remote gbrain launcher is missing or not executable: ' + (rec.gbrain_bin ?? '(none)') + '.',
          fix: 'Restore the remote gbrain launcher or disable remote brain mode with --no-with-brain.',
        });
      }
    } else {
      problems.push({
        code: 'GSKILLS_DOCTOR_GROK_BOT',
        kind: 'brain_adapter_unavailable',
        message: 'Grok Bot has with_brain enabled without a configured remote brain adapter.',
        fix: 'Configure a remote gbrain launcher or --brain-bridge, or disable with --no-with-brain.',
      });
    }
  }

  return {
    status: problems.length ? 'mismatch' : 'ok',
    workflows_dir: workflowsDir,
    with_brain: Boolean(rec.with_brain),
    brain_adapter: rec.brain_adapter ?? 'none',
    installed_count: Object.keys(installed).length,
    problems,
    warnings,
  };
}

export function detachGrokBot(
  rec,
  {
    fullUninstall = false,
    keepDir = null,
    dryRun = false,
    removeSlotFn = removeManagedSlotIfUnedited,
  } = {},
) {
  if (!rec || !rec.workflows_dir) {
    return {
      ok: true,
      removed: [],
      keptEdited: [],
      movedEdited: [],
      alreadyMissing: [],
      unsafeSkipped: [],
      failed: [],
      remainingRecord: null,
    };
  }

  const rootAbs = path.resolve(rec.workflows_dir);
  const rootReal = rec.workflows_dir_real ?? realPath(rootAbs);
  const installed = rec.installed && typeof rec.installed === 'object' ? rec.installed : {};

  const removed = [];
  const keptEdited = [];
  const movedEdited = [];
  const alreadyMissing = [];
  const unsafeSkipped = [];
  const failed = [];
  const remainingInstalled = {};

  for (const slug of Object.keys(installed).sort()) {
    const entry = installed[slug];
    const dest = path.join(rootAbs, slug);
    const moveTarget = fullUninstall && keepDir ? resolveSetAsideDest(path.join(keepDir, 'grok-bot'), slug) : null;

    if (dryRun) {
      const lst = fs.lstatSync(dest, { throwIfNoEntry: false });
      if (!lst) {
        alreadyMissing.push(slug);
      } else if (lst.isSymbolicLink() || !isSlotContained(rootAbs, rootReal, dest)) {
        unsafeSkipped.push({ slug, path: dest, reason: 'symlink_unsafe' });
      } else {
        const inv = inspectFolderInventory(dest);
        const liveD = inventoryDigest(inv);
        if (!inv.hasSymlink && liveD && entry?.rendered_digest && liveD === entry.rendered_digest) {
          removed.push({ slug, path: dest });
        } else if (moveTarget) {
          movedEdited.push({ slug, path: dest, keptAt: moveTarget });
        } else {
          keptEdited.push({ slug, path: dest });
        }
      }
      continue;
    }

    const res = removeSlotFn(dest, {
      rootAbs,
      rootReal,
      expectedDigest: entry?.rendered_digest ?? null,
      digestVersion: FOLDER_HOST_DIGEST_V2,
      moveEditedTo: moveTarget,
    });

    if (res.status === 'removed') {
      removed.push({ slug, path: dest });
    } else if (res.status === 'already_missing') {
      alreadyMissing.push(slug);
    } else if (res.status === 'kept_edited') {
      keptEdited.push({ slug, path: dest });
    } else if (res.status === 'moved_edited') {
      movedEdited.push({ slug, path: dest, keptAt: res.keptAt });
    } else if (res.status === 'unsafe_skipped') {
      unsafeSkipped.push({ slug, path: dest, reason: res.reason });
    } else {
      failed.push({ slug, path: dest, error: res.error?.message ?? String(res.error ?? 'remove failed') });
      remainingInstalled[slug] = entry;
    }
  }

  return {
    ok: failed.length === 0,
    removed,
    keptEdited,
    movedEdited,
    alreadyMissing,
    unsafeSkipped,
    failed,
    remainingRecord: failed.length ? { ...rec, installed: remainingInstalled } : null,
  };
}

export function normalizePreservedGrokBotRecords(preserved) {
  if (!preserved || typeof preserved !== 'object') return [];
  const raw = [];
  if (preserved.workflows_dir && preserved.installed && typeof preserved.installed === 'object' && Object.keys(preserved.installed).length) {
    raw.push({
      workflows_dir: preserved.workflows_dir,
      workflows_dir_real: preserved.workflows_dir_real ?? null,
      digest_v: preserved.digest_v ?? FOLDER_HOST_DIGEST_V2,
      installed: { ...preserved.installed },
    });
  }
  if (Array.isArray(preserved.extra)) {
    for (const item of preserved.extra) {
      if (item?.workflows_dir && item.installed && typeof item.installed === 'object' && Object.keys(item.installed).length) {
        raw.push({
          workflows_dir: item.workflows_dir,
          workflows_dir_real: item.workflows_dir_real ?? null,
          digest_v: item.digest_v ?? FOLDER_HOST_DIGEST_V2,
          installed: { ...item.installed },
        });
      }
    }
  }
  return raw;
}

export function packPreservedGrokBotRecords(records) {
  const valid = (Array.isArray(records) ? records : [])
    .filter((r) => r?.workflows_dir && r.installed && typeof r.installed === 'object' && Object.keys(r.installed).length);
  if (!valid.length) return null;
  const [first, ...rest] = valid;
  return rest.length ? { ...first, extra: rest } : { ...first };
}

function canonicalGrokBotDir(workflowsDir, workflowsDirReal = null) {
  if (workflowsDirReal) return path.resolve(workflowsDirReal);
  if (!workflowsDir) return null;
  return realPath(path.resolve(workflowsDir));
}

export function mergePreservedGrokBotRecord(existing, rec, keptEdited) {
  if (!rec?.workflows_dir || !Array.isArray(keptEdited) || !keptEdited.length) return existing ?? null;
  const targetCanon = canonicalGrokBotDir(rec.workflows_dir, rec.workflows_dir_real);
  const records = normalizePreservedGrokBotRecords(existing);
  let target = records.find((r) => canonicalGrokBotDir(r.workflows_dir, r.workflows_dir_real) === targetCanon);
  if (!target) {
    target = {
      workflows_dir: rec.workflows_dir,
      workflows_dir_real: rec.workflows_dir_real ?? targetCanon,
      digest_v: rec.digest_v ?? FOLDER_HOST_DIGEST_V2,
      installed: {},
    };
    records.push(target);
  } else {
    target.workflows_dir_real = rec.workflows_dir_real ?? target.workflows_dir_real ?? targetCanon;
    target.digest_v = rec.digest_v ?? target.digest_v ?? FOLDER_HOST_DIGEST_V2;
  }
  for (const item of keptEdited) {
    target.installed[item.slug] = rec.installed?.[item.slug] ?? { rendered_digest: null };
  }
  return packPreservedGrokBotRecords(records);
}

export function findPreservedGrokBotForDir(existing, workflowsDir, workflowsDirReal = null) {
  if (!existing || (!workflowsDir && !workflowsDirReal)) return null;
  const targetCanon = canonicalGrokBotDir(workflowsDir, workflowsDirReal);
  return normalizePreservedGrokBotRecords(existing).find((r) => canonicalGrokBotDir(r.workflows_dir, r.workflows_dir_real) === targetCanon) ?? null;
}

export function pruneAdoptedPreservedGrokBot(existing, workflowsDir, adoptedInstalled, workflowsDirReal = null) {
  const records = normalizePreservedGrokBotRecords(existing);
  if (!records.length || (!workflowsDir && !workflowsDirReal)) return existing ?? null;
  const targetCanon = canonicalGrokBotDir(workflowsDir, workflowsDirReal);
  const adopted = adoptedInstalled && typeof adoptedInstalled === 'object' ? adoptedInstalled : {};
  const next = [];
  for (const rec of records) {
    if (canonicalGrokBotDir(rec.workflows_dir, rec.workflows_dir_real) !== targetCanon) {
      next.push(rec);
      continue;
    }
    const remaining = {};
    for (const [slug, entry] of Object.entries(rec.installed)) {
      if (Object.hasOwn(adopted, slug)) continue;
      if (!fs.lstatSync(path.join(rec.workflows_dir, slug), { throwIfNoEntry: false })) continue;
      remaining[slug] = entry;
    }
    if (Object.keys(remaining).length) next.push({ ...rec, installed: remaining });
  }
  return packPreservedGrokBotRecords(next);
}
