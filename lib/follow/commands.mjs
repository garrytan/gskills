import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CODES, DOCS, EXITS, GskillsError } from '../install/errors.mjs';
import { claudeVersion, requirePluginInstall } from '../install/claude.mjs';
import { usesLocalResolver } from '../install/profile.mjs';
import { readJson, shellQuote } from '../install/util.mjs';
import { CHECK_VERSION, KEYS_VERSION, NOT_VOUCHED, printable, RULES } from '../load-check.mjs';
import { fetchSource, keepApproved } from './fetch.mjs';
import { applyChange, auditFollowUpdate, destinationText, followList, followSafetyError, installedPath, planFollow, readJournal, recordFollowSafetyOutcomes, resumeChange, saveReview, loadReview, STEPS, summarizeFollowSafety, withLocks } from './apply.mjs';
import { GateError } from '../gate/cases.mjs';
import { resolveSafetyAuditConfig } from '../gate/safety-diff.mjs';
import { findEdits, PLACES, savedLines, SHARED } from './edits.mjs';
import { cachePaths } from './fetch.mjs';
import { checkSource, compareVersion, readUpdates, seenNames, setAuto, sourceOf, waits, writeUpdates } from './updates.mjs';
import { followPaths, readRecords, writeRecords } from './follows.mjs';
import { detectHarness } from './harness.mjs';
import { reviewFetched, reviewFolder, reviewInstalled } from './review.mjs';
import { parseSource } from './source.mjs';

// gskills follow, unfollow and check. check and follow --dry-run only read.
// A follow asks a person's yes in a terminal and applies through lib/follow/
// apply.mjs, whose journal is its own: no failure here points at the install
// journal.

const FOLLOW_USAGE = 'gskills follow <source> [--dry-run | --confirm <digest>] [--ref <ref>] [--path <folder>] [--auth gh] [--only <skill>] [--skip <skill>] [--replace <skill>] [--as <name>] [--harness claude-code,codex,hermes] [--replace-source <followed source>] [--allow-safety-change] [--safety-audit-model <provider/model>] [--json]';
const UPDATE_USAGE = 'gskills follow fetch [<source>] [--deepen]   gskills follow review [<source>] [--allow-safety-change] [--safety-audit-model <provider/model>]   gskills follow --pin <source> | --unpin <source>   gskills follow auto off|on   gskills follow report-refusal <source> [<skill>]';
const UNFOLLOW_USAGE = 'gskills unfollow <source> [--json]';
const CHECK_USAGE = 'gskills check <folder> [--json]   or   gskills check --installed [--json]';
const FOLLOW_HELP = [
  'Usage:',
  '  gskills follow <source> --dry-run [--ref <ref>] [--path <folder>] [--auth gh] [--json]',
  '      fetch someone else\'s skills and check which would load; installs nothing',
  '  gskills follow <source> [--only <skill>] [--skip <skill>] [--replace <skill>] [--as <name>]',
  '      [--harness claude-code,codex,hermes] [--confirm <digest>] [--json]',
  '      load reviewed skills after your yes in a terminal',
  '  gskills follow list                              list followed sources and their skills',
  '  gskills follow status <review id>                show which steps of a follow finished',
  '  gskills follow --resume <review id> | --undo <review id>',
  '                                                   finish or undo a stopped follow',
  '  gskills follow fetch [<source>] [--deepen]       check followed sources for new versions',
  '  gskills follow review [<source>] [--allow-safety-change] [--safety-audit-model <provider/model>]',
  '                                                   review and adopt pending updates',
  '  gskills follow --pin <source> | --unpin <source> keep a source on its approved version',
  '  gskills follow auto off|on                       stop or resume daily checks at session start',
  '  gskills follow <new source> --replace-source <followed source>',
  '                                                   switch a followed source to a new repository',
  '  gskills follow report-refusal <source> [<skill>] draft a refusal report for the author',
].join('\n');

function options(args, usage, valued, flags, repeated = []) {
  const out = { positional: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i] === '--safety-author-model' ? '--author-model' : args[i];
    if (a.startsWith('--safety-audit=') && flags.includes('--safety-audit')) {
      const v = a.slice('--safety-audit='.length).trim();
      if (!v) throw new GskillsError('GSKILLS_USAGE', '--safety-audit= needs a provider/model value.', { fix: usage });
      out['safety-audit'] = true;
      (out['safety-audit-model'] ??= []).push(v);
    } else if (valued.includes(a) || repeated.includes(a)) {
      if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new GskillsError('GSKILLS_USAGE', a + ' needs a value.', { fix: usage });
      if (repeated.includes(a)) (out[a.slice(2)] ??= []).push(args[++i]);
      else if (out[a.slice(2)] !== undefined) throw new GskillsError('GSKILLS_USAGE', a + ' can be given once.', { fix: usage });
      else out[a.slice(2)] = args[++i];
    } else if (flags.includes(a)) out[a.slice(2)] = true;
    else if (a.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', 'This command does not take ' + printable(a.slice(0, 40)) + '.', { fix: usage });
    else out.positional.push(a);
  }
  return out;
}

function parseFollowSafetyConfig(o, env) {
  try {
    return resolveSafetyAuditConfig(
      {
        safetyAudit: Boolean(o['safety-audit'] || (o['safety-audit-model']?.length ?? 0) > 0),
        safetyAuditModel: o['safety-audit-model']?.length ? o['safety-audit-model'] : null,
        authorModel: o['author-model'] ?? (env?.GSKILLS_SAFETY_AUTHOR_MODEL?.trim() ? undefined : 'external'),
        allowSafetyChange: Boolean(o['allow-safety-change']),
      },
      env,
    );
  } catch (e) {
    if (e instanceof GateError) {
      throw new GskillsError('GSKILLS_USAGE', e.message, { fix: 'Pass --safety-audit-model <provider/model> (from a different family than --author-model) or unset GSKILLS_SAFETY_AUDIT_MODEL for offline deterministic mode' });
    }
    throw e;
  }
}

function tryRecordFollowSafetyOutcomes(audit, opts, say) {
  try {
    return recordFollowSafetyOutcomes(audit, opts);
  } catch (e) {
    say?.('Warning: could not write opt-memory.jsonl: ' + (e?.message ?? String(e)));
    return [];
  }
}

// An error with no name of its own, from a command that changed nothing.
const unnamed = (e) => (e instanceof GskillsError ? e : new GskillsError('GSKILLS_UNEXPECTED', 'gskills hit an error it does not know how to name while checking skills.', {
  cause: e, side: 'none', exit: EXITS.unknown, outcome: 'unknown',
  fix: 'Run the same command again. If it fails the same way, report it with the cause above.',
  recovery: 'Nothing installed was changed, so there is nothing to undo.',
}));

// The outcome, exit code and named code for a set of verdicts.
function outcomeOf(skills, { complete = true, refusedCode, noneCode = null }) {
  const refused = skills.filter((s) => s.verdict === 'refused').length;
  if (!complete) return { outcome: 'unknown', exit: EXITS.unknown, code: 'GSKILLS_CHECK_INCOMPLETE' };
  if (!skills.length && noneCode) return { outcome: 'refused', exit: CODES[noneCode].exit, code: noneCode };
  if (!refused) return { outcome: 'success', exit: EXITS.success };
  if (refused < skills.length) return { outcome: 'partial', exit: EXITS.partial, code: refusedCode };
  return { outcome: 'refused', exit: EXITS.refused, code: refusedCode };
}

