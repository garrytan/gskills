/**
 * Everyday phrasings of a request, matched to the words skills are named with.
 *
 * People say "remind me on Thursday"; the skill is called a task manager. A cue
 * names the words such a skill has in its name, and only skills whose name has
 * one of them gain from it, so a catalog without such a skill ranks as before.
 * The resolver asks for cues only when a message's own words point nowhere
 * strong (`CUE_MAX_RATIO` in limits.ts).
 *
 * `isAsideQuestion` finds the opposite case: a question about wording, meaning,
 * arithmetic or general knowledge ("what does 'prospective' mean"), which
 * mentions a word without asking for the work a skill does.
 *
 * Leaf module.
 */

/** Longer messages carry enough words of their own. */
export const CUE_MAX_CHARS = 600;

const PAST = String.raw`(?:last|past|previous|earlier|recent|old)`;
const MINE = String.raw`(?:my|our|(?:the|these|those) (?:last|past|previous|earlier) (?:two|three|four|five|few|\d+)?|last (?:\w+['’]s|week|month|quarter|year|spring|summer|fall|winter)(?:['’]s)?|yesterday['’]s)`;
const KEPT = String.raw`(?:notes?|notebooks?|journals?|diary|logs?|minutes|transcripts?|records?|recaps?|retros?|debriefs?|entries|archives?|interviews?|conversations?|calls?|meetings?|proposals?|messages|updates|history|saved [\w'’-]+)`;
const KEEP_VERB = 'saved|wrote|written|noted|decided|discussed|promised|agreed|collected|recorded|listed|bookmarked|clipped|mentioned|talked about|learned|tried|planned|kept';

export interface IntentCue {
  /** Words that name a skill for this intent; only skills whose name holds one of them gain from the cue. */
  names: readonly string[];
  /** Words that tell such skills apart. */
  words: readonly string[];
  /** The name words also name other kinds of skills, so such a skill gains only when its description or a trigger has one of `words`. */
  confirm?: true;
}

