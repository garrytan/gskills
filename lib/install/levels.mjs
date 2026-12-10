import path from 'node:path';
import * as claude from './claude.mjs';
import { catalogFor, getHarness, harnessLabel } from './harnesses.mjs';
import { configureStandalone, resolverRuntime } from './resolver.mjs';
import { GskillsError } from './errors.mjs';
import { usesLocalResolver } from './profile.mjs';
import { readJson, writeJson } from './util.mjs';

export const PINS_MAX = 64;
export const loadLevels = (dir) => readJson(path.join(dir, 'levels.json'));

export function parseLevel(value, levels) {
  const s = String(value ?? '').trim();
  if (!/^\d+$/.test(s) || !levels.levels[s]) {
    throw new GskillsError('GSKILLS_LEVEL_INVALID', 'Level must be one of ' + Object.keys(levels.levels).join(', ') + '; got "' + s + '".', { fix: 'gskills level ' + levels.default });
  }
  return Number(s);
}

export function pinLine(meta) {
  const raw = meta?.['pin-line'] ?? meta?.description ?? '';
  const scalar = typeof raw === 'string' ? raw : (typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : '');
  const text = scalar.replace(/[<>\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  const first = text.split(/(?<=[.!?])\s/)[0] ?? '';
  return first.length > 100 ? first.slice(0, 97).trimEnd() + '...' : first || undefined;
}

// Which skills a level pins and which it runs at session start, per harness,
// from each installed skill's proactive class and optional minimum level.
// OpenClaw gets no session-start list: gskills does not deliver one there yet.
export function planLevel(paths, state, levels, n) {
  const def = levels.levels[String(n)];
  const pins = {};
  const sessionStart = {};
  for (const h of Object.keys(state.harnesses ?? {})) {
    pins[h] = [];
    sessionStart[h] = [];
    if (getHarness(h)?.levels === false) continue;
    for (const [name, rec] of Object.entries(state.skills ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      const cls = levels.classes[rec.proactive] ? rec.proactive : 'on-request';
      const min = /^\d+$/.test(String(rec.level ?? '')) ? Number(rec.level) : levels.classes[cls].min_level;
      if (min > n || (rec.left_out ?? []).includes(h) || (h === 'codex' && state.follow_overrides?.[name])) continue;
      const claudeRo = h === 'claude-code' && Boolean(state.harnesses?.['claude-code']?.resolver_only);
      const includePath = h === 'codex' || claudeRo || (h === 'hermes' && Boolean(state.harnesses?.hermes?.resolver_only));
      const entry = {
        name,
        id: h === 'claude-code' && !claudeRo ? claude.skillId(name) : name,
        line: rec.line,
        ...(includePath ? { path: path.join(paths.skills, name, 'SKILL.md') } : {}),
      };
      if (def.pin_classes.includes(cls) && pins[h].length < PINS_MAX) pins[h].push(entry);
      else if (h === 'openclaw' && def.session_start_classes.includes(cls) && pins[h].length < PINS_MAX) pins[h].push({ ...entry, brief: true });
      const hermesSplit = h === 'hermes' && (state.harnesses?.hermes?.gbrain_coexistence === 'gbrain-split' || state.harnesses?.hermes?.hooks_disabled);
      if (getHarness(h)?.hooks && !hermesSplit && def.session_start_classes.includes(cls)) sessionStart[h].push(entry);
    }
  }
  return { pins, session_start: sessionStart };
}

// Any levels-enabled harness whose delivery_verified flag is not true stays at
// level 0 so gskills never promises a pinned block or brief it has not proven.
export function refuseUnverifiedLevel(levels, n, harnesses) {
  if (n === 0) return;
  const unverified = harnesses.filter((h) => getHarness(h)?.levels !== false && levels.delivery_verified?.[h] !== true);
  if (!unverified.length) return;
  const labels = unverified.map((h) => harnessLabel(h)).join(' and ');
  const hint = unverified.length === 1 ? '   (or install.mjs --harness ' + unverified[0] + ' --level 0)' : '';
  throw new GskillsError('GSKILLS_LEVEL_INVALID', labels + ' runs gskills at level 0 only: gskills has not yet shown that a pinned block or a session-start brief reaches the model there. Nothing was changed.', { fix: 'gskills level 0' + hint });
}

// Refuses a rule override (--rule) the level file does not offer for every
// harness this install serves.
export function refuseRule(levels, rule, harnesses) {
  if (!rule) return;
  const offered = levels.rule_overrides?.[rule]?.harnesses;
  if (!offered) throw new GskillsError('GSKILLS_USAGE', '--rule takes ' + Object.keys(levels.rule_overrides ?? {}).join(' or ') + '; got "' + rule + '".', { fix: 'Drop --rule, or use --rule host on OpenClaw' });
  const other = harnesses.filter((h) => !offered.includes(h));
  if (other.length) throw new GskillsError('GSKILLS_USAGE', '--rule ' + rule + ' is for ' + offered.join(' and ') + ' only: on ' + other.join(' and ') + ' gskills adds its ask-first line itself. Nothing was changed.', { fix: 'Drop --rule ' + rule });
}

export const recordFor = (meta, digest) => ({ digest, proactive: meta.proactive ?? 'on-request', ...(meta.level ? { level: meta.level } : {}), line: pinLine(meta) });

// Rewrites the pins (in GBrain and in gskills' state) and the session-start list,
// and nothing else; gskills level and the installer then bring the guard in
// line with the new level (guard.mjs).
export function applyLevel(paths, state, levels, n, gb, env = process.env) {
  const plan = planLevel(paths, state, levels, n);
  if (usesLocalResolver(state)) configureStandalone(resolverRuntime(paths, state, env), state, plan);
  else state.gbrain_pins ??= {};
  for (const h of Object.keys(state.harnesses ?? {})) {
    const catalog = catalogFor(h, state);
    if (!catalog || !getHarness(h)?.gbrainSetup || usesLocalResolver(state)) continue;
    try {
      if (!gb) throw new Error('GBrain is not installed');
      const priorOwned = new Set(state.gbrain_pins[catalog] ?? []);
      // Fix #14: Preserve pre-existing personal pins already in GBrain's catalog
      let preExistingPersonal = new Set();
      if (typeof gb.run === 'function') {
        const pr = gb.run(['skills', 'pin', 'list', '--catalog', catalog, '--json']);
        let doc = null;
        try { doc = JSON.parse(pr.stdout); } catch {}
        if (pr.status === 0 && Array.isArray(doc?.pins)) {
          for (const pin of doc.pins) {
            if (typeof pin?.name === 'string' && !priorOwned.has(pin.name)) preExistingPersonal.add(pin.name);
          }
        } else if (pr.status === 0 && String(pr.stdout ?? '').trim() !== '') {
          throw new Error('gbrain skills pin list --catalog ' + catalog + ' --json returned malformed output');
        } else if (pr.status !== 0) {
          const msg = ((pr.stderr || '') + '\n' + (pr.stdout || '')).trim();
          if (!/unknown\s+(?:command|subcommand)|unknown skills|not found|unsupported/i.test(msg)) {
            throw new Error('gbrain skills pin list --catalog ' + catalog + ' --json failed: ' + (msg || 'exit ' + pr.status));
          }
        }
      }
      for (const id of state.gbrain_pins[catalog] ?? []) gb.pinRemove(id, catalog);
      state.gbrain_pins[catalog] = [];
      for (const p of plan.pins[h]) {
        if (preExistingPersonal.has(p.id)) continue;
        gb.pinAdd(p.id, catalog, p.line);
        state.gbrain_pins[catalog].push(p.id);
      }
    } catch (e) {
      writeJson(paths.state, state, 0o600);
      throw new GskillsError('GSKILLS_PINS_FAILED', 'Could not write the level ' + n + ' pins for ' + h + ' into GBrain.', { cause: e, fix: 'gskills level ' + n, context: { catalog } });
    }
  }
  state.level = n;
  state.pins = plan.pins;
  state.session_start = plan.session_start;
  writeJson(paths.state, state, 0o600);
  return plan;
}

export function levelNotice(levels, n, harnesses) {
  if (n === 0) return [];
  const unverified = harnesses.filter((h) => getHarness(h)?.levels !== false && levels.delivery_verified?.[h] !== true);
  if (!unverified.length) return [];
  return ['Not yet verified on ' + unverified.join(' and ') + ': that the pinned block and session-start brief reach the model. Treat level ' + n + ' as experimental there; level 0 is the only level gskills promises today.'];
}
