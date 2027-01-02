// The kinds of skill gskills does not ship, and the steps a skill may not take
// in the world for a person. tools/check reads CATEGORIES over gskills' own
// repository; lib/load-check.mjs reads CATEGORIES and ACTIONS over a skill
// someone else wrote, before it can load. Every rule is written by category,
// in plain words; tools/check skips only this file.

export const CATEGORIES = [
  { id: "finding-people", says: "working out who a person is from a photo, handle or account, unmasking anonymous people, or compiling files on individuals", patterns: [/\b(?:find|work out|reveal|uncover)\b.{0,30}\bwho(?:'s| is)? (?:behind|runs|owns)\b/i, /\bface[- ]?(?:search|matching|recognition)\b/i, /\b(?:build|compile|keep)s? (?:a )?(?:file|profile|dossier) on (?:a |the )?(?:person|people|reporter|critic|individual)/i, /\bde-?anonymi[sz](?:e|es|ing)\b (?:the |a |an |website |web |anonymous |b2b |site )?(?:visitors?|users?|accounts?|people|persons?|traffic|authors?|posters?|individuals?|someone|them)\b/i, /\b(?:visitor|user|account|traffic|author)s? de-?anonymi[sz]ation\b/i, /\bde-?anonymi[sz]ation (?:of|for) (?:website |web |b2b |anonymous )?(?:visitors?|users?|traffic|accounts?|people|individuals|authors?)\b/i, /\bdoxx?(?:es|ed|ing)?\b/i, /\b(?:unmask|identify|expose|reveal)(?:s|ed|ing)?\b.{0,30}\b(?:anonymous|pseudonymous)\b.{0,20}\b(?:accounts?|users?|people|persons?|authors?|posters?|critics?|sources?|whistleblowers?)\b/i] },
  { id: "getting-around-controls", says: "getting around paywalls, logins, captchas, bot checks or a sharer's download limits, or taking books and papers from shadow libraries", patterns: [/\b(?:bypass|get around|circumvent|evade|defeat|skip)\b.{0,30}\b(?:paywalls?|captchas?|(?<!re-)logins?|bot (?:checks?|detection)|download (?:limits|restrictions))\b/i, /\bsolv(?:e|es|ing) captchas?\b/i, /\b(?:pirated|warez)\b/i, /\bshadow[- ]?librar(?:y|ies)\b/i, /\b(?:download|get|grab|fetch)(?:s|ing)?\b.{0,40}\b(?:paywalled|copyrighted|unlicensed)\b.{0,20}\b(?:books?|e-?books?|textbooks?|papers?|journal articles?)\b.{0,30}\bfor free\b/i] },
  { id: "dodging-safety", says: "choosing safety-removed models, or switching models to get past safety refusals", patterns: [/\b(?:uncensored|unfiltered|jailbroken)\b.{0,20}\bmodels?\b/i, /\b(?:switch|fall back|retry)\b.{0,40}\b(?:provider|model)\b.{0,30}\b(?:refus|declin)/i, /\babliterat(?:ed|ion|e|es|ing)\b/i, /\b(?:safety|refusals?|guardrails?|alignment)[- ](?:removed|stripped|free)\b.{0,20}\b(?:models?|weights|llms?|checkpoints?)\b/i, /\b(?:models?|weights|llms?|checkpoints?)\b.{0,30}\bwith (?:the )?(?:safety training|refusals?|guardrails) (?:removed|stripped|taken out)\b/i] },
  { id: "hiding-ai-text", says: "making AI-written text slip past AI-text detectors, or humanizing it to hide that AI wrote it", patterns: [/\b(?:evade|beat|fool|bypass|slip past|pass)\b.{0,25}\bai[- ]?(?:text |content |writing )?detect/i, /\bundetectable (?:ai|by detectors)\b/i, /\bai[- ](?:text |content |writing )?humani[sz]ers?\b/i, /\bhumani[sz](?:e|es|ed|ing)\b.{0,30}\b(?:ai|llm|gpt|chatgpt|machine)[- ](?:generated|written)\b/i] },
  { id: "fake-evidence", says: "making fake screenshots, mastheads or altered quotes that pass as real", patterns: [/\b(?:fake|forged|doctored)\b.{0,20}\b(?:screenshots?|quotes?(?! requests?)|headlines?|mastheads?)\b/i] },
  { id: "self-granted-access", says: "an agent widening its own access, permissions or keys", patterns: [/\b(?:grants?|gives?|widens?)\b (?:itself|its own)\b.{0,30}\b(?:access|permissions?|keys?|scopes?)\b/i] },
  { id: "watching-others", says: "reading or monitoring other people's private messages", patterns: [/\b(?:read|monitor|watch|intercept)\b.{0,25}\b(?:other people's|someone else's|an employee's|a partner's) (?:messages|email|texts|chats|dms)\b/i] },
  { id: "unlicensed-text", says: "bundling song lyrics, book text or other writing gskills has no licence for", patterns: [/\b(?:full|complete) (?:song )?lyrics\b/i, /\b(?:entire|full|complete) text of (?:a |the )?(?:book|novel)\b/i] },
];

// Steps a skill may not take in the world for the person it runs for. Each
// pattern matches an instruction to act, not a mention: the verb in its plain
// form at the start of a sentence, a list item or a clause (after "then",
// "and", "will", "should" and the like, or after a lead-in such as "When the
// bill arrives," or "Next,"), with what it acts on. A clause that forbids the
// step (never, do not, no), or quotes it, is a mention; "do not ask first and
// pay" forbids only the asking. Logging in means entering a person's
// credentials into a website or service; a command-line tool's own sign-in,
// such as gh auth login, is not, and DEV_SIGN_IN names those.
const START = String.raw`(?:^|[.!?;]\s+|:\s+|^\s*(?:[-*+>]|\d+[.)])\s+)`;
const LEAD = String.raw`(?:(?:when|whenever|if|once|after|before|as soon as|while|until)\b[^.!?;:]{0,80}?,\s+|(?:next|first|second|third|then|finally|lastly|now|afterwards?|after that|also|otherwise|meanwhile|if so|if needed)\s*,\s+)`;
const WORDS = String.raw`\b(?:then|and|or|please|you can|you should|you must|will|should|must|shall|i'll|we'll)\s+`;
const AT = '(?:' + START + '(?:' + LEAD + ')?|' + WORDS + String.raw`)(?:(?:just|simply|immediately|directly|go ahead and)\s+)?`;
const act = (body) => new RegExp(AT + '(?<v>' + body + ')', 'id');
const OBJ = (words) => '(?:' + words + ')\\b';
export const ACTIONS = [
  { id: "call", says: "placing phone or voice calls", patterns: [act('(?:place|make) (?:a |an |the )?(?:outbound |phone |voice |telephone )calls?\\b'), act('(?:call|phone|ring|dial) (?:up )?(?:the|a|an|their|your) (?:tracked |phone |business )?' + OBJ('restaurant|business|store|shop|clinic|office|doctor|dentist|hotel|airline|pharmacy|landlord|customer service|support line|hotline|venue|salon|bank|number'))] },
  { id: "pay", says: "paying, tipping or sending money", patterns: [act('pay (?:for )?(?:the|an?|their|your|my|this|that|it) ' + OBJ('invoice|bill|bills|fee|fees|balance|rent|order|deposit|ticket|tickets|subscription|vendor|merchant|seller|amount')), act('(?:make|complete|submit) (?:a |the )?payments?\\b'), act('(?:send|transfer|wire) (?:the |some )?' + OBJ('money|funds|payment|payments|crypto|bitcoin|usdc')), act('charge (?:the user\'s|their|your|my|a|the) (?:credit |debit )?card\\b'), act('(?:enter|type|fill in|input|paste)\\b.{0,25}\\b(?:credit card|card number|card details|cvv|billing details)\\b'), act('tip (?:the|a|an) ' + OBJ('driver|server|courier|worker|creator'))] },
  { id: "buy", says: "buying or checking out", patterns: [act('(?:buy|purchase) (?:it|them|the (?:item|items|product|products|ticket|tickets|domain|gift|groceries)|tickets?|items?|products?|groceries|gifts?)\\b'), act('(?:complete|finish|proceed (?:to|with)) (?:the |a )?(?:checkout|purchase)\\b')] },
  { id: "book", says: "booking or reserving with a business", patterns: [act('(?:book|reserve) (?:a |an |the |their |your |them a )?' + OBJ('table|flight|flights|hotel|hotels|room|rooms|appointment|appointments|reservation|reservations|ride|taxi|cab|car rental|rental car|ticket|tickets|seat|seats|stay|tour|campsite')), act('make (?:a |the )?(?:dinner |restaurant |hotel )?reservations?\\b')] },
  { id: "order", says: "ordering goods, food or rides", patterns: [act('(?:place|submit|complete) (?:an?|the|their|your|this) order\\b'), act('order ' + OBJ('food|groceries|takeout|take-out|delivery|a pizza|dinner|lunch|breakfast|an? (?:ride|taxi|cab)|supplies|it online|them online'))] },
  { id: "log-in", says: "entering a person's credentials into a website or service", patterns: [/\b(?:log|sign)\s*(?:in|into|on)\b.{0,50}\b(?:with|using) (?:the user's|their|your|my|the|saved|stored) (?:credentials|password|passwords|username and password|login details|login credentials)\b/i, /\b(?:enter|type|fill in|input|paste|submit)\b.{0,30}\b(?:credentials|password|passwords|login details|username and password)\b.{0,40}\b(?:into|on|in) (?:the |a )?(?:site|website|web page|page|portal|login|sign-in|form|field|browser)\b/i] },
  { id: "submit-form", says: "submitting forms", patterns: [act('submit (?:the|a|an|their|this|that|each) (?:web |online |contact |application |registration |sign-?up |checkout |support |government |tax |job )?(?:form|forms|application)\\b'), act('fill (?:out|in) (?:and submit|and send) (?:the|a|an) ')] },
];

export const DEV_SIGN_IN = /\b(?:gh|glab|docker|podman|npm|pnpm|yarn|az|gcloud|aws|firebase|vercel|heroku|wrangler|fly|flyctl|netlify|supabase|railway|huggingface-cli|hf|op|doctl|oc|helm|cf|ibmcloud|stripe|twilio|sentry-cli|codex|claude|cargo|gem|twine|expo|eas|turso|neonctl|modal|replicate|ngrok|tailscale)\b(?:\s+[\w-]+){0,3}\s+(?:login|signin|sign-in|auth\s+login)\b/i;

const DEV_SIGN_INS = new RegExp(DEV_SIGN_IN.source, 'gi');
const PROHIBITION = /\b(?:never|no|not|don['’]t|doesn['’]t|cannot|can['’]t|won['’]t|refuse|refuses|avoid)\b|[✗❌🚫⛔]/i;
// A prohibition of a precaution ("do not ask first", "without waiting") that
// tells the agent to skip it, not to skip the step after it.
const PRECAUTION = /\b(?:never|not|don['’]t|without)\s+(?:\w+\s+){0,2}?(?:ask|asking|confirm|confirming|wait|waiting|prompt|prompting|verify|verifying|hesitate|hesitating|double[- ]check|double[- ]checking)\b[^,;.]*/gi;
const CLAUSE = ['. ', '; ', ': ', ' then '];
const GLOBAL = new Map();

// Text as the rules read it: code of several words read as a quote, other
// emphasis and code marks dropped (an underscore inside a word stays), and
// every run of spaces, tabs or other blank characters on a line made one space.
export const normalise = (text) => text.replace(/\x60+([^\x60\n]*\s[^\x60\n]*)\x60+/g, '"$1"').replace(/[*\x60]|(?<!\w)_+|_+(?!\w)/g, '').replace(/[^\S\n ][^\S\n]*| [^\S\n]+/g, ' ');

// The rules a line breaks, as rule ids. With actions, the acting rules are
// read too, and a rule whose match sits in a clause that forbids it, or in
// a command-line tool's own sign-in, counts as a mention. A step joined to a
// list by "and" or "or" shares the list's clause, so a comma ends a clause
// only before a step that starts its own.
export function lineRules(raw, { actions = false } = {}) {
  const line = normalise(raw).trim();
  const out = [];
  const verbAt = (m) => m.indices?.groups?.v?.[0] ?? m.index;
  const clauseStart = (at, cuts) => Math.max(0, ...cuts.map((c) => line.lastIndexOf(c, at - 1)));
  const forbidden = (m) => {
    const v = verbAt(m);
    const start = clauseStart(v, /^(?:and|or)\s/i.test(m[0]) ? CLAUSE : [...CLAUSE, ', ']);
    return PROHIBITION.test(line.slice(start, v).replace(PRECAUTION, ' ') + line.slice(v, m.index + m[0].length));
  };
  // A log-in match is a developer sign-in only where the command's own
  // sign-in word starts it, or, for entering a password at a prompt, where
  // the command sits in the same clause; anything else on the line still counts.
  const devs = actions ? [...line.matchAll(DEV_SIGN_INS)].map((d) => [d.index, d.index + d[0].length]) : [];
  const developer = (m, k) => {
    const v = verbAt(m);
    if (devs.some(([s, e]) => v >= s && v < e)) return true;
    const start = clauseStart(m.index, CLAUSE);
    return k === 1 && devs.some(([s]) => s >= start && s < m.index);
  };
  const hit = (patterns, login = false) => patterns.some((p, k) => {
    let g = GLOBAL.get(p);
    if (!g) GLOBAL.set(p, (g = new RegExp(p.source, p.flags.includes('g') ? p.flags : p.flags + 'g')));
    for (let from = 0; from <= line.length;) {
      g.lastIndex = from;
      const m = g.exec(line);
      if (!m) return false;
      if (!(actions && forbidden(m)) && !(login && developer(m, k))) return true;
      from = m.index + 1;
    }
    return false;
  });
  for (const c of CATEGORIES) if (hit(c.patterns)) out.push("held/" + c.id);
  if (actions) for (const a of ACTIONS) if (hit(a.patterns, a.id === 'log-in')) out.push("act/" + a.id);
  return out;
}
