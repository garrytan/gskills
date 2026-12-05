import { randomBytes } from 'node:crypto';
import { CHECK_VERSION, KEYS_VERSION, printable } from '../load-check.mjs';
import { applyChange, planFollow, withLocks } from './apply.mjs';
import { PLACES, savedLines } from './edits.mjs';
import { fetchSource } from './fetch.mjs';
import { followPaths, readRecords, writeRecords } from './follows.mjs';
import { reviewFetched } from './review.mjs';
import { addNotices, readUpdates, sourceOf, writeUpdates } from './updates.mjs';
import { shellQuote } from '../install/util.mjs';
import path from 'node:path';

// After gskills itself is updated: every followed source approved under an
// older check is checked again, offline, from the approved commit in its
// cache. A skill the stricter check now refuses is unloaded at once
// (GSKILLS_FOLLOW_NOW_REFUSED), its edited copies saved first; a skill that
// passes now but didn't then waits for a yes in gskills follow review. A
// source gskills can't re-check keeps what it has and is tried again at the
// next update. Returns the notice lines, which the next session start shows too.
export async function recheckFollowed(env, { installHeld = false } = {}) {
  const fp = followPaths(env);
  const records = readRecords(fp);
  const lines = [];
  const stale = Object.entries(records.sources).filter(([, r]) => r.check_version !== CHECK_VERSION || r.keys_version !== KEYS_VERSION);
  for (const [key, r] of stale) {
    const src = shellQuote(r.identity);
    try {
      const source = sourceOf(r);
      const fetched = await fetchSource(source, { env, offline: true, commit: r.commit });
      const review = await reviewFetched(fetched, source, { env });
      const names = fetched.skills.map((s) => s.name);
      const verdict = new Map(review.skills.map((s, i) => [names[i], s]));
      const approved = r.skills.map((s) => s.name);
      const refused = approved.filter((n) => verdict.get(n)?.verdict !== 'loads');
      const passing = names.filter((n) => verdict.get(n)?.verdict === 'loads' && !approved.includes(n) && (!r.only?.length || r.only.includes(n)) && !(r.skip ?? []).includes(n));
      if (passing.length) {
        await withLocks(fp, async () => {
          const u = readUpdates(fp);
          u.sources[key] = { ...(u.sources[key] ?? { identity: r.identity }), waiting: [...new Set([...(u.sources[key]?.waiting ?? []), ...passing])] };
          writeUpdates(fp, u);
        }, { installHeld });
        lines.push('gskills now checks ' + passing.join(', ') + ' from ' + r.identity + ' as safe to load; ' + (passing.length === 1 ? 'it waits' : 'they wait') + ' for your yes: gskills follow review ' + src + ' in a terminal outside your agent. Nothing was changed.');
      }
      if (!refused.length) {
        await withLocks(fp, async () => {
          const rec = readRecords(fp);
          if (rec.sources[key]?.digest !== r.digest) return;
          rec.sources[key] = { ...rec.sources[key], check_version: CHECK_VERSION, keys_version: KEYS_VERSION };
          writeRecords(fp, rec);
        }, { installHeld });
        continue;
      }
      const why = refused.map((n) => n + ' (' + verdict.get(n).refusals.map((x) => x.rule + ' at ' + x.file + (x.line ? ':' + x.line : '')).join(', ') + ')').join('; ');
      const id = randomBytes(8).toString('hex');
      let done;
      const all = refused.length === approved.length;
      if (all) {
        done = await applyChange(env, { key, after: null, kind: 'unload', review_id: id, digest: r.digest, identity: r.identity, installHeld });
        await withLocks(fp, async () => { const u = readUpdates(fp); if (u.sources[key]) { delete u.sources[key]; writeUpdates(fp, u); } }, { installHeld });
      } else {
        const opts = { only: (r.only ?? []).filter((n) => names.includes(n)), skip: (r.skip ?? []).filter((n) => names.includes(n)), replace: (r.replace ?? []).filter((n) => !refused.includes(n)), harness: r.harnesses, hold: passing, rules: { only: r.only ?? [], skip: r.skip ?? [] }, destination: r.destination };
        const plan = () => planFollow({ source, fetched, review, opts, env });
        done = await applyChange(env, { key, kind: 'unload', review_id: id, digest: plan().digest, identity: r.identity, replan: plan, installHeld });
      }
      const copies = refused.flatMap((n) => [...(r.harnesses.includes('claude-code') ? [path.join(fp.market, 'plugins', r.plugin, 'skills', n) + ' (' + PLACES['claude-code'] + ', unloaded)'] : []), ...(r.harnesses.includes('codex') ? [path.join(fp.codexSkills, n) + ' (' + PLACES.codex + ', unloaded)'] : [])]);
      lines.push('GSKILLS_FOLLOW_NOW_REFUSED: this gskills update checks followed skills more strictly (check ' + CHECK_VERSION + ', frontmatter table ' + KEYS_VERSION + '), and ' + refused.length + ' skill' + (refused.length === 1 ? '' : 's') + ' from ' + r.identity + ' you approved no longer pass' + (refused.length === 1 ? 'es' : '') + ': ' + printable(why) + '. ' + (refused.length === 1 ? 'It was' : 'They were') + ' unloaded: ' + copies.join(', ') + (all ? '; nothing else of this source loaded, so gskills no longer follows it.' : '; the rest of the source still loads.') + (done.captured?.length ? ' ' + savedLines(fp, done.captured, 'unloading it').join(' ') : '') + ' To tell the author: gskills follow report-refusal ' + src + '. ' + (all ? 'Once a version passes, follow it again: gskills follow ' + src + '.' : 'A version that passes comes back through gskills follow review ' + src + '; gskills unfollow ' + src + ' stops following it.') + ' Undo this with gskills follow --undo ' + id + '.');
    } catch (e) {
      lines.push('gskills could not check ' + r.identity + ' again after this update (' + (e.code ?? 'error') + ': ' + printable(String(e.message ?? e).slice(0, 200)) + '), so its approved skills keep loading as they were; the next gskills update tries again, and gskills follow review ' + src + ' checks it now.');
    }
  }
  if (lines.length) await withLocks(fp, async () => addNotices(fp, lines), { installHeld });
  return lines;
}