// Small expressions on purpose: a new process compiles them on its first turn, and nested repeats multiply that cost.
const MINE_RE = new RegExp(String.raw`(?<!\b(?:into|to|with|under|for|as|before|after|until) )\b${MINE} `, 'g');
const KEPT_RE = new RegExp(String.raw`^${KEPT}\b`);
const WORD_RE = /^[\w'’-]+ /;

/** "my garden notes": something of the person's own, at most three words, then something people keep. */
function namesOwnKept(t: string): boolean {
  for (const m of t.matchAll(MINE_RE)) {
    let rest = t.slice(m.index + m[0].length);
    for (let skipped = 0; skipped <= 3; skipped++) {
      if (KEPT_RE.test(rest)) return true;
      const word = WORD_RE.exec(rest);
      if (!word) break;
      rest = rest.slice(word[0].length);
    }
  }
  return false;
}

const NOTES_ON_RE = new RegExp(String.raw`\bnotes (?:from|on|about) (?:my|our|the) (?:${PAST} )?`);
const PERSON_RE = /\b(?:i|we)\b/;
const PERSON_KEPT_RES = [
  /\bwhat (?:do|did) (?:we|i) (?:already )?(?:know|have|say|think|decide)\b/,
  new RegExp(String.raw`\b(?:did|have) (?:we|i) (?:\w+ )?(?:decide|agree|say|discuss|promise|settle|write|save|conclude|talk about|mention|note|${KEEP_VERB})\b`),
  new RegExp(String.raw`(?<!\bthis [\w-]{1,20} )\b(?:i|we)(?:['’]ve| have|['’]d| had)? (?:already |once |previously |last |ever )?(?:${KEEP_VERB})\b`),
];

const asksForOwnNotes = (t: string): boolean =>
  namesOwnKept(t) || NOTES_ON_RE.test(t) || (PERSON_RE.test(t) && PERSON_KEPT_RES.some(re => re.test(t)));

const JOBS = String.raw`(?:jobs?|crons?|automations?|agents?|scripts?|workflows?|pipelines?|(?:scheduled|nightly|overnight|daily|weekly) (?:tasks?|runs?))`;
const DELIVERED_RE = new RegExp(String.raw`\b(?:did|do|does|have|has|are|is)\b[^.!?]{0,40}\b${JOBS}\b(?! (?:applications?|offers?|interviews?|adverts?|ads?))[^.!?]{0,20}\b(?:(?:do|done|doing) (?:what (?:it|they|that|those) (?:is|are|was|were) (?:(?:supposed|meant|made|built|intended|set up|there) )?(?:for|to (?:do|be))\b|(?:its|their) jobs?\b|anything (?:useful|real|worthwhile)\b)|(?:achiev(?:e|ed|ing)|accomplish(?:ed|ing)?) (?:anything|something|what)\b)`);

/** "Did my jobs do what they were for?": whether work that ran left its result. */
export const asksIfJobsDelivered = (t: string): boolean => DELIVERED_RE.test(t);

const CUES: ReadonlyArray<IntentCue & { re: { test(t: string): boolean } }> = [
  // Looking something up in what the person already keeps.
  {
    re: { test: asksForOwnNotes },
    names: ['query', 'recall', 'lookup'], words: ['notes', 'brain', 'answer'],
  },
  // Writing one thing down.
  {
    re: /(?:^|[.!?;:,]\s*|\b(?:please|and|then|can you|could you) )(?:save|log(?! (?:in|into|out|on)\b)|record|note|jot|capture|write (?:this|that|it)? ?down|keep (?:this|that)|hang on to (?:this|that)|quick note|make a (?:quick )?note|remember (?:this|that)|add (?:this|that|a note|a short|a quick))\b/,
    names: ['capture', 'journal', 'inbox'], words: ['save', 'thought'],
  },
  // Tasks and reminders.
  {
    re: /\b(?:remind me|don['’]t let me forget|mark (?:[\w'’-]+ ){1,6}(?:done|complete|completed|finished|handled)|(?:on|to|from|off) my (?:to-?do )?list|(?:still|do i|i) owe|due (?:on|by|date)|(?:push|postpone|snooze|bump) (?:[\w'’-]+ ){1,6}(?:to|back|until|till)|follow up (?:on|with)|(?:check|checked|cross|crossed|tick|ticked) (?:[\w'’-]+ ){0,4}off|put it back in front of me|waiting on|close out|deadlines?|what(?:['’]s| is) (?:left|next) (?:to do|for me)|still (?:have|need) to do)\b/,
    names: ['task', 'todo', 'reminder'], words: ['add', 'complete', 'defer', 'list'], confirm: true,
  },
  // Checking that jobs left the result they were set up for.
  { re: { test: asksIfJobsDelivered }, names: ['outcome'], words: ['check', 'agent', 'done'] },
  // Looking for outside evidence.
  {
    re: /\b(?:find|look for|look into|search for|track down|dig up|gather|(?:are|is) there(?: any)?|what do|compare)\b[^.!?]{0,60}\b(?:stud(?:y|ies)|cases?|examples?|evidence|research|reporting|sources?|estimates?|papers?|data|products?|independent work|counterexamples?|statistics|reports|experts?|companies|competitors)\b/,
    names: ['research'], words: ['web', 'current', 'citation'],
  },
  // Filling in a record.
  {
    re: /\b(?:add|fill (?:in|out)|flesh out|annotate|update|merge|complete)\b[^.!?]{0,80}\b(?:entry|entries|profiles?|contacts?|records?|titles?|blank|person|people|company)\b/,
    names: ['enrich', 'enrichment'], words: ['page', 'update', 'person'],
  },
  // Start of the day.
  {
    re: /\b(?:this morning|before i start|my day|on my radar|ready for (?:today|tomorrow)|what(?:['’]s| is) (?:on|happening|coming up) (?:for )?(?:today|tomorrow|this week)|plan my (?:day|week))\b/,
    names: ['briefing', 'daily'], words: ['morning', 'today'],
  },
];

/** The intents a message states in everyday words. */
export function intentCues(text: string): IntentCue[] {
  if (text.length > CUE_MAX_CHARS) return [];
  const t = text.toLowerCase();
  return CUES.filter(c => c.re.test(t));
}

const ASIDE_RE = new RegExp([
  String.raw`^(?:in (?:plain|simple) \w+, |in general, |ok(?:ay)?,? |so,? )?(?:what(?:['’]s| is| are| does| do| would| kind| makes)\b[^.!?]*\b(?:mean|means|difference|distinction|plural|opposite|stand for|rhymes?|word|term|usually|called|midpoint|halfway)\b)`,
  String.raw`^(?:translate|how (?:do|would|does) (?:you|i|one) (?:say|translate|pronounce|spell)|how (?:many|much|long|far)|why (?:do|does|is|are|can|don['’]t|might|would|did)|which (?:sounds?|reads?|feels?|(?:\w+ )?(?:word|spelling|phrase)))\b`,
  String.raw`^(?:is|are|does|do|if|would|can|could)\b(?! you\b)[^?]*\b(?:words?|sentences?|phrases?|phrasing|spell(?:ed|ing)?|grammatical|hyphenate|say|saying|says|said|mean|means|call|called|sound|sounds|label|title|same (?:as|thing)|considered|count as|technically)\b[^?]*\?\s*$`,
  String.raw`\b(?:sounds? (?:less|more|warm|friendl|like|cozier|too)|(?:less|more|friendlier|calmer|kinder|softer|gentler|shorter|clearer|simpler|better) (?:\w+ )?(?:way|version|word|alternative|phrase|sentence|label|headline)|joke|riddle|rhyme|a word for|one word|pun)\b`,
].join('|'));

/** Something of the person's own to work on: not a general question. */
const OWN_RE = /\b(?:my|our|we|your|this|these|skills?|brain)\b|[\w-]\.[a-z]{2,5}\b|[`/]/;

const QUOTED_RE = /["“][^"”]*["”]|[‘'](?=\w)[^’'"”]*[’'](?!\w)/g;

/** True for a question about wording, meaning, arithmetic or general knowledge. */
export function isAsideQuestion(text: string): boolean {
  if (text.length > CUE_MAX_CHARS) return false;
  const t = text.trim().toLowerCase();
  return ASIDE_RE.test(t) && !OWN_RE.test(t.replace(QUOTED_RE, ' '));
}