function render(result, { title, log }) {
  const skills = result.skills;
  const bundledCount = skills.filter((s) => s.bundled).length;
  log(title);
  log('Check ' + result.check_version + ', frontmatter table ' + result.keys_version + ': ' + skills.length + ' skill' + (skills.length === 1 ? '' : 's') + ', ' + result.loads + ' would load, ' + (skills.length - result.loads) + ' refused' + (bundledCount ? ' (' + bundledCount + ' verified bundled)' : '') + '.');
  const width = Math.min(40, Math.max(0, ...skills.map((s) => s.name.length)));
  const used = new Set();
  for (const s of skills) {
    const where = s.harness ? '  [' + s.harness + ', ' + s.scope + (s.bundled ? ', verified bundled' : '') + ']' : '';
    if (s.verdict === 'loads') { log('  loads    ' + s.name.padEnd(width) + '  as ' + s.ids['claude-code'] + where); continue; }
    log('  refused  ' + s.name.padEnd(width) + where);
    for (const r of s.refusals) { used.add(r.rule); log('             ' + r.rule + '  ' + r.file + (r.line ? ':' + r.line : '')); }
  }
  const mayNot = skills.flatMap((s) => s.may_not_work.map((m) => ({ ...m, skill: s.name })));
  if (mayNot.length) {
    log('May not work once loaded (a path the skill names that is ' + [...new Set(mayNot.map((m) => m.why))].join(' or ') + '):');
    for (const m of mayNot.slice(0, 20)) log('  ' + m.skill + '  ' + m.file + ':' + m.line + '  ' + m.target);
    if (mayNot.length > 20) log('  and ' + (mayNot.length - 20) + ' more (--json lists them all)');
  }
  const scripts = skills.reduce((n, s) => n + s.scripts.length, 0);
  if (scripts) log(scripts + ' file' + (scripts === 1 ? '' : 's') + ' in these skills are not Markdown or text; gskills never runs them, and --json lists each one.');
  if (used.size) {
    log('What each refusal means:');
    for (const id of [...used].sort()) log('  ' + id + '  ' + RULES[id]);
  }
  const verifiedFrom = result.bundled_origin === 'release'
    ? 'its gskills install receipt and release manifest'
    : 'its local-checkout install receipt (not a published release manifest)';
  if (bundledCount > 0 && bundledCount === skills.length && result.loads === skills.length) {
    log('Every installed skill matched ' + verifiedFrom + '.');
  } else if (bundledCount > 0) {
    log('gskills matched verified bundled skills against ' + verifiedFrom + '; for other skills (and any refusal above), gskills checked them for the things listed and did not write or review them.');
  } else {
    log(skills.length === 1 ? NOT_VOUCHED : 'gskills checked these skills for the things listed and did not write or review them.');
  }
}

function finish(result, outcome, { json, log }) {
  const out = { outcome: outcome.outcome, ...(outcome.code ? { code: outcome.code, docs: DOCS + '#' + outcome.code.toLowerCase() } : {}), ...result };
  if (json) log(JSON.stringify(out, null, 2));
  else if (outcome.code) log('gskills: ' + outcome.code + ' (' + out.docs + ')');
  return outcome.exit;
}

const NO_TEXT = 'gskills checked these skills for the things listed and did not write or review them.';
const CAN = 'Once loaded, each skill\'s name and description are in your agent\'s skill list in every session, and its text can ask the agent to do anything the agent can do: run its scripts or other commands, read files, send data somewhere. Your harness\'s own permission prompts still apply.';
const CANNOT = 'Through gskills it cannot run a command by itself, pre-approve tools beyond reading files, register hooks, add MCP servers, agents, commands or settings, replace a gskills skill without --replace or one of yours at all, or be pinned by a level.';

const result = (r) => ({ schema: 1, side_effects: 'none', changed: [], refused: [], expected: [], actual: [], next_action: null, ...r });
function emit(out, { json, log }) {
  if (json) log(JSON.stringify(out, null, 2));
  else if (out.code) log('gskills: ' + out.code + ' (' + DOCS + '#' + out.code.toLowerCase() + ')');
  return out.exit;
}
const list = (o, k) => (o[k] ?? []).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);

function followSafetyArgs(o) {
  return [
    ...(o['allow-safety-change'] ? ['--allow-safety-change'] : []),
    ...(o['safety-audit'] ? ['--safety-audit'] : []),
    ...(o['safety-audit-model'] ?? []).flatMap((m) => ['--safety-audit-model', shellQuote(m)]),
    ...(o['author-model'] ? ['--author-model', shellQuote(o['author-model'])] : []),
  ];
}

// The exact follow command for this selection, with one more flag.
function followLine(o, extra) {
  const q = (s) => shellQuote(s);
  return ['gskills follow', q(o.positional[0]), ...(o.ref ? ['--ref', q(o.ref)] : []), ...(o.path ? ['--path', q(o.path)] : []), ...(o.auth ? ['--auth', q(o.auth)] : []),
    ...list(o, 'only').flatMap((n) => ['--only', q(n)]), ...list(o, 'skip').flatMap((n) => ['--skip', q(n)]), ...list(o, 'replace').flatMap((n) => ['--replace', q(n)]),
    ...(o.as ? ['--as', q(o.as)] : []), ...(list(o, 'harness').length ? ['--harness', list(o, 'harness').join(',')] : []), ...(o['replace-source'] ? ['--replace-source', q(o['replace-source'])] : []),
    ...followSafetyArgs(o),
    ...(extra ? [extra] : [])].join(' ');
}

function destinationContext(env) {
  const fp = followPaths(env);
  const st = readJson(fp.state, null);
  const standalone = usesLocalResolver(st);
  const configFile = st?.resolver_state_root ? path.join(st.resolver_state_root, 'config.json') : (standalone ? path.join(fp.gskills, 'config.json') : fp.gbrainConfig);
  return { standalone, configFile };
}

function renderPlan(review, plan, { log, env }) {
  log('Source: ' + review.source.described + ', commit ' + review.commit.slice(0, 12) + '.');
  log('Loads into ' + plan.harnesses.join(' and ') + (plan.harnesses.includes('claude-code') ? ' as the Claude Code plugin ' + plan.record.plugin + ' (version ' + plan.record.version + ')' : '') + (plan.harnesses.includes('codex') ? '; Codex shows these skills by name with no label' : '') + '.');
  if (plan.selected.length) log('Would load: ' + plan.selected.map((s) => s.name + (plan.record.replace.includes(s.name) ? ' (replacing gskills\' own ' + s.name + ' in Codex)' : '')).join(', ') + '.');
  const left = review.skills.filter((s) => s.verdict === 'loads' && !plan.selected.some((x) => x.name === s.name)).map((s) => s.name);
  if (left.length) log('Left out by --only or --skip: ' + left.join(', ') + '.');
  for (const m of plan.may_not_work) log('May not work: ' + m.skill + ' references ' + m.file + ', ' + m.why + '.');
  log('Where its text goes: ' + destinationText(plan.record.destination, destinationContext(env)) + '.');
  log(CAN);
  log(CANNOT);
  log(NO_TEXT);
  log('Review id ' + plan.review_id + ', digest ' + plan.digest + '.');
}

