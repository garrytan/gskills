/**
 * Turn-act classifier: does each clause ask for a purchase, for work, or for neither?
 *
 * It reads what a clause asks for, not which words appear, so "medium format camera" and
 * "a nice design" are not work and "under $5" beside a work verb is not shopping. When it
 * cannot tell, it returns `unknown` and callers keep their word-level checks.
 */
export type TurnAct = 'acquire' | 'task' | 'mixed' | 'unknown';
export interface TurnActResult {
  act: TurnAct;
  /** The turn without its purchase clauses; the full text unless `act` is `mixed`. */
  residual: string;
  /** Only the clauses that state work; empty when none does. */
  taskText: string;
  /** An `acquire` read from a price or seller question alone, with no purchase verb. */
  weak: boolean;
}

const TURN_ACT_MAX_CHARS = 4000;
const DET = "(?:an?|the|this|that|these|those|my|our|your|his|her|its|their|some|any|another|each|every|all|both|new|used)";
const POLITE = "(?:(?:please|just|ok(?:ay)?|so|also|then|and|but|or|oh|btw|anyway|separately|now|first|second|next|finally|hey|hi)[\\s,]+)*";
const ACQUIRE_BASE = 'buy|purchase|shop\\s+for';
const ACQUIRE_ING = 'buying|purchasing|shopping(?:\\s+for)?|ordering';
const CHOOSE = 'choose|pick|select|decide|recommend|suggest|compare|find|search|look|browse|show|tell|give|list|know|see|want|need|get|have|spend|go|be|think|consider|hold|wait|say|like';
const WANT = "(?:want|need|have|like|love|hope|hoping|plan|planning|looking|trying|about|going|ready)\\s+to";
const REQUEST = "(?:(?:can|could|would|will)\\s+(?:you|i|we)(?:\\s+please)?(?:\\s+help(?:\\s+(?:me|us))?(?:\\s+to)?)?|help\\s+(?:me|us)(?:\\s+to)?|let(?:'s|\\s+us|\\s+me)|how\\s+(?:do|can|should|would|could|to)(?:\\s+(?:i|we|you))?|(?:i|we)(?:\\s+(?:really|just|also|still))?(?:'d|'m|'re|\\s+would|\\s+am|\\s+are)?\\s*" + WANT + "|(?:i|we)\\s+(?:must|should|will|'ll))";

const ACQUIRE_FRAME_RE = new RegExp(
  '(?:'
  + `^${POLITE}(?:${ACQUIRE_BASE})\\b(?!-)`
  + `|\\b(?:to|should\\s+(?:i|we)|can\\s+(?:i|we)|could\\s+(?:i|we)|do\\s+(?:i|we)|would\\s+you|or|and|just|i'll|we'll)\\s+(?:${ACQUIRE_BASE})\\b(?!-)`
  + `|\\b(?:i'm|we're|am|are|before|worth|about|of|consider(?:ing)?|versus|vs\\.?|than|into)\\s+(?:${ACQUIRE_ING})\\b`
  + `|\\b(?:good|great|best|decent|nice|cheap|cheapest|better)\\b[^.?!;]{0,60}\\s+to\\s+(?:get|grab|pick\\s+up)(?=\\s*(?:$|[?.,!]|(?:for|under|at|in|if|as|or|this|right|now|around|below)\\b))`
  + `|\\bin\\s+the\\s+market\\s+for\\b`
  + ')', 'i');

// These verbs also mean obtain, sort or capture, so they need a price, a seller or a choice beside them.
const WEAK_FRAME_RE = new RegExp(
  `^${POLITE}order\\s+(?:an?|some|two|three|\\d+|another)\\b|\\bto\\s+order\\s+(?:an?|some|two|three|\\d+|another)\\b`
  + `|\\b(?:thinking|considering|thought)\\s+(?:about\\s+|of\\s+)?(?:getting|grabbing|picking\\s+up)\\s+${DET}\\b`
  + `|\\b(?:want|looking|like|trying|hoping|planning)\\s+to\\s+pick\\s+up\\s+${DET}\\b`
  + `|\\bshould\\s+(?:i|we)\\s+(?:get|grab|pick\\s+up|go\\s+for|spring\\s+for)\\b(?!\\s+(?:rid|the\\s+[a-z]+\\s+out))`, 'i');
