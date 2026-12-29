// Renders the two blocks gskills' own hooks inject: the pinned block on every
// turn and the brief at the start of a session. The pinned block uses the same
// shape as GBrain's own pinned block, so GBrain can take it over unchanged once it
// renders pins on Claude Code and Codex itself.
import fs from 'node:fs';
import path from 'node:path';

let lessonCore = null;
try {
  lessonCore = await import('../lib/core/resolver.js');
} catch {
  lessonCore = null;
}

export const PIN_BLOCK_TOKEN_CAP = 600;
export const estimateTokens = (s) => Math.ceil(s.length / 4);
const quoted = (s) => JSON.stringify(String(s));
const SAFE_UTC_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?$/;
const LOAD_LINES = {
  'claude-code': 'To use one, load it with the Skill tool (by its id) before acting.',
  codex: 'To use one, open the SKILL.md at its path and follow it.',
  hermes: 'To use one, load it with skill_view(name) using its id before acting.',
  gemini: 'To use one, open the SKILL.md at its path with read_file and follow it.',
  muse: 'To use one, open the SKILL.md at its path with read_file and follow it.',
  pi: 'To use one, read the SKILL.md at its path and follow it.',
};
const CLAUDE_PATH_LOAD_LINE = 'To use one, open the SKILL.md at its path with the Read tool and follow it.';
const HERMES_PATH_LOAD_LINE = 'To use one, open the SKILL.md at its path with read_file and follow it.';
export const SKILL_DIR_FOOTER_NOTE = '<this-skill-dir> = dirname(path).';
export const SKILL_DIR_FOOTER_NOTE_NATIVE = '<this-skill-dir> = loaded skill dir.';

export function isPathRouted(state, harness) {
  if (harness === 'codex' || harness === 'gemini' || harness === 'muse' || harness === 'pi') return true;
  if (harness === 'hermes' || harness === 'claude-code' || harness === 'openclaw') {
    return Boolean(state?.harnesses?.[harness]?.resolver_only);
  }
  return false;
}

export function loadLine(harness, { pathRouted = false } = {}) {
  if (harness === 'claude-code' && pathRouted) return CLAUDE_PATH_LOAD_LINE;
  if (harness === 'hermes' && pathRouted) return HERMES_PATH_LOAD_LINE;
  return LOAD_LINES[harness] ?? LOAD_LINES['claude-code'];
}

function skillLine(s, { skillsDir = null, includePath = false } = {}) {
  const skillPath = s.path || (includePath && skillsDir && s.name ? path.join(skillsDir, s.name, 'SKILL.md') : null);
  return '- id: ' + quoted(s.id) + (s.line ? ' when: ' + quoted(s.line) : '') + (skillPath ? ' path: ' + quoted(skillPath) : '');
}

// Only skills whose SKILL.md is on disk (and not disabled by the harness) reach
// the model: a disabled, missing, or unauthorized/revoked lesson is never shown.
function present(state, list, disabledSet = null, opts = null) {
  const stateRoot = opts?.stateRoot ?? state?.resolver_state_root ?? (state?.skills_dir ? path.dirname(state.skills_dir) : undefined);
  let revSnap = opts?.revocations ?? undefined;
  const getRev = () => {
    if (!revSnap && stateRoot && lessonCore) {
      revSnap = lessonCore.loadRevocationStore(stateRoot, {
        path: opts?.callerScope?.revocations_path,
        maxAgeS: opts?.callerScope?.revocations_max_age_s,
        authorityId: opts?.callerScope?.authority_id,
      });
    }
    return revSnap;
  };
  return (list ?? []).filter((s) => {
    if (disabledSet && (disabledSet.has(s.name) || disabledSet.has(s.id))) return false;
    let skillDir;
    let skillMd;
    try {
      skillDir = s.path ? path.dirname(s.path) : path.join(state.skills_dir, s.name);
      skillMd = s.path || path.join(skillDir, 'SKILL.md');
      if (!fs.statSync(skillMd).isFile()) return false;
    } catch { return false; }
    // Fast path for non-lesson skills: only inspect provenance.json if present or inside lessons/vault/.
    const provPath = path.join(skillDir, 'provenance.json');
    const inVault = lessonCore
      ? Boolean(stateRoot && lessonCore.isPathWithinVault(skillDir, stateRoot))
      : path.normalize(skillDir).split(path.sep).join('/').includes('/lessons/vault');
    if (!inVault && !fs.existsSync(provPath)) return true;
    if (!lessonCore) {
      if (inVault) return false;
      try {
        const parsed = JSON.parse(fs.readFileSync(provPath, 'utf8'));
        return !(parsed && typeof parsed === 'object' && parsed.lesson !== undefined);
      } catch {
        return false;
      }
    }
    const les = lessonCore.readLessonMetaForSkillDir(skillDir, { stateRoot, skipDigestCheck: true });
    if (!les) return true;
    // Fail closed for lessons in pins / session-start briefs unless explicitly authorized by callerScope + valid revocations.
    const decision = lessonCore.evaluateLessonBoundary(
      { id: s.id || s.name, path: skillMd, les },
      { callerScope: opts?.callerScope, revocations: getRev(), audience: opts?.audience },
    );
    return decision.allow;
  });
}