export async function followCommand(args, { env, json, log, terminal = { isTTY: false, ask: async () => '' }, fetchImpl, sleep, beforeFetch }) {
  try {
    if (args.includes('--help') || args.includes('-h')) {
      log(FOLLOW_HELP);
      return 0;
    }
    const o = options(args, FOLLOW_USAGE, ['--ref', '--path', '--auth', '--as', '--confirm', '--resume', '--undo', '--replace-source', '--pin', '--unpin', '--author-model'], ['--dry-run', '--deepen', '--allow-safety-change', '--safety-audit'], ['--only', '--skip', '--replace', '--harness', '--safety-audit-model']);
    const hasSafetyFlags = Boolean(o['allow-safety-change'] || o['safety-audit'] || o['safety-audit-model']?.length || o['author-model']);
    const refuseSafetyFlags = (cmdName) => {
      if (hasSafetyFlags) throw new GskillsError('GSKILLS_USAGE', 'gskills follow ' + cmdName + ' does not take safety-audit flags.', { fix: UPDATE_USAGE });
    };
    if (o.positional[0] === 'list' && !o.positional[1]) { refuseSafetyFlags('list'); return followListCommand({ env, json, log }); }
    const sub = o.positional[0];
    if (sub === 'fetch') { refuseSafetyFlags('fetch'); return await followFetchCommand(o, { env, json, log }); }
    if (sub === 'review') return await followReviewCommand(o, { env, json, log, terminal, fetchImpl, sleep, beforeFetch });
    if (sub === 'report-refusal') return await reportRefusalCommand(o, { env, json, log });
    if (sub === 'auto') return followAutoCommand(o, { env, json, log });
    if (o.pin || o.unpin) return await followPinCommand(o, { env, json, log });
    if (o.deepen) throw new GskillsError('GSKILLS_USAGE', '--deepen goes with gskills follow fetch.', { fix: 'gskills follow fetch <source> --deepen' });
    if (o.positional[0] === 'status' && o.positional.length > 2) throw new GskillsError('GSKILLS_USAGE', 'gskills follow status takes one review id.', { fix: 'gskills follow status <review id>' });
    if (o.positional[0] === 'status') return followStatusCommand(o.positional[1], { env, json, log });
    if (o.resume || o.undo) {
      if (o.positional.length || (o.resume && o.undo)) throw new GskillsError('GSKILLS_USAGE', 'gskills follow --resume and --undo take one review id and nothing else.', { fix: 'gskills follow --resume <review id>   or   gskills follow --undo <review id>' });
      const id = o.resume ?? o.undo;
      const j = await resumeChange(env, id, { undo: Boolean(o.undo) });
      if (!json) log(j.already ? 'Nothing to do: review ' + id + ' is already ' + j.status + '.' : (o.undo ? 'Undid ' : 'Finished ') + 'the ' + j.kind + ' of ' + j.identity + ' (review ' + id + '). Start a new session to pick up the change.');
      return emit(result({ outcome: 'success', exit: 0, review_id: id, digest: j.digest, side_effects: j.already ? 'none' : 'complete', next_action: 'Start a new session.' }), { json, log });
    }
    if (o.positional.length !== 1) throw new GskillsError('GSKILLS_USAGE', o.positional.length ? 'gskills follow takes one source.' : 'gskills follow needs a source.', { fix: FOLLOW_USAGE });
    const dry = Boolean(o['dry-run']);
    if (dry && o.confirm) throw new GskillsError('GSKILLS_USAGE', '--dry-run and --confirm do opposite things; pass one.', { fix: FOLLOW_USAGE });
    const paths = followPaths(env);
    const installed = fs.existsSync(paths.state);
    if (!dry && !installed) throw new GskillsError('GSKILLS_NOT_INSTALLED', 'gskills is not installed for this user (' + paths.state + ' is missing), so there is nothing to load followed skills into. Nothing was fetched.', { fix: 'Install gskills first, or look at the source without installing: ' + FOLLOW_USAGE });
    const source = parseSource(o.positional[0], { ref: o.ref, path: o.path, auth: o.auth });
    const dryLine = followLine(o, '--dry-run');
    let fetched;
    if (o.confirm) {
      const saved = loadReview(paths, o.confirm);
      if (!saved || saved.identity !== source.identity) throw new GskillsError('GSKILLS_FOLLOW_DIGEST_STALE', 'gskills has no review with digest ' + printable(o.confirm.slice(0, 64)) + ' for ' + source.identity + ' on this machine, so there is nothing to confirm. Nothing was changed.', { fix: dryLine });
      try { fetched = await fetchSource(source, { env, offline: true, commit: saved.commit }); } catch (e) { if (e.code === 'GSKILLS_FOLLOW_DIGEST_STALE') e.fix = dryLine; throw e; }
    } else fetched = await fetchSource(source, { env });
    const review = await reviewFetched(fetched, source, { env });
    delete review.vouched;
    const opts = { only: list(o, 'only'), skip: list(o, 'skip'), replace: list(o, 'replace'), as: o.as, harness: list(o, 'harness') };
    const replacing = o['replace-source'] ? followedRecord(env, o['replace-source']) : null;
    if (replacing?.id === source.id) throw new GskillsError('GSKILLS_USAGE', '--replace-source names the source you are following. Nothing was changed.', { fix: 'gskills follow <new source> --replace-source <the source it replaces>' });
    if (replacing) {
      const has = (n) => fetched.skills.some((s) => s.name === n);
      Object.assign(opts, { replacing, only: opts.only.length ? opts.only : (replacing.only ?? []).filter(has), skip: opts.skip.length ? opts.skip : (replacing.skip ?? []).filter(has), harness: opts.harness.length ? opts.harness : replacing.harnesses });
    }
    const title = (dry ? 'Dry run of ' : 'Follow ') + review.source.described + ', commit ' + review.commit.slice(0, 12) + ' (' + review.layout + ' layout).' + (dry ? ' Nothing was installed or changed.' : '');
    const notes = (say) => {
      if (review.not_loaded.length) say('Plugin parts gskills never loads: ' + review.not_loaded.join(', ') + '.');
      for (const n of review.not_followed ?? []) say('Not followed: ' + printable(n.plugin ?? n.skill ?? '') + ', ' + n.reason + ', ' + n.location);
    };
    if (dry && !installed) {
      if (!json) { render(review, { title, log }); notes(log); log('gskills is not installed for this user, so this shows only the check.'); }
      return finish(review, outcomeOf(review.skills, { refusedCode: 'GSKILLS_FOLLOW_REFUSED' }), { json, log });
    }
    const safetyCfg = parseFollowSafetyConfig(o, env);
    const plan = planFollow({ source, fetched, review, opts, env });
    const refusedNames = plan.chosen.filter((s) => s.verdict === 'refused').map((s) => s.name);
    const ids = plan.selected.flatMap((s) => [...(plan.harnesses.includes('claude-code') ? [s.claude_id] : []), ...(plan.harnesses.includes('codex') ? [s.id] : [])]);
    const auditBase = plan.prior ?? replacing ?? null;
    const safetyAudit = auditBase && plan.selected.length
      ? await auditFollowUpdate(env, { before: auditBase, dropped: plan.prior ? replacing : null, after: plan.record, safetyCfg, fetchImpl, sleep, beforeFetch })
      : null;
    const safetySummary = safetyAudit?.audited ? summarizeFollowSafety(safetyAudit) : null;
    const base = { review_id: plan.review_id, digest: plan.digest, refused: refusedNames, expected: ids, source: review.source, commit: review.commit, plugin: plan.record.plugin, version: plan.record.version, harnesses: plan.harnesses, destination: plan.record.destination, may_not_work: plan.may_not_work, skills: review.skills, not_loaded: review.not_loaded, not_followed: review.not_followed, ...(safetySummary ? { safety_audit: safetySummary } : {}) };
    const show = (say = log) => {
      render(review, { title, log: say });
      notes(say);
      renderPlan(review, plan, { log: say, env });
      if (safetyAudit?.audited) say('Safety-diff check (' + safetyAudit.mode + '): ' + safetyAudit.summary + (safetyAudit.overridden ? ' [override enabled: --allow-safety-change]' : '') + '.');
    };
    if (!plan.selected.length) {
      if (!json) { show(); log(refusedNames.length ? 'Nothing here loads, so nothing was changed.' : 'Every skill was left out with --only or --skip, so nothing was changed.'); }
      if (!refusedNames.length) throw new GskillsError('GSKILLS_USAGE', 'Every skill was left out with --only or --skip. Nothing was changed.', { fix: dryLine });
      return emit(result({ ...base, outcome: 'refused', exit: EXITS.refused, code: 'GSKILLS_FOLLOW_REFUSED', next_action: 'Ask the source\'s author about the refusals listed, or follow another source.' }), { json, log });
    }
    if (plan.harnesses.includes('claude-code') && !installedPath(followPaths(env), plan.record.plugin)) {
      const others = plan.harnesses.filter((h) => h !== 'claude-code');
      requirePluginInstall(claudeVersion(env), others.length ? '--harness ' + others.join(',') : null);
    }
    if (safetyAudit?.blocked) {
      if (!dry) tryRecordFollowSafetyOutcomes(safetyAudit, { env, paths, action: safetyAudit.fail_closed ? 'held_fail_closed' : 'blocked' }, json ? (s) => process.stderr.write(s + '\n') : log);
      throw followSafetyError(safetyAudit, { identity: source.identity, retryCmd: followLine(o, o.confirm ? '--confirm ' + plan.digest : '').trim() });
    }
    saveReview(paths, plan, { source: source.identity });
    if (dry) {
      if (!json) { show(); log('To load them, run in a terminal: ' + followLine(o, '--confirm ' + plan.digest)); }
      const partial = refusedNames.length > 0;
      return emit(result({ ...base, outcome: partial ? 'partial' : 'success', exit: partial ? EXITS.partial : 0, ...(partial ? { code: 'GSKILLS_FOLLOW_REFUSED' } : {}), next_action: followLine(o, '--confirm ' + plan.digest) }), { json, log });
    }
    if (o.confirm && o.confirm !== plan.digest) throw new GskillsError('GSKILLS_FOLLOW_DIGEST_STALE', 'What this follow would change is no longer what you reviewed (digest ' + printable(o.confirm.slice(0, 16)) + '... is now ' + plan.digest.slice(0, 16) + '...), so gskills won\'t apply it. Nothing was changed.', { fix: dryLine });
    const confirmLine = followLine(o, '--confirm ' + plan.digest);
    const harness = detectHarness(env);
    if (!terminal.isTTY || harness) {
      const where = harness ? 'open a terminal outside ' + harness.harness + ' and run: ' + confirmLine : 'run this in a terminal: ' + confirmLine;
      if (!json) {
        show();
        log((harness ? 'This is running inside ' + harness.harness + ' (' + harness.marker + ' is set)' : 'There is no terminal to ask in') + ', so gskills needs a person\'s yes. Nothing was changed.');
        log('To load them, ' + where);
        log('This is a speed bump, not proof of a person: an agent with a terminal of its own can still type yes.');
      }
      return emit(result({ ...base, outcome: 'waiting', exit: EXITS.waiting, code: 'GSKILLS_NEEDS_PERSON', harness: harness?.harness ?? null, marker: harness?.marker ?? null, command: confirmLine, next_action: where }), { json, log });
    }
    show(json ? (s) => process.stderr.write(s + '\n') : log);
    const answer = await terminal.ask('Type yes to load ' + plan.selected.length + ' skill' + (plan.selected.length === 1 ? '' : 's') + ' from ' + source.identity + ': ');
    if (answer.trim() !== 'yes') {
      if (safetyAudit?.audited) tryRecordFollowSafetyOutcomes(safetyAudit, { env, paths, action: 'rejected' }, json ? (s) => process.stderr.write(s + '\n') : log);
      if (!json) log('Nothing was changed.');
      return emit(result({ ...base, outcome: 'refused', exit: EXITS.refused, next_action: 'Nothing to do; you said no.' }), { json, log });
    }
    const done = await applyChange(env, { key: plan.key, kind: replacing ? 'replace-source' : 'follow', review_id: plan.review_id, digest: plan.digest, identity: source.identity, drop: replacing?.id ?? null, replan: () => planFollow({ source, fetched, review, opts, env }), safetyAudit, allowSafetyChange: safetyCfg.allowSafetyChange });
    await keepApproved(source, review.commit, { env });
    if (replacing) {
      const fp = followPaths(env);
      const u = readUpdates(fp);
      delete u.sources[replacing.id];
      writeUpdates(fp, u);
      if (!json) log('Stopped following ' + replacing.identity + ', which ' + source.identity + ' replaces.');
    }
    if (safetyAudit?.overridden && !json) log('Warning: applied safety-flagged follow update for ' + source.identity + ' (--allow-safety-change): ' + safetyAudit.summary + (done.opt_memory_recorded ? '. Override recorded in opt-memory.jsonl.' : '. Audit record is pending; resume this review to retry.'));
    if (!json) for (const line of savedLines(followPaths(env), done.captured ?? [], 'it was replaced')) log(line);
    const partial = refusedNames.length > 0;
    if (!json) log('Loaded ' + plan.selected.map((s) => s.name).join(', ') + ' from ' + source.identity + (partial ? '; refused ' + refusedNames.join(', ') : '') + '. Start a new session to use them. Undo with: gskills follow --undo ' + plan.review_id);
    return emit(result({ ...base, outcome: partial ? 'partial' : 'success', exit: partial ? EXITS.partial : 0, ...(partial ? { code: 'GSKILLS_FOLLOW_REFUSED' } : {}), changed: ids, actual: ids, side_effects: 'complete', next_action: 'Start a new session to use them.' }), { json, log });
  } catch (e) { throw unnamed(e); }
}