const RETAIL_CUE_RE = /[$£€]\s?\d|\b(?:used|refurb\w*|second-?hand|warranty|sellers?|stores?|shops?|dealers?|retail\w*|amazon|ebay|craigslist|costco|for\s+sale|on\s+sale|discount\w*|deals?|cheap\w*|brands?|budget|afford\w*|worth)\b|\b(?:which|what)\b[^?]{0,60}\bshould\s+(?:i|we)\s+(?:get|go\s+for)\s*\??$/i;
// A price per part or per seat is a rate inside other work, not a shelf price.
const RATE_RE = /[$£€]\s?[\d,.]+k?\s*(?:\/|per\s+|an?\s+)(?:unit|part|piece|board|wafer|seat|user|month|hour)\b|\bBOM\b/i;

// A judgement about a price, a seller or a deal: only ever asked by someone deciding whether to buy.
const PRICE_JUDGEMENT_RE = /\b(?:fair|reasonable|good|better|best|smarter|smartest|decent|great|bad)\s+(?:price|deal|buy|purchase)\b|\boverpriced\b|\brip-?off\b|\bworth\s+(?:the\s+(?:price|money|premium)|(?:about\s+|around\s+)?[$£€]\s?\d[\d,.]*(?![\d,.]*\s?(?:[mb]n?|million|billion)\b))|[$£€]\s?[\d,.]+k?\s+(?:a\s+)?(?:fair|reasonable|good|too\s+(?:much|high|steep))\b|\b(?:who|where)\s+(?:sells|stocks|carries)\b/i;
const HISTORY_RE = /\b(?:i|we|he|she|they|that|which)\s+(?:have\s+|had\s+|'ve\s+|just\s+|recently\s+|already\s+)*(?:bought|purchased|ordered|got)\b/i;
// Millions and billions are valuations and contracts, not retail prices.
const MONEY_RE = /[$£€]\s?\d[\d,.]*(?![\d,.]*\s?(?:[mb]n?|million|billion)\b)|\b\d[\d,.]*k?\s?(?:dollars|bucks|usd|eur|euros|quid|pounds)\b/i;
// Weighing options or value. With an amount of money in the same question, it is a purchase decision.
const CHOICE_RE = /\b(?:which|or|vs\.?|versus|between|worth|better|best|smarter|overkill|overpriced|steal|fair|reasonable|too\s+(?:much|high|steep)|beat|beats)\b/i;
const HOW_WHY_RE = /\b(?:why\s+(?:is|are|do|does|did|would|won't|can't|isn't)|how\s+(?:come|does|did|should\s+(?:the|my|it)|(?:wide|long|many|hot|thick|deep|far|fast|often|tight|high|low|big|small|large)\b))\b|\bwhat(?:'s|\s+is|\s+are)?\s+(?:wrong|causing|causes)\b/i;
const WH_SHOULD_RE = /\b(?:what|how)\b[^?]{0,80}?\bshould\s+(?:i|we)\s+(?:be\s+)?([a-z-]+)/i;
const REQUEST_VERB_RE = new RegExp(`(?:^|[\\s,])${REQUEST}\\s+(?:please\\s+|just\\s+|also\\s+)?([a-z][a-z-]+)`, 'i');
const IMPERATIVE_DET_RE = new RegExp(`^${POLITE}([a-z][a-z-]+)(?:\\s+(?:up|out|down|in|on|off|over|back|through))?\\s+(?:${DET}|me|us|it|them|one)\\b`, 'i');
const PLEASE_VERB_RE = /\bplease\s+(?:just\s+|also\s+)?([a-z][a-z-]+)/i;
const NON_VERB_LEAD_RE = /^(?:a|an|the|this|that|these|those|my|our|your|his|her|its|their|some|any|another|one|two|three|i|we|you|he|she|it|they|is|are|was|were|do|does|did|has|have|had|can|could|would|should|will|what|which|who|where|when|if|because|while|for|with|without|in|on|at|by|from|of|to|under|over|about|after|before|than|as|best|good|great|cheap|cheapest|top|not|no|only|there|here|both|either|also|maybe|thinking|looking|considering|wondering|and|or|but|so|then|used|new|like|plus|versus|vs|yes|yeah|ok|okay|thanks|got|bought|ordered|since|though|although|except|per|via|all|even|still|between|during|until|around|near|worth)$/i;
const CHOOSE_RE = new RegExp(`^(?:${CHOOSE})$`, 'i');
const ACQUIRE_WORD_RE = /^(?:buy|purchase|shop|order)$/i;
const VERB_AFTER_COORD = `(?:${ACQUIRE_BASE}|help|can\\s+you|could\\s+you|tell|show|should\\s+(?:i|we)|is|are|which|what|how|where|who|then|i|we|i'm|i'd|[a-z]+\\s+(?:${DET}|one|it|them|me|us))`;
const COORD_SPLIT_RE = new RegExp(`(?:,\\s*|\\s+)(?:and|then|but|or|so)\\s+(?=${VERB_AFTER_COORD}\\b)|,\\s+(?=(?:${ACQUIRE_BASE}|help|can|could|should|is|are|which|what|how|why|where|who|then|also|any|please|[a-z]+\\s+${DET})\\b)`, 'gi');

// "Buy one or design our own": weighing a purchase against work is itself work.
const NOT_MAKING = 'buy|purchase|order|get|grab|rent|lease|hire|borrow|keep|skip|save|wait|hold|stick|go|just|is|are|was|do|does|should|would|can|will|not|maybe|the|a|an|this|that|for|with|in|on|of|from|to|pay|spend|return|sell|replace|upgrade';
const MAKING = 'make|build|design|machine|fabricate|manufacture|engineer|print|assemble|develop|write|code|roll|do\\s+it';
const OWN = "(?:one|it|them|an?|(?:my|our|your)(?:\\s+own)?)";
const MAKE_OR_BUY_RE = new RegExp(
  `\\b(?:make|build)[\\s-]*(?:vs\\.?|versus|or)[\\s-]*buy\\b|\\bbuy[\\s-]*(?:vs\\.?|versus|or)[\\s-]*(?:make|build)\\b`
  + `|\\b(?:buy|purchase|buying)\\b[^.?!;]{0,160}\\bor\\s+(?:should\\s+(?:i|we)\\s+|just\\s+)*(?:(?!(?:${NOT_MAKING})\\b)[a-z-]{1,30}\\s+${OWN}\\b|(?:${MAKING})\\b)`
  + `|\\b(?:(?!(?:${NOT_MAKING})\\b)[a-z-]{1,30}\\s+${OWN}\\b|(?:should\\s+(?:i|we)|we|i|to|better|cheaper)\\s+(?:${MAKING})\\b)[^.?!;]{0,160}\\bor\\s+(?:should\\s+(?:i|we)\\s+|just\\s+)*(?:buy|purchase)\\b`, 'i');
const SHOULD_WORK_RE = new RegExp(`\\bshould\\s+(?:i|we)\\s+(?!(?:${NOT_MAKING}|${CHOOSE})\\b)[a-z-]+\\s+${DET}\\b`, 'i');
// "Give me a checklist" asks for work; "give me a recommendation" asks for help choosing.
const DELIVERABLE_RE = new RegExp(`^${POLITE}(?:(?:can|could)\\s+you\\s+)?(?:give|show|send)\\s+(?:me|us)\\s+(?:an?|the|some|my|our)\\s+(?!(?:[a-z-]+\\s+){0,2}(?:recommendations?|suggestions?|opinions?|ideas?|advice|prices?|quotes?|picks?|options?|alternatives?|deals?|models?|brands?)\\b)`, 'i');
const TELL_HOW_RE = /\b(?:tell|show)\s+(?:me|us)\s+(?:how|where|when)\s+to\s+(?!buy\b|purchase\b|order\b|shop\b|get\b|find\b)/i;

function governingTask(clause: string, taskVerbs: RegExp): boolean {
  if (HOW_WHY_RE.test(clause) || SHOULD_WORK_RE.test(clause) || DELIVERABLE_RE.test(clause) || TELL_HOW_RE.test(clause)) return true;
  const req = REQUEST_VERB_RE.exec(clause) ?? WH_SHOULD_RE.exec(clause) ?? PLEASE_VERB_RE.exec(clause);
  if (req) {
    const v = req[1]!.toLowerCase();
    if (/^[\s,]*how\b/i.test(req[0]) && !/^(?:choose|pick|select|decide|know|find)$/i.test(v)) return !ACQUIRE_WORD_RE.test(v);
    return !ACQUIRE_WORD_RE.test(v) && !CHOOSE_RE.test(v);
  }
  if (taskVerbs.test(clause)) {
    const v = /^(?:(?:please|just|only|then|and|also|now)\s+)*([a-z][a-z-]+)/i.exec(clause)?.[1]?.toLowerCase() ?? '';
    return !ACQUIRE_WORD_RE.test(v) && !CHOOSE_RE.test(v);
  }
  const imp = IMPERATIVE_DET_RE.exec(clause);
  if (!imp) return false;
  const v = imp[1]!.toLowerCase();
  return !NON_VERB_LEAD_RE.test(v) && !ACQUIRE_WORD_RE.test(v) && !CHOOSE_RE.test(v);
}

// In the same sentence as a purchase, comparing or choosing serves that purchase.
const CHOICE_LEAD_RE = /^(?:(?:please|can\s+you|could\s+you|help\s+me|just|also)\s+)*(?:compare|choose|pick|recommend|suggest|decide)\b/i;
// Someone else is the buyer: "copy that gets founders to buy".
const OTHER_BUYER_RE = /\b(?:convinc\w+|persuad\w+|encourag\w+|nudg\w+|motivat\w+|invit\w+|ask\w*|help\w*)\s+(?!(?:me|us)\b)(?:[a-z'-]+\s+){1,5}?(?:to\s+)?(?:buy|purchase|order)\b|\b(?:get|gets|getting|convinc\w+|persuad\w+|encourag\w+|nudg\w+|want|make|makes|ask\w*|invit\w+|motivat\w+)\s+(?!(?:me|us|to|an?|the|some|one|another|this|that|my|our)\b)(?:[a-z'-]+\s+){1,4}?(?:to\s+)?(?:buy|purchase|order)\b|\b(?:customers?|users?|buyers?|people|visitors?|founders?|clients?|shoppers?|they)\s+(?:[a-z'-]+\s+){0,3}?(?:buy|purchase|order)\b/i;

// The work points back with a pronoun ("debug it", "its ripple"), so its subject is the thing being bought.
const BACK_REFERENCE_RE = /\b(?:its|their)\s+[a-z]|\b(?!(?:is|was|if|when|because|so|that|and|or|does|did|do)\b)[a-z-]{1,30}\s+(?:it|them)(?=$|[\s.,;?!](?!is\b|was\b|will\b|has\b))/i;
const DASH_RE = / ?[\u2013\u2014] ?| -{1,2} /g;

export interface TurnActLexicon {
  splitMajor: (text: string) => string[];
  leadingTaskVerb: RegExp;
  /** Global pattern for compounds such as "purchase orders" that name a thing. */
  thing: RegExp;
}

const PASSIVE_RE = /\b(?:https?|file):\/\/[^\s"'<>)`]+(?<![.,;:!?])|(?<=^|[\s(["'`])(?:~\/|\.{1,2}\/|\/[\w.-]+\/|[\w.-]+\/[\w./-]*\.\w)[^\s"'<>)`]*(?<![.,;:!?])/g;

// Openers that would hide the request behind them.
const OPENER_RE = /^(?:for\s+now|meanwhile|in\s+the\s+meantime|either\s+way|by\s+the\s+way|on\s+a\s+sep[ae]rate\s+note|(?:totally\s+)?sep[ae]rate\s+question)\b[\s,:]*/i;
// Beside a purchase, only a statement or a qualifier is background. Anything else may be a request.
const BACKGROUND_LEAD_RE = /^(?!(?:i|we)(?:'d|\s+would)?\s+(?:(?:really|just|also|still)\s+)?(?:need|want|like)\s+(?!(?:something|anything|one|ones|it|them|this|that|to\s+(?:buy|get|spend|pay|know|give|gift|upgrade|replace))\b))(?:(?:i|we|he|she|they|it|you|there|that|this)(?:'\w+)?|my|our|the|these|those|its|their|a|an|mine|one|both|saw|found|got|just\s+(?:saw|found|got)|if|since|because|for|with|when|while|though|although|as|at|in|on|from|than|or|(?:should|would|do|does|is|are|was|will|could)\s+(?:i|we|it|that|this|they|the|these|those|there)|yes|no|thanks|used|new|[a-z]+ing)\b/i;
// Words that talk about the purchase itself. What is left of a purchase clause is the thing being bought.
const PURCHASE_TALK_RE = /^(?:should|would|could|which|what|where|when|does|will|this|that|these|those|they|them|there|here|have|been|with|from|into|about|more|most|than|just|really|also|some|same|other|another|worth|price\w*|pric\w+|cost\w*|paid|pay\w*|money|fair|reasonable|good|better|best|great|decent|nice|cheap\w*|expensive|deal\w*|offer\w*|quote\w*|seller\w*|sell\w*|store\w*|shop\w*|buy\w*|bought|purchas\w+|order\w*|used|warranty|budget|overpriced|high|much|dollars|bucks|think\w*|look\w*|consider\w*|going|getting|grab\w*|pick\w*|want\w*|need\w*|instead|today|right|still|actually)$/;
const SALE_DETAIL_RE = /\b(?:seller|warranty|listed|listing|used|budget)\b|[$\u00a3\u20ac]\s?\d/i;
const PRONOUN_RE = /\b(?:it|its|they|them|their|ones?|mine)\b/i;
const contentWords = (text: string): string[] =>
  (text.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter(w => !PURCHASE_TALK_RE.test(w)).map(w => w.slice(0, 5));
/** A sale detail, or a pronoun with no noun of its own before it, is about the thing being bought. */
const isAboutPurchase = (clause: string, subject: Set<string>): boolean => {
  if (SALE_DETAIL_RE.test(clause) || contentWords(clause).some(w => subject.has(w))) return true;
  const pronoun = PRONOUN_RE.exec(clause);
  return !!pronoun && !contentWords(clause.slice(0, pronoun.index)).length;
};
const isPriceChoice = (question: string): boolean =>
  question.endsWith('?') && MONEY_RE.test(question) && CHOICE_RE.test(question) && !RATE_RE.test(question);

export function classifyTurnActWith(raw: string, lex: TurnActLexicon): TurnActResult {
  const unsure: TurnActResult = { act: 'unknown', residual: raw, taskText: '', weak: false };
  if (!raw || raw.length > TURN_ACT_MAX_CHARS) return unsure;
  // Paths, links and procurement terms are things, not requests: hold them out while reading, then restore them.
  const held: string[] = [];
  const hold = (m: string) => `held${held.push(m) - 1}x`;
  const restore = (s: string) => s.replace(/\bheld(\d+)x/g, (m, n: string) => held[Number(n)] ?? m);
  const text = raw.replace(PASSIVE_RE, hold).replace(lex.thing, hold).normalize('NFKC').replace(/[\u2018\u2019]/g, "'").replace(/[^\S\n]+/g, ' ').replace(/ ?\n[ \n]*/g, '\n').replace(DASH_RE, '\u2014');
  // Above the cap the request could sit anywhere in pasted text, so keep the word-level check.
  if (text.length > TURN_ACT_MAX_CHARS) return unsure;
  if (MAKE_OR_BUY_RE.test(text)) return { act: 'task', residual: raw, taskText: raw, weak: false };
  const kept: string[] = [];
  const work: string[] = [];
  let strong = false;
  let bought = '';
  let acquire = false;
  let openRequest = false;
  const purchases: string[] = [];
  const statements: string[] = [];
  for (const sentence of lex.splitMajor(text)) {
    // A dash separates clauses but not the price from the question about it.
    const clauses = sentence.split(COORD_SPLIT_RE)
      .flatMap(c => c.split('\u2014'))
      .map(c => c.trim().replace(/^(?:and|then|but|or|so)\s+/i, '').replace(OPENER_RE, ''))
      .filter(Boolean);
    const tasks = clauses.map(c => governingTask(c, lex.leadingTaskVerb));
    if (!tasks.includes(true) && isPriceChoice(sentence)) {
      acquire = true;
      bought = sentence;
      purchases.push(sentence);
      continue;
    }
    let choice = false;
    let buying = false;
    const beside: string[] = [];
    clauses.forEach((clause, i) => {
      if (tasks[i]) {
        // "buy a kit, then debug it": the purchase names the subject of the work.
        if (bought && !work.length && BACK_REFERENCE_RE.test(clause)) kept.push(bought.replace(ACQUIRE_FRAME_RE, ' ').trim());
        work.push(clause);
        kept.push(clause);
      } else if (!HISTORY_RE.test(clause) && (
        (ACQUIRE_FRAME_RE.test(clause) && !OTHER_BUYER_RE.test(clause) && (strong = true))
        || (WEAK_FRAME_RE.test(clause) && RETAIL_CUE_RE.test(clause))
        || (PRICE_JUDGEMENT_RE.test(clause) && !RATE_RE.test(clause))
        || isPriceChoice(sentence.endsWith('?') && !clause.endsWith('?') ? clause + '?' : clause)
      )) {
        acquire = true;
        buying = true;
        bought = clause;
        purchases.push(clause);
      } else {
        if (CHOICE_LEAD_RE.test(clause)) choice = true;
        else if (!BACKGROUND_LEAD_RE.test(clause)) openRequest = true;
        else beside.push(clause);
        kept.push(clause);
      }
    });
    if (choice && !buying) openRequest = true;
    if (!buying) statements.push(...beside);
  }
  // "Should I buy a chair? My launch copy is vague." The purchase names its own subject and the other
  // sentence shares nothing with it, so that sentence is a separate matter, not background to the purchase.
  if (acquire && !openRequest && statements.length) {
    const subject = new Set(contentWords(purchases.join(' ')));
    openRequest = subject.size > 0 && statements.some(c => !isAboutPurchase(c, subject));
  }
  const taskText = restore(work.join(' ; '));
  if (acquire && (taskText || openRequest)) return { act: 'mixed', residual: restore(kept.join(' ; ')), taskText, weak: false };
  return { act: acquire ? 'acquire' : taskText ? 'task' : 'unknown', residual: raw, taskText, weak: acquire && !strong };
}
