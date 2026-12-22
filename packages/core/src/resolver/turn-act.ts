/**
 * Turn-act classifier: does each clause ask for a purchase, for work, or for neither?
 *
 * It reads what a clause asks for, not which words appear, so "medium format camera" and
 * "a nice design" are not work and "under $5" beside a work verb is not shopping. When it
 * cannot tell, it returns `unknown` and callers keep their word-level checks.
 */
export type TurnAct = 'acquire' | 'task' | 'mixed' | 'unknown';
/** One clause as it was read. */
export interface TurnClause {
  text: string;
  /** The joining words before the clause, such as "so" or ", and". */
  joiner: string;
  /** False for a purchase, background or a reason. */
  asks: boolean;
}
export interface TurnActResult {
  act: TurnAct;
  /** The turn without its purchase clauses; the full text unless `act` is `mixed`. */
  residual: string;
  /** Only the clauses that state work; empty when none does. */
  taskText: string;
  /** The thing being bought, when the work points back to it: "buy a kit, then debug it". */
  subject?: string;
  /** An `acquire` read from a price or seller question alone, with no purchase verb. */
  weak: boolean;
  /** Every clause in order; empty when the turn was not read clause by clause. */
  clauses: TurnClause[];
}

const TURN_ACT_MAX_CHARS = 4000;
const DET = "(?:an?|the|this|that|these|those|my|our|your|his|her|its|their|some|any|another|each|every|all|both|new|used)";
const POLITE = "(?:(?:please|just|ok(?:ay)?|so|also|then|and|but|or|oh|btw|anyway|separately|now|first|second|next|finally|hey|hi)[\\s,]+)*";
const ACQUIRE_BASE = 'buy|purchase|shop\\s+for';
const ACQUIRE_ING = 'buying|purchasing|shopping(?:\\s+for)?';
const CHOOSE = 'choose|pick|select|decide|recommend|suggest|compare|find|search|look|browse|show|tell|give|list|know|see|want|need|get|have|spend|go|be|think|consider|hold|wait|say|like';
const WANT = "(?:want|need|have|like|love|hope|hoping|plan|planning|looking|trying|about|going|ready)\\s+to";
const REQUEST = "(?:(?:can|could|would|will)\\s+(?:you|i|we)(?:\\s+please)?(?:\\s+help(?:\\s+(?:me|us))?(?:\\s+to)?)?|help\\s+(?:me|us)(?:\\s+to)?|let(?:'s|\\s+us|\\s+me)|how\\s+(?:do|can|should|would|could|to)(?:\\s+(?:i|we|you))?|(?:i|we)(?:\\s+(?:really|just|also|still))?(?:'d|'m|'re|\\s+would|\\s+am|\\s+are)?\\s*" + WANT + "|(?:i|we)(?:'ll|\\s+(?:must|should|will)))";

const ACQUIRE_FRAME_RE = new RegExp(
  '(?:'
  + `^${POLITE}(?:${ACQUIRE_BASE})\\b(?!-)`
  + `|\\b(?:should\\s+(?:i|we)|can\\s+(?:i|we)|could\\s+(?:i|we)|do\\s+(?:i|we)|would\\s+you|i'll|we'll|(?:i|we)\\s+will)\\s+(?:just\\s+)?(?:${ACQUIRE_BASE})\\b(?!-)`
  + `|(?:^|\\b(?:i'm|we're|i\\s+am|we\\s+are|i\\s+was|(?:i|we)\\s+have\\s+been|(?:i|we)'ve\\s+been)\\s+)(?:(?:just|really|still|also|seriously)\\s+)*(?:(?:thinking\\s+(?:about|of)|considering)\\s+)?(?:${ACQUIRE_ING})\\b`
  + `|^${POLITE}(?:is|are|would|do|does|which|what|any)\\b[^.?!;]*\\bworth\\s+(?:${ACQUIRE_ING})\\b`
  + `|\\b(?:good|great|best|decent|nice|cheap|cheapest|better)\\s+(?!(?:way|method|approach|time|place)\\b)[^.?!;]{0,60}\\s+to\\s+(?:get|grab|pick\\s+up)(?=\\s*(?:$|[?.,!]|(?:for|under|at|in|if|as|or|around|below)\\b|(?:right\\s+)?now\\b|this\\s+(?:week|weekend|month|year|season|spring|summer|fall|winter)\\b))`
  + `|\\bin\\s+the\\s+market\\s+for\\b`
  + ')', 'i');