function followListCommand({ env, json, log }) {
  const l = followList(env);
  if (json) { log(JSON.stringify(result({ outcome: 'success', exit: 0, ...l }), null, 2)); return 0; }
  const { standalone } = destinationContext(env);
  if (!l.sources.length) log('No followed sources.');
  for (const s of l.sources) {
    log(s.source + (s.ref ? ' --ref ' + s.ref : '') + (s.path ? ' --path ' + s.path : '') + ' at ' + s.commit.slice(0, 12) + (s.pinned ? ' (pinned: no update prompts; gskills follow --unpin ' + shellQuote(s.source) + ')' : '') + ', approved ' + (s.approved_at ?? 'at an unknown time') + ' (check ' + s.check_version + ', review ' + s.review_id + ')');
    for (const k of s.skills) log('  ' + k.name + ': ' + [k.claude_code && 'Claude Code ' + k.claude_code, k.codex && 'Codex ' + k.codex + (s.held_out_of_codex ? ' (held out: ' + (standalone ? 'the local resolver config' : 'GBrain') + ' now sends skill text somewhere you did not approve; ' + (s.held_out_still_in_codex.some((d) => path.basename(d) === k.name) ? 'the copy is still in Codex\'s folder' + (s.edited.some((d) => path.basename(d) === k.name) ? ' because you edited it' : ' until the next Codex session') : 'the copy is out of Codex\'s folder') + ')' : '')].filter(Boolean).join(', '));
    for (const e of s.edited) log('  edited: ' + e);
  }
  for (const s of l.stopped) log('Stopped part way: the ' + s.kind + ' of ' + s.source + '. gskills follow status ' + s.review_id);
  if (l.sources.length) log(NO_TEXT);
  return 0;
}

