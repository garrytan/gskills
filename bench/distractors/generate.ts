#!/usr/bin/env bun
/**
 * Writes the crowded condition's distractor skills (PREREG.md, Amendment 15):
 * 700 invented everyday-agent skills, every domain paired with every action,
 * split over four folders of 175 so no folder passes OpenClaw's default load
 * caps (300 candidates per root, 200 skills per source). Each skill has a name,
 * a description and a short body, as much as the resolver reads. The output is
 * fixed by the seed, so rerunning this script must leave bench/distractors/skills
 * unchanged (test/bench/distractors.test.ts checks it).
 *
 *   bun bench/distractors/generate.ts [--out <dir>]
 */
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

export const SEED = 'gskills-distractors-v1';
export const ROOTS = 4;

const DOMAINS: Array<[slug: string, phrase: string, detail: string]> = [
  ['houseplants', 'houseplants', 'watering, light and repotting'],
  ['bike-repairs', 'bike repairs', 'tyres, brakes and chains'],
  ['grocery-lists', 'grocery lists', 'staples, quantities and aisles'],
  ['meal-plans', 'weekly meal plans', 'dinners, leftovers and prep days'],
  ['workout-logs', 'workout logs', 'sets, distances and rest days'],
  ['sleep-notes', 'sleep notes', 'bedtimes, wake times and naps'],
  ['travel-packing', 'travel packing', 'bags, documents and chargers'],
  ['car-upkeep', 'car upkeep', 'oil changes, tyres and inspections'],
  ['home-repairs', 'home repairs', 'leaks, fixtures and paint'],
  ['utility-bills', 'utility bills', 'water, power and heating'],
  ['pet-care', 'pet care', 'feeding, walks and vet visits'],
  ['garden-beds', 'garden beds', 'sowing, weeding and harvests'],
  ['recipe-cards', 'recipe cards', 'ingredients, steps and servings'],
  ['reading-lists', 'reading lists', 'books, chapters and loans'],
  ['language-practice', 'language practice', 'vocabulary, drills and streaks'],
  ['household-budget', 'the household budget', 'categories, limits and spending'],
  ['gift-ideas', 'gift ideas', 'occasions, price ranges and wish lists'],
  ['birthdays', 'family birthdays', 'dates, cards and parties'],
  ['laundry', 'laundry', 'loads, stains and drying'],
  ['cleaning-rota', 'the cleaning rota', 'rooms, chores and turns'],
  ['school-forms', 'school forms', 'permission slips, deadlines and fees'],
  ['appointment-notes', 'appointment notes', 'questions, follow-ups and dates'],
  ['warranty-records', 'warranty records', 'receipts, serial numbers and expiry dates'],
  ['moving-house', 'moving house', 'boxes, address changes and movers'],
  ['furniture-assembly', 'furniture assembly', 'parts, tools and steps'],
  ['photo-albums', 'photo albums', 'events, captions and prints'],
  ['music-practice', 'music practice', 'scales, pieces and minutes played'],
  ['board-games', 'board game nights', 'rules, scores and players'],
  ['hiking-routes', 'hiking routes', 'trails, distances and elevation'],
  ['camping-gear', 'camping gear', 'tents, stoves and sleeping bags'],
  ['commute', 'the daily commute', 'departure times, routes and delays'],
  ['recycling', 'recycling and bin days', 'collection days, sorting and drop-offs'],
  ['coffee-brewing', 'coffee brewing', 'grind size, ratios and beans'],
  ['knitting', 'knitting projects', 'patterns, yarn and gauge'],
  ['woodworking', 'woodworking projects', 'cuts, joints and finishes'],
];

const ACTIONS: Array<[slug: string, verb: string, extra: string]> = [
  ['tracker', 'track', 'keeps a running record and says what changed since last time'],
  ['planner', 'plan', 'lays out the next few weeks as a short plan'],
  ['summary', 'summarize', 'turns scattered notes into a short summary'],
  ['reminders', 'set reminders about', 'picks reminder times and repeats them'],
  ['compare', 'compare options for', 'puts two or three options side by side'],
  ['organizer', 'organize', 'groups items into a tidy list'],
  ['log', 'keep a log of', 'adds a dated entry each time'],
  ['budget', 'budget for', 'estimates what it will cost and where to save'],
  ['schedule', 'schedule', 'finds open slots and writes a timetable'],
  ['checkup', 'check on', 'asks a few questions and flags what needs attention'],
  ['notes', 'take notes on', 'writes plain notes the user can search later'],
  ['deals', 'find deals on supplies for', 'lists cheaper places to buy what is needed'],
  ['estimate', 'estimate time for', 'gives a rough time estimate with its assumptions'],
  ['checklist', 'make a checklist for', 'writes a step-by-step checklist'],
  ['review', 'review', 'looks back at the past month and suggests one change'],
  ['sorter', 'sort out', 'decides what to keep, fix or throw away'],
  ['archive', 'archive', 'files finished items away with a short label'],
  ['updates', 'share updates about', 'drafts a short update for family or housemates'],
  ['troubleshoot', 'troubleshoot', 'walks through likely causes one at a time'],
  ['research', 'look up advice on', 'collects a few practical tips and where they came from'],
];

/** mulberry32 over a string seed: the same seed always gives the same sequence. */
function rng(seed: string): () => number {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) { h = Math.imul(h ^ seed.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
  let a = h >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export interface Distractor { root: string; name: string; text: string }

export function distractors(seed = SEED): Distractor[] {
  const next = rng(seed);
  const all = DOMAINS.flatMap(([d, phrase, detail]) => ACTIONS.map(([a, verb, extra]) => ({ name: `${d}-${a}`, phrase, detail, verb, extra, key: next() })));
  all.sort((x, y) => x.key - y.key || (x.name < y.name ? -1 : 1));
  const per = Math.ceil(all.length / ROOTS);
  return all.map((s, i) => ({
    root: `root-${Math.floor(i / per) + 1}`,
    name: s.name,
    text: [
      '---',
      `name: ${s.name}`,
      `description: Use when the user wants to ${s.verb} ${s.phrase}, covering ${s.detail}.`,
      '---',
      '',
      `# ${s.name}`,
      '',
      `Helps the user ${s.verb} ${s.phrase}. It ${s.extra}.`,
      '',
    ].join('\n'),
  }));
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { out: { type: 'string', default: join(import.meta.dir, 'skills') } } });
  const out = values.out!;
  const other = existsSync(out) ? readdirSync(out).filter(f => !/^root-\d+$/.test(f)) : [];
  if (other.length) {
    console.error(`generate: ${out} holds more than root-* folders (${other.slice(0, 5).join(', ')}); pass an empty or new --out`);
    process.exit(1);
  }
  for (const r of existsSync(out) ? readdirSync(out) : []) rmSync(join(out, r), { recursive: true, force: true });
  for (const d of distractors()) {
    mkdirSync(join(values.out!, d.root, d.name), { recursive: true });
    writeFileSync(join(values.out!, d.root, d.name, 'SKILL.md'), d.text);
  }
}