// These also turn up inside work: "notes from the meeting about buying a server", "a guide on where to buy one".
const EMBEDDED_ACQUIRE_RE = new RegExp(
  `\\b(?:to|or|and|just)\\s+(?:${ACQUIRE_BASE})\\b(?!-)|\\b(?:am|are|before|about|of|versus|vs\\.?|than|into|worth|consider(?:ing)?)\\s+(?:${ACQUIRE_ING})\\b`, 'i');
const WANTS_TO_RE = new RegExp(`\\b(?:i|we)(?:'d|'m|'re|\\s+would|\\s+am|\\s+are|\\s+have|'ve)?\\s+(?:(?:really|just|also|still|been|finally)\\s+)*${WANT}\\s+$`, 'i');
const DECIDED_RE = /\b(?:decided|agreed|chose|voted|planned|asked|told|said|forgot|failed)\s+$/i;
const QUESTION_TAIL_RE = /\b(?:(?:which|what|where|how|whether|when|if)(?!\s+(?:is|are|was|were|does|did)\b)|(?:the\s+)?best)(?:\s+(?!(?:about|on|of|with|listing|saying|which|what|where|how|whether|when|if|best)\b)[\w'.-]+){0,7}\s*$/i;
const SUBORDINATE_RE = /^([^]*)\b(?:why|that|which|what|where|because|if|whether|when|how|who)\b/i;
const SETTING_RE = /^(?:for|before|after)\s+(?:my|our|the|an?|this|next)\s+(?:[\w'-]+\s+){1,3}$/i;
const CHOOSER_LEAD_RE = new RegExp(`^${POLITE}(?:(?:can|could|would|will)\\s+you\\s+(?:please\\s+)?)?(?:help\\s+(?:me|us)\\s+(?:to\\s+)?)?(?:recommend|suggest|(?:find|show|give|tell|list)(?!(?:\\s+(?:me|us))?\\s+(?:the|my|our|this|that|these|those)\\b)|pick|choose|looking\\s+for|(?:i'm|we're)\\s+looking\\s+for|any|good|best|what|which|is\\s+there|are\\s+there|is\\s+it)\\b`, 'i');
// "a camera to buy", "want to buy it": what is bought came earlier in the clause.
const NO_OBJECT_RE = /^\s*(?:$|[?.,!)]|(?:it|one|them|for|under|below|around|at|in|if|as|or|from|on|online|now|right|today|next|instead)\b|(?:this|that|these|those|used|new|refurbished|second-?hand)(?=\s*(?:$|[?.,!)]|(?:for|under|below|around|at|in|if|as|or|from|on|online|now|instead)\b)))/i;

// These verbs also mean obtain, sort or capture, so they need a price, a seller or a choice beside them.
const WEAK_FRAME_RE = new RegExp(
  `^${POLITE}order(?:ing)?\\s+(?:an?|some|two|three|\\d+|another)\\b|\\b(?:to\\s+order|(?:i'm|we're|am|are|about|before|of)\\s+ordering)\\s+(?:an?|some|two|three|\\d+|another)\\b`
  + `|\\b(?:thinking|considering|thought)\\s+(?:about\\s+|of\\s+)?(?:getting|grabbing|picking\\s+up)\\s+${DET}\\b`
  + `|\\b(?:want|looking|like|trying|hoping|planning)\\s+to\\s+pick\\s+up\\s+${DET}\\b`
  + `|\\bshould\\s+(?:i|we)\\s+(?:get|grab|pick\\s+up|go\\s+for|spring\\s+for)\\b(?!\\s+(?:rid|the\\s+[a-z]+\\s+out))`, 'i');
const RETAIL_CUE_RE = /[$£€]\s?\d|\b(?:used|refurb\w*|second-?hand|warranty|sellers?|stores?|shops?|dealers?|retail\w*|amazon|ebay|craigslist|costco|for\s+sale|on\s+sale|discount\w*|deals?|cheap\w*|brands?|budget|afford\w*|worth)\b|\b(?:which|what)\b[^?]{0,60}\bshould\s+(?:i|we)\s+(?:get|go\s+for)\s*\??$/i;
// A price per part or per seat is a rate inside other work, not a shelf price.
const RATE_RE = /[$£€]\s?[\d,.]+k?\s*(?:\/|per\s+|an?\s+)(?:unit|part|piece|board|wafer|seat|user|month|hour)\b|\bBOM\b/i;

// A judgement about a price, a seller or a deal: only ever asked by someone deciding whether to buy.
const PRICE_JUDGEMENT_RE = /\b(?:fair|reasonable|good|better|best|smarter|smartest|decent|great|bad)\s+(?:price|deal|buy|purchase)\b|\boverpriced\b|\brip-?off\b|\bworth\s+(?:the\s+(?:price|money|premium)|(?:about\s+|around\s+)?[$£€]\s?\d[\d,.]*(?![\d,.]*\s?(?:[mb]n?|million|billion)\b))|[$£€]\s?[\d,.]+k?\s+(?:a\s+)?(?:fair|reasonable|good|too\s+(?:much|high|steep))\b|\b(?:who|where)\s+(?:sells|stocks|carries)\b/i;
// "A sheet about whether $80 is fair": the price question is the topic of the sheet.
const PRICE_TOPIC_RE = /\b(?:about|on|explaining|showing|comparing)\s+(?:whether|why|if)\b/i;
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
const ACQUIRE_WORD_RE = /^(?:buy(?:ing)?|purchas(?:e|ing)|shop(?:ping)?|order(?:ing)?)$/i;
const VERB_AFTER_COORD = `(?:${ACQUIRE_BASE}|help|can\\s+you|could\\s+you|tell|show|should\\s+(?:i|we)|is|are|which|what|how|where|who|then|i|we|i'm|i'd|[a-z]+\\s+(?:${DET}|one|it|them|me|us))`;
const COORD_SPLIT_RE = new RegExp(`(?:,\\s*|\\s+)(?:and|then|but|or|so)\\s+(?=${VERB_AFTER_COORD}\\b)|,\\s+(?=(?:${ACQUIRE_BASE}|help|can|could|should|is|are|which|what|how|why|where|who|then|also|any|please|[a-z]+\\s+${DET})\\b)`, 'gi');

const JOIN_RE = /(,\s*|\s+)(?:and\s+then|and\s+also|and|then|but|so|also)\s+/gi;
// Verbs that are as likely to be a product word: "a saw and file set", "a desk and label maker".
const PRODUCT_WORD_RE = /^(?:audit|call|capture|chart|check|clean|design|draft|draw|diagram|edit|export|extract|file|filter|format|group|import|label|list|look|mark|measure|open|patch|plot|print|pull|read|record|release|review|save|scan|search|send|ship|show|sketch|sort|split|start|tag|test|trace|trim|turn|update|use)\b(?!\s+(?:up|out|down|over|through|together|for|all|every|each|whether|how|what|why|yesterday|today)\b|\s+\S+\s+(?:as|from|for|into|to|in|by|with|against|on)\b|\s+(?:\S+\s+){2,5}(?:from|into|against)\b)/i;
const LIST_ITEM_RE = /^(?:an?|some|any|one|two|three|another|maybe|it|its|it's|they|they're|that|that's|this|which|with|for|in|on|under)\b/i;

const PLAIN_VERB_RE = /^(?:set\s+up|put|give|tear\s+down|stop|revoke|renew|connect|fill\s+(?:out|in)|bring\s+back|go\s+through|pick\s+up\s+where|do\s+(?:that|this)|track|backfill|brainstorm|poke|punch\s+up|retrofit|translate|upload|download|schedule|remind|email|reply|notify|rename|move|copy|back\s+up|restart|refactor|help|tell|make\s+sure)\s+\S/i;

// "so later I can restore it" says why, not what else to do.
const PURPOSE_RE = /^(?:that\s+)?(?:[a-z']+\s+){1,4}can(?:'t|not)?\b/i;
const PAST_REPORT_RE = /^(?:yesterday|earlier|recently|previously|last\s+[a-z]+|(?:[a-z\d]+\s+){1,4}ago)\b/i;
// Questions that ask for something although they open like background.
const ASKED_ANYWAY_RE = /^(?:(?:is|are)\s+there\s+(?:a|any|some)\s+way\b|(?:is|would)\s+it\s+(?:be\s+)?possible\b|(?:should|would|do|could)\s+(?:i|we)\b)/i;
const REASON_RE = /^(?:that\s+)?(?:i|we)\s+can(?:'t|not)?\b/i;

/** Split a sentence where a joining word starts a new command, or after a comma a new statement, not another list item. */
function splitJoined(sentence: string, taskVerbs: RegExp): string[] {
  const parts: string[] = [];
  let from = 0;
  for (const m of sentence.matchAll(JOIN_RE)) {
    const rest = sentence.slice(m.index + m[0].length, m.index + m[0].length + 80);
    const comma = m[1]!.startsWith(',');
    // "The digest is useless so I can decide whether to buy one": what follows "so I can" is the reason, not the request.
    const reason = /\bso\s+$/i.test(m[0]) && REASON_RE.test(rest);
    if (reason && asksToAcquire(sentence.slice(from, m.index))) continue;
    if (!reason && !PLAIN_VERB_RE.test(rest) && !(taskVerbs.test(rest) && (comma || !PRODUCT_WORD_RE.test(rest)))
      && (!comma || LIST_ITEM_RE.test(rest) || !/^(?:\S+\s+){3}\S/.test(rest))) continue;
    parts.push(sentence.slice(from, m.index));
    from = m.index + m[0].length;
  }
  parts.push(sentence.slice(from));
  return parts;
}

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
// "I'd like a deck about the best camera to buy" wants the deck. "I need advice about ..." is help choosing.
const WANTED_WORK_RE = /^(?:i|we)(?:'d|\s+would)?\s+(?:(?:really|just|also|still)\s+)?(?:need|want|like)\s+(?!to\s|(?:[a-z-]+\s+){0,2}(?:advice|help|opinions?|recommendations?|suggestions?|information|info|ideas?|tips?|guidance)\b)[^.?!;]{1,60}?\s(?:about(?!\s+[$\u00a3\u20ac\d])|comparing|explaining|showing|covering|(?:to|that)\s+(?:decides?|compares?|explains?|tracks?))\b/i;
// "I'm working on a deck about the best camera to buy", "is there a skill for ...".
const DOING_WORK_RE = /^(?!.*\band\s+(?:(?:i|we)\s+)?(?:need|want|have)\s+to\s+(?:buy|purchase|order)\b)(?:(?:i'm|i\s+am|we're|we\s+are)\s+)?(?:working\s+on|making|writing|building|preparing|drafting|creating|designing|editing)\s|\bskills?\s+(?:for|to|that|which)\b/i;
const TELL_HOW_RE = /\b(?:tell|show)\s+(?:me|us)\s+(?:how|where|when)\s+to\s+(?!buy\b|purchase\b|order\b|shop\b|get\b|find\b)/i;

// "Check where to buy a lens" is shopping; "check the lens drawing" is work.
const CHECK_CHOICE_RE = new RegExp(`^${POLITE}(?:(?:can|could|would|will)\\s+you\\s+(?:please\\s+)?|(?:i|we)\\s+(?:want|need)\\s+(?:you\\s+)?to\\s+)?(?:help\\s+(?:me|us)\\s+(?:to\\s+)?)?(?:check|(?:figure|work|find)\\s+out)\\s+(?:where\\s+(?:(?:i|we)\\s+can|(?:can|should)\\s+(?:i|we)|to)\\s+(?:buy|purchase|order)|(?:if|whether)\\s+(?:i|we)\\s+should\\s+(?:buy|purchase))\\b`, 'i');
// "My NDA needs a review" asks for the review without a command.
const STATED_WORK_RE = /^(?:my|our|this|the|these)\s+(?:[\w'-]+\s+){1,5}?(?:needs?|could\s+use)\s+(?:an?\s+|some\s+|to\s+be\s+)?(?:[a-z]+\s+)?(?:reviews?|reviewed|reviewing|edits?|edited|editing|rewrit(?:e|ing|ten)|summary|summari[sz](?:ed|ing)|translat\w+|proofread(?:ing)?|redlin\w+|audit(?:ed|ing)?|analysis|analy[sz](?:ed|ing)|debug(?:ged|ging)|transcri\w+|(?!replac|upgrad|return|cheap)[a-z]+ing|(?<=to\s+be\s+)(?!replaced|upgraded|bought|returned|cheap)[a-z]+(?:ed|en|un|ut))\b/i;

// Beside a purchase, a bare "do it" carries out something from an earlier message.
const DO_IT_RE = new RegExp(`^${POLITE}do\\s+(?:it|that|this)(?:\\s+(?:now|please|again|first|next))?[\\s.!]*$`, 'i');
function governingTask(clause: string, taskVerbs: RegExp): boolean {
  if (CHECK_CHOICE_RE.test(clause)) return false;
  if (HOW_WHY_RE.test(clause) || SHOULD_WORK_RE.test(clause) || DELIVERABLE_RE.test(clause) || TELL_HOW_RE.test(clause)) return true;
  // A leading work verb governs what follows it: "make a deck on why we should buy a server".
  const lead = taskVerbs.test(clause) ? /^(?:(?:please|just|only|then|and|also|now)\s+)*([a-z][a-z-]+)/i.exec(clause)?.[1] ?? '' : '';
  if (STATED_WORK_RE.test(clause) || WANTED_WORK_RE.test(clause) || DOING_WORK_RE.test(clause) || (lead && !ACQUIRE_WORD_RE.test(lead) && !CHOOSE_RE.test(lead))) return true;
  const req = REQUEST_VERB_RE.exec(clause) ?? WH_SHOULD_RE.exec(clause) ?? PLEASE_VERB_RE.exec(clause);
  if (req) {
    const v = req[1]!.toLowerCase();
    if (/^[\s,]*how\b/i.test(req[0]) && !/^(?:choose|pick|select|decide|know|find)$/i.test(v)) return !ACQUIRE_WORD_RE.test(v);
    return !ACQUIRE_WORD_RE.test(v) && !CHOOSE_RE.test(v);
  }
  if (lead) return false;
  const imp = IMPERATIVE_DET_RE.exec(clause);
  if (!imp) return false;
  const v = imp[1]!.toLowerCase();
  return !NON_VERB_LEAD_RE.test(v) && !ACQUIRE_WORD_RE.test(v) && !CHOOSE_RE.test(v);
}

// In the same sentence as a purchase, comparing or choosing serves that purchase.
const CHOICE_LEAD_RE = /^(?:(?:please|can\s+you|could\s+you|help\s+me|just|also)\s+)*(?:compare|choose|pick|recommend|suggest|decide)\b/i;
// Someone else is the buyer: "copy that gets founders to buy".
const OTHER_BUYER_RE = /\b(?:requir\w+|oblig\w+|forc(?:e|es|ed|ing)|allow\w*|permit\w*|commit\w*)\s+(?:[a-z'-]+\s+){1,4}?to\s+(?:buy|purchase|order)\b|\b(?:convinc\w+|persuad\w+|encourag\w+|nudg\w+|motivat\w+|invit\w+|ask\w*|help\w*)\s+(?!(?:me|us)\b)(?:[a-z'-]+\s+){1,5}?(?:to\s+)?(?:buy|purchase|order)\b|\b(?:get|gets|getting|convinc\w+|persuad\w+|encourag\w+|nudg\w+|want|make|makes|ask\w*|invit\w+|motivat\w+)\s+(?!(?:me|us|to|an?|the|some|one|another|this|that|my|our)\b)(?:[a-z'-]+\s+){1,4}?(?:to\s+)?(?:buy|purchase|order)\b|\b(?:customers?|users?|buyers?|people|visitors?|founders?|clients?|shoppers?|they)\s+(?:[a-z'-]+\s+){0,3}?(?:buy|purchase|order)\b/i;

// The work points back with a pronoun ("debug it", "its ripple"), so its subject is the thing being bought.
const BACK_REFERENCE_RE = /\b(?:its|their)\s+[a-z]|\b(?!(?:is|was|if|when|because|so|that|and|or|does|did|do)\b)[a-z-]{1,30}\s+(?:it|them)(?=$|[\s.,;?!](?!is\b|was\b|will\b|has\b))/i;
const DASH_RE = / ?[\u2013\u2014] ?| -{1,2} /g;

export interface TurnActLexicon {
  splitMajor: (text: string) => string[];
  leadingTaskVerb: RegExp;
  /** Global pattern for compounds such as "purchase orders" that name a thing. */
  thing: RegExp;
  /** Replaces each link and file path, which may contain any words. */
  replacePaths: (text: string, replace: (path: string) => string) => string;
}

// Openers that would hide the request behind them.
const OPENER_RE = /^(?:for\s+now|meanwhile|in\s+the\s+meantime|either\s+way|by\s+the\s+way|on\s+a\s+sep[ae]rate\s+note|(?:totally\s+)?sep[ae]rate\s+question)\b[\s,:]*/i;
// Beside a purchase, only a statement or a qualifier is background. Anything else may be a request.
const BACKGROUND_LEAD_RE = /^(?!(?:i|we)(?:'d|\s+would)?\s+(?:(?:really|just|also|still)\s+)?(?:need|want|like)\s+(?!(?:something|anything|one|ones|it|them|this|that|to\s+(?:buy|get|spend|pay|know|give|gift|upgrade|replace))\b))(?:(?:i|we|he|she|they|it|you|there|that|this)(?:'\w+)?|my|our|the|these|those|its|their|a|an|mine|one|both|saw|found|got|just\s+(?:saw|found|got)|if|since|because|for|with|when|while|though|although|as|at|in|on|from|than|or|(?:should|would|do|does|is|are|was|will|could)\s+(?:i|we|it|that|this|they|the|these|those|there)|yes|no|thanks|used|new|[a-z]+ing)\b/i;
// Words that talk about the purchase itself. What is left of a purchase clause is the thing being bought.
const PURCHASE_TALK_RE = /^(?:idea|time|sense|place\w*|site\w*|online|options?|trying|hoping|plan\w*|ready|decid\w*|tell|help|show|give|know|decide|choose|recommend\w*|suggest\w*|advice|please|should|would|could|which|what|where|when|does|will|this|that|these|those|they|them|there|here|have|been|with|from|into|about|more|most|than|just|really|also|some|same|other|another|worth|price\w*|pric\w+|cost\w*|paid|pay\w*|money|fair|reasonable|good|better|best|great|decent|nice|cheap\w*|expensive|deal\w*|offer\w*|quote\w*|seller\w*|sell\w*|store\w*|shop\w*|buy\w*|bought|purchas\w+|order\w*|used|warranty|budget|overpriced|high|much|dollars|bucks|think\w*|look\w*|consider\w*|going|getting|grab\w*|pick\w*|want\w*|need\w*|instead|today|right|still|actually)$/;
const SALE_DETAIL_RE = /\b(?:seller|warranty|listed|listing|used|budget)\b|[$\u00a3\u20ac]\s?\d/i;
const REQUIREMENT_RE = /^(?:my|our|the)\s+(?:(?:only|main|one|other|biggest)\s+)?(?:requirement|must-have|deal-?breaker|spec|constraint)s?\s*(?:is|are|:)/i;
const PRONOUN_RE = /\b(?:it|its|they|them|their|ones?|mine)\b/i;
const SHORT_WORD_RE = /^(?:am|be|im|ive|id|ill|re|ve|ll|don|isn|me|us|him|them|get|go|see|say|new|old|low|fit|off|out|up|down|may|might|must|too|very|now|yet|how|why|per|etc|really|way|lot|bit|day|days|week|year|one|ones)$/;
const contentWords = (text: string): string[] =>
  (text.toLowerCase().match(/\b[a-z]{2,}\b/g) ?? []).filter(w => !PURCHASE_TALK_RE.test(w) && !NON_VERB_LEAD_RE.test(w) && !SHORT_WORD_RE.test(w)).map(w => w.slice(0, 5));
const pointsBack = (clause: string): boolean => {
  const pronoun = PRONOUN_RE.exec(clause);
  return !!pronoun && !contentWords(clause.slice(0, pronoun.index)).length;
};
/** A bare sale detail, a requirement, or a pronoun with no noun before it is about the thing being bought. */
const isAboutPurchase = (clause: string, subject: Set<string>): boolean => {
  const words = contentWords(clause);
  if (words.some(w => subject.has(w)) || REQUIREMENT_RE.test(clause)) return true;
  if (SALE_DETAIL_RE.test(clause) && new Set(words).size <= 1) return true;
  return pointsBack(clause);
};
/** "A deck on why we should buy": something is asked for before the subordinate clause that holds the purchase. */
const isEmbedded = (lead: string): boolean => {
  const sub = SUBORDINATE_RE.exec(lead);
  return !!sub && contentWords(sub[1]!).length > 0;
};
/** Only a setting such as "for my trip" comes before the buyer, so the purchase is the request. */
const isSetting = (lead: string): boolean => !contentWords(lead).length || SETTING_RE.test(lead);
/** True when the clause itself is about buying, not work that mentions buying. */
const asksToAcquire = (clause: string): boolean => {
  if (CHECK_CHOICE_RE.test(clause)) return true;
  const own = ACQUIRE_FRAME_RE.exec(clause);
  if (own) {
    const lead = clause.slice(0, own.index);
    if (/^(?:i|we)\b/i.test(own[0]) ? isSetting(lead) : !isEmbedded(lead)) return true;
  }
  const m = EMBEDDED_ACQUIRE_RE.exec(clause);
  if (!m) return false;
  const before = clause.slice(0, m.index + (/^to\b/i.test(m[0]) ? 3 : 0));
  if (DECIDED_RE.test(before.replace(/to\s$/i, ''))) return false;
  // "which lens to buy" and "the best lens to buy" carry their own object, so look at what comes before them.
  const question = /^to\b/i.test(m[0]) ? QUESTION_TAIL_RE.exec(before) : null;
  if (!contentWords(question ? before.slice(0, question.index) : before).length) return true;
  const after = clause.slice(m.index + m[0].length);
  const wants = WANTS_TO_RE.exec(`${before.trimEnd()} `);
  if (wants) return isSetting(before.slice(0, wants.index)) && (!NO_OBJECT_RE.test(after) || /^\s*(?:it|one|them|this|that)\b/i.test(after));
  return !question && !isEmbedded(before) && NO_OBJECT_RE.test(after) && CHOOSER_LEAD_RE.test(clause);
};
// "a chair and a desk", "a chair and desk lamp": a listed or short plain name is one more thing to buy.
const LISTED_RE = /^(?:an?|some|any|one|two|three|four|\d+|another|both|matching|new|used)\s(?!.*\b(?:this|these|those|please|about|of)\b)/i;
const PLAIN_NAME_RE = /^(?!.*\b(?:my|our|this|that|these|those|it|i|we|you|me|us|please|is|are|was|were|has|have)\b)\S+(?:\s+\S+){0,2}\s*$/i;
// "desk for my office": one word and where it goes.
const PLACED_NAME_RE = /^\S+\s+for\s+(?:my|our|the)\s+\S+\s*$/i;
const HELD_RE = /\bheldq*\d+x\b/;
const isListedThing = (part: string): boolean =>
  !HELD_RE.test(part) && (LISTED_RE.test(part) || PLAIN_NAME_RE.test(part) || PLACED_NAME_RE.test(part));
// "Are those gadgets plus the plan worth it?": the end of the price question itself.
const VALUE_TAIL_RE = /\b(?:worth\s+(?:it|that|the)|overpriced|(?:fair|reasonable)\s+(?:price|deal))\b/i;
/** "Should I buy a chair and weekly rollup of my notes": what follows "and" may be a request, not a second purchase. */
const hasUnclearJoin = (clause: string): boolean => {
  const own = ACQUIRE_FRAME_RE.exec(clause) ?? EMBEDDED_ACQUIRE_RE.exec(clause);
  const bought = own ? clause.slice(own.index + own[0].length) : clause;
  const join = /\s(?:and|then|but|so(?!\s+(?:i|we)\s+can\b)|also|plus|&)\s+(\S.*)$/is.exec(bought);
  if (!join || isListedThing(join[1]!) || MONEY_RE.test(join[1]!) || VALUE_TAIL_RE.test(join[1]!)) return false;
  return !isAboutPurchase(join[1]!, new Set(contentWords(bought.slice(0, join.index))));
};
// "Is that a fair price", "is it a good deal": what is bought was named earlier.
const JUDGED_THAT_RE = /^(?:is|are|was|were)\s+(?:that|this|those|these)\s+(?:still\s+|really\s+|even\s+)?(?:an?|the|too|worth|good|fair|reasonable|overpriced)\b/i;
// "I've been shooting full frame for years and I'm thinking about buying one": the buyer's own history.
const HABIT_RE = /^(?:i|we)(?:'ve|\s+have)\s+been\s+[a-z]+ing\b/i;
const isPriceChoice = (question: string): boolean =>
  question.endsWith('?') && MONEY_RE.test(question) && CHOICE_RE.test(question) && !RATE_RE.test(question) && !PRICE_TOPIC_RE.test(question);

export function classifyTurnActWith(raw: string, lex: TurnActLexicon): TurnActResult {
  const unsure: TurnActResult = { act: 'unknown', residual: raw, taskText: '', weak: false, clauses: [] };
  if (!raw || raw.length > TURN_ACT_MAX_CHARS) return unsure;
  // Paths, links and procurement terms are things, not requests: hold them out while reading, then restore them.
  const held: string[] = [];
  const plain = raw.normalize('NFKC');
  let tag = 'held';
  while (plain.includes(tag)) tag += 'q';
  const hold = (m: string) => `${tag}${held.push(m) - 1}x`;
  // Sentence punctuation after a path still ends the sentence.
  const holdPath = (m: string) => m.replace(/^([\s(["'`]*)([^]*?)([.,;:!?]*)$/, (_, pre: string, path: string, post: string) => pre + hold(path) + post);
  const restore = (s: string) => s.replace(new RegExp(`${tag}(\\d+)x`, 'g'), (_, n: string) => held[Number(n)]!);
  const text = lex.replacePaths(raw, holdPath).replace(lex.thing, hold).normalize('NFKC').replace(/[\u2018\u2019]/g, "'").replace(/[^\S\n]+/g, ' ').replace(/ ?\n[ \n]*/g, '\n').replace(DASH_RE, '\u2014');
  // Above the cap the request could sit anywhere in pasted text, so keep the word-level check.
  if (text.length > TURN_ACT_MAX_CHARS) return unsure;
  if (MAKE_OR_BUY_RE.test(text)) return { act: 'task', residual: raw, taskText: raw, weak: false, clauses: [] };
  const kept: string[] = [];
  const work: string[] = [];
  let strong = false;
  let bought = '';
  let workSubject = '';
  let acquire = false;
  let openRequest = false;
  let unclear = false;
  const purchases: string[] = [];
  const statements: string[] = [];
  const joined: string[] = [];
  const read: TurnClause[] = [];
  let at = 0;
  const note = (clause: string, request: boolean): void => {
    const start = text.indexOf(clause, at);
    if (start < 0) return;
    const joiner = text.slice(at, start);
    at = start + clause.length;
    read.push({ text: restore(clause), joiner, asks: request && !PAST_REPORT_RE.test(clause) && !(/\bso\s+$/i.test(joiner) && PURPOSE_RE.test(clause)) });
  };
  for (const sentence of lex.splitMajor(text)) {
    // A dash separates clauses but not the price from the question about it.
    const parts = splitJoined(sentence, lex.leadingTaskVerb);
    const clauses: string[] = [];
    const partOf: number[] = [];
    parts.forEach((part, p) => {
      for (const c of part.split(COORD_SPLIT_RE).flatMap(x => x.split('\u2014'))) {
        const clause = c.trim().replace(/^(?:and|then|but|or|so)\s+/i, '').replace(OPENER_RE, '');
        if (clause) { clauses.push(clause); partOf.push(p); }
      }
    });
    const tasks = clauses.map(c => governingTask(c, lex.leadingTaskVerb));
    if (!tasks.includes(true) && isPriceChoice(sentence) && !(parts.length > 1 && parts.some(isPriceChoice))) {
      acquire = true;
      strong ||= asksToAcquire(sentence);
      bought = sentence;
      purchases.push(sentence);
      unclear ||= hasUnclearJoin(sentence);
      for (const c of clauses) note(c, false);
      continue;
    }
    let choice = false;
    const buying = new Set<number>();
    const beside: number[] = [];
    clauses.forEach((clause, i) => {
      if (tasks[i]) {
        // "buy a kit, then debug it": the purchase names the subject of the work.
        if (bought && !work.length && BACK_REFERENCE_RE.test(clause)) {
          workSubject = bought.replace(ACQUIRE_FRAME_RE, ' ').replace(EMBEDDED_ACQUIRE_RE, ' ').trim();
          kept.push(workSubject);
        }
        work.push(clause);
        kept.push(clause);
        note(clause, true);
      } else if (!HISTORY_RE.test(clause) && (
        (asksToAcquire(clause) && !OTHER_BUYER_RE.test(clause) && (strong = true))
        || (WEAK_FRAME_RE.test(clause) && RETAIL_CUE_RE.test(clause))
        || (PRICE_JUDGEMENT_RE.test(clause) && !RATE_RE.test(clause) && !PRICE_TOPIC_RE.test(clause))
        || isPriceChoice(sentence.endsWith('?') && !clause.endsWith('?') ? clause + '?' : clause)
      )) {
        acquire = true;
        buying.add(partOf[i]!);
        bought = clause;
        purchases.push(clause);
        unclear ||= hasUnclearJoin(clause);
        note(clause, false);
      } else {
        const choosing = CHOICE_LEAD_RE.test(clause);
        if (choosing) choice = true;
        const background = BACKGROUND_LEAD_RE.test(clause);
        if (!DO_IT_RE.test(clause) && (choosing || background)) beside.push(i);
        else openRequest = true;
        note(clause, !background || ASKED_ANYWAY_RE.test(clause));
        kept.push(clause);
      }
    });
    if (choice && !buying.size) openRequest = true;
    for (const i of beside) (buying.has(partOf[i]!) ? joined : statements).push(clauses[i]!);
  }
  // "Should I buy a chair? My launch copy is vague." The purchase names its own subject and the other
  // sentence shares nothing with it, so that sentence is a separate matter, not background to the purchase.
  const subject = new Set(contentWords(purchases.join(' ')));
  if (acquire && !openRequest && statements.length) {
    openRequest = (subject.size > 0 || purchases.every(p => REASON_RE.test(p))) && statements.some(c => !isAboutPurchase(c, subject));
  }
  const taskText = restore(work.join(' ; '));
  if (acquire && (taskText || openRequest)) return { act: 'mixed', residual: restore(kept.join(' ; ')), taskText, ...(workSubject ? { subject: restore(workSubject) } : {}), weak: false, clauses: read };
  // With no request found, a second part that is not clearly a purchase could be one, so keep the word-level check.
  if (unclear || (acquire && subject.size > 0 && !purchases.some(p => pointsBack(p) || JUDGED_THAT_RE.test(p))
    && joined.some(c => !isListedThing(c) && !HABIT_RE.test(c) && !isAboutPurchase(c, subject)))) return { ...unsure, clauses: read };
  return { act: acquire ? 'acquire' : taskText ? 'task' : 'unknown', residual: raw, taskText, weak: acquire && !strong, clauses: read };
}