function followStatusCommand(id, { env, json, log }) {
  const j = id ? readJournal(followPaths(env), id) : null;
  if (!j) throw new GskillsError('GSKILLS_USAGE', 'There is no follow change with review id ' + printable(String(id ?? '')) + ' on this machine.', { fix: 'gskills follow list   (shows each source with its review id)' });
  const next = j.status === 'failed' || j.status === 'running' ? 'gskills follow --resume ' + j.review_id + '   or   gskills follow --undo ' + j.review_id : null;
  if (json) { log(JSON.stringify(result({ outcome: 'success', exit: 0, review_id: j.review_id, kind: j.kind, source: j.identity, status: j.status, steps: j.steps, error: j.error ?? null, next_action: next }), null, 2)); return 0; }
  log('The ' + j.kind + ' of ' + j.identity + ' (review ' + j.review_id + ') is ' + j.status + (j.undoing ? ' (undoing)' : '') + '.');
  for (const s of STEPS) log('  ' + s.padEnd(8) + ' ' + j.steps[s]);
  if (j.error) log('  It stopped with: ' + j.error);
  if (next) log('Next: ' + next);
  return 0;
}

export async function unfollowCommand(args, { env, json, log }) {
  try {
    if (args.includes('--help') || args.includes('-h')) {
      log('Usage: ' + UNFOLLOW_USAGE);
      return 0;
    }
    const o = options(args, UNFOLLOW_USAGE, [], []);
    if (o.positional.length !== 1) throw new GskillsError('GSKILLS_USAGE', 'gskills unfollow takes one source.', { fix: UNFOLLOW_USAGE });
    const source = parseSource(o.positional[0]);
    const fp = followPaths(env);
    const r = readRecords(fp).sources[source.id];
    if (!r) throw new GskillsError('GSKILLS_USAGE', source.identity + ' is not followed. Nothing was changed.', { fix: 'gskills follow list' });
    const id = randomBytes(8).toString('hex');
    const done = await applyChange(env, { key: source.id, after: null, kind: 'unfollow', review_id: id, digest: r.digest, identity: r.identity });
    const u = readUpdates(fp);
    if (u.sources[source.id]) { delete u.sources[source.id]; writeUpdates(fp, u); }
    if (!json) for (const line of savedLines(fp, done.captured ?? [], 'unfollowing it')) log(line);
    const ids = r.skills.flatMap((s) => [...(r.harnesses.includes('claude-code') ? [s.claude_id] : []), ...(r.harnesses.includes('codex') ? [s.id] : [])]);
    if (!json) log('Unfollowed ' + r.identity + ': ' + r.skills.map((s) => s.name).join(', ') + ' no longer load. Start a new session to drop them. To bring them back: gskills follow --undo ' + id);
    return emit(result({ outcome: 'success', exit: 0, review_id: id, changed: ids, captured: done.captured ?? [], side_effects: 'complete', next_action: 'Start a new session.' }), { json, log });
  } catch (e) { throw unnamed(e); }
}

export async function checkCommand(args, { env, json, log }) {
  try {
    if (args.includes('--help') || args.includes('-h')) {
      log('Usage: ' + CHECK_USAGE);
      return 0;
    }
    const o = options(args, CHECK_USAGE, [], ['--installed']);
    if (o.installed) {
      if (o.positional.length) throw new GskillsError('GSKILLS_USAGE', 'gskills check --installed takes no folder.', { fix: CHECK_USAGE });
      const result = await reviewInstalled(env);
      if (!json) {
        render(result, { title: 'Installed skills on this machine. gskills read them and changed nothing.', log });
        log('Searched:');
        for (const r of result.roots.searched) log('  ' + r.dir + '  [' + r.harness + ', ' + r.scope + ']  ' + r.skills + ' skill' + (r.skills === 1 ? '' : 's'));
        if (result.roots.skipped.length) log('Not there: ' + result.roots.skipped.map((r) => r.dir + (r.why === 'not there' ? '' : ' (' + r.why + ')')).join(', '));
        if (result.roots.unreadable.length) {
          log('Could not read, so this check is incomplete:');
          for (const u of result.roots.unreadable) log('  ' + u.dir + '  ' + u.why);
        }
      }
      return finish(result, outcomeOf(result.skills, { complete: result.complete, refusedCode: 'GSKILLS_CHECK_REFUSED' }), { json, log });
    }
    if (o.positional.length !== 1) throw new GskillsError('GSKILLS_USAGE', 'gskills check needs one folder, or --installed.', { fix: CHECK_USAGE });
    const dir = path.resolve(o.positional[0]);
    const st = fs.statSync(dir, { throwIfNoEntry: false });
    if (!st?.isDirectory()) throw new GskillsError('GSKILLS_USAGE', printable(dir) + ' is not a folder.', { fix: CHECK_USAGE });
    const got = await reviewFolder(fs.realpathSync(dir));
    const refused = got.skills.filter((s) => s.verdict === 'refused');
    const result = { check_version: CHECK_VERSION, keys_version: KEYS_VERSION, folder: printable(dir), layout: got.layout, complete: got.unreadable.length === 0, unreadable: got.unreadable.map((u) => ({ path: printable(u.path), why: u.why })), skills: got.skills, loads: got.skills.length - refused.length, refused: refused.map((s) => s.name), not_followed: got.not_followed };
    if (!json) {
      render(result, { title: 'Skills in ' + printable(dir) + ' (' + got.layout + ' layout). gskills read them and changed nothing.', log });
      for (const n of result.not_followed) log('Not read as a skill: ' + printable(n.skill ?? n.plugin ?? '') + ', ' + n.reason + ', ' + n.location);
      if (result.unreadable.length) {
        log('Could not read, so this check is incomplete:');
        for (const u of result.unreadable) log('  ' + u.path + '  ' + u.why);
      }
    }
    return finish(result, outcomeOf(result.skills, { complete: result.complete, refusedCode: 'GSKILLS_CHECK_REFUSED', noneCode: 'GSKILLS_CHECK_NO_SKILLS' }), { json, log });
  } catch (e) { throw unnamed(e); }
}

// A followed source by any form gskills follow takes, or a usage error.
function followedRecord(env, text) {
  const s = parseSource(text);
  const r = readRecords(followPaths(env)).sources[s.id];
  if (!r) throw new GskillsError('GSKILLS_USAGE', s.identity + ' is not followed. Nothing was changed.', { fix: 'gskills follow list   (shows each followed source)' });
  return r;
}

const FAILED = ['offline', 'sign-in', 'not-found', 'moved', 'failed', 'busy'];