export function sessionStartSkills(state, harness, opts = null) {
  if (!state?.level) return [];
  return present(state, state.session_start?.[harness], opts?.disabledSet ?? null, opts);
}

function alreadyNotifiedIntro(prior) {
  const stamp = typeof prior?.notified_at === 'string' && SAFE_UTC_RE.test(prior.notified_at)
    ? 'UTC ' + prior.notified_at.replace(/\.\d{3}Z$/, 'Z')
    : typeof prior?.utc_date === 'string' && SAFE_UTC_RE.test(prior.utc_date)
      ? 'UTC ' + prior.utc_date
      : null;
  return 'Already briefed earlier today' + (stamp ? ' (' + stamp + ')' : '') + ' for these skills: stay quiet and skip repeating the brief unless something new changed since then:';
}

export function renderPinned(state, harness, levels, opts = null) {
  if (!state?.level) return '';
  const pins = present(state, state.pins?.[harness], opts?.disabledSet ?? null, opts);
  const rule = 'gskills level ' + state.level + ': ' + (levels?.rule ?? 'Ask the user before an action that cannot be undone (sending, spending, deleting, publishing), unless they asked for it or set up the job that does it.');
  const ruleOnly = state.level >= 2 ? ['<pinned_skills>', rule, '</pinned_skills>'].join('\n') : '';
  if (!pins.length) return ruleOnly;
  const pathRouted = isPathRouted(state, harness);
  const lineOpts = { skillsDir: state.skills_dir, includePath: pathRouted };
  for (let kept = pins.length; kept > 0; kept--) {
    const slice = pins.slice(0, kept);
    const hasPath = slice.some((s) => Boolean(s.path || (pathRouted && state.skills_dir && s.name)));
    const head = 'Always-available skills, chosen by this agent\'s operator, whether or not a skill list shows them. ' + loadLine(harness, { pathRouted }) + ' ' + (hasPath ? SKILL_DIR_FOOTER_NOTE : SKILL_DIR_FOOTER_NOTE_NATIVE);
    const block = ['<pinned_skills>', head, rule, ...slice.map((s) => skillLine(s, lineOpts)), '</pinned_skills>'].join('\n');
    if (estimateTokens(block) <= PIN_BLOCK_TOKEN_CAP) return block;
  }
  return ruleOnly;
}

export function renderSessionStart(state, harness, levels, opts = null) {
  const skills = sessionStartSkills(state, harness, opts);
  if (!skills.length) return '';
  const name = levels?.levels?.[String(state.level)]?.name;
  const pathRouted = isPathRouted(state, harness);
  const lineOpts = { skillsDir: state.skills_dir, includePath: pathRouted };
  const intro = opts?.alreadyNotified
    ? alreadyNotifiedIntro(opts.alreadyNotified)
    : 'At the start of this session, run these skills and give the user one short brief alongside your first answer:';
  return [
    '<session_start_brief>',
    'gskills level ' + state.level + (name ? ' (' + name + ')' : '') + '. ' + (levels?.rule ?? 'Ask the user before an action that cannot be undone (sending, spending, deleting, publishing), unless they asked for it or set up the job that does it.'),
    intro,
    ...skills.map((s) => skillLine(s, lineOpts)),
    loadLine(harness, { pathRouted }) + ' ' + (skills.some((s) => Boolean(s.path || (pathRouted && state.skills_dir && s.name))) ? SKILL_DIR_FOOTER_NOTE : SKILL_DIR_FOOTER_NOTE_NATIVE),
    '</session_start_brief>',
  ].join('\n');
}
