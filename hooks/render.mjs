// Renders the two blocks gskills' own hooks inject: the pinned block on every
// turn and the brief at the start of a session. The pinned block uses the same
// shape as GBrain's own pinned block, so GBrain can take it over unchanged once it
// renders pins on Claude Code and Codex itself.
import fs from 'node:fs';
import path from 'node:path';

export const PIN_BLOCK_TOKEN_CAP = 600;
export const estimateTokens = (s) => Math.ceil(s.length / 4);
const quoted = (s) => JSON.stringify(String(s));
const SAFE_UTC_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?$/;
const LOAD_LINES = {
  'claude-code': 'To use one, load it with the Skill tool (by its id) before acting.',
  codex: 'To use one, open the SKILL.md at its path and follow it.',
  hermes: 'To use one, load it with skill_view(name) using its id before acting.',
};

export function loadLine(harness) {
  return LOAD_LINES[harness] ?? LOAD_LINES['claude-code'];
}

function skillLine(s) {
  return '- id: ' + quoted(s.id) + (s.line ? ' when: ' + quoted(s.line) : '') + (s.path ? ' path: ' + quoted(s.path) : '');
}

// Only skills whose SKILL.md is on disk reach the model: a name that cannot be
// loaded is never shown.
function present(state, list) {
  return (list ?? []).filter((s) => {
    try { return fs.statSync(path.join(state.skills_dir, s.name, 'SKILL.md')).isFile(); } catch { return false; }
  });
}

export function sessionStartSkills(state, harness) {
  if (!state?.level) return [];
  return present(state, state.session_start?.[harness]);
}

function alreadyNotifiedIntro(prior) {
  const stamp = typeof prior?.notified_at === 'string' && SAFE_UTC_RE.test(prior.notified_at)
    ? 'UTC ' + prior.notified_at.replace(/\.\d{3}Z$/, 'Z')
    : typeof prior?.utc_date === 'string' && SAFE_UTC_RE.test(prior.utc_date)
      ? 'UTC ' + prior.utc_date
      : null;
  return 'Already briefed earlier today' + (stamp ? ' (' + stamp + ')' : '') + ' for these skills: stay quiet and skip repeating the brief unless something new changed since then:';
}

export function renderPinned(state, harness, levels) {
  if (!state?.level) return '';
  const pins = present(state, state.pins?.[harness]);
  const rule = 'gskills level ' + state.level + ': ' + (levels?.rule ?? 'Ask the user before you send, spend, delete or publish anything.');
  const ruleOnly = state.level >= 2 ? ['<pinned_skills>', rule, '</pinned_skills>'].join('\n') : '';
  if (!pins.length) return ruleOnly;
  const head = 'Always-available skills, chosen by this agent\'s operator, whether or not a skill list shows them. ' + loadLine(harness);
  for (let kept = pins.length; kept > 0; kept--) {
    const block = ['<pinned_skills>', head, rule, ...pins.slice(0, kept).map(skillLine), '</pinned_skills>'].join('\n');
    if (estimateTokens(block) <= PIN_BLOCK_TOKEN_CAP) return block;
  }
  return ruleOnly;
}

export function renderSessionStart(state, harness, levels, opts = null) {
  const skills = sessionStartSkills(state, harness);
  if (!skills.length) return '';
  const name = levels?.levels?.[String(state.level)]?.name;
  const intro = opts?.alreadyNotified
    ? alreadyNotifiedIntro(opts.alreadyNotified)
    : 'At the start of this session, run these skills and give the user one short brief alongside your first answer:';
  return [
    '<session_start_brief>',
    'gskills level ' + state.level + (name ? ' (' + name + ')' : '') + '. ' + (levels?.rule ?? 'Ask the user before you send, spend, delete or publish anything.'),
    intro,
    ...skills.map(skillLine),
    loadLine(harness),
    '</session_start_brief>',
  ].join('\n');
}