// One line about a source's update entry.
function entryLine(e) {
  const at = e.commit ? ' (commit ' + e.commit.slice(0, 12) + ')' : '';
  const names = (a) => a.map(printable).join(', ');
  const what = [e.changed?.length && 'changes ' + names(e.changed), e.removed?.length && 'removes ' + names(e.removed), e.added?.length && 'adds ' + names(e.added)].filter(Boolean).join('; ');
  const say = {
    unchanged: 'nothing new since the version you approved' + at + '.',
    quiet: 'a new version' + at + ' changes nothing your followed skills load; gskills recorded it and has nothing to show you.',
    new: 'a new version' + at + ' ' + (what || 'changes what your skills load') + '. Review it: ' + e.next,
    diverged: 'its history was rewritten' + at + ', so the new head does not build on the version you approved' + (what ? ' (' + what + ')' : '') + '; it needs a full yes: ' + e.next,
    unknown: 'gskills can\'t tell how the new version' + at + ' relates to the one you approved, because its copy of the history stops short. The approved version keeps loading. Next: ' + e.next,
    declined: 'you declined the version' + at + '; gskills won\'t ask about it again.',
    approved: 'you approved the version' + at + '.',
  }[e.outcome];
  if (say) return printable(e.identity) + ': ' + printable(say);
  return printable(e.identity) + ': gskills could not check it (' + e.outcome + ', ' + (e.code ?? 'error') + (e.cause ? ' ' + printable(e.cause) : '') + '). The approved copy keeps loading. Next: ' + printable(e.next) + (e.trace ? ' Trace: ' + e.trace : '');
}

const exitOf = (entries) => {
  const bad = entries.filter((e) => FAILED.includes(e.outcome) || e.outcome === 'unknown');
  if (!bad.length) return { outcome: 'success', exit: 0 };
  if (bad.length < entries.length) return { outcome: 'partial', exit: EXITS.partial };
  const code = bad[0].code;
  return code && CODES[code] ? { outcome: CODES[code].outcome ?? 'unknown', exit: CODES[code].exit, code } : { outcome: 'unknown', exit: EXITS.unknown };
};

// gskills follow fetch [<source>] [--deepen]: the daily look, now, in the
// foreground, for every source (pinned ones only when named) or one.
async function followFetchCommand(o, { env, json, log }) {
  if (o.positional.length > 2) throw new GskillsError('GSKILLS_USAGE', 'gskills follow fetch takes at most one source.', { fix: UPDATE_USAGE });
  const fp = followPaths(env);
  const records = readRecords(fp);
  const keys = o.positional[1] ? [followedRecord(env, o.positional[1]).id] : Object.keys(records.sources).filter((k) => !records.sources[k].pinned);
  if (!keys.length) {
    if (!json) log(Object.keys(records.sources).length ? 'Every followed source is pinned, so there is nothing to fetch. gskills follow fetch <source> fetches one anyway.' : 'No followed sources.');
    return emit(result({ outcome: 'success', exit: 0, sources: [] }), { json, log });
  }
  const entries = await withLocks(fp, async () => {
    const u = readUpdates(fp);
    const out = [];
    for (const k of keys) {
      const e = await checkSource(fp, records, k, { env, prior: u.sources[k] ?? null, deepen: Boolean(o.deepen) });
      if (e.outcome !== 'busy') u.sources[k] = e;
      out.push(e);
    }
    writeUpdates(fp, u);
    return out;
  });
  if (!json) for (const e of entries) log(entryLine(e));
  const x = exitOf(entries);
  return emit(result({ ...x, sources: entries.map(({ files, ...e }) => e), next_action: entries.find((e) => e.next)?.next ?? null }), { json, log });
}

// gskills follow --pin <source> / --unpin <source>: a pinned source stays on
// the version you approved, and no session start looks for a new one.
async function followPinCommand(o, { env, json, log }) {
  if (o.positional.length || (o.pin && o.unpin)) throw new GskillsError('GSKILLS_USAGE', '--pin and --unpin take one source and nothing else.', { fix: 'gskills follow --pin <source>   or   gskills follow --unpin <source>' });
  const r = followedRecord(env, o.pin ?? o.unpin);
  const fp = followPaths(env);
  await withLocks(fp, async () => {
    const records = readRecords(fp);
    if (o.pin) records.sources[r.id] = { ...records.sources[r.id], pinned: true };
    else { const { pinned, ...rest } = records.sources[r.id]; records.sources[r.id] = rest; }
    writeRecords(fp, records);
  });
  if (!json) log(o.pin ? 'Pinned ' + r.identity + ' at ' + r.commit.slice(0, 12) + ': it stays on the version you approved, and gskills no longer looks for new versions of it. gskills follow --unpin ' + shellQuote(r.identity) + ' undoes this.' : 'Unpinned ' + r.identity + ': the daily look checks it for new versions again.');
  return emit(result({ outcome: 'success', exit: 0, source: r.identity, pinned: Boolean(o.pin), side_effects: 'complete' }), { json, log });
}

function followAutoCommand(o, { env, json, log }) {
  const v = o.positional[1];
  if (o.positional.length !== 2 || !['on', 'off'].includes(v)) throw new GskillsError('GSKILLS_USAGE', 'gskills follow auto takes on or off.', { fix: 'gskills follow auto off   or   gskills follow auto on' });
  setAuto(followPaths(env), v === 'on');
  if (!json) log(v === 'on' ? 'The daily look for new versions is on: once a day, a session start fetches each followed source within its time limit and names what waits for you.' : 'The daily look for new versions is off: session starts fetch nothing. gskills follow fetch still looks when you run it, and gskills follow auto on turns it back on.');
  return emit(result({ outcome: 'success', exit: 0, auto: v, side_effects: 'complete' }), { json, log });
}

// gskills follow review [<source>]: shows a new version (what it changes in
// what your skills load, what it removes, and the check) and takes your yes.
// No, or keeping your edit, records that version so it isn't asked again.
async function followReviewCommand(o, { env, json, log, terminal, fetchImpl, sleep, beforeFetch }) {
  if (o.positional.length > 2) throw new GskillsError('GSKILLS_USAGE', 'gskills follow review takes at most one source.', { fix: UPDATE_USAGE });
  const safetyCfg = parseFollowSafetyConfig(o, env);
  const fp = followPaths(env);
  const records = readRecords(fp);
  const u = readUpdates(fp);
  const keys = o.positional[1] ? [followedRecord(env, o.positional[1]).id] : Object.keys(records.sources).filter((k) => waits(u.sources[k], records.sources[k]));
  if (!keys.length) {
    if (!json) log('Nothing waits for your review. gskills follow fetch looks for new versions now.');
    return emit(result({ outcome: 'success', exit: 0, reviewed: [] }), { json, log });
  }
  const outs = [];
  for (const key of keys) outs.push(await reviewOne(fp, env, key, { json, log, terminal, named: Boolean(o.positional[1]), safetyArgs: followSafetyArgs(o), safetyCfg, fetchImpl, sleep, beforeFetch }));
  if (outs.length === 1) return emit(outs[0], { json, log });
  const worst = outs.find((x) => x.exit === EXITS.waiting) ?? outs.find((x) => x.exit !== 0) ?? outs[0];
  return emit(result({ outcome: worst.outcome, exit: worst.exit, code: worst.code, reviewed: outs }), { json, log });
}

async function reviewOne(fp, env, key, { json, log, terminal, named, safetyArgs, safetyCfg, fetchImpl, sleep, beforeFetch }) {
  const say = json ? (s) => process.stderr.write(s + '\n') : log;
  let records = readRecords(fp);
  const r = records.sources[key];
  const src = shellQuote(r.identity);
  const line = ['gskills follow review', src, ...safetyArgs].join(' ');
  let entry = readUpdates(fp).sources[key] ?? null;
  if (named && !waits(entry, r)) {
    entry = await withLocks(fp, async () => {
      const u = readUpdates(fp);
      const e = await checkSource(fp, records, key, { env, prior: u.sources[key] ?? null });
      if (e.outcome !== 'busy') { u.sources[key] = e; writeUpdates(fp, u); }
      return e;
    });
    records = readRecords(fp);
  }
  if (FAILED.includes(entry?.outcome) || entry?.outcome === 'unknown') {
    say(entryLine(entry));
    const x = exitOf([entry]);
    return result({ ...x, source: r.identity, next_action: entry.next });
  }
  const commit = entry?.commit ?? r.commit;
  if (commit === r.commit && !entry?.waiting?.length) {
    say(r.identity + ': nothing waits for your review; you have the newest version gskills fetched (commit ' + commit.slice(0, 12) + ').');
    return result({ outcome: 'success', exit: 0, source: r.identity });
  }
  const source = sourceOf(r);
  const fetched = await fetchSource(source, { env, offline: true, commit });
  const review = await reviewFetched(fetched, source, { env });
  delete review.vouched;
  const names = fetched.skills.map((s) => s.name);
  const loads = (n) => review.skills[names.indexOf(n)]?.verdict === 'loads';
  const opts = { only: (r.only ?? []).filter((n) => names.includes(n)), skip: (r.skip ?? []).filter((n) => names.includes(n)), replace: (r.replace ?? []).filter(loads), harness: r.harnesses, rules: { only: r.only ?? [], skip: r.skip ?? [] } };
  const diff = compareVersion(records, key, fetched, await seenNames(r, env));
  const gone = r.only?.length && !opts.only.length;
  const plan = gone ? null : planFollow({ source, fetched, review, opts, env });
  const safetyAudit = plan
    ? await auditFollowUpdate(env, { before: r, after: plan.record, safetyCfg, fetchImpl, sleep, beforeFetch })
    : null;
  const safetySummary = safetyAudit?.audited ? summarizeFollowSafety(safetyAudit) : null;
  const edits = findEdits(fp, records, [key]);
  render(review, { title: commit === r.commit ? 'Skills of ' + review.source.described + ' at the commit you approved, ' + commit.slice(0, 12) + ', that now pass the check.' : 'New version of ' + review.source.described + ', commit ' + commit.slice(0, 12) + ' (you approved ' + r.commit.slice(0, 12) + ').', log: say });
  if (entry?.outcome === 'diverged') say('Its history was rewritten: this commit does not build on the version you approved, so read the whole listing, not only the changes.');
  for (const n of diff.changed) say('Changed: ' + printable(n) + ' (' + diff.files.filter((p) => p.startsWith('skills/' + n + '/') || !p.startsWith('skills/')).slice(0, 10).map(printable).join(', ') + ')');
  const shared = diff.files.filter((p) => !/^skills\/[^/]+\//.test(p));
  if (shared.length) say('Changed files your skills reference: ' + shared.slice(0, 10).map(printable).join(', ') + (shared.length > 10 ? ' and ' + (shared.length - 10) + ' more' : ''));
  if (diff.removed.length) say('Removed: ' + diff.removed.map(printable).join(', ') + '. ' + (diff.removed.length === 1 ? 'It stops' : 'They stop') + ' loading after your yes.');
  if (diff.added.length) say('New in this source: ' + diff.added.map(printable).join(', ') + '.');
  if (entry?.waiting?.length) say('Now passes the check and waits for your yes: ' + entry.waiting.map(printable).join(', ') + '.');
  if (plan) renderPlan(review, plan, { log: say, env });
  else say('None of the skills you chose with --only is in this version, so a yes stops loading every skill of this source.');
  if (safetyAudit?.audited) say('Safety-diff check (' + safetyAudit.mode + '): ' + safetyAudit.summary + (safetyAudit.overridden ? ' [override enabled: --allow-safety-change]' : '') + '.');
  for (const e of edits) say('You edited ' + (e.unit === SHARED ? 'files ' + r.identity + '\'s skills share in ' + e.dir : e.dir) + ' (' + PLACES[e.place] + ', edited).');
  const base = { source: r.identity, commit, approved_commit: r.commit, review_id: plan?.review_id ?? null, digest: plan?.digest ?? null, changed: diff.changed, removed: diff.removed, added: diff.added, files: diff.files, skills: review.skills, edited: edits.map((e) => ({ place: e.place, dir: e.dir })), ...(safetySummary ? { safety_audit: safetySummary } : {}) };
  const harness = detectHarness(env);
  if (safetyAudit?.blocked) {
    const err = followSafetyError(safetyAudit, { identity: r.identity, retryCmd: line });
    tryRecordFollowSafetyOutcomes(safetyAudit, { env, paths: fp, action: safetyAudit.fail_closed ? 'held_fail_closed' : 'blocked' }, say);
    say(err.message);
    if (err.fix) say('Fix: ' + err.fix);
    if (terminal.isTTY && !harness) {
      const declineAsk = edits.length
        ? 'Safety-diff check blocked commit ' + commit.slice(0, 12) + ' of ' + r.identity + '. Type yours (or no) to decline this version so gskills stops asking about it, or press Enter to keep it waiting: '
        : 'Safety-diff check blocked commit ' + commit.slice(0, 12) + ' of ' + r.identity + '. Type no to decline this version so gskills stops asking about it, or press Enter to keep it waiting: ';
      const ans = (await terminal.ask(declineAsk)).trim().toLowerCase();
      if (ans === 'no' || (edits.length && ans === 'yours')) {
        await withLocks(fp, async () => {
          const u = readUpdates(fp);
          const e = u.sources[key] ?? { identity: r.identity };
          const declined = [...new Set([...(e.declined ?? []), ...(commit !== r.commit ? [commit] : [])])];
          const moved = Boolean(e.commit && e.commit !== commit);
          u.sources[key] = moved ? { ...e, declined } : { ...e, outcome: 'declined', declined, waiting: [] };
          writeUpdates(fp, u);
        });
        say('Declined safety-flagged commit ' + commit.slice(0, 12) + ' of ' + r.identity + '. The version you approved keeps loading and gskills won\'t ask about this version again.');
        return result({ ...base, outcome: 'refused', exit: err.exit, code: err.code, declined: true, message: err.message, next_action: err.fix });
      }
    }
    return result({ ...base, outcome: 'refused', exit: err.exit, code: err.code, declined: false, message: err.message, next_action: err.fix });
  }
  if (!terminal.isTTY || harness) {
    const where = harness ? 'open a terminal outside ' + harness.harness + ' and run: ' + line : 'run this in a terminal: ' + line;
    say((harness ? 'This is running inside ' + harness.harness + ' (' + harness.marker + ' is set)' : 'There is no terminal to ask in') + ', so gskills needs a person\'s yes. Nothing was changed; the version you approved keeps loading.');
    say('To decide, ' + where);
    return result({ ...base, outcome: 'waiting', exit: EXITS.waiting, code: 'GSKILLS_NEEDS_PERSON', harness: harness?.harness ?? null, command: line, next_action: where });
  }
  const ask = edits.length
    ? 'You edited this source\'s skills. Type theirs to save your edit to your history and load this version, or yours to keep your edit and skip this version: '
    : 'Type yes to load this version of ' + r.identity + ', or no to keep the one you approved (gskills won\'t ask about this version again): ';
  const answer = (await terminal.ask(ask)).trim();
  if (answer !== (edits.length ? 'theirs' : 'yes')) {
    await withLocks(fp, async () => {
      const u = readUpdates(fp);
      const e = u.sources[key] ?? { identity: r.identity };
      const declined = [...new Set([...(e.declined ?? []), ...(commit !== r.commit ? [commit] : [])])];
      const moved = Boolean(e.commit && e.commit !== commit);
      u.sources[key] = moved ? { ...e, declined } : { ...e, outcome: 'declined', declined, waiting: [] };
      writeUpdates(fp, u);
    });
    if (safetyAudit?.audited) tryRecordFollowSafetyOutcomes(safetyAudit, { env, paths: fp, action: 'rejected' }, say);
    say(edits.length && answer === 'yours' ? 'Kept your edit and the version you approved. gskills won\'t ask about commit ' + commit.slice(0, 12) + ' again.' : 'Kept the version you approved. gskills won\'t ask about commit ' + commit.slice(0, 12) + ' again.');
    return result({ ...base, outcome: 'refused', exit: EXITS.refused, next_action: 'Nothing to do; the version you approved keeps loading.' });
  }
  const done = plan
    ? await applyChange(env, { key, kind: 'update', review_id: plan.review_id, digest: plan.digest, identity: r.identity, replan: () => planFollow({ source, fetched, review, opts, env }), safetyAudit, allowSafetyChange: safetyCfg.allowSafetyChange })
    : await applyChange(env, { key, after: null, kind: 'update', review_id: randomBytes(8).toString('hex'), digest: r.digest, identity: r.identity });
  if (plan) await keepApproved(source, commit, { env });
  await withLocks(fp, async () => {
    const u = readUpdates(fp);
    if (plan) u.sources[key] = { ...(u.sources[key] ?? { identity: r.identity }), outcome: 'approved', commit, waiting: [], approved_at: new Date().toISOString() };
    else delete u.sources[key];
    writeUpdates(fp, u);
  });
  for (const s of savedLines(fp, done.captured ?? [], 'taking theirs')) say(s);
  if (safetyAudit?.overridden) say('Warning: applied safety-flagged update for ' + r.identity + ' (--allow-safety-change): ' + safetyAudit.summary + (done.opt_memory_recorded ? '. Override recorded in opt-memory.jsonl.' : '. Audit record is pending; resume this review to retry.'));
  const refusedNames = plan ? plan.chosen.filter((s) => s.verdict === 'refused').map((s) => s.name) : [];
  const ids = plan ? plan.selected.map((s) => s.name) : [];
  say(plan ? 'Loaded commit ' + commit.slice(0, 12) + ' of ' + r.identity + ': ' + ids.join(', ') + (refusedNames.length ? '; refused ' + refusedNames.join(', ') : '') + '. Start a new session to use it. Undo with: gskills follow --undo ' + plan.review_id : 'Stopped loading ' + r.identity + ', whose new version holds none of the skills you chose.');
  const partial = refusedNames.length > 0;
  return result({ ...base, outcome: partial ? 'partial' : 'success', exit: partial ? EXITS.partial : 0, ...(partial ? { code: 'GSKILLS_FOLLOW_REFUSED' } : {}), refused: refusedNames, changed: ids, captured: done.captured ?? [], side_effects: 'complete', next_action: 'Start a new session to use it.' });
}

// gskills follow report-refusal <source> [<skill>]: a report for the source's
// author with only decision C's fields: each rule id, the check version, the
// canonical public source, the commit and file:line. Never the text a rule
// matched, a local path or a credential, in the report or its address. A
// private or local source gets the fields to copy and nothing opened.
async function reportRefusalCommand(o, { env, json, log }) {
  const [, text, skill] = o.positional;
  if (!text || o.positional.length > 3) throw new GskillsError('GSKILLS_USAGE', 'gskills follow report-refusal takes a source and, optionally, one of its skills.', { fix: 'gskills follow report-refusal <source> [<skill>]' });
  const fp = followPaths(env);
  const parsed = parseSource(text, { ref: o.ref, path: o.path, auth: o.auth });
  const r = readRecords(fp).sources[parsed.id];
  const source = r ? sourceOf(r) : parsed;
  const cache = cachePaths(source, env);
  let commit = readUpdates(fp).sources[source.id]?.commit ?? null;
  if (!commit) try { commit = fs.readFileSync(path.join(cache.repo, 'refs', 'gskills', 'fetched'), 'utf8').trim(); } catch {}
  commit ??= r?.commit ?? null;
  if (!commit) throw new GskillsError('GSKILLS_USAGE', 'gskills has not fetched ' + source.identity + ', so it has no refusal to report.', { fix: 'gskills follow ' + shellQuote(text) + ' --dry-run   (fetches and checks it)' });
  const fetched = await fetchSource(source, { env, offline: true, commit });
  const review = await reviewFetched(fetched, source, { env });
  const names = fetched.skills.map((s) => s.name);
  if (skill && !names.includes(skill)) throw new GskillsError('GSKILLS_USAGE', printable(skill) + ' is not a skill of ' + source.identity + ' at ' + commit.slice(0, 12) + '.', { fix: 'gskills follow report-refusal ' + shellQuote(text) });
  const rows = review.skills.flatMap((v, i) => (v.verdict === 'refused' && (!skill || names[i] === skill) ? v.refusals.map((x) => ({ rule: x.rule, file: printable(x.file), line: x.line ?? null })) : []));
  if (!rows.length) {
    if (!json) log('gskills refuses nothing ' + (skill ? 'in ' + printable(skill) + ' ' : '') + 'in ' + source.identity + ' at ' + commit.slice(0, 12) + ', so there is nothing to report.');
    return emit(result({ outcome: 'success', exit: 0, report: null }), { json, log });
  }
  const open = Boolean(r) && source.kind !== 'local' && !source.auth;
  const where = open ? source.identity : source.kind === 'local' ? 'a folder on the reporter\'s machine (not shown)' : r ? 'a private repository (not shown)' : 'a source the reporter no longer follows (not shown)';
  const title = 'gskills check refuses a skill at ' + commit.slice(0, 12);
  const body = ['gskills (check ' + CHECK_VERSION + ', frontmatter table ' + KEYS_VERSION + ') refuses to load a skill in this source.', '', 'Source: ' + where, 'Commit: ' + commit, '', 'Rules, by file and line:', ...rows.map((x) => '- ' + x.rule + ' at ' + x.file + (x.line ? ':' + x.line : '')), '', 'gskills reports only the rule and the place, never the text it matched. What each rule means: https://github.com/garrytan/gskills/blob/main/docs/following.md#what-it-refuses'].join('\n');
  const url = open && source.host === 'github.com' ? 'https://github.com/' + source.owner + '/' + source.repo + '/issues/new?' + new URLSearchParams({ title, body }).toString() : null;
  if (!json) {
    log('A report for the author of ' + (open ? source.identity : 'this source') + '. It carries the rule ids, the check version, ' + (open ? 'the source, ' : '') + 'the commit and each file and line, and none of the source\'s text.');
    log('');
    log(title);
    log(body);
    log('');
    log(url ? 'To file it, open this address and submit the issue (nothing is sent until you do): ' + url : open ? 'Copy it into an issue on ' + source.identity + '.' : r ? 'This source is private or on this machine, so gskills opened nothing: copy the report to its author.' : 'gskills no longer follows this source, so it can\'t tell whether it is private and opened nothing: copy the report to its author.');
  }
  return emit(result({ outcome: 'success', exit: 0, report: { title, body, url, source: open ? source.identity : null, commit, rules: rows, check_version: CHECK_VERSION, keys_version: KEYS_VERSION } }), { json, log });
}
