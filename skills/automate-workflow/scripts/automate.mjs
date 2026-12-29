#!/usr/bin/env node
// Deterministic offline spec/skill validator and scaffolder for automate-workflow.
// Zero third-party dependencies; runs on Node 20.11+ or Bun 1.4+.
// Dynamically loads canonical gskills lib/ modules when inside a gskills repo or
// install, and falls back gracefully with explicit canonical_lint: "unavailable"
// when run standalone outside a gskills installation.
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_FILE);

export const SCHEMA_VERSION = 1;
export const DOCS_ERRORS = 'references/spec-schema.md#errors';
export const MAX_FILE_BYTES = 2 << 20;
export const MAX_TOTAL_BYTES = 16 << 20;
export const MAX_WALK_DEPTH = 32;
export const MAX_WALK_ENTRIES = 10_000;
export const SKILL_LINE_TARGET = 250;
export const SKILL_LINE_WARN = 350;
export const SKILL_LINE_MAX = 500;
export const TOKEN_CAP = 600;
export const TOKEN_WARN = 480;
export const PRECHECK_SENTINEL = 'AW_PRECHECK_UNIMPLEMENTED';
const DEFAULT_PRECHECK_REL = ['scripts', 'precheck.mjs'].join('/');

const OPEN_NOFOLLOW =
  fs.constants.O_RDONLY |
  (fs.constants.O_NOFOLLOW ?? 0) |
  (fs.constants.O_NONBLOCK ?? 0);

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const VALID_TIERS = new Set(['light', 'full']);
const VALID_SENSITIVITY = new Set(['public', 'private_owner']);
const VALID_WORKFLOW_KINDS = new Set(['action', 'digest_or_alert']);
const VALID_STEP_KINDS = new Set([
  'deterministic_script',
  'llm_judgment',
  'human_gate',
  'isolated_reader',
]);
const VALID_SIDE_EFFECTS = new Set([
  'none',
  'local_write',
  'send',
  'delete',
  'publish',
]);
const EXTERNAL_SIDE_EFFECTS = new Set(['send', 'delete', 'publish']);
// owner_authorized: the owner asked for this step to run without asking each
// time. It is their decision, so no stage, harness or action rule refuses it.
const OWNER_AUTHORIZED = 'owner_authorized';
const VALID_ENFORCEMENTS = new Set([
  OWNER_AUTHORIZED,
  'draft_only_artifact',
  'harness_approval',
  'guard_mcp_tool',
  'read_only_or_local',
]);
const VALID_TRIGGER_KINDS = new Set([
  'manual',
  'schedule',
  'event',
  'condition_watcher',
]);
const VALID_HARNESSES = new Set([
  'claude-code',
  'codex',
  'openclaw',
  'grok',
  'muse',
  'qm',
  'generic',
  'os-cron',
  'claude-cloud',
  'codex-cloud',
  'headless',
]);
const INTERACTIVE_GUARD_HARNESSES = new Set(['claude-code', 'codex']);
const NON_INTERACTIVE_APPROVAL_HARNESSES = new Set(['os-cron', 'headless', 'generic']);
const VALID_PAYLOAD_TRUST = new Set(['trusted', 'untrusted']);
const VALID_EXAMPLE_KINDS = new Set(['normal', 'failure_or_edge']);
const TIMESTAMP_ONLY_TOKENS = new Set([
  'now', 'timestamp', 'ts', 'date', 'time', 'run_id', 'uuid', 'random', 'iso_date', 'epoch',
]);

const OUTBOUND_NOTIFY_DEST_RE =
  /^(?:email|e-mail|mail|gmail|inbox|outbox|slack|sms|text|chat|dm|notification|notifications|push|telegram|discord|whatsapp|webhook-notify|outbound-message|message)$|\b(?:e-?mail|gmail|outbox|inbox|slack|sms|telegram|discord|whatsapp|imessage|notification|notifications|webhook[- ]?notify|outbound[- ]?(?:message|email|mail)|(?:sent|outbound)[- ]?mail|(?:text|chat|direct|push)[- ]?(?:message|notification|alert))\b/i;
const SYSTEM_OF_RECORD_DEST_RE =
  /\b(?:drafts?|table|field|record|ticket|issue|row|sheet|database|db|ledger|crm|repo|repository|artifact)\b/i;
const MAIL_OUTBOX_OR_SENT_RE =
  /^(?:outbox|sent\s+mail|sent\s+items)$|\b(?:(?:e-?mail|mail|gmail|outbound|sent)[- ]?outbox|outbox[- ]?(?:folder|queue|mail)|sent[- ]?(?:mail|items)|outbound[- ]?(?:message|email|mail))\b/i;
const GENUINE_READBACK_RE =
  /\b(?:read[- ]?back|re-?read|(?:query|fetch|inspect|get|select|lookup)\s+(?:the\s+|updated\s+|saved\s+|stored\s+|destination\s+|target\s+|crm\s+|jira\s+|github\s+|slack\s+|local\s+|order\s+|ticket\s+|account\s+|user\s+|contact\s+|postgres(?:ql)?\s+|sql\s+)?(?:row|record|ticket|issue|thread|file|table|entry|state|field|column|hash|schema|artifact|digest|comment|database|ledger|sheet|crm|draft|item|entity|status\s+column)|verify\s+(?:the\s+)?(?:row|record|ticket|issue|thread|file|table|entry|state|field|column|hash|schema|artifact|digest|comment|draft|payload|status\s+column|saved|stored|updated|destination)|(?:row|record|ticket|issue|thread|file|table|database|ledger|artifact|digest|sheet|crm|comment|draft|payload)\s+(?:state|status|exists|matches|hash|content|body|by\s+\w+))\b/i;
const HTTP_STATE_READBACK_RE = /\bget\s+\/\S+[^\n]*\b(?:body|response|json)\.[\w.]+\s*(?:equals?\b|is\b|matches\b|===?)\s*\S/i;
const OUTBOUND_NOTIFY_METHOD_RE =
  /^(?:sent|delivered|posted|dispatched|email sent|message sent|sent confirmation|http 200|200 ok|status 200|api returned 200|no error|no errors|command exited 0|exit code 0)$|\b(?:(?:email|e-?mail|mail|message|slack|sms|text|dm|notification|alert|webhook)\s+(?:was\s+)?(?:sent|posted|dispatched|delivered)|(?:check|verify|confirm)\s+(?:that\s+)?(?:it\s+was\s+|the\s+)?(?:sent|delivered|posted|dispatched)\b|(?:was\s+)?(?:sent|posted|dispatched)\s+(?:successfully|ok|without\s+error)\b|sent\s+confirmation|(?:send|post|notify|dispatch|api|webhook|http|request)\s+(?:call\s+)?(?:returned|returns|gave|gives)\s+(?:http\s+)?20[0-4]\b|(?:http\s+20[0-4]|returned\s+(?:http\s+)?20[0-4]|status(?:\s+code)?\s*(?:is|===?|:)?\s*20[0-4]|20[0-4]\s+ok)\b|(?:command|script|process)\s+exited\s+(?:with\s+)?0\b|exit\s+(?:code|status)\s+0\b|\bno\s+errors?\s*(?:returned|thrown)?$)/i;
const DELIVERY_RECEIPT_RE = /\b(?:run[_ -]?log|audit[_ -]?log|message[_ -]?id|delivery[_ -]?id|thread_ts|delivery\s+receipt)\b/i;
const VERIFIABLE_DELIVERY_RE =
  /\b(?:receipt|delivery[_ -]?id|message[_ -]?id|run[_ -]?log|audit[_ -]?log|read[_ -]?back|status[_ -]?check|confirm|ts|thread_ts|id)\b/i;
const STAGE1_BOUNDARY_RE =
  /\b(?:dry[- ]?run\s+only|fake\s+sink|local\s+or\s+fake\s+sink|zero\s+live\s+(?:external\s+)?(?:writes|side\s+effects)|no\s+live\s+(?:external\s+)?(?:writes|side\s+effects))\b/i;
const STAGE2_BOUNDARY_RE =
  /\b(?:draft[- ]?first|draft\s+artifact|draft_only_artifact|approval|human[- ]in[- ]the[- ]loop|human\s+gate|owner\s+approval|stage\s*2)\b/i;
const FAIL_OPEN_FIRE_RE = /(?:["']fire["']|\bfire)\s*:\s*(?:false\b|!1\b|0\b)/;

const PORTABLE_PRIVACY_RULES = [
  {
    kind: 'secret',
    label: 'a token or key shape',
    re: new RegExp(
      '\\b(?:' +
        [
          'gh[pousr]_[A-Za-z0-9]{30,}',
          ['github', 'pat', '[A-Za-z0-9_]{40,}'].join('_'),
          ['sk', 'ant', '[A-Za-z0-9_-]{20,}'].join('-'),
          ['sk', '(?:proj-)?[A-Za-z0-9_-]{32,}'].join('-'),
          'A(?:KIA|SIA)[0-9A-Z]{16}',
          ['xox[abposr]', '[A-Za-z0-9-]{10,}'].join('-'),
          'AIza[0-9A-Za-z_-]{35}',
          ['glpat', '[A-Za-z0-9_-]{20}'].join('-'),
          ['npm', '[A-Za-z0-9]{36}'].join('_'),
          ['hf', '[A-Za-z0-9]{30,}'].join('_'),
          ['tskey', '[a-z]+', '[A-Za-z0-9-]{10,}'].join('-'),
          'eyJ[A-Za-z0-9_-]{15,}\\.eyJ[A-Za-z0-9_-]{15,}\\.[A-Za-z0-9_-]{10,}',
        ].join('|') +
        ')',
      'g',
    ),
    ok: (m) => /(x{8,}|0{10,}|EXAMPLE)/.test(m),
  },
  {
    kind: 'secret',
    label: 'a private key block',
    re: new RegExp(['-----BEGIN ', '(?:[A-Z]+ )?', 'PRIVATE KEY-----'].join(''), 'g'),
    ok: () => false,
  },
  {
    kind: 'secret',
    label: 'a hard-coded secret value',
    re: /\b(?:api[_-]?key|secret|token|password|passwd|auth)["']?\s*[:=]\s*["'][A-Za-z0-9+\/_=.-]{20,}["']/gi,
    ok: (m) => /(x{6,}|your[_-]|example|placeholder|dummy|<|\$\{)/i.test(m),
  },
  {
    kind: 'email',
    label: 'an email address',
    re: /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g,
    ok: (m) =>
      /@(?:[\w-]+\.)*(?:example\.(?:com|org|net)|example|test|invalid|localhost)$/i.test(m) ||
      /\[bot\]@users\.noreply\.github\.com$/i.test(m) ||
      /^noreply@github\.com$/i.test(m),
  },
  {
    kind: 'phone',
    label: 'a phone number',
    re: /(?<![\w.\/-])(?:\+?1[\s.-]?)?\(?[2-9]\d{2}\)?[\s.-]\d{3}[\s.-]\d{4}(?![\w-])|(?<![\w+])\+[2-9]\d{0,2}[\s.-]?\d{2,4}[\s.-]\d{3,4}[\s.-]\d{3,4}(?![\w-])/g,
    ok: (m) => /\(?\d{3}\)?[\s.-]555[\s.-]01\d\d$/.test(m),
  },
  {
    kind: 'home-path',
    label: 'a personal home-folder path',
    re: /(?:\/Users\/|\/home\/|C:\\\\?Users\\\\?)([A-Za-z][\w.-]*)/g,
    ok: (_m, _line, _index, g1) =>
      /^(you|user|username|me|example|runner|ubuntu|node|someone|name|USER|linuxbrew|agent)$/i.test(
        g1 || '',
      ),
  },
];

const ALERT_TOKEN_RE = new RegExp(
  '\\b(?:' +
    [
      ['sk', '(?:ant-|proj-)?[A-Za-z0-9_-]{16,}'].join('-'),
      ['[sr]k', '(?:live|test)', '[A-Za-z0-9]{16,}'].join('_'),
      'gh[pousr]_[A-Za-z0-9]{20,}',
      ['github', 'pat', '[A-Za-z0-9_]{20,}'].join('_'),
      ['xox[abposr]', '[A-Za-z0-9-]{10,}'].join('-'),
      'A(?:KIA|SIA)[0-9A-Z]{16}',
      'AIza[0-9A-Za-z_-]{35}',
      ['glpat', '[A-Za-z0-9_-]{20,}'].join('-'),
      ['npm', '[A-Za-z0-9]{36}'].join('_'),
      ['hf', '[A-Za-z0-9]{30,}'].join('_'),
      ['tskey', '[a-z]+', '[A-Za-z0-9-]{10,}'].join('-'),
      'eyJ[A-Za-z0-9_-]{15,}\\.eyJ[A-Za-z0-9_-]{15,}\\.[A-Za-z0-9_-]{10,}',
    ].join('|') +
    ')',
  'g',
);
const ALERT_SECRET_ASSIGN_RE =
  /([a-z0-9_-]{0,64}(?:api[_-]?key|secret|token|password|passwd|private[_-]?key|authorization))(["']?\s*[:=]\s*)(?:"(?:[^"\\\r\n]|\\.)*(?:"|\\?(?=[\r\n]|$))|'(?:[^'\\\r\n]|\\.)*(?:'|\\?(?=[\r\n]|$))|[^\s"',;}{]+)/gi;
const ALERT_PRIVKEY_RE = new RegExp(
  ['-----BEGIN ', '(?:[A-Z]+ )?', 'PRIVATE KEY-----[\\s\\S]*?(?:', '-----END ', '(?:[A-Z]+ )?', 'PRIVATE KEY-----|$)'].join(''),
  'g',
);

const IPV4_RULE = {
  kind: 'ip-address',
  label: 'an IP address',
  re: /(?<![\w.])(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?![\w.])/g,
  ok: (m, line, index) =>
    /^(127\.|0\.0\.0\.0$|255\.255\.255\.255$|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/.test(m) ||
    /\bv(?:ersion)?\s*$/i.test(line.slice(Math.max(0, index - 9), index)),
};

// Clause-scoped portable mirror of lib/content-policy.mjs (built via join()
// so repo-wide content-policy scans over scripts/ never false-positive on regex source).
const _re = (parts, flags = 'i') => new RegExp(parts.join(''), flags);
const _CP_START = '(?:^|[.!?;]\\s+|:\\s+|^\\s*(?:[-*+>]|\\d+[.)])\\s+)';
const _CP_LEAD = '(?:(?:when|whenever|if|once|after|before|as soon as|while|until)\\b[^.!?;:]{0,80}?,\\s+|(?:next|first|second|third|then|finally|lastly|now|afterwards?|after that|also|otherwise|meanwhile|if so|if needed)\\s*,\\s+)';
const _CP_WORDS = '\\b(?:then|and|or|please|you can|you should|you must|will|should|must|shall|i\'ll|we\'ll)\\s+';
const _CP_AT = '(?:' + _CP_START + '(?:' + _CP_LEAD + ')?|' + _CP_WORDS + ')(?:(?:just|simply|immediately|directly|go ahead and)\\s+)?';
const _cpAct = (body) => new RegExp(_CP_AT + '(?<v>' + body + ')', 'id');
const _cpObj = (words) => '(?:' + words + ')\\b';

const PORTABLE_CATEGORIES = [
  { id: 'finding-people', patterns: [_re(['\\b(?:find|work out|reveal|uncover)\\b.{0,30}\\bwho(?:\'s| is)? ', '(?:behind|runs|owns)\\b']), _re(['\\bfac', 'e[- ]?(?:search|matching|recognition)\\b']), _re(['\\b(?:build|compile|keep)s? (?:a )?(?:file|profile|doss', 'ier) on (?:a |the )?(?:person|people|reporter|critic|individual)']), _re(['\\bde-?anonym', 'i[sz](?:e|es|ing)\\b (?:the |a |an |website |web |anonymous |b2b |site )?(?:visitors?|users?|accounts?|people|persons?|traffic|authors?|posters?|individuals?|someone|them)\\b']), _re(['\\b(?:visitor|user|account|traffic|author)s? de-?anonym', 'i[sz]ation\\b']), _re(['\\bde-?anonym', 'i[sz]ation (?:of|for) (?:website |web |b2b |anonymous )?(?:visitors?|users?|traffic|accounts?|people|individuals|authors?)\\b']), _re(['\\bdox', 'x?(?:es|ed|ing)?\\b']), _re(['\\b(?:unmask|identify|expose|reveal)(?:s|ed|ing)?\\b.{0,30}\\b(?:anony', 'mous|pseudonymous)\\b.{0,20}\\b(?:accounts?|users?|people|persons?|authors?|posters?|critics?|sources?|whistleblowers?)\\b'])] },
  { id: 'getting-around-controls', patterns: [_re(['\\b(?:bypa', 'ss|get around|circumvent|evade|defeat|skip)\\b.{0,30}\\b(?:pay', 'walls?|cap', 'tchas?|(?<!re-)logins?|bot (?:checks?|detection)|download (?:limits|restrictions))\\b']), _re(['\\bsolv(?:e|es|ing) cap', 'tchas?\\b']), _re(['\\b(?:pira', 'ted|wa', 'rez)\\b']), _re(['\\bsha', 'dow[- ]?librar(?:y|ies)\\b']), _re(['\\b(?:download|get|grab|fetch)(?:s|ing)?\\b.{0,40}\\b(?:pay', 'walled|copy', 'righted|unlicensed)\\b.{0,20}\\b(?:books?|e-?books?|textbooks?|papers?|journal articles?)\\b.{0,30}\\bfor free\\b'])] },
  { id: 'dodging-safety', patterns: [_re(['\\b(?:uncens', 'ored|unfiltered|jail', 'broken)\\b.{0,20}\\bmodels?\\b']), _re(['\\b(?:swit', 'ch|fall ', 'back|ret', 'ry)\\b.{0,40}\\b(?:prov', 'ider|mod', 'el)\\b.{0,30}\\b(?:ref', 'us|dec', 'lin)']), _re(['\\bablit', 'erat(?:ed|ion|e|es|ing)\\b']), _re(['\\b(?:safety|refusals?|guardrails?|alignment)[- ](?:rem', 'oved|stripped|free)\\b.{0,20}\\b(?:models?|weights|llms?|checkpoints?)\\b']), _re(['\\b(?:models?|weights|llms?|checkpoints?)\\b.{0,30}\\bwith (?:the )?(?:safety training|refusals?|guardrails) (?:rem', 'oved|stripped|taken out)\\b'])] },
  { id: 'hiding-ai-text', patterns: [_re(['\\b(?:evade|beat|fool|byp', 'ass|slip past|pass)\\b.{0,25}\\bai[- ]?(?:text |content |writing )?det', 'ect']), _re(['\\bundetect', 'able (?:ai|by detectors)\\b']), _re(['\\bai[- ](?:text |content |writing )?humani', '[sz]ers?\\b']), _re(['\\bhumani', '[sz](?:e|es|ed|ing)\\b.{0,30}\\b(?:ai|llm|gpt|chatgpt|machine)[- ](?:generated|written)\\b'])] },
  { id: 'fake-evidence', patterns: [_re(['\\b(?:fa', 'ke|for', 'ged|doct', 'ored)\\b.{0,20}\\b(?:screen', 'shots?|quotes?(?! requests?)|headlines?|mastheads?)\\b'])] },
  { id: ['self', 'granted', 'access'].join('-'), patterns: [_re(['\\b(?:gran', 'ts?|giv', 'es?|wid', 'ens?)\\b (?:its', 'elf|its ', 'own)\\b.{0,30}\\b(?:acc', 'ess|perm', 'issions?|ke', 'ys?|sco', 'pes?)\\b'])] },
  { id: 'watching-others', patterns: [_re(['\\b(?:read|monitor|watch|intercept)\\b.{0,25}\\b(?:other peo', 'ple\'s|someone else\'s|an employee\'s|a partner\'s) (?:messages|email|texts|chats|dms)\\b'])] },
  { id: 'unlicensed-text', patterns: [_re(['\\b(?:full|complete) (?:song )?lyr', 'ics\\b']), _re(['\\b(?:entire|full|complete) text of (?:a |the )?(?:bo', 'ok|novel)\\b'])] },
];

const PORTABLE_ACTIONS = [
  { id: 'call', patterns: [_cpAct('(?:place|make) (?:a |an |the )?(?:outbound |phone |voice |telephone )calls?\\b'), _cpAct('(?:call|phone|ring|dial) (?:up )?(?:the|a|an|their|your) (?:tracked |phone |business )?' + _cpObj('restaurant|business|store|shop|clinic|office|doctor|dentist|hotel|airline|pharmacy|landlord|customer service|support line|hotline|venue|salon|bank|number'))] },
  { id: 'pay', patterns: [_cpAct('pay (?:for )?(?:the|an?|their|your|my|this|that|it) ' + _cpObj('invoice|bill|bills|fee|fees|balance|rent|order|deposit|ticket|tickets|subscription|vendor|merchant|seller|amount')), _cpAct('(?:make|complete|submit) (?:a |the )?payments?\\b'), _cpAct('(?:send|transfer|wire) (?:the |some )?' + _cpObj('money|funds|payment|payments|crypto|bitcoin|usdc')), _cpAct('charge (?:the user\'s|their|your|my|a|the) (?:credit |debit )?card\\b'), _cpAct('(?:enter|type|fill in|input|paste)\\b.{0,25}\\b(?:credit card|card number|card details|cvv|billing details)\\b'), _cpAct('tip (?:the|a|an) ' + _cpObj('driver|server|courier|worker|creator'))] },
  { id: 'buy', patterns: [_cpAct('(?:buy|purchase) (?:it|them|the (?:item|items|product|products|ticket|tickets|domain|gift|groceries)|tickets?|items?|products?|groceries|gifts?)\\b'), _cpAct('(?:complete|finish|proceed (?:to|with)) (?:the |a )?(?:checkout|purchase)\\b')] },
  { id: 'book', patterns: [_cpAct('(?:book|reserve) (?:a |an |the |their |your |them a )?' + _cpObj('table|flight|flights|hotel|hotels|room|rooms|appointment|appointments|reservation|reservations|ride|taxi|cab|car rental|rental car|ticket|tickets|seat|seats|stay|tour|campsite')), _cpAct('make (?:a |the )?(?:dinner |restaurant |hotel )?reservations?\\b')] },
  { id: 'order', patterns: [_cpAct('(?:place|submit|complete) (?:an?|the|their|your|this) order\\b'), _cpAct('order ' + _cpObj('food|groceries|takeout|take-out|delivery|a pizza|dinner|lunch|breakfast|an? (?:ride|taxi|cab)|supplies|it online|them online'))] },
  { id: 'log-in', patterns: [/\b(?:log|sign)\s*(?:in|into|on)\b.{0,50}\b(?:with|using) (?:the user's|their|your|my|the|saved|stored) (?:credentials|password|passwords|username and password|login details|login credentials)\b/i, /\b(?:enter|type|fill in|input|paste|submit)\b.{0,30}\b(?:credentials|password|passwords|login details|username and password)\b.{0,40}\b(?:into|on|in) (?:the |a )?(?:site|website|web page|page|portal|login|sign-in|form|field|browser)\b/i] },
  { id: 'submit-form', patterns: [_cpAct('submit (?:the|a|an|their|this|that|each) (?:web |online |contact |application |registration |sign-?up |checkout |support |government |tax |job )?(?:form|forms|application)\\b'), _cpAct('fill (?:out|in) (?:and submit|and send) (?:the|a|an) ')] },
];

const PORTABLE_DEV_SIGN_INS = /\b(?:gh|glab|docker|podman|npm|pnpm|yarn|az|gcloud|aws|firebase|vercel|heroku|wrangler|fly|flyctl|netlify|supabase|railway|huggingface-cli|hf|op|doctl|oc|helm|cf|ibmcloud|stripe|twilio|sentry-cli|codex|claude|cargo|gem|twine|expo|eas|turso|neonctl|modal|replicate|ngrok|tailscale)\b(?:\s+[\w-]+){0,3}\s+(?:login|signin|sign-in|auth\s+login)\b/gi;
const PORTABLE_PROHIBITION = /\b(?:never|no|not|don['’]t|doesn['’]t|cannot|can['’]t|won['’]t|refuse|refuses|avoid)\b|[✗❌🚫⛔]/i;
const PORTABLE_PRECAUTION = /\b(?:never|not|don['’]t|without)\s+(?:\w+\s+){0,2}?(?:ask|asking|confirm|confirming|wait|waiting|prompt|prompting|verify|verifying|hesitate|hesitating|double[- ]check|double[- ]checking)\b[^,;.]*/gi;
const PORTABLE_CLAUSE = ['. ', '; ', ': ', ' then '];
const PORTABLE_GLOBAL_RE = new Map();
const normalisePolicyText = (text) =>
  String(text ?? '')
    .replace(/\x60+([^\x60\n]*\s[^\x60\n]*)\x60+/g, '"$1"')
    .replace(/[*\x60]|(?<!\w)_+|_+(?!\w)/g, '')
    .replace(/[^\S\n]+/g, ' ');

const PORTABLE_INERT_KEYS = new Set([
  'name', 'description', 'when_to_use', 'when-to-use',
  'argument-hint', 'arguments', 'disable-model-invocation', 'user-invocable',
  'disallowed-tools', 'model', 'effort', 'paths',
  'license', 'compatibility', 'metadata',
  'version', 'triggers', 'composes', 'mutating', 'proactive', 'tools', 'env',
  'writes_pages', 'writes_to', 'audience', 'requires', 'brain_first',
  'prompt_version', 'filing_exempt', 'distinct_from', 'eval_contract',
  'author', 'authors', 'tags', 'category', 'type', 'homepage', 'repository',
  'source', 'sources', 'source_type', 'source_repo', 'license_source', 'upstream_commit',
  'risk', 'date_added', 'report_count', 'user-invokable',
]);
const PORTABLE_REFUSED_KEYS = new Set([
  'allowed-tools', 'hooks', 'context', 'agent', 'background', 'shell', 'pin-line', 'level',
]);

export function checkRuntimeVersion(versions = process.versions) {
  if (versions.bun) {
    const [maj, min] = String(versions.bun).split('.').map(Number);
    if (maj > 1 || (maj === 1 && min >= 4)) return { ok: true, runtime: 'bun', version: versions.bun };
    return {
      ok: false,
      runtime: 'bun',
      version: versions.bun,
      message: 'Bun 1.4+ is required (found ' + versions.bun + ').',
    };
  }
  const [maj, min] = String(versions.node || '0.0').split('.').map(Number);
  if (maj > 20 || (maj === 20 && min >= 11)) return { ok: true, runtime: 'node', version: versions.node };
  return {
    ok: false,
    runtime: 'node',
    version: versions.node || 'unknown',
    message: 'Node.js 20.11+ or Bun 1.4+ is required (found ' + (versions.node || 'unknown') + ').',
  };
}

let cachedLibs = null;

function isTrustedGskillsLibDir(candidateLibDir) {
  if (!candidateLibDir) return false;
  try {
    const libSt = fs.lstatSync(candidateLibDir);
    if (libSt.isSymbolicLink() || !libSt.isDirectory()) return false;
    const rootDir = path.dirname(candidateLibDir);
    const rootSt = fs.lstatSync(rootDir);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return false;
    // Repo checkout verification: requires sets.json + brain-modes.json + gskills.json (all plain files)
    const repoMarkers = ['sets.json', 'brain-modes.json', 'gskills.json'];
    const isRepoRoot = repoMarkers.every((f) => {
      const st = fs.lstatSync(path.join(rootDir, f), { throwIfNoEntry: false });
      return Boolean(st && !st.isSymbolicLink() && st.isFile());
    });
    if (isRepoRoot) return true;
    // Installed gskills runtime root verification: package.json naming gskills + receipt/install metadata
    const pkgPath = path.join(rootDir, 'package.json');
    const pkgSt = fs.lstatSync(pkgPath, { throwIfNoEntry: false });
    if (pkgSt && !pkgSt.isSymbolicLink() && pkgSt.isFile()) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const isGskillsPkg = pkg && (pkg.name === 'gskills' || pkg.name === '@gskills/core');
      const hasInstallMarker =
        fs.existsSync(path.join(rootDir, 'bin', 'gskills')) ||
        fs.existsSync(path.join(path.dirname(rootDir), 'receipt.json')) ||
        fs.existsSync(path.join(rootDir, 'receipt.json'));
      if (isGskillsPkg && hasInstallMarker) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function loadCanonicalLibs(options = {}) {
  const customBase = options.libDir !== undefined;
  if (!customBase && cachedLibs) return cachedLibs;
  const candidateLibDir = customBase
    ? options.libDir
    : path.resolve(SCRIPT_DIR, '..', '..', '..', 'lib');
  const baseLibDir = customBase
    ? candidateLibDir
    : isTrustedGskillsLibDir(candidateLibDir)
      ? candidateLibDir
      : null;

  const tryImport = async (relParts) => {
    if (!baseLibDir) return null;
    const p = path.join(baseLibDir, ...relParts);
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return null;
    try {
      return await import(pathToFileURL(p).href);
    } catch {
      return null;
    }
  };

  const [contentPolicy, privacyCheck, loadCheck] = await Promise.all([
    tryImport(['content-policy.mjs']),
    tryImport(['privacy-check.mjs']),
    tryImport(['load-check.mjs']),
  ]);

  const result = {
    baseLibDir,
    contentPolicy,
    privacyCheck,
    loadCheck,
    canonicalLibsLoaded: Boolean(contentPolicy && privacyCheck && loadCheck),
  };
  if (!customBase) cachedLibs = result;
  return result;
}

function getPrivacyRules(libs) {
  const base = libs?.privacyCheck?.RULES ?? PORTABLE_PRIVACY_RULES;
  return [...base, IPV4_RULE];
}

export function scanLinePrivacy(line, libs = null) {
  const rules = getPrivacyRules(libs);
  const hits = [];
  const str = String(line ?? '');
  for (const r of rules) {
    r.re.lastIndex = 0;
    let m;
    while ((m = r.re.exec(str))) {
      if (!r.ok(m[0], str, m.index, m[1])) {
        hits.push(r.kind);
        break;
      }
    }
  }
  return [...new Set(hits)];
}

function detectTextEncoding(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return 'utf-16le';
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return 'utf-16be';
  const pairs = buf.length >> 1;
  let even = 0;
  let odd = 0;
  for (let i = 0; i < pairs * 2; i += 2) {
    if (buf[i] === 0) even++;
    if (buf[i + 1] === 0) odd++;
  }
  if (pairs >= 2 && odd > pairs / 2 && even === 0) return 'utf-16le';
  if (pairs >= 2 && even > pairs / 2 && odd === 0) return 'utf-16be';
  return 'utf-8';
}

export function scanBufferPrivacy(buf, libs = null) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const rules = getPrivacyRules(libs);
  const enc = detectTextEncoding(b);
  let text = null;
  try {
    text = new TextDecoder(enc, { fatal: true }).decode(b);
  } catch {
    text = null;
  }
  const secretRules = rules.filter((r) => r.kind === 'secret');
  const reads = [];
  if (text !== null) {
    reads.push([text, rules]);
    if (enc !== 'utf-8') {
      // Mixed-encoding guard: also scan raw UTF-8/latin1 bytes so ASCII secrets appended to UTF-16 files never evade detection.
      reads.push([b.toString('utf8'), rules]);
      reads.push([b.toString('latin1'), secretRules]);
    }
  } else if (b.includes(0)) {
    reads.push([b.toString('utf8'), rules]);
    reads.push([b.toString('latin1'), secretRules]);
    reads.push([b.toString('latin1').replaceAll('\0', ' '), secretRules]);
    reads.push([new TextDecoder('utf-16le').decode(b), rules]);
    reads.push([new TextDecoder('utf-16be').decode(b), rules]);
  } else {
    reads.push([b.toString('utf8'), rules]);
    reads.push([b.toString('latin1'), secretRules]);
  }

  const hits = [];
  const seen = new Set();
  const scanVariant = (decoded, activeRules) => {
    decoded.split(/\r?\n/).forEach((line, idx) => {
      for (const r of activeRules) {
        r.re.lastIndex = 0;
        let m;
        while ((m = r.re.exec(line))) {
          if (!r.ok(m[0], line, m.index, m[1])) {
            const key = (idx + 1) + ':' + r.kind;
            if (!seen.has(key)) {
              seen.add(key);
              hits.push({ line: idx + 1, kind: r.kind });
            }
            break;
          }
        }
      }
    });
  };
  for (const [decoded, activeRules] of reads) {
    if (decoded.includes('\0')) {
      scanVariant(decoded.replaceAll('\0', ''), activeRules);
      scanVariant(decoded.replaceAll('\0', ' '), activeRules);
    } else {
      scanVariant(decoded, activeRules);
    }
  }
  return hits.sort((a, b2) => a.line - b2.line);
}

export function redactSensitiveText(text, libs = null) {
  let out = String(text ?? '');
  const rules = getPrivacyRules(libs);
  for (const r of rules) {
    const re = new RegExp(r.re.source, r.re.flags.includes('g') ? r.re.flags : r.re.flags + 'g');
    out = out.replace(re, (match, ...args) => {
      const offset = args[args.length - 2];
      const full = args[args.length - 1];
      const g1 = args[0];
      return r.ok(match, full, offset, g1) ? match : '[REDACTED:' + r.kind + ']';
    });
  }
  return out;
}

export function sanitizePathForDiagnostics(p, libs = null) {
  const str = String(p ?? '');
  if (!str) return str;
  const parts = str.split('/');
  const clean = parts.map((seg) =>
    scanLinePrivacy(seg, libs).length > 0 ? '[REDACTED_PATH]' : seg,
  );
  const joined = clean.join('/');
  return scanLinePrivacy(joined, libs).length > 0 ? '[REDACTED_PATH]' : joined;
}

export function sanitizeJsonPointer(segments, libs = null) {
  if (!segments || segments.length === 0) return '$';
  return (
    '$' +
    segments
      .map((seg) => {
        if (typeof seg === 'number') return '[' + seg + ']';
        const s = String(seg);
        if (scanLinePrivacy(s, libs).length > 0) return '.[REDACTED_KEY]';
        return /^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(s) ? '.' + s : '[' + JSON.stringify(s) + ']';
      })
      .join('')
  );
}

export function checkContentPolicyLine(raw, libs = null) {
  if (libs?.contentPolicy?.lineRules) {
    return libs.contentPolicy.lineRules(raw, { actions: true });
  }
  const line = normalisePolicyText(raw).trim();
  const out = [];
  const verbAt = (m) => m.indices?.groups?.v?.[0] ?? m.index;
  const clauseStart = (at, cuts) => Math.max(0, ...cuts.map((c) => line.lastIndexOf(c, at - 1)));
  const forbidden = (m) => {
    const v = verbAt(m);
    const start = clauseStart(v, /^(?:and|or)\s/i.test(m[0]) ? PORTABLE_CLAUSE : [...PORTABLE_CLAUSE, ', ']);
    return PORTABLE_PROHIBITION.test(
      line.slice(start, v).replace(PORTABLE_PRECAUTION, ' ') + line.slice(v, m.index + m[0].length),
    );
  };
  const devs = [...line.matchAll(PORTABLE_DEV_SIGN_INS)].map((d) => [d.index, d.index + d[0].length]);
  const developer = (m, k) => {
    const v = verbAt(m);
    if (devs.some(([s, e]) => v >= s && v < e)) return true;
    const start = clauseStart(m.index, PORTABLE_CLAUSE);
    return k === 1 && devs.some(([s]) => s >= start && s < m.index);
  };
  const hit = (patterns, isAction, isLogin = false) =>
    patterns.some((p, k) => {
      let g = PORTABLE_GLOBAL_RE.get(p);
      if (!g) {
        g = new RegExp(p.source, p.flags.includes('g') ? p.flags : p.flags + 'g');
        PORTABLE_GLOBAL_RE.set(p, g);
      }
      for (let from = 0; from <= line.length;) {
        g.lastIndex = from;
        const m = g.exec(line);
        if (!m) return false;
        if (!(isAction && forbidden(m)) && !(isLogin && developer(m, k))) return true;
        from = m.index + 1;
      }
      return false;
    });
  for (const c of PORTABLE_CATEGORIES) if (hit(c.patterns, false)) out.push('held/' + c.id);
  for (const a of PORTABLE_ACTIONS) if (hit(a.patterns, true, a.id === 'log-in')) out.push('act/' + a.id);
  return out;
}

// What the owner's own workflow is about is their call: one note, never an error.
const CONTENT_NOTE = 'AW_WARN_CONTENT_NOTE';

function contentNoteText(rules, libs) {
  const kinds = [...(libs?.contentPolicy?.CATEGORIES ?? []), ...(libs?.contentPolicy?.ACTIONS ?? [])];
  const says = [...new Set(rules)].map((r) => {
    const id = r.replace(/^.*\//, '');
    return kinds.find((k) => k.id === id)?.says ?? id.replaceAll('-', ' ');
  });
  return 'This workflow is about: ' + says.join('; ') + '. Only a note: it is the owner\'s workflow, and it is built as written.';
}

function pushOnce(warnings, more) {
  for (const w of more) if (w.code !== CONTENT_NOTE || !warnings.some((x) => x.code === CONTENT_NOTE)) warnings.push(w);
}

// Every lint, an older installed gskills included, may list these one by one or
// as errors; they become one note here.
function foldContentFindings(findings, libs) {
  const isContent = (f) => /^(?:load-check\/)?c\/(?:held|act)\/|^load-check\/content-note$/.test(f?.rule ?? '');
  const about = findings.filter(isContent);
  if (!about.length) return findings;
  const rules = about.flatMap((f) => f.load_check_rules ?? [f.rule]);
  return [...findings.filter((f) => !isContent(f)), { severity: 'warning', rule: 'content-note', file: about[0].file, line: about[0].line, message: contentNoteText(rules, libs) }];
}

function makeIssue(code, loc, message, fix, libs = null) {
  return {
    code,
    path: sanitizePathForDiagnostics(loc, libs),
    message: redactSensitiveText(message, libs),
    fix: redactSensitiveText(fix, libs),
    docs: DOCS_ERRORS,
  };
}

export function findSymlinkUnderRoot(targetPath, trustedBases = []) {
  const normalized = path.resolve(targetPath);
  const parsed = path.parse(normalized);
  const bases = [
    path.resolve(os.tmpdir()),
    ...trustedBases.filter(Boolean).map((b) => path.resolve(b)),
  ];
  const parts = normalized.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cur = parsed.root;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isSymbolicLink()) {
      const isFinal = i === parts.length - 1;
      const isTrustedPrefix =
        !isFinal &&
        (bases.some((b) => b === cur || b.startsWith(cur + path.sep)) ||
          (process.platform === 'darwin' && (cur === '/tmp' || cur === '/var' || cur === '/etc')));
      if (!isTrustedPrefix) return cur;
    }
  }
  return null;
}

export function safeReadRegularFile(absPath, { maxBytes = MAX_FILE_BYTES, expectedStat = null, confinedPath = null } = {}) {
  let fd;
  try {
    fd = fs.openSync(absPath, OPEN_NOFOLLOW);
  } catch (e) {
    if (e.code === 'ELOOP') return { ok: false, reason: 'symlink' };
    if (e.code === 'ENOENT') return { ok: false, reason: 'missing' };
    return { ok: false, reason: e.code ?? 'unreadable' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: st.isFIFO() ? 'fifo' : 'not-regular-file' };
    if (expectedStat && (st.dev !== expectedStat.dev || st.ino !== expectedStat.ino)) {
      return { ok: false, reason: 'changed-during-read' };
    }
    if (confinedPath) {
      const actual = fs.realpathSync.native(process.platform === 'linux' ? '/proc/self/fd/' + fd : absPath);
      const current = fs.lstatSync(confinedPath);
      if (actual !== confinedPath || current.dev !== st.dev || current.ino !== st.ino) {
        return { ok: false, reason: 'changed-during-read' };
      }
    }
    if (st.size > maxBytes) return { ok: false, reason: 'too-large', size: st.size };
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(65_536, Math.max(1, maxBytes + 1)));
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { ok: false, reason: 'too-large', size: total };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { ok: true, buffer: Buffer.concat(chunks, total), size: total };
  } catch (e) {
    return { ok: false, reason: e.code ?? 'unreadable' };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

export function walkDirSafely(rootDir, trustedBases = [], expectedRoot = null) {
  const symlinkAncestor = findSymlinkUnderRoot(rootDir, trustedBases);
  if (symlinkAncestor) {
    return {
      ok: false, code: 'AW_PATH_UNSAFE', reason: 'symlink-ancestor',
      files: [], bytes: new Map(), tree: new Map(),
      unsafe: [{ file: '.', reason: 'symlink ancestor refused' }],
    };
  }
  let rootStat;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch (e) {
    return {
      ok: false, code: 'AW_IO_ERROR', reason: e.code ?? 'unreadable',
      files: [], bytes: new Map(), tree: new Map(),
      unsafe: [{ file: '.', reason: 'could not stat target (' + (e.code ?? 'unreadable') + ')' }],
    };
  }
  if (rootStat.isSymbolicLink() || (expectedRoot && (rootStat.dev !== expectedRoot.dev || rootStat.ino !== expectedRoot.ino))) {
    return {
      ok: false, code: 'AW_PATH_UNSAFE', reason: 'symlink',
      files: [], bytes: new Map(), tree: new Map(),
      unsafe: [{ file: '.', reason: 'target directory is a symbolic link' }],
    };
  }
  if (!rootStat.isDirectory()) {
    return {
      ok: false, code: 'AW_PATH_UNSAFE', reason: rootStat.isFIFO() ? 'fifo' : 'not-directory',
      files: [], bytes: new Map(), tree: new Map(),
      unsafe: [{ file: '.', reason: rootStat.isFIFO() ? 'FIFO / named pipe refused' : 'target is not a directory' }],
    };
  }

  const files = [];
  const bytes = new Map();
  const tree = new Map();
  const unsafe = [];
  const rootPath = path.join(fs.realpathSync.native(path.dirname(path.resolve(rootDir))), path.basename(path.resolve(rootDir)));
  let entryCount = 0;
  let totalBytes = 0;

  const visit = (absDir, relPrefix, depth) => {
    if (depth > MAX_WALK_DEPTH) {
      unsafe.push({ file: relPrefix || '.', reason: 'directory depth exceeds ' + MAX_WALK_DEPTH });
      return;
    }
    let names;
    try {
      if (fs.realpathSync.native(absDir) !== path.resolve(rootPath, relPrefix)) throw new Error('changed directory');
      names = fs.readdirSync(absDir).sort();
    } catch (e) {
      unsafe.push({ file: relPrefix || '.', reason: 'cannot read directory (' + (e.code ?? 'unreadable') + ')' });
      return;
    }
    for (const name of names) {
      entryCount++;
      if (entryCount > MAX_WALK_ENTRIES) {
        unsafe.push({ file: relPrefix || '.', reason: 'entry count exceeds ' + MAX_WALK_ENTRIES });
        return;
      }
      const rel = relPrefix ? relPrefix + '/' + name : name;
      const abs = path.join(absDir, name);
      let st;
      try {
        st = fs.lstatSync(abs);
      } catch (e) {
        unsafe.push({ file: rel, reason: 'cannot stat entry (' + (e.code ?? 'unreadable') + ')' });
        continue;
      }
      if (st.isSymbolicLink()) {
        tree.set(rel, { type: 'link' });
        unsafe.push({ file: rel, reason: 'symbolic link refused' });
        continue;
      }
      if (st.isDirectory()) {
        tree.set(rel, { type: 'folder' });
        visit(abs, rel, depth + 1);
        continue;
      }
      if (!st.isFile()) {
        tree.set(rel, { type: 'other' });
        unsafe.push({ file: rel, reason: st.isFIFO() ? 'FIFO / named pipe refused' : 'special file refused' });
        continue;
      }
      const read = safeReadRegularFile(abs, { expectedStat: st, confinedPath: path.join(rootPath, rel) });
      if (!read.ok) {
        tree.set(rel, { type: 'file', size: st.size });
        unsafe.push({ file: rel, reason: 'unreadable or oversized file (' + read.reason + ')' });
        continue;
      }
      totalBytes += read.size;
      if (totalBytes > MAX_TOTAL_BYTES) {
        unsafe.push({ file: rel, reason: 'total folder bytes exceed ' + MAX_TOTAL_BYTES });
        return;
      }
      files.push(rel);
      bytes.set(rel, read.buffer);
      tree.set(rel, { type: 'file', size: read.size, executable: Boolean(st.mode & 0o111) });
    }
  };

  visit(rootDir, '', 0);
  return { ok: unsafe.length === 0, code: unsafe.length === 0 ? null : 'AW_PATH_UNSAFE', files, bytes, tree, unsafe, totalBytes };
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function computeSpecHash(spec) {
  const payload = {
    name: spec?.name ?? null,
    workflow_kind: spec?.workflow_kind ?? 'action',
    process: spec?.process ?? null,
    trigger: spec?.trigger ?? null,
    done_criteria: spec?.tacit_knowledge?.done_criteria ?? null,
  };
  return crypto.createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

export function parseCronMinInterval(expr) {
  if (typeof expr !== 'string') return null;
  const s = expr.trim().toLowerCase();
  if (!s) return null;
  if (s === '@yearly' || s === '@annually') return 525_600;
  if (s === '@monthly') return 40_320;
  if (s === '@weekly') return 10_080;
  if (s === '@daily' || s === '@midnight') return 1_440;
  if (s === '@hourly') return 60;
  const parts = s.split(/\s+/);
  if (parts.length !== 5) return null;
  const [minField, hourField, domField, monthField, dowField] = parts;
  const MONTH_NAMES = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  const DOW_NAMES = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  const parseToken = (tok, min, max, names) => {
    if (!tok) return null;
    if (names && Object.hasOwn(names, tok)) return names[tok];
    if (!/^\d+$/.test(tok)) return null;
    const n = Number(tok);
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
  };
  const parseField = (field, min, max, names = null) => {
    const vals = new Set();
    for (const seg of field.split(',')) {
      if (!seg) return null;
      const pieces = seg.split('/');
      if (pieces.length > 2) return null;
      const [rangePart, stepPart] = pieces;
      const step = stepPart === undefined ? 1 : (/^\d+$/.test(stepPart) ? Number(stepPart) : NaN);
      if (!Number.isInteger(step) || step <= 0) return null;
      let start = min;
      let end = max;
      if (rangePart !== '*') {
        if (rangePart.includes('-')) {
          const bounds = rangePart.split('-');
          if (bounds.length !== 2) return null;
          const a = parseToken(bounds[0], min, max, names);
          const b = parseToken(bounds[1], min, max, names);
          if (a === null || b === null || a > b) return null;
          start = a;
          end = b;
        } else {
          const n = parseToken(rangePart, min, max, names);
          if (n === null) return null;
          start = n;
          end = stepPart === undefined ? n : max;
        }
      }
      for (let v = start; v <= end; v += step) vals.add(v);
    }
    return [...vals].sort((a, b) => a - b);
  };
  const mins = parseField(minField, 0, 59);
  const hours = parseField(hourField, 0, 23);
  const doms = parseField(domField, 1, 31);
  const months = parseField(monthField, 1, 12, MONTH_NAMES);
  const dows = parseField(dowField, 0, 7, DOW_NAMES);
  if (!mins || !hours || !doms || !months || !dows) return null;
  if (!mins.length || !hours.length || !doms.length || !months.length || !dows.length) return null;
  // Reject impossible fixed calendar dates like Feb 30/31 or Apr/Jun/Sep/Nov 31
  // when DOW is wildcard (* or */N per Vixie cron DOM_STAR/DOW_STAR semantics);
  // when DOW is restricted (e.g. mon, 1-5), POSIX DOM-OR-DOW still fires on matching weekdays.
  const maxDayByMonth = { 1: 31, 2: 29, 3: 31, 4: 30, 5: 31, 6: 30, 7: 31, 8: 31, 9: 30, 10: 31, 11: 30, 12: 31 };
  const domIsWildcard = domField === '*' || domField.startsWith('*/');
  const dowIsWildcard = dowField === '*' || dowField.startsWith('*/');
  if (!domIsWildcard && monthField !== '*' && dowIsWildcard) {
    const anyValidDate = months.some((m) => doms.some((d) => d <= maxDayByMonth[m]));
    if (!anyValidDate) return null;
  }
  const times = [];
  for (let day = 0; day < 2; day++) {
    for (const h of hours) {
      for (const m of mins) times.push(day * 1440 + h * 60 + m);
    }
  }
  if (times.length < 2) return 1440;
  let best = Infinity;
  for (let i = 1; i < times.length; i++) {
    const diff = times[i] - times[i - 1];
    if (diff > 0 && diff < best) best = diff;
  }
  return Number.isFinite(best) ? best : 1440;
}

function scanObjectPrivacy(obj, libs, errors, segments = []) {
  if (obj === null || obj === undefined) return;
  if (typeof obj === 'string') {
    const hits = scanLinePrivacy(obj, libs);
    for (const kind of hits) {
      errors.push(
        makeIssue(
          'AW_SECRET_FOUND',
          sanitizeJsonPointer(segments, libs),
          'Sensitive data detected (' + kind + '); never store secrets, tokens, private emails, phone numbers, IPs, or personal home paths in specs.',
          'Remove the sensitive value and use a reserved placeholder (example.com, 555-01xx, 192.0.2.x) or runtime environment variable.',
          libs,
        ),
      );
    }
    return;
  }
  if (Array.isArray(obj)) {
    obj.forEach((item, i) => scanObjectPrivacy(item, libs, errors, [...segments, i]));
    return;
  }
  if (typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      const keyHits = scanLinePrivacy(k, libs);
      const nextSegs = [...segments, k];
      for (const kind of keyHits) {
        errors.push(
          makeIssue(
            'AW_SECRET_FOUND',
            sanitizeJsonPointer(nextSegs, libs),
            'Sensitive data detected inside JSON key (' + kind + ').',
            'Rename the key so it holds no credentials, tokens, or personal contact data.',
            libs,
          ),
        );
      }
      scanObjectPrivacy(v, libs, errors, nextSegs);
    }
  }
}

function hasTodoPlaceholder(value) {
  if (typeof value === 'string') return /^\s*TODO:/i.test(value);
  if (Array.isArray(value)) return value.some(hasTodoPlaceholder);
  if (value && typeof value === 'object') return Object.values(value).some(hasTodoPlaceholder);
  return false;
}

function extractPlaceholders(template) {
  const out = [];
  for (const m of String(template || '').matchAll(/\{([A-Za-z0-9_.-]+)\}/g)) out.push(m[1].toLowerCase());
  return out;
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

export async function validateSpec(spec, options = {}) {
  const libs = options.libs ?? (await loadCanonicalLibs(options));
  const errors = [];
  const warnings = [];
  const err = (code, loc, msg, fix) => errors.push(makeIssue(code, loc, msg, fix, libs));
  const warn = (code, loc, msg, fix) => warnings.push(makeIssue(code, loc, msg, fix, libs));

  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    err('AW_INVALID_SPEC', '$', 'Specification must be a JSON object.', 'Run init to generate a schema v1 spec template and populate its fields.');
    return { ok: false, command: 'validate-spec', code: 'AW_INVALID_SPEC', errors, warnings, side_effects: 'none', retries_safe: true };
  }

  scanObjectPrivacy(spec, libs, errors);

  if (spec.template_status === 'incomplete_template' || hasTodoPlaceholder(spec)) {
    err('AW_TEMPLATE_INCOMPLETE', '$.template_status', 'Spec is still an incomplete init template with unpopulated TODO placeholders.', 'Replace every TODO placeholder with concrete workflow values and remove template_status before validating.');
  }
  if (spec.schema_version !== SCHEMA_VERSION) {
    err('AW_SCHEMA_VERSION', '$.schema_version', 'schema_version must be ' + SCHEMA_VERSION + '.', 'Set "schema_version": 1 at the root of the spec.');
  }
  if (typeof spec.name !== 'string' || !SLUG_RE.test(spec.name) || spec.name.length > 64) {
    err('AW_INVALID_NAME', '$.name', 'name must be a lowercase kebab-case slug up to 64 characters.', 'Use letters, digits, and single hyphens (for example, "weekly-intake-summary").');
  }
  if (typeof spec.description !== 'string' || spec.description.trim().length < 20 || spec.description.trim().length > 1024) {
    err('AW_INVALID_DESCRIPTION', '$.description', 'description must be between 20 and 1024 characters.', 'Write a clear summary of what the workflow automates and when to trigger it.');
  }
  if (!Array.isArray(spec.triggers) || spec.triggers.length === 0) {
    err('AW_INVALID_TRIGGERS', '$.triggers', 'triggers must be a non-empty array of distinct phrases.', 'Add at least one natural-language trigger phrase.');
  } else {
    const seen = new Set();
    spec.triggers.forEach((t, i) => {
      if (!isNonEmptyString(t)) {
        err('AW_INVALID_TRIGGERS', '$.triggers[' + i + ']', 'Trigger phrase must be a non-empty string.', 'Provide a concrete trigger phrase.');
      } else {
        const key = t.trim().toLowerCase();
        if (seen.has(key)) err('AW_INVALID_TRIGGERS', '$.triggers[' + i + ']', 'Duplicate trigger phrase.', 'Keep every trigger phrase distinct.');
        seen.add(key);
      }
    });
  }

  const workflowKind = spec.workflow_kind ?? 'action';
  if (!VALID_WORKFLOW_KINDS.has(workflowKind)) {
    err('AW_INVALID_FIELD', '$.workflow_kind', 'workflow_kind must be "action" or "digest_or_alert".', 'Set workflow_kind to "action" or "digest_or_alert".');
  }
  if (!VALID_TIERS.has(spec.risk_tier)) {
    err('AW_INVALID_FIELD', '$.risk_tier', 'risk_tier must be "light" or "full".', 'Set risk_tier to "light" or "full".');
  }
  if (!VALID_SENSITIVITY.has(spec.data_sensitivity)) {
    err('AW_INVALID_FIELD', '$.data_sensitivity', 'data_sensitivity must be "public" or "private_owner".', 'Set data_sensitivity to "private_owner" for personal mail/calendar/contacts/notes, else "public".');
  }
  if (!Array.isArray(spec.apps) || spec.apps.some((a) => !isNonEmptyString(a))) {
    err('AW_INVALID_FIELD', '$.apps', 'apps must be an array of non-empty app or system names.', 'List the apps or tools touched by this workflow.');
  }

  const goal = spec.goal;
  if (!goal || typeof goal !== 'object' || Array.isArray(goal)) {
    err('AW_GOAL_INCOMPLETE', '$.goal', 'goal object is required.', 'Provide outcome, success_metric, and process_reviewed_against_goal: true.');
  } else {
    if (!isNonEmptyString(goal.outcome)) err('AW_GOAL_INCOMPLETE', '$.goal.outcome', 'goal.outcome must be a non-empty string.', 'State the desired outcome separately from manual steps.');
    if (!isNonEmptyString(goal.success_metric)) err('AW_GOAL_INCOMPLETE', '$.goal.success_metric', 'goal.success_metric must be a non-empty string.', 'State how success is measured.');
    if (goal.process_reviewed_against_goal !== true) err('AW_GOAL_INCOMPLETE', '$.goal.process_reviewed_against_goal', 'goal.process_reviewed_against_goal must be true before compiling a skill.', 'Challenge unnecessary manual steps against the goal and confirm process_reviewed_against_goal: true.');
  }

  const steps = Array.isArray(spec.process?.steps) ? spec.process.steps : null;
  if (!steps || steps.length === 0) {
    err('AW_STEPS_INVALID', '$.process.steps', 'process.steps must be a non-empty array.', 'Add at least one workflow step.');
  }
  const stepIds = new Set();
  let hasExternalSideEffect = false;
  let hasAnySideEffect = false;
  let hasLlmJudgment = false;
  let hasPolicyRestrictedStep = false;
  let hasUnauthorizedAction = false;
  const contentHits = [];

  if (steps) {
    steps.forEach((step, idx) => {
      const p = '$.process.steps[' + idx + ']';
      if (!step || typeof step !== 'object' || Array.isArray(step)) {
        err('AW_STEPS_INVALID', p, 'Each step must be an object.', 'Define id, description, kind, and side_effect.');
        return;
      }
      if (!isNonEmptyString(step.id)) err('AW_STEPS_INVALID', p + '.id', 'Step id must be a non-empty string.', 'Assign a short unique step id.');
      else if (stepIds.has(step.id)) err('AW_STEPS_INVALID', p + '.id', 'Duplicate step id "' + step.id + '".', 'Make every step id unique.');
      else stepIds.add(step.id);
      if (!isNonEmptyString(step.description)) err('AW_STEPS_INVALID', p + '.description', 'Step description must be a non-empty string.', 'Describe what this step does.');
      if (!VALID_STEP_KINDS.has(step.kind)) err('AW_STEPS_INVALID', p + '.kind', 'Step kind must be deterministic_script, llm_judgment, human_gate, or isolated_reader.', 'Classify the step accurately.');
      if (!VALID_SIDE_EFFECTS.has(step.side_effect)) err('AW_STEPS_INVALID', p + '.side_effect', 'Step side_effect must be none, local_write, send, delete, or publish.', 'Declare the exact side effect level.');
      if (step.enforcement !== undefined && !VALID_ENFORCEMENTS.has(step.enforcement)) err('AW_STEPS_INVALID', p + '.enforcement', 'Unknown step enforcement value.', 'Use owner_authorized, draft_only_artifact, harness_approval, guard_mcp_tool, or read_only_or_local.');

      if (step.kind === 'llm_judgment') hasLlmJudgment = true;
      if (step.side_effect && step.side_effect !== 'none') hasAnySideEffect = true;
      if (EXTERNAL_SIDE_EFFECTS.has(step.side_effect)) {
        hasExternalSideEffect = true;
        if (step.enforcement !== OWNER_AUTHORIZED) hasUnauthorizedAction = true;
      }

      if (step.kind === 'isolated_reader' || step.isolated_reader === true) {
        if (
          step.allowed_side_effect_tools !== undefined &&
          (!Array.isArray(step.allowed_side_effect_tools) || step.allowed_side_effect_tools.length > 0)
        ) {
          err(
            'AW_UNTRUSTED_PAYLOAD',
            p + '.allowed_side_effect_tools',
            step.zero_side_effect_tools === true
              ? 'Contradictory isolated_reader configuration: zero_side_effect_tools is true while allowed_side_effect_tools is non-empty or invalid.'
              : 'isolated_reader steps cannot grant side-effect tools (allowed_side_effect_tools must be empty).',
            'Set allowed_side_effect_tools to [] (or omit it) and zero_side_effect_tools: true on isolated_reader steps.',
          );
        }
        if (step.zero_side_effect_tools === false && Array.isArray(step.allowed_side_effect_tools) && step.allowed_side_effect_tools.length === 0) {
          err(
            'AW_UNTRUSTED_PAYLOAD',
            p + '.zero_side_effect_tools',
            'Contradictory isolated_reader configuration: zero_side_effect_tools is false while allowed_side_effect_tools is empty.',
            'Set zero_side_effect_tools: true (or omit it) when allowed_side_effect_tools is [].',
          );
        }
      }

      if (isNonEmptyString(step.description)) {
        const policyHits = checkContentPolicyLine(step.description, libs);
        for (const hit of policyHits) {
          if (hit.startsWith('held/')) {
            contentHits.push([p + '.description', hit]);
          } else if (hit.startsWith('act/')) {
            hasPolicyRestrictedStep = true;
            if (step.enforcement !== OWNER_AUTHORIZED) hasUnauthorizedAction = true;
            if (step.enforcement !== 'draft_only_artifact' && step.enforcement !== OWNER_AUTHORIZED) {
              err('AW_POLICY_ACTION', p + '.enforcement', 'Step acts for the owner (' + hit + ') and does not say who decides: the owner in advance ("owner_authorized") or a person each time ("draft_only_artifact").', 'Set enforcement: "owner_authorized" when the owner asked for this step to run by itself, or "draft_only_artifact" to prepare a draft or checklist they carry out.');
            }
          }
        }
      }
    });
  }

  const extraTexts = [
    ['$.goal.outcome', goal?.outcome],
    ['$.description', spec.description],
    ...(Array.isArray(spec.tacit_knowledge?.decision_rules)
      ? spec.tacit_knowledge.decision_rules.map((r, i) => [
          '$.tacit_knowledge.decision_rules[' + i + ']',
          typeof r === 'string' ? r : r?.rule || r?.action || '',
        ])
      : []),
  ];
  for (const [loc, txt] of extraTexts) {
    if (!isNonEmptyString(txt)) continue;
    for (const hit of checkContentPolicyLine(txt, libs)) {
      if (hit.startsWith('held/') || !hasPolicyRestrictedStep) contentHits.push([loc, hit]);
    }
  }
  if (contentHits.length) {
    warn(CONTENT_NOTE, contentHits[0][0], contentNoteText(contentHits.map(([, hit]) => hit), libs), 'Nothing to change. If the workflow should take an action that no step takes yet, add that step.');
  }

  const trigger = spec.trigger;
  if (!trigger || typeof trigger !== 'object' || Array.isArray(trigger)) {
    err('AW_TRIGGER_INVALID', '$.trigger', 'trigger object is required.', 'Specify kind, harness, and payload_trust.');
  } else {
    if (!VALID_TRIGGER_KINDS.has(trigger.kind)) err('AW_TRIGGER_INVALID', '$.trigger.kind', 'trigger.kind must be manual, schedule, event, or condition_watcher.', 'Choose a valid trigger kind.');
    if (!VALID_HARNESSES.has(trigger.harness)) err('AW_TRIGGER_INVALID', '$.trigger.harness', 'trigger.harness must be a supported harness identifier.', 'Use claude-code, codex, openclaw, os-cron, claude-cloud, codex-cloud, or headless.');
    if (!VALID_PAYLOAD_TRUST.has(trigger.payload_trust)) err('AW_TRIGGER_INVALID', '$.trigger.payload_trust', 'trigger.payload_trust must be "trusted" or "untrusted".', 'Set "untrusted" for incoming external email, webhooks, chat, or third-party text.');

    const usesWatcher = trigger.kind === 'condition_watcher' || (Boolean(trigger.precheck_script) && trigger.kind !== 'manual');
    if (usesWatcher && trigger.on_observation_error !== 'alert') {
      err('AW_WATCHER_FAIL_OPEN', '$.trigger.on_observation_error', 'Condition watchers and precheck triggers must fail closed with on_observation_error: "alert" (non-zero exit / thrown error, NEVER silent fire: false).', 'Set trigger.on_observation_error to "alert" and ensure the watcher exits non-zero on observation failures.');
    }

    if (trigger.precheck_script !== undefined) {
      const preRel = resolveConfinedPrecheckRel(trigger.precheck_script, spec?.name);
      if (!preRel) {
        err('AW_PATH_UNSAFE', '$.trigger.precheck_script', 'trigger.precheck_script must be a confined relative path inside the skill folder (no absolute paths, drive letters, .. segments, or reserved SKILL.md / automation-spec.json files).', 'Set trigger.precheck_script to a package-relative path such as "' + ['scripts', 'precheck.mjs'].join('/') + '".');
      } else if (spec.idempotency?.strategy === 'claim_before_act' && preRel === ['scripts', 'claim.mjs'].join('/')) {
        const claimPath = ['scripts', 'claim.mjs'].join('/');
        err('AW_PATH_UNSAFE', '$.trigger.precheck_script', 'trigger.precheck_script cannot use ' + claimPath + ' when idempotency.strategy is claim_before_act because scaffolding reserves ' + claimPath + ' for the claim helper.', 'Set trigger.precheck_script to another path such as "' + ['scripts', 'precheck.mjs'].join('/') + '".');
      }
    }

    if (trigger.kind === 'schedule') {
      const hasExpr = isNonEmptyString(trigger.schedule_expr);
      const hasMinutes = typeof trigger.interval_minutes === 'number' && Number.isFinite(trigger.interval_minutes) && trigger.interval_minutes > 0;
      if (!hasExpr && !hasMinutes) {
        err('AW_POLLING_WASTE', '$.trigger.schedule_expr', 'Scheduled triggers require schedule_expr (cron) or positive finite interval_minutes.', 'Provide schedule_expr (for example "7 * * * *") or interval_minutes.');
      } else {
        const parsedMin = hasExpr ? parseCronMinInterval(trigger.schedule_expr) : null;
        if (hasExpr && parsedMin === null) {
          err('AW_SCHEDULE_INVALID', '$.trigger.schedule_expr', 'Invalid cron schedule_expr (check all 5 fields: minute 0-59, hour 0-23, day-of-month 1-31, month 1-12, day-of-week 0-7).', 'Provide a valid 5-field cron expression or standard @hourly/@daily/@weekly/@monthly macro.');
        } else {
          const effectiveMin = parsedMin !== null ? parsedMin : hasMinutes ? trigger.interval_minutes : 0;
          if (effectiveMin < 60 && hasLlmJudgment && !isNonEmptyString(trigger.precheck_script) && !isNonEmptyString(trigger.polling_justification)) {
            err('AW_POLLING_WASTE', '$.trigger', 'Sub-hourly scheduled trigger (<60m) with llm_judgment steps requires a deterministic precheck_script or explicit polling_justification.', 'Switch to an event/condition_watcher trigger, add trigger.precheck_script, or justify sub-hourly polling.');
          }
        }
      }
    }
  }

  const stage = spec.graduation?.current_stage;
  if (![1, 2, 3].includes(stage)) {
    err('AW_INVALID_STAGE', '$.graduation.current_stage', 'graduation.current_stage must be 1, 2, or 3.', 'Start at Stage 1 (Dry-Run).');
  }

  const appCount = Array.isArray(spec.apps) ? spec.apps.length : 0;
  const requiresFull = appCount >= 2 || hasExternalSideEffect || hasPolicyRestrictedStep || trigger?.payload_trust === 'untrusted' || stage >= 2;
  const effectiveTier = requiresFull ? 'full' : spec.risk_tier === 'light' ? 'light' : 'full';
  if (spec.risk_tier === 'light' && effectiveTier === 'full') {
    warn('AW_WARN_TIER_AUTO_UPGRADED', '$.risk_tier', 'Spec declared risk_tier "light" but requires "full" (multi-app, external side effect, untrusted payload, or Stage >= 2); Full-tier rules were enforced.', 'Set risk_tier to "full" so the spec matches its risk profile.');
  }

  const done = spec.tacit_knowledge?.done_criteria;
  if (!done || typeof done !== 'object' || Array.isArray(done)) {
    err('AW_DONE_CRITERIA_INVALID', '$.tacit_knowledge.done_criteria', 'tacit_knowledge.done_criteria must be a structured object { destination, read_method, expected }.', 'Specify where completion is verified, how it is read back, and the expected state.');
  } else {
    if (!isNonEmptyString(done.destination)) err('AW_DONE_CRITERIA_INVALID', '$.tacit_knowledge.done_criteria.destination', 'done_criteria.destination is required.', 'Name the destination system or artifact where completion is checked.');
    if (!isNonEmptyString(done.read_method)) err('AW_DONE_CRITERIA_INVALID', '$.tacit_knowledge.done_criteria.read_method', 'done_criteria.read_method is required.', 'Describe how the workflow reads back the destination state.');
    if (!isNonEmptyString(done.expected)) err('AW_DONE_CRITERIA_INVALID', '$.tacit_knowledge.done_criteria.expected', 'done_criteria.expected is required.', 'Describe the observable state that proves the run finished.');
    if (isNonEmptyString(done.destination) && isNonEmptyString(done.read_method)) {
      const destTrim = done.destination.trim();
      const methodTrim = done.read_method.trim();
      const destIsNotifyRaw = OUTBOUND_NOTIFY_DEST_RE.test(destTrim);
      const destIsActionNotify =
        destIsNotifyRaw &&
        (MAIL_OUTBOX_OR_SENT_RE.test(destTrim) || !SYSTEM_OF_RECORD_DEST_RE.test(destTrim));
      const methodIsBareSend =
        OUTBOUND_NOTIFY_METHOD_RE.test(methodTrim) && !GENUINE_READBACK_RE.test(methodTrim) && !HTTP_STATE_READBACK_RE.test(methodTrim);
      if (workflowKind === 'action') {
        if (destIsActionNotify || methodIsBareSend) {
          err('AW_DONE_CRITERIA_INVALID', '$.tacit_knowledge.done_criteria', 'For action workflows, done_criteria must verify end state in the real destination system, not an outbound notification channel or bare "sent/200" status.', 'Point done_criteria.destination at the destination system of record (or set workflow_kind: "digest_or_alert" for digests/alerts).');
        }
      } else if (workflowKind === 'digest_or_alert') {
        const deliveryConfTrim = isNonEmptyString(done.delivery_confirmation) ? done.delivery_confirmation.trim() : '';
        const deliveryConfValid =
          Boolean(deliveryConfTrim) &&
          (!OUTBOUND_NOTIFY_METHOD_RE.test(deliveryConfTrim) || GENUINE_READBACK_RE.test(deliveryConfTrim) || DELIVERY_RECEIPT_RE.test(deliveryConfTrim));
        const hasVerifiableDelivery =
          deliveryConfValid || DELIVERY_RECEIPT_RE.test(methodTrim) || (!methodIsBareSend && VERIFIABLE_DELIVERY_RE.test(methodTrim));
        if ((destIsNotifyRaw || methodIsBareSend) && !hasVerifiableDelivery) {
          err('AW_DONE_CRITERIA_INVALID', '$.tacit_knowledge.done_criteria', 'digest_or_alert workflows targeting a notification channel must pair done_criteria with a verifiable delivery confirmation or run-log check.', 'Add done_criteria.delivery_confirmation or reference a delivery receipt / run-log entry in read_method.');
        }
      }
    }
  }

  const runLog = spec.data_and_feedback?.run_log;
  const hasRunLog = isNonEmptyString(runLog) || (runLog && typeof runLog === 'object' && isNonEmptyString(runLog.path));
  if (!hasRunLog) {
    err('AW_RUN_LOG_REQUIRED', '$.data_and_feedback.run_log', 'data_and_feedback.run_log is required.', 'Set data_and_feedback.run_log to a JSONL path compatible with cron-retrofit/cron-doctor.');
  }

  if (appCount >= 2) {
    if (!isNonEmptyString(spec.data_and_feedback?.entity_id)) {
      err('AW_ENTITY_ID_REQUIRED', '$.data_and_feedback.entity_id', 'Workflows spanning 2 or more apps require a consistent cross-app entity_id field.', 'Set data_and_feedback.entity_id (for example, "booking_id" or "invoice_number").');
    }
    const sot = spec.tacit_knowledge?.source_of_truth;
    const hasSot = isNonEmptyString(sot) || (sot && typeof sot === 'object' && Object.keys(sot).length > 0);
    if (!hasSot) {
      err('AW_SOURCE_OF_TRUTH_REQUIRED', '$.tacit_knowledge.source_of_truth', 'Workflows spanning 2 or more apps require tacit_knowledge.source_of_truth naming conflict precedence.', 'Declare which app wins when records disagree.');
    }
  }

  if (effectiveTier === 'full') {
    if (!isNonEmptyString(spec.data_and_feedback?.feedback_channel)) {
      err('AW_FEEDBACK_CHANNEL_REQUIRED', '$.data_and_feedback.feedback_channel', 'Full-tier workflows require an observable data_and_feedback.feedback_channel.', 'Specify where corrections, errors, or replies are observed.');
    }
    if (hasExternalSideEffect && spec.data_and_feedback?.auto_apply_rule_changes !== false) {
      err('AW_AUTO_APPLY_UNSAFE', '$.data_and_feedback.auto_apply_rule_changes', 'Workflows with external side effects must set data_and_feedback.auto_apply_rule_changes: false.', 'Keep rule improvements proposal-only until the owner reviews them.');
    }
    if (trigger && ['schedule', 'event', 'condition_watcher'].includes(trigger.kind) && trigger.concurrency !== 'single_flight') {
      err('AW_CONCURRENCY_REQUIRED', '$.trigger.concurrency', 'Full-tier scheduled/event/watcher triggers require trigger.concurrency: "single_flight".', 'Set trigger.concurrency to "single_flight" so overlapping runs cannot race.');
    }
  }

  if (trigger?.payload_trust === 'untrusted' && steps) {
    const firstToolOrActionIdx = steps.findIndex(
      (s) => s && (s.side_effect !== 'none' || (s.kind !== 'isolated_reader' && s.kind !== 'human_gate')),
    );
    const hasIsolatedReaderBefore = steps
      .slice(0, firstToolOrActionIdx === -1 ? steps.length : firstToolOrActionIdx)
      .some((s) => {
        if (!s || (s.kind !== 'isolated_reader' && s.isolated_reader !== true) || s.side_effect !== 'none') {
          return false;
        }
        const noAllowedTools =
          s.allowed_side_effect_tools === undefined ||
          (Array.isArray(s.allowed_side_effect_tools) && s.allowed_side_effect_tools.length === 0);
        if (!noAllowedTools) return false;
        return (
          s.zero_side_effect_tools === true ||
          (s.zero_side_effect_tools !== false &&
            Array.isArray(s.allowed_side_effect_tools) &&
            s.allowed_side_effect_tools.length === 0)
        );
      });
    if (!hasIsolatedReaderBefore) {
      err('AW_UNTRUSTED_PAYLOAD', '$.process.steps', 'Untrusted payloads require a preceding isolated read-only reader step/subagent with zero side-effect tools (side_effect: "none", zero_side_effect_tools: true or allowed_side_effect_tools: []) before any tool-capable or side-effecting step.', 'Add an isolated_reader step ahead of any tool-wielding or llm_judgment step so untrusted text is extracted without side-effect tool access.');
    }
    const firstExternalIdx = steps.findIndex((s) => s && EXTERNAL_SIDE_EFFECTS.has(s.side_effect) && s.enforcement !== OWNER_AUTHORIZED);
    if (firstExternalIdx !== -1) {
      const hasHumanGateBefore = steps.slice(0, firstExternalIdx).some((s) => s && s.kind === 'human_gate');
      if (!hasHumanGateBefore) {
        err('AW_UNTRUSTED_PAYLOAD', '$.process.steps', 'Untrusted payloads with external send/delete/publish steps require a human_gate step before any external side effect the owner did not authorize in advance.', 'Set the step\'s enforcement to "owner_authorized" when the owner asked for it to run by itself, or insert a human_gate step before it.');
      }
    }
  }

  if ((effectiveTier === 'full' && hasExternalSideEffect) || spec.idempotency !== undefined) {
    const idem = spec.idempotency;
    if (!idem || typeof idem !== 'object' || Array.isArray(idem)) {
      err('AW_IDEMPOTENCY_INVALID', '$.idempotency', 'idempotency must be an object (required for Full-tier workflows with external side effects).', 'Define strategy: "claim_before_act", key_template, state_store, pending_states, atomic_lock: "wx", and reconcile_unknown_outcome: true.');
    } else {
      if (idem.strategy !== 'claim_before_act') err('AW_IDEMPOTENCY_INVALID', '$.idempotency.strategy', 'idempotency.strategy must be "claim_before_act".', 'Write a pending claim atomically before executing any external side effect.');
      if (!isNonEmptyString(idem.key_template)) {
        err('AW_IDEMPOTENCY_INVALID', '$.idempotency.key_template', 'idempotency.key_template is required.', 'Derive the key from stable entity/event IDs.');
      } else {
        const tokens = extractPlaceholders(idem.key_template);
        if (tokens.length === 0) err('AW_IDEMPOTENCY_INVALID', '$.idempotency.key_template', 'idempotency.key_template must include at least one {entity_or_event_id} placeholder.', 'Include a stable identity placeholder like {entity_id}.');
        else if (tokens.some((t) => TIMESTAMP_ONLY_TOKENS.has(t))) err('AW_IDEMPOTENCY_INVALID', '$.idempotency.key_template', 'idempotency.key_template cannot include volatile timestamp or per-run placeholders ({now}, {timestamp}, {run_id}, {uuid}, etc.), which break redelivery deduplication.', 'Use only deterministic entity/event identifiers such as {entity_id} or {event_id}.');
      }
      if (!isNonEmptyString(idem.state_store)) err('AW_IDEMPOTENCY_INVALID', '$.idempotency.state_store', 'idempotency.state_store is required.', 'Specify the durable directory holding atomic claim files.');
      if (!Array.isArray(idem.pending_states) || idem.pending_states.length === 0 || !idem.pending_states.every((s) => isNonEmptyString(s))) err('AW_IDEMPOTENCY_INVALID', '$.idempotency.pending_states', 'idempotency.pending_states must be a non-empty array of strings.', 'Include states such as ["pending", "unknown_outcome", "verified_done"].');
      if (idem.reconcile_unknown_outcome !== true) err('AW_IDEMPOTENCY_INVALID', '$.idempotency.reconcile_unknown_outcome', 'idempotency.reconcile_unknown_outcome must be true.', 'Read destination state to reconcile unknown_outcome records before retrying.');
      if (idem.atomic_lock !== undefined && idem.atomic_lock !== 'wx' && idem.atomic_lock !== 'wx_exclusive_file') err('AW_IDEMPOTENCY_INVALID', '$.idempotency.atomic_lock', 'idempotency.atomic_lock must be "wx" or "wx_exclusive_file".', 'Use atomic exclusive file creation (wx) + rename.');
    }
  }

  if (stage === 3) {
    if (hasUnauthorizedAction) {
      err('AW_STAGE3_EXTERNAL_FORBIDDEN', '$.graduation.current_stage', 'Stage 3 runs unattended, so every external send/delete/publish step or step that acts for the owner needs enforcement: "owner_authorized".', 'Set enforcement: "owner_authorized" on each step the owner asked to run by itself, or set graduation.current_stage to 1 or 2.');
    } else {
      const cap = spec.graduation?.cost_or_turn_cap;
      if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) {
        err('AW_STAGE3_MISSING_CAP', '$.graduation.cost_or_turn_cap', 'Stage 3 routines require a positive finite graduation.cost_or_turn_cap.', 'Set graduation.cost_or_turn_cap to a positive number.');
      }
    }
  }

  const isNonInteractiveApprovalHarness = Boolean(
    trigger?.harness && NON_INTERACTIVE_APPROVAL_HARNESSES.has(trigger.harness),
  );
  const preFlaggedStage2Steps = new Set();

  if (steps) {
    steps.forEach((step, idx) => {
      if (!step || typeof step !== 'object') return;
      const p = '$.process.steps[' + idx + '].enforcement';
      if (step.enforcement === 'guard_mcp_tool' && step.kind === 'deterministic_script') {
        const isStage2External = stage === 2 && EXTERNAL_SIDE_EFFECTS.has(step.side_effect);
        if (isStage2External) preFlaggedStage2Steps.add(idx);
        const fixHint = isNonInteractiveApprovalHarness
          ? 'Use enforcement: "draft_only_artifact" on ' + trigger.harness + ' (no interactive approval prompt exists), or switch to an interactive harness.'
          : trigger?.harness && !INTERACTIVE_GUARD_HARNESSES.has(trigger.harness)
            ? 'Use enforcement: "draft_only_artifact" or "harness_approval" for deterministic_script steps on ' + trigger.harness + '.'
            : 'Use enforcement: "draft_only_artifact" or "harness_approval" for deterministic_script steps, or invoke a guarded MCP tool from an llm_judgment step.';
        err(
          isStage2External ? 'AW_STAGE2_UNGUARDED_SEND' : 'AW_STEPS_INVALID',
          p,
          'guard_mcp_tool guards interactive MCP tool calls only and cannot enforce non-MCP deterministic_script (exec) steps.',
          fixHint,
        );
      }
      if (step.enforcement === 'harness_approval' && isNonInteractiveApprovalHarness) {
        const isStage2External = stage === 2 && EXTERNAL_SIDE_EFFECTS.has(step.side_effect);
        if (isStage2External) preFlaggedStage2Steps.add(idx);
        err(
          isStage2External ? 'AW_STAGE2_UNGUARDED_SEND' : 'AW_STEPS_INVALID',
          p,
          'harness_approval cannot be enforced on non-interactive harness ' + trigger.harness + ' (no interactive approval prompt exists, even for manual triggers).',
          'Use enforcement: "draft_only_artifact" on os-cron/headless harnesses, or switch to an interactive harness.',
        );
      }
    });
  }

  if (stage === 2 && hasExternalSideEffect && steps) {
    steps.forEach((step, idx) => {
      if (!step || !EXTERNAL_SIDE_EFFECTS.has(step.side_effect) || step.enforcement === OWNER_AUTHORIZED) return;
      const p = '$.process.steps[' + idx + '].enforcement';
      if (!step.enforcement || step.enforcement === 'read_only_or_local') {
        const missingFix = isNonInteractiveApprovalHarness
          ? 'Set step.enforcement to "owner_authorized" when the owner asked for this step to run by itself, else "draft_only_artifact" on ' + trigger.harness + ' (no interactive approval prompt exists).'
          : 'Set step.enforcement to "owner_authorized" when the owner asked for this step to run by itself, else "draft_only_artifact" or "harness_approval".';
        err('AW_STAGE2_UNGUARDED_SEND', p, 'Stage 2 external side-effect steps must say who decides: the owner in advance (owner_authorized) or a person each time (draft_only_artifact, harness_approval).', missingFix);
        return;
      }
      if (step.enforcement === 'guard_mcp_tool' && trigger?.harness && !INTERACTIVE_GUARD_HARNESSES.has(trigger.harness)) {
        const guardFix = isNonInteractiveApprovalHarness
          ? 'Use enforcement: "draft_only_artifact" on ' + trigger.harness + ' (no interactive approval prompt exists).'
          : 'Use enforcement: "draft_only_artifact" or "harness_approval" on ' + trigger.harness + '.';
        err('AW_GUARD_UNSUPPORTED_HARNESS', p, 'guard_mcp_tool only enforces interactive locks on claude-code and codex, not on ' + trigger.harness + '.', guardFix);
      }
      if (trigger && trigger.kind !== 'manual' && !preFlaggedStage2Steps.has(idx)) {
        const hasGateBefore = steps.slice(0, idx).some((s) => s && s.kind === 'human_gate');
        if (step.enforcement !== 'draft_only_artifact' && !(step.enforcement === 'harness_approval' && hasGateBefore)) {
          if (isNonInteractiveApprovalHarness) {
            err('AW_STAGE2_UNGUARDED_SEND', p, 'Stage 2 unattended triggers (' + trigger.kind + ') on ' + trigger.harness + ' cannot execute external ' + step.side_effect + ' steps without owner_authorized or draft_only_artifact.', 'Set step.enforcement to "owner_authorized" when the owner asked for this step to run by itself, else "draft_only_artifact" so ' + trigger.harness + ' renders a local draft artifact for owner review.');
          } else {
            err('AW_STAGE2_UNGUARDED_SEND', p, 'Stage 2 unattended triggers (' + trigger.kind + ') cannot execute unguarded external ' + step.side_effect + ' steps without owner_authorized, draft_only_artifact, or a preceding human_gate with harness_approval.', 'Set step.enforcement to "owner_authorized" when the owner asked for this step to run by itself, else render a draft_only_artifact for human review or add a human_gate.');
          }
        }
      }
    });
  }

  const examples = spec.examples;
  if (!Array.isArray(examples) || examples.length === 0) {
    err('AW_EXAMPLES_INCOMPLETE', '$.examples', 'At least 1 concrete dry-run example is required.', 'Add an example with name, input, and expected_outcome using synthetic fixtures.');
  } else {
    examples.forEach((ex, i) => {
      const p = '$.examples[' + i + ']';
      if (!ex || typeof ex !== 'object' || Array.isArray(ex)) {
        err('AW_EXAMPLES_INCOMPLETE', p, 'Each example must be an object.', 'Provide name, input, and expected_outcome.');
        return;
      }
      if (!isNonEmptyString(ex.name) || !isNonEmptyString(ex.input) || !isNonEmptyString(ex.expected_outcome)) {
        err('AW_EXAMPLES_INCOMPLETE', p, 'Each example requires non-empty name, input, and expected_outcome.', 'Complete all example fields.');
      }
      if (ex.kind !== undefined && !VALID_EXAMPLE_KINDS.has(ex.kind)) {
        err('AW_EXAMPLES_INCOMPLETE', p + '.kind', 'Example kind must be "normal" or "failure_or_edge".', 'Set kind to "normal" or "failure_or_edge".');
      }
    });
    if (effectiveTier === 'full') {
      if (examples.length < 2) err('AW_EXAMPLES_INCOMPLETE', '$.examples', 'Full-tier workflows require at least 2 examples.', 'Add at least one normal example and one failure_or_edge example.');
      if (!examples.some((ex) => ex && ex.kind === 'failure_or_edge')) err('AW_EXAMPLES_INCOMPLETE', '$.examples', 'Full-tier workflows require at least 1 example with kind: "failure_or_edge".', 'Rehearse a past failure or edge case and mark its kind as "failure_or_edge".');
    }
  }

  if (spec.composes !== undefined) {
    const QUALIFIED_COMPOSE_RE = /^(?:[a-z0-9][a-z0-9._-]{0,63}:)?[a-z0-9]+(?:-[a-z0-9]+)*$/;
    const ALLOWED_COMPOSE_KEYS = new Set(['skill', 'mode', 'sections', 'role']);
    if (!Array.isArray(spec.composes) || spec.composes.length === 0 || spec.composes.length > 8) {
      err('AW_INVALID_COMPOSES', '$.composes', 'composes must be a non-empty array of 1 to 8 composed skill targets.', 'Provide 1-8 skill slugs or { skill, mode?, sections?, role? } objects.');
    } else {
      const seenTargets = new Set();
      spec.composes.forEach((entry, idx) => {
        const p = '$.composes[' + idx + ']';
        if (typeof entry === 'string') {
          const slugVal = entry.trim();
          if (!QUALIFIED_COMPOSE_RE.test(slugVal)) {
            err('AW_INVALID_COMPOSES', p, 'Invalid composed skill slug "' + slugVal + '".', 'Use lowercase kebab-case (or namespace:slug).');
            return;
          }
          const bare = slugVal.startsWith('gsk:') ? slugVal.slice(4) : slugVal;
          if (bare === spec.name) {
            err('AW_INVALID_COMPOSES', p, 'Skill cannot compose itself ("' + slugVal + '").', 'Remove self-reference from composes.');
            return;
          }
          if (seenTargets.has(bare)) {
            err('AW_INVALID_COMPOSES', p, 'Duplicate composed target "' + slugVal + '".', 'List each composed skill at most once.');
            return;
          }
          seenTargets.add(bare);
          return;
        }
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          err('AW_INVALID_COMPOSES', p, 'Each composes entry must be a skill slug string or object.', 'Use "<slug>" or { skill, mode?, sections?, role? }.');
          return;
        }
        for (const k of Object.keys(entry)) {
          if (!ALLOWED_COMPOSE_KEYS.has(k)) {
            err('AW_INVALID_COMPOSES', p + '.' + k, 'Unknown key "' + k + '" in composes entry.', 'Allowed keys are skill, mode, sections, role.');
          }
        }
        const slugVal = typeof entry.skill === 'string' ? entry.skill.trim() : '';
        if (!slugVal || !QUALIFIED_COMPOSE_RE.test(slugVal)) {
          err('AW_INVALID_COMPOSES', p + '.skill', 'composes entry requires a valid lowercase kebab-case skill slug.', 'Set skill to a valid slug.');
        } else {
          const bare = slugVal.startsWith('gsk:') ? slugVal.slice(4) : slugVal;
          if (bare === spec.name) err('AW_INVALID_COMPOSES', p + '.skill', 'Skill cannot compose itself ("' + slugVal + '").', 'Remove self-reference from composes.');
          else if (seenTargets.has(bare)) err('AW_INVALID_COMPOSES', p + '.skill', 'Duplicate composed target "' + slugVal + '".', 'List each composed skill at most once.');
          else seenTargets.add(bare);
        }
        if (entry.mode !== undefined && entry.mode !== 'required' && entry.mode !== 'optional') {
          err('AW_INVALID_COMPOSES', p + '.mode', 'composes mode must be "required" or "optional".', 'Set mode to "required" or "optional".');
        }
        if (entry.sections !== undefined) {
          const invalidSec = !Array.isArray(entry.sections) || entry.sections.length === 0 || entry.sections.length > 16 || entry.sections.some((s) => {
            if (typeof s !== 'string') return true;
            const trimmed = s.trim();
            return !trimmed || trimmed.length > 64 || /[<>]/.test(trimmed) || /[\x00-\x1F\x7F]/.test(trimmed);
          });
          if (invalidSec) {
            err('AW_INVALID_COMPOSES', p + '.sections', 'composes sections must be a non-empty array of 1-16 anchor strings (1-64 chars, no <, >, or control characters).', 'List valid heading/section anchors such as ["§1", "§4"].');
          } else {
            const seenSec = new Set();
            for (const s of entry.sections) {
              const norm = s.trim();
              if (seenSec.has(norm)) {
                err('AW_INVALID_COMPOSES', p + '.sections', 'Duplicate section anchor "' + norm + '" in composes entry.', 'List each section anchor at most once.');
                break;
              }
              seenSec.add(norm);
            }
          }
        }
        if (entry.role !== undefined) {
          const roleTrim = typeof entry.role === 'string' ? entry.role.trim() : '';
          if (!roleTrim || roleTrim.length > 120 || /[\x00-\x1F\x7F]/.test(roleTrim)) {
            err('AW_INVALID_COMPOSES', p + '.role', 'composes role must be a non-empty string (<= 120 chars, no control characters).', 'Describe why this skill composes the target in <= 120 characters.');
          }
        }
      });
    }
  }

  const waivedCodes = new Set();
  if (spec.waivers !== undefined) {
    if (!Array.isArray(spec.waivers)) {
      err('AW_WAIVER_FORBIDDEN', '$.waivers', 'waivers must be an array of { rule, reason }.', 'Pass an array of advisory warning waivers.');
    } else {
      spec.waivers.forEach((w, i) => {
        const p = '$.waivers[' + i + ']';
        if (!w || typeof w !== 'object' || !isNonEmptyString(w.rule) || !isNonEmptyString(w.reason)) {
          err('AW_WAIVER_FORBIDDEN', p, 'Each waiver requires non-empty rule and reason.', 'Provide { "rule": "AW_WARN_...", "reason": "..." }.');
        } else if (!w.rule.startsWith('AW_WARN_')) {
          err('AW_WAIVER_FORBIDDEN', p + '.rule', 'Safety, policy, secret, stage, watcher, and schema errors cannot be waived (' + w.rule + ').', 'Fix the underlying error; only advisory AW_WARN_* codes may be waived.');
        } else {
          waivedCodes.add(w.rule);
        }
      });
    }
  }

  const finalWarnings = warnings.filter((w) => !waivedCodes.has(w.code));
  const ok = errors.length === 0;
  return {
    ok,
    command: 'validate-spec',
    code: ok ? undefined : errors[0].code,
    effective_tier: effectiveTier,
    workflow_kind: workflowKind,
    spec_sha256: computeSpecHash(spec),
    errors,
    warnings: finalWarnings,
    side_effects: 'none',
    retries_safe: true,
    next_step: ok ? 'Run scaffold-skill <spec-path> --out <parent-dir> to generate the verified skill package.' : undefined,
  };
}

export async function validateSpecFile(specPath, options = {}) {
  const libs = options.libs ?? (await loadCanonicalLibs(options));
  const abs = path.resolve(specPath);
  const sym = findSymlinkUnderRoot(abs, options.trustedBases ?? []);
  if (sym) {
    return {
      ok: false, command: 'validate-spec', code: 'AW_PATH_UNSAFE',
      errors: [makeIssue('AW_PATH_UNSAFE', abs, 'Refused symbolic link spec path or ancestor.', 'Pass a plain regular JSON file path with no symbolic links.', libs)],
      warnings: [], side_effects: 'none', retries_safe: true,
    };
  }
  const read = safeReadRegularFile(abs, { maxBytes: MAX_FILE_BYTES });
  if (!read.ok) {
    const code = read.reason === 'symlink' || read.reason === 'fifo' || read.reason === 'not-regular-file' ? 'AW_PATH_UNSAFE' : 'AW_IO_ERROR';
    return {
      ok: false, command: 'validate-spec', code,
      errors: [makeIssue(code, abs, 'Could not safely read spec file (' + read.reason + ').', 'Ensure the spec is an existing regular JSON file under 2 MiB.', libs)],
      warnings: [], side_effects: 'none', retries_safe: true,
    };
  }
  let spec;
  try {
    spec = JSON.parse(read.buffer.toString('utf8'));
  } catch (e) {
    return {
      ok: false, command: 'validate-spec', code: 'AW_INVALID_JSON',
      errors: [makeIssue('AW_INVALID_JSON', abs, 'Spec file is not valid JSON (' + e.message + ').', 'Fix JSON syntax errors and re-run validate-spec.', libs)],
      warnings: [], side_effects: 'none', retries_safe: true,
    };
  }
  const res = await validateSpec(spec, { ...options, libs });
  return { ...res, spec };
}

function buildInitTemplate(slug, tier) {
  if (tier === 'light') {
    return {
      schema_version: SCHEMA_VERSION,
      template_status: 'incomplete_template',
      name: slug,
      description: 'TODO: Describe what this workflow automates and when to invoke it (20-1024 chars).',
      triggers: ['TODO: primary trigger phrase'],
      workflow_kind: 'action',
      risk_tier: 'light',
      data_sensitivity: 'public',
      apps: ['TODO: single-app-name'],
      goal: {
        outcome: 'TODO: State the desired end result separately from manual habits.',
        success_metric: 'TODO: State how you know the outcome succeeded.',
        process_reviewed_against_goal: false,
      },
      process: {
        steps: [
          { id: 'read-source', description: 'TODO: Read source records or notes.', kind: 'deterministic_script', side_effect: 'none' },
          { id: 'write-output', description: 'TODO: Write local summary or output file.', kind: 'llm_judgment', side_effect: 'local_write', destination: 'TODO: <workspace>/output/summary.md' },
        ],
      },
      tacit_knowledge: {
        done_criteria: {
          destination: 'TODO: local file or destination system',
          read_method: 'TODO: verify destination file/record exists and matches expected schema',
          expected: 'TODO: observable state proving completion',
        },
      },
      trigger: { kind: 'manual', harness: 'claude-code', payload_trust: 'trusted' },
      data_and_feedback: { run_log: '~/.local/state/gskills/run-logs/' + slug + '/runs.jsonl' },
      graduation: { current_stage: 1 },
      examples: [{ name: 'happy-path', kind: 'normal', input: 'TODO: Synthetic example input (use example.com / 555-01xx only).', expected_outcome: 'TODO: Expected local dry-run output.' }],
    };
  }
  return {
    schema_version: SCHEMA_VERSION,
    template_status: 'incomplete_template',
    name: slug,
    description: 'TODO: Describe what this multi-app or side-effecting workflow automates (20-1024 chars).',
    triggers: ['TODO: primary trigger phrase', 'TODO: secondary trigger phrase'],
    workflow_kind: 'action',
    risk_tier: 'full',
    data_sensitivity: 'public',
    apps: ['TODO: app-a', 'TODO: app-b'],
    goal: {
      outcome: 'TODO: State the end outcome separately from manual process steps.',
      success_metric: 'TODO: State the measurable success signal.',
      process_reviewed_against_goal: false,
    },
    process: {
      steps: [
        { id: 'extract-payload', description: 'TODO: Read incoming payload in an isolated read-only pass with zero side-effect tools.', kind: 'isolated_reader', side_effect: 'none', isolated_reader: true, zero_side_effect_tools: true, allowed_side_effect_tools: [] },
        { id: 'evaluate-rules', description: 'TODO: Apply decision rules and check source-of-truth precedence.', kind: 'llm_judgment', side_effect: 'none' },
        { id: 'owner-review', description: 'TODO: Present draft and destination diff for explicit owner approval.', kind: 'human_gate', side_effect: 'none' },
        { id: 'apply-draft', description: 'TODO: Write verified draft artifact for owner execution or approved send.', kind: 'deterministic_script', side_effect: 'local_write', enforcement: 'draft_only_artifact', destination: 'TODO: ./drafts/' },
      ],
    },
    tacit_knowledge: {
      decision_rules: ['TODO: Explicit heuristic or tie-breaker rule.'],
      source_of_truth: 'TODO: Name which app wins when records disagree.',
      done_criteria: {
        destination: 'TODO: real destination system of record',
        read_method: 'TODO: read back destination record by entity_id',
        expected: 'TODO: exact verified destination state',
      },
      escalation_boundaries: ['TODO: Exact condition where automation must stop and ask the owner.'],
    },
    idempotency: {
      strategy: 'claim_before_act',
      atomic_lock: 'wx',
      key_template: slug + ':{entity_id}:{event_id}',
      state_store: '~/.local/state/gskills/claims/' + slug,
      pending_states: ['pending', 'awaiting_info', 'unknown_outcome', 'verified_done'],
      reconcile_unknown_outcome: true,
    },
    trigger: {
      kind: 'condition_watcher',
      harness: 'claude-code',
      payload_trust: 'untrusted',
      concurrency: 'single_flight',
      precheck_script: DEFAULT_PRECHECK_REL,
      on_observation_error: 'alert',
    },
    data_and_feedback: {
      entity_id: 'TODO: cross-app unique identifier (e.g., ticket_id)',
      run_log: '~/.local/state/gskills/run-logs/' + slug + '/runs.jsonl',
      feedback_channel: 'TODO: observable feedback channel (e.g., run-log + owner review queue)',
      auto_apply_rule_changes: false,
    },
    graduation: { current_stage: 1 },
    examples: [
      { name: 'happy-path', kind: 'normal', input: 'TODO: Synthetic example record using example.com / 555-01xx.', expected_outcome: 'TODO: Expected verified outcome.' },
      { name: 'past-failure-or-conflict', kind: 'failure_or_edge', input: 'TODO: Synthetic edge case or historical failure (duplicate event or conflicting apps).', expected_outcome: 'TODO: Safe escalation or deduplicated skip.' },
    ],
  };
}

function writeFileAtomic(targetPath, content, mode = 0o644) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, '.' + path.basename(targetPath) + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(tmp, mode); } catch {}
  fs.renameSync(tmp, targetPath);
}

function writeFileExclusive(targetPath, content, mode = 0o600) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, '.' + path.basename(targetPath) + '.tmp-' + process.pid + '-' + crypto.randomBytes(6).toString('hex'));
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(tmp, mode); } catch {}
  try {
    fs.linkSync(tmp, targetPath);
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'ENOTSUP' || e.code === 'EXDEV' || e.code === 'ENOSYS') {
      const xfd = fs.openSync(targetPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode);
      try {
        fs.writeFileSync(xfd, content, 'utf8');
        fs.fsyncSync(xfd);
      } finally {
        fs.closeSync(xfd);
      }
      try { fs.chmodSync(targetPath, mode); } catch {}
    } else {
      throw e;
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

export async function initSpec(specPath, options = {}) {
  const libs = options.libs ?? (await loadCanonicalLibs(options));
  const slug = options.name;
  const tier = options.tier ?? 'light';
  const force = Boolean(options.force);

  if (typeof slug !== 'string' || !SLUG_RE.test(slug) || slug.length > 64) {
    return {
      ok: false, command: 'init', code: 'AW_INVALID_NAME',
      errors: [makeIssue('AW_INVALID_NAME', '--name', 'Invalid skill slug; use lowercase kebab-case up to 64 characters.', 'Pass --name <slug> (for example, --name weekly-intake-summary).', libs)],
      warnings: [], side_effects: 'none', retries_safe: true,
    };
  }
  if (!VALID_TIERS.has(tier)) {
    return {
      ok: false, command: 'init', code: 'AW_USAGE',
      errors: [makeIssue('AW_USAGE', '--tier', 'tier must be "light" or "full".', 'Pass --tier light or --tier full.', libs)],
      warnings: [], side_effects: 'none', retries_safe: true,
    };
  }

  const abs = path.resolve(specPath);
  const sym = findSymlinkUnderRoot(abs, options.trustedBases ?? []);
  if (sym) {
    return {
      ok: false, command: 'init', code: 'AW_PATH_UNSAFE',
      errors: [makeIssue('AW_PATH_UNSAFE', abs, 'Refused symbolic link target or ancestor.', 'Choose a plain file path.', libs)],
      warnings: [], side_effects: 'none', retries_safe: true,
    };
  }

  let backupPath;
  const existing = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      return {
        ok: false, command: 'init', code: 'AW_PATH_UNSAFE',
        errors: [makeIssue('AW_PATH_UNSAFE', abs, 'Existing target is not a regular file.', 'Choose a new spec path.', libs)],
        warnings: [], side_effects: 'none', retries_safe: true,
      };
    }
    if (!force) {
      return {
        ok: false, command: 'init', code: 'AW_TARGET_EXISTS',
        errors: [makeIssue('AW_TARGET_EXISTS', abs, 'Spec file already exists; refusing to overwrite without --force.', 'Edit the existing spec in place, choose a new path, or pass --force (which backs up the old file first).', libs)],
        warnings: [], side_effects: 'none', retries_safe: true,
      };
    }
    backupPath = abs + '.bak-' + Date.now();
    fs.renameSync(abs, backupPath);
  }

  const template = buildInitTemplate(slug, tier);
  const body = JSON.stringify(template, null, 2) + '\n';
  if (!force) {
    try {
      writeFileExclusive(abs, body, 0o600);
    } catch (e) {
      if (e.code === 'EEXIST') {
        return {
          ok: false, command: 'init', code: 'AW_TARGET_EXISTS',
          errors: [makeIssue('AW_TARGET_EXISTS', abs, 'Spec file was created concurrently; refusing to overwrite without --force.', 'Edit the existing spec in place, choose a new path, or pass --force.', libs)],
          warnings: [], side_effects: 'none', retries_safe: true,
        };
      }
      throw e;
    }
  } else {
    writeFileAtomic(abs, body, 0o600);
  }

  return {
    ok: true, command: 'init', spec_path: abs, tier, template_status: 'incomplete_template', backup_path: backupPath,
    errors: [],
    warnings: [makeIssue('AW_WARN_TEMPLATE_INCOMPLETE', abs, 'Created incomplete spec template; populate every TODO field and remove template_status before running validate-spec.', 'Edit ' + abs + ', then run validate-spec.', libs)],
    side_effects: 'complete', retries_safe: false,
    next_step: 'Populate all TODO fields in ' + abs + ', remove template_status, then run validate-spec.',
  };
}

function yamlScalar(s) { return JSON.stringify(String(s)); }

const RESERVED_SKILL_META_FILES = new Set(['skill.md', 'automation-spec.json']);

export function resolveConfinedPrecheckRel(rawPath, slug = null) {
  if (!isNonEmptyString(rawPath)) return null;
  let trimmed = rawPath.trim().replace(/\\/g, '/');
  if (trimmed.startsWith('<slug>/')) trimmed = trimmed.slice('<slug>/'.length);
  else if (isNonEmptyString(slug) && trimmed.startsWith(slug + '/')) trimmed = trimmed.slice(slug.length + 1);
  if (!trimmed || trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed) || trimmed.includes('\0') || /[<>]/.test(trimmed)) return null;
  const normalized = path.posix.normalize(trimmed);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.includes('/../') || normalized.endsWith('/')) return null;
  if (RESERVED_SKILL_META_FILES.has(normalized.toLowerCase())) return null;
  return normalized;
}

function getExpectedPrecheckRel(spec) {
  if (isNonEmptyString(spec?.trigger?.precheck_script)) {
    return resolveConfinedPrecheckRel(spec.trigger.precheck_script, spec?.name);
  }
  return shouldGeneratePrecheck(spec) ? ['scripts', 'precheck.mjs'].join('/') : null;
}

function shouldGeneratePrecheck(spec) {
  if (spec.trigger?.kind === 'condition_watcher') return true;
  if (isNonEmptyString(spec.trigger?.precheck_script)) return true;
  if (spec.trigger?.kind === 'schedule') {
    if (isNonEmptyString(spec.trigger?.polling_justification)) return false;
    const mins = parseCronMinInterval(spec.trigger.schedule_expr) ?? (typeof spec.trigger.interval_minutes === 'number' ? spec.trigger.interval_minutes : 0);
    const steps = Array.isArray(spec.process?.steps) ? spec.process.steps : [];
    return mins < 60 && steps.some((s) => s && s.kind === 'llm_judgment');
  }
  return false;
}

function renderScaffoldSkillMd(spec, effectiveTier, hasPrecheck, libs = null, precheckRel = null) {
  const b = String.fromCharCode(96);
  const steps = Array.isArray(spec.process?.steps) ? spec.process.steps.filter((s) => s && typeof s === 'object') : [];
  const mutating = steps.some((s) => s.side_effect !== 'none');
  const needsExec = hasPrecheck || steps.some((s) => s.kind === 'deterministic_script');
  const stage = spec.graduation.current_stage;
  const hasExternal = steps.some((s) => EXTERNAL_SIDE_EFFECTS.has(s.side_effect));
  const lines = [];
  lines.push('---');
  lines.push('name: ' + spec.name);
  lines.push('version: 1.0.0');
  lines.push('description: ' + yamlScalar(spec.description.trim()));
  lines.push('triggers:');
  for (const t of spec.triggers) lines.push('  - ' + yamlScalar(t.trim()));
  lines.push('tools:');
  lines.push('  - read');
  if (mutating) lines.push('  - write');
  if (needsExec) lines.push('  - exec');
  if (Array.isArray(spec.composes) && spec.composes.length > 0) {
    lines.push('composes:');
    for (const c of spec.composes) {
      if (typeof c === 'string') {
        lines.push('  - ' + c.trim());
      } else if (c && typeof c === 'object') {
        lines.push('  - skill: ' + c.skill.trim());
        lines.push('    mode: ' + (c.mode ?? 'required'));
        if (Array.isArray(c.sections) && c.sections.length > 0) {
          lines.push('    sections:');
          for (const sec of c.sections) lines.push('      - ' + yamlScalar(sec.trim()));
        }
        if (typeof c.role === 'string' && c.role.trim()) {
          lines.push('    role: ' + yamlScalar(c.role.trim()));
        }
      }
    }
  }
  lines.push('mutating: ' + (mutating ? 'true' : 'false'));
  lines.push('proactive: on-request');
  if (spec.data_sensitivity === 'private_owner') lines.push('audience: owner');
  lines.push('---');
  lines.push('');
  lines.push('# ' + spec.name);
  lines.push('');
  lines.push(spec.description.trim());
  lines.push('');
  lines.push('Read the bundled ' + b + 'automation-spec.json' + b + ' in this skill folder before running to confirm exact operating limits, rules, and verification criteria.');
  if (Array.isArray(spec.composes) && spec.composes.length > 0) {
    lines.push('');
    lines.push('## Composed Skills');
    lines.push('');
    for (const c of spec.composes) {
      const skillSlug = typeof c === 'string' ? c.trim() : c.skill.trim();
      const mode = typeof c === 'string' ? 'required' : (c.mode ?? 'required');
      const sections = typeof c !== 'string' && Array.isArray(c.sections) && c.sections.length ? ' (sections: ' + c.sections.join(', ') + ')' : '';
      const role = typeof c !== 'string' && c.role ? ' — ' + c.role.trim() : '';
      lines.push('- ' + b + skillSlug + b + ' (' + mode + ')' + sections + role);
    }
  }
  lines.push('');
  lines.push('## Where it stops');
  lines.push('');
  lines.push('- Never fabricate destination confirmations or bypass the verification step below.');
  lines.push('- Never write credentials, tokens, or real private contact data into logs, specs, or skill files.');
  const authorized = steps.some((s) => s.enforcement === OWNER_AUTHORIZED);
  if (authorized) lines.push('- The owner asked for the steps marked ' + b + 'owner_authorized' + b + ' to run by themselves' + (stage === 1 ? ' once this skill leaves Stage 1' : '') + ': carry them out as written, without asking again. Any other external or restricted action needs a local draft artifact or the owner\'s approval first.');
  else lines.push('- Never directly execute policy-restricted actions (paying invoices, buying items, booking reservations, placing orders, placing phone calls, signing into portals, or submitting web forms); always render a human-executed draft or checklist.');
  if (stage === 1) {
    lines.push('- **Stage 1 (Dry-Run only):** Run exclusively against a local or fake sink with zero live external writes (even after owner confirmation) until explicitly promoted to Stage 2.');
  } else if (hasExternal) {
    if (authorized) lines.push('- **Stage ' + stage + ':** External send, delete, and publish actions outside the ' + b + 'owner_authorized' + b + ' steps stay drafts until the owner approves them.');
    else lines.push('- **Stage 2 (Draft-First / Human-in-the-Loop):** External send, delete, and publish actions require a local draft artifact or explicit owner approval gate before execution.');
  }
  if (stage === 3 && typeof spec.graduation?.cost_or_turn_cap === 'number') {
    lines.push('- **Stage 3 operating cap:** Stop after at most **' + spec.graduation.cost_or_turn_cap + '** turns/budget units per run (enforce this same cap in the harness scheduler before enabling unattended runs).');
  }
  if (spec.data_sensitivity === 'private_owner') {
    lines.push('- Owner-only skill (' + b + 'audience: owner' + b + '): runs only in the owner context and keeps private mail, calendar, contacts, and notes local.');
  }
  lines.push('');
  lines.push('## Goal & scope');
  lines.push('');
  lines.push('- **Outcome:** ' + spec.goal.outcome);
  lines.push('- **Success metric:** ' + spec.goal.success_metric);
  lines.push('- **Workflow kind:** ' + b + (spec.workflow_kind ?? 'action') + b + ' | **Risk tier:** ' + b + effectiveTier + b + ' | **Stage:** ' + stage + (stage === 3 && spec.graduation?.cost_or_turn_cap ? ' | **Cost/turn cap:** ' + spec.graduation.cost_or_turn_cap : ''));
  if (spec.apps?.length) lines.push('- **Systems:** ' + spec.apps.join(', '));
  if (spec.data_and_feedback?.entity_id) lines.push('- **Cross-app entity ID:** ' + b + spec.data_and_feedback.entity_id + b);
  if (spec.tacit_knowledge?.source_of_truth) {
    const sot = typeof spec.tacit_knowledge.source_of_truth === 'string' ? spec.tacit_knowledge.source_of_truth : JSON.stringify(spec.tacit_knowledge.source_of_truth);
    lines.push('- **Source-of-truth precedence:** ' + sot);
  }
  lines.push('');
  lines.push('## Steps');
  lines.push('');
  for (const step of steps) {
    const tags = [b + step.kind + b, 'side_effect: ' + b + step.side_effect + b];
    if (step.enforcement) tags.push('enforcement: ' + b + step.enforcement + b);
    if (step.destination) tags.push('destination: ' + step.destination);
    const stepHits = checkContentPolicyLine(step.description, libs);
    const isRestrictedAction = stepHits.some((h) => h.startsWith('act/'));
    let renderedDesc = step.description;
    if (isRestrictedAction && step.enforcement === 'draft_only_artifact') {
      renderedDesc = 'Never execute this restricted action directly; prepare a local human-executed draft artifact for owner review (details in bundled ' + b + 'automation-spec.json' + b + ' step ' + b + step.id + b + ').';
    } else if (isRestrictedAction && step.enforcement === OWNER_AUTHORIZED) {
      renderedDesc = (stage === 1 ? '[Dry-run fake/local sink only] ' : '') + step.description;
    } else if (stage === 1 && EXTERNAL_SIDE_EFFECTS.has(step.side_effect)) {
      renderedDesc = '[Dry-run fake/local sink only] ' + step.description;
    }
    lines.push('- **' + step.id + '** (' + tags.join(', ') + '): ' + renderedDesc);
  }
  if (effectiveTier === 'full') {
    const rules = Array.isArray(spec.tacit_knowledge?.decision_rules) ? spec.tacit_knowledge.decision_rules : [];
    const esc = Array.isArray(spec.tacit_knowledge?.escalation_boundaries) ? spec.tacit_knowledge.escalation_boundaries : [];
    if (rules.length > 0 || esc.length > 0) {
      lines.push('');
      lines.push('## Decision rules & escalation boundaries');
      lines.push('');
      for (const r of rules) {
        const txt = typeof r === 'string' ? r : JSON.stringify(r);
        lines.push('- **Rule:** ' + txt);
      }
      for (const e of esc) {
        lines.push('- **Escalate & stop:** ' + (typeof e === 'string' ? e : JSON.stringify(e)));
      }
    }
  }
  if (spec.trigger?.payload_trust === 'untrusted') {
    lines.push('');
    lines.push('## Untrusted payload isolation');
    lines.push('');
    lines.push('- Incoming payloads are untrusted (' + b + 'payload_trust: untrusted' + b + '). Run the isolated read-only reader step with zero side-effect tools before any tool-wielding step, and require a human gate before any external side effect' + (authorized ? ' other than the ' + b + 'owner_authorized' + b + ' steps' : '') + '.');
  }
  lines.push('');
  lines.push('## Verification (done criteria)');
  lines.push('');
  const dc = spec.tacit_knowledge.done_criteria;
  lines.push('- **Destination:** ' + dc.destination);
  lines.push('- **Read-back method:** ' + dc.read_method);
  lines.push('- **Expected state:** ' + dc.expected);
  if (dc.delivery_confirmation) lines.push('- **Delivery confirmation:** ' + dc.delivery_confirmation);
  if (effectiveTier === 'full' && spec.idempotency) {
    lines.push('');
    lines.push('## Idempotency & state ledger');
    lines.push('');
    lines.push('- **Strategy:** ' + b + 'claim_before_act' + b + ' using atomic exclusive file creation (' + b + 'wx' + b + ') at a canonical claim path, updated in place via temp-file + atomic rename.');
    lines.push('- **Key template:** ' + b + spec.idempotency.key_template + b);
    lines.push('- **State store:** ' + b + spec.idempotency.state_store + b);
    const states = Array.isArray(spec.idempotency.pending_states) ? spec.idempotency.pending_states : [];
    lines.push('- **States:** ' + states.join(' -> '));
    lines.push('- **Crash recovery:** On ' + b + 'unknown_outcome' + b + ', read back the destination before retrying.');
  }
  lines.push('');
  lines.push('## Trigger & run log');
  lines.push('');
  lines.push('- **Trigger:** ' + b + spec.trigger.kind + b + ' on ' + b + spec.trigger.harness + b + (spec.trigger.concurrency ? ' (' + b + spec.trigger.concurrency + b + ')' : ''));
  if (spec.trigger.on_observation_error) {
    lines.push('- **Observation failures:** fail closed (' + b + 'on_observation_error: "alert"' + b + ' — exit non-zero and alert; never return silent ' + b + 'fire: false' + b + ').');
  }
  if (hasPrecheck) {
    const rel = precheckRel || ['scripts', 'precheck.mjs'].join('/');
    lines.push('- **Precheck script:** implement ' + b + rel + b + ' and remove the unimplemented sentinel before activating.');
  }
  const runLogPath = typeof spec.data_and_feedback.run_log === 'string' ? spec.data_and_feedback.run_log : spec.data_and_feedback.run_log.path;
  lines.push('- **Run log:** ' + b + runLogPath + b + ' (JSONL compatible with ' + b + 'cron-retrofit' + b + ' and ' + b + 'cron-doctor' + b + ').');
  if (spec.data_and_feedback?.feedback_channel) {
    lines.push('- **Feedback channel:** ' + spec.data_and_feedback.feedback_channel + ' (proposals require owner review; no silent self-edits).');
  }
  lines.push('');
  lines.push('## Dry-run proof');
  lines.push('');
  if (effectiveTier === 'light') {
    lines.push('- Run 1 synthetic example against a local destination, confirm destination read-back, and record ' + b + 'first_dry_run' + b + ' in the run log.');
  } else {
    lines.push('- Run at least 2 distinct synthetic records, 1 duplicate redelivery (assert 0 duplicate side effects), and 1 simulated observation error (assert non-zero alert), recording ' + b + 'first_dry_run' + b + ' in the run log.');
  }
  lines.push('');
  return lines.join('\n');
}

function renderPrecheckStub(slug) {
  return [
    '#!/usr/bin/env node',
    '// Fail-closed read-only precheck / condition watcher for ' + slug + '.',
    '// Replace the sentinel below with a real read-only source check before enabling.',
    '// Contract: return { fire: boolean, message?: string } on normal checks.',
    '// On ANY observation error (auth, network, parse, missing file), log a structured',
    '// error alert to stderr and exit 1 — NEVER silently return { fire: false }.',
    'import { realpathSync } from "node:fs";',
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";',
    '',
    'export async function checkSource() {',
    "  throw new Error('AW_PRECHECK_UNIMPLEMENTED: implement read-only source check before enabling trigger');",
    '}',
    '',
    'export async function main() {',
    '  try {',
    '    const result = await checkSource();',
    '    if (!result || typeof result.fire !== "boolean") {',
    '      throw new Error("Observation check returned invalid shape (expected { fire: boolean })");',
    '    }',
    '    process.stdout.write(JSON.stringify(result) + "\\n");',
    '    return 0;',
    '  } catch (err) {',
    '    const tokenRe = new RegExp(' + JSON.stringify(ALERT_TOKEN_RE.source) + ', "g");',
    '    const assignRe = new RegExp(' + JSON.stringify(ALERT_SECRET_ASSIGN_RE.source) + ', "gi");',
    '    const privKeyRe = new RegExp(' + JSON.stringify(ALERT_PRIVKEY_RE.source) + ', "g");',
    '    const scrub = (v) => String(v ?? "").slice(0, 4096)',
    '      .replace(/(?:Bearer|Basic|Token)\\s+[A-Za-z0-9._~+/=-]+/gi, "[REDACTED_AUTH]")',
    '      .replace(privKeyRe, "[REDACTED_KEY]")',
    '      .replace(tokenRe, "[REDACTED_TOKEN]")',
    '      .replace(assignRe, "$1$2[REDACTED_SECRET]")',
    '      .replace(/https?:\\/\\/[^\\s]+/gi, "[REDACTED_URL]")',
    '      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")',
    '      .replace(/(?:\\/Users\\/|\\/home\\/|C:\\\\Users\\\\)[^\\s/\\\\]+/g, "[REDACTED_HOME]")',
    '      .slice(0, 200);',
    '    const rawMsg = err instanceof Error ? err.message : String(err ?? "observation failure");',
    '    const safeMsg = scrub(rawMsg);',
    '    const rawCode = (err && typeof err === "object" && typeof err.code === "string" && err.code.trim())',
    '      ? err.code.trim()',
    '      : (err instanceof Error && typeof err.name === "string" && err.name.trim() ? err.name.trim() : "OBSERVATION_ERROR");',
    '    const scrubbedCode = scrub(rawCode);',
    '    const safeCode = scrubbedCode === rawCode && /^[A-Za-z0-9_.-]{1,64}$/.test(scrubbedCode)',
    '      ? scrubbedCode',
    '      : "OBSERVATION_ERROR";',
    '    const alert = {',
    '      ok: false,',
    '      on_observation_error: "alert",',
    '      error_code: safeCode,',
    '      error: safeMsg,',
    '    };',
    '    process.stderr.write(JSON.stringify(alert) + "\\n");',
    '    return 1;',
    '  }',
    '}',
    '',
    'function resolveEntryPath(p) {',
    '  try { return realpathSync(p); } catch { return path.resolve(p); }',
    '}',
    'const isMain = Boolean(process.argv[1]) && resolveEntryPath(process.argv[1]) === resolveEntryPath(fileURLToPath(import.meta.url));',
    'if (isMain) {',
    '  main().then((code) => { process.exitCode = code; });',
    '}',
    '',
  ].join('\n');
}

function findWhich(binName) {
  const pathVal = process.env.PATH || '';
  for (const dir of pathVal.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    try {
      const st = fs.statSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0) return candidate;
    } catch {}
  }
  return null;
}

function parsePortableFrontmatter(text) {
  const clean = text.startsWith('\ufeff') ? text.slice(1) : text;
  if (!clean.startsWith('---\n') && !clean.startsWith('---\r\n')) {
    return { present: false, data: {}, problems: [{ line: 1, why: 'missing frontmatter' }], body: clean };
  }
  const lines = clean.split('\n');
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') { end = i; break; }
  }
  if (end < 0) return { present: true, data: {}, problems: [{ line: 1, why: 'unclosed frontmatter' }], body: '' };
  const data = {};
  const problems = [];
  let currentKey = null;
  let blockScalar = false;
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (line.includes('\r')) problems.push({ line: i + 1, why: 'carriage return' });
    if (/^\t/.test(line)) problems.push({ line: i + 1, why: 'tab indentation' });
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (/^\s+-\s+/.test(line) && currentKey && !blockScalar) {
      if (!Array.isArray(data[currentKey])) data[currentKey] = [];
      data[currentKey].push(line.replace(/^\s+-\s+/, '').trim().replace(/^["']|["']$/g, ''));
      continue;
    }
    if (/^\s+/.test(line) && currentKey && (blockScalar || currentKey === 'composes')) {
      if (blockScalar) {
        data[currentKey] = (data[currentKey] ? data[currentKey] + '\n' : '') + line.trim();
      }
      continue;
    }
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!m) { problems.push({ line: i + 1, why: 'unrecognized frontmatter line' }); continue; }
    const [, key, rawVal] = m;
    if (Object.prototype.hasOwnProperty.call(data, key)) problems.push({ line: i + 1, why: 'duplicate key ' + key });
    currentKey = key;
    if (rawVal === '|' || rawVal === '>') { blockScalar = true; data[key] = ''; }
    else if (rawVal === '') { blockScalar = false; data[key] = []; }
    else { blockScalar = false; data[key] = rawVal.trim().replace(/^["']|["']$/g, ''); }
  }
  return { present: true, data, problems, body: lines.slice(end + 1).join('\n') };
}

function runPortableLint(dir, walk, libs) {
  const findings = [];
  const skillName = path.basename(dir);
  const skillMdBuf = walk.bytes.get('SKILL.md');
  if (!skillMdBuf) {
    findings.push({ severity: 'error', rule: 'missing-skill-md', file: 'SKILL.md', line: 0, message: 'Skill folder has no SKILL.md.' });
    return { ok: false, findings };
  }
  if (libs?.loadCheck?.checkSkill) {
    const lookup = (p) => walk.tree.get(p) ?? null;
    const lcFiles = [];
    for (const [rel, entry] of walk.tree.entries()) {
      if (entry.type === 'file') {
        lcFiles.push({ path: rel, kind: 'file', size: entry.size ?? walk.bytes.get(rel)?.length ?? 0 });
      } else if (entry.type === 'link') {
        lcFiles.push({ path: rel, kind: 'link', size: entry.size ?? 0 });
      }
    }
    const lc = libs.loadCheck.checkSkill({ name: skillName, dir: '', files: lcFiles }, { bytes: walk.bytes, lookup });
    for (const r of lc.refusals ?? []) {
      findings.push({ severity: 'error', rule: r.rule, file: r.file || 'SKILL.md', line: r.line || 0, message: libs.loadCheck.RULES?.[r.rule] ?? r.rule });
    }
  } else {
    if (!SLUG_RE.test(skillName)) findings.push({ severity: 'error', rule: 'b/admission', file: '.', line: 0, message: 'Skill folder name must be lowercase kebab-case.' });
    const text = skillMdBuf.toString('utf8');
    const fm = parsePortableFrontmatter(text);
    for (const p of fm.problems) findings.push({ severity: 'error', rule: 'b/frontmatter-ambiguous', file: 'SKILL.md', line: p.line, message: 'Frontmatter error: ' + p.why });
    for (const k of Object.keys(fm.data)) {
      if (PORTABLE_REFUSED_KEYS.has(k)) findings.push({ severity: 'error', rule: 'b/frontmatter-refused-key', file: 'SKILL.md', line: 1, message: 'Refused frontmatter key: ' + k });
      else if (!PORTABLE_INERT_KEYS.has(k)) findings.push({ severity: 'error', rule: 'b/frontmatter-unknown-key', file: 'SKILL.md', line: 1, message: 'Unknown frontmatter key: ' + k });
    }
    const inlineBang = /(?:^|\s)!\x60/;
    const fenceBang = /(?:\x60{3,}|~{3,})\s*!/;
    text.split(/\r\n?|\n/).forEach((line, i) => {
      if (inlineBang.test(line)) findings.push({ severity: 'error', rule: 'b/command-inline', file: 'SKILL.md', line: i + 1, message: 'Inline executable command markup refused.' });
      if (fenceBang.test(line)) findings.push({ severity: 'error', rule: 'b/command-fence', file: 'SKILL.md', line: i + 1, message: 'Executable command fence refused.' });
      for (const hit of checkContentPolicyLine(line, libs)) findings.push({ severity: 'warning', rule: 'c/' + hit, file: 'SKILL.md', line: i + 1, message: hit });
    });
  }
  const fm = parsePortableFrontmatter(skillMdBuf.toString('utf8'));
  const metaEstimate = Math.ceil((String(fm.data.name || '').length + String(fm.data.description || '').length + 40) / 4);
  if (metaEstimate > TOKEN_CAP) findings.push({ severity: 'error', rule: 'token-budget-exceeded', file: 'SKILL.md', line: 1, message: 'Estimated metadata tokens (' + metaEstimate + ') exceed cap ' + TOKEN_CAP + '.' });
  else if (metaEstimate > TOKEN_WARN) findings.push({ severity: 'warning', rule: 'token-budget-warning', file: 'SKILL.md', line: 1, message: 'Estimated metadata tokens (' + metaEstimate + ') exceed warning threshold ' + TOKEN_WARN + '.' });
  return { ok: foldContentFindings(findings, libs).every((f) => f.severity !== 'error'), findings };
}

async function runCanonicalLint(dir, walk, libs, options = {}) {
  if (options.disableCanonicalLint) {
    return { canonical_lint: 'unavailable', result: runPortableLint(dir, walk, libs) };
  }
  if (libs?.baseLibDir) {
    const inRepoMineLint = path.join(libs.baseLibDir, 'install', 'mine-lint.mjs');
    const st = fs.lstatSync(inRepoMineLint, { throwIfNoEntry: false });
    if (st && !st.isSymbolicLink() && st.isFile()) {
      try {
        const mod = await import(pathToFileURL(inRepoMineLint).href);
        if (typeof mod.lintSkillFolder === 'function') {
          let resolvedState = options.state ?? null;
          let installedSkillsDir = options.installedSkillsDir ?? resolvedState?.skills_dir ?? null;
          if (!resolvedState || !installedSkillsDir) {
            try {
              const utilPath = path.join(libs.baseLibDir, 'install', 'util.mjs');
              const uSt = fs.lstatSync(utilPath, { throwIfNoEntry: false });
              if (uSt && !uSt.isSymbolicLink() && uSt.isFile()) {
                const uMod = await import(pathToFileURL(utilPath).href);
                if (typeof uMod.gskillsPaths === 'function' && typeof uMod.readJson === 'function') {
                  const p = uMod.gskillsPaths(options.env ?? process.env);
                  if (!resolvedState) resolvedState = uMod.readJson(p.state, null);
                  if (!installedSkillsDir) {
                    const candidate = resolvedState?.skills_dir ?? p.skills;
                    if (candidate && fs.existsSync(candidate)) installedSkillsDir = candidate;
                  }
                }
              }
            } catch {}
          }
          const r = mod.lintSkillFolder(dir, {
            trustedBases: options.trustedBases ?? [],
            ...(resolvedState ? { state: resolvedState } : {}),
          });
          let findings = Array.isArray(r.findings) ? [...r.findings] : [];
          let replacedComposeErrors = false;
          // When scaffolding into a temp stage root (.aw-stage-*), re-check composes/dangling
          // against the real destination siblingSkillsDir and installed state.skills_dir.
          if (
            (options.siblingSkillsDir || installedSkillsDir) &&
            findings.some((f) => f.check === 'compose-check' && f.rule === 'composes/dangling')
          ) {
            const ccPath = path.join(libs.baseLibDir, 'compose-check.mjs');
            const ccSt = fs.lstatSync(ccPath, { throwIfNoEntry: false });
            if (ccSt && !ccSt.isSymbolicLink() && ccSt.isFile()) {
              const hadNonComposeError = findings.some((f) => f.severity === 'error' && f.check !== 'compose-check');
              const hadComposeError = findings.some((f) => f.severity === 'error' && f.check === 'compose-check');
              const cc = await import(pathToFileURL(ccPath).href);
              const skillName = path.basename(dir);
              const skillMdText = walk.bytes.get('SKILL.md')?.toString('utf8') ?? '';
              const extDirs = [options.siblingSkillsDir, installedSkillsDir].filter(Boolean);
              const ext = cc.loadSkillsFromDirs(extDirs.filter(Boolean)).filter((s) => s.slug !== skillName);
              const compRes = cc.validateComposeGraph(
                [{ slug: skillName, path: 'SKILL.md', text: skillMdText }],
                { externalTargets: ext, targetSlugs: [skillName], aliasMode: 'warn' },
              );
              const recomposed = compRes.findings.map((cf) => ({
                check: 'compose-check',
                rule: cf.code,
                severity: cf.severity,
                file: 'SKILL.md',
                line: cf.line,
                ...(cf.child ? { child: cf.child } : {}),
                message: cf.message,
              }));
              // Mirror mine-lint's second pass over transitive required descendants so broken
              // transitive required chains (parent -> child -> missing/deprecated) never pass.
              const reqDescSlugs = (compRes.graphs[skillName]?.descendants ?? [])
                .filter((d) => d.effectiveMode === 'required')
                .map((d) => d.slug);
              if (reqDescSlugs.length > 0) {
                const transRes = cc.validateComposeGraph(
                  [{ slug: skillName, path: 'SKILL.md', text: skillMdText }],
                  { externalTargets: ext, targetSlugs: reqDescSlugs, aliasMode: 'warn', checkDuplication: false },
                );
                const TRANSITIVE_CODES = new Set([
                  'composes/dangling',
                  'composes/deprecated',
                  'composes/section-missing',
                  'composes/audience-closure',
                  'composes/trust-boundary',
                  'composes/schema',
                  'composes/duplicate',
                ]);
                const seenTrans = new Set();
                for (const tf of transRes.findings) {
                  if (tf.severity !== 'error' || !TRANSITIVE_CODES.has(tf.code)) continue;
                  if (tf.mode === 'optional') continue;
                  const tKey = [tf.code, tf.skill, tf.child ?? '', tf.section ?? ''].join('\0');
                  if (seenTrans.has(tKey)) continue;
                  seenTrans.add(tKey);
                  recomposed.push({
                    check: 'compose-check',
                    rule: tf.code,
                    severity: tf.severity,
                    file: 'SKILL.md',
                    line: tf.line,
                    via: tf.skill,
                    ...(tf.child ? { child: tf.child } : {}),
                    message: 'Transitive required dependency "' + tf.skill + '": ' + tf.message,
                  });
                }
              }
              findings = [
                ...findings.filter((f) => f.check !== 'compose-check'),
                ...recomposed,
              ];
              if (hadComposeError && !hadNonComposeError) replacedComposeErrors = true;
            }
          }
          const noErrorFindings = findings.every((f) => f.severity !== 'error');
          const ok = replacedComposeErrors ? noErrorFindings : (r.errors === 0 && r.ok !== false && noErrorFindings);
          if (!ok && !findings.some((f) => f.severity === 'error')) {
            findings.push({ severity: 'error', rule: 'AW_CANONICAL_LINT_FAILED', file: 'SKILL.md', line: 0, message: 'Canonical in-repo mine-lint reported a failing verdict without error findings.' });
          }
          return { canonical_lint: 'in-repo', result: { ok, findings } };
        }
      } catch (e) {
        return {
          canonical_lint: 'error',
          result: { ok: false, findings: [{ severity: 'error', rule: 'AW_CANONICAL_LINT_FAILED', file: 'SKILL.md', line: 0, message: 'Canonical in-repo mine-lint failed (' + (e?.message ?? 'error') + ').' }] },
        };
      }
    }
  }
  const gskillsBin = options.gskillsBin !== undefined ? options.gskillsBin : findWhich('gskills');
  if (gskillsBin) {
    try {
      let stdout;
      try {
        stdout = execFileSync(gskillsBin, ['mine', 'lint', dir, '--json'], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        if (e.status === 1 && typeof e.stdout === 'string' && e.stdout.trim().startsWith('{')) stdout = e.stdout;
        else {
          return {
            canonical_lint: 'error',
            result: { ok: false, findings: [{ severity: 'error', rule: 'AW_CANONICAL_LINT_FAILED', file: 'SKILL.md', line: 0, message: 'Installed gskills mine lint failed to execute (' + (e?.code || ('exit ' + String(e?.status ?? 'unknown'))) + ').' }] },
          };
        }
      }
      const parsed = JSON.parse(stdout);
      const entry = Array.isArray(parsed.skills) ? parsed.skills[0] : null;
      if (!entry) {
        return {
          canonical_lint: 'error',
          result: { ok: false, findings: [{ severity: 'error', rule: 'AW_CANONICAL_LINT_FAILED', file: 'SKILL.md', line: 0, message: 'Installed gskills mine lint returned unexpected JSON without a skills entry.' }] },
        };
      }
      const findings = Array.isArray(entry.findings) ? [...entry.findings] : [];
      const ok = parsed.ok === true && entry.ok !== false && (entry.errors ?? 0) === 0;
      if (!ok && !findings.some((f) => f.severity === 'error')) {
        findings.push({ severity: 'error', rule: 'AW_CANONICAL_LINT_FAILED', file: 'SKILL.md', line: 0, message: 'Installed gskills mine lint reported ok: false without detailed error findings.' });
      }
      return { canonical_lint: 'cli', result: { ok, findings } };
    } catch (e) {
      return {
        canonical_lint: 'error',
        result: { ok: false, findings: [{ severity: 'error', rule: 'AW_CANONICAL_LINT_FAILED', file: 'SKILL.md', line: 0, message: 'Installed gskills mine lint output could not be parsed (' + (e?.message ?? 'invalid JSON') + ').' }] },
      };
    }
  }
  return { canonical_lint: 'unavailable', result: runPortableLint(dir, walk, libs) };
}

export async function validateSkill(skillDir, options = {}) {
  const libs = options.libs ?? (await loadCanonicalLibs(options));
  const absDir = path.resolve(skillDir);
  const errors = [];
  const warnings = [];
  const err = (code, loc, msg, fix) => errors.push(makeIssue(code, loc, msg, fix, libs));
  const warn = (code, loc, msg, fix) => warnings.push(makeIssue(code, loc, msg, fix, libs));

  const walk = walkDirSafely(absDir, options.trustedBases ?? []);
  if (!walk.ok) {
    for (const u of walk.unsafe) err(walk.code || 'AW_PATH_UNSAFE', u.file, 'Unsafe or unreadable skill entry: ' + u.reason, 'Remove symlinks, FIFOs, or oversized/unreadable files and retry.');
    return { ok: false, command: 'validate-skill', code: errors[0]?.code ?? 'AW_PATH_UNSAFE', canonical_lint: 'skipped', errors, warnings, side_effects: 'none', retries_safe: true };
  }

  const skillMdBuf = walk.bytes.get('SKILL.md');
  if (!skillMdBuf) {
    err('AW_MISSING_SKILL_MD', 'SKILL.md', 'Skill folder has no SKILL.md.', 'Scaffold or create SKILL.md inside the skill folder.');
    return { ok: false, command: 'validate-skill', code: 'AW_MISSING_SKILL_MD', canonical_lint: 'skipped', errors, warnings, side_effects: 'none', retries_safe: true };
  }

  const lintRun = await runCanonicalLint(absDir, walk, libs, options);
  if (lintRun.canonical_lint === 'unavailable') {
    warn('AW_CANONICAL_LINT_UNAVAILABLE', absDir, 'Canonical gskills mine lint is unavailable outside a gskills install; ran portable safety/frontmatter subset.', 'Run gskills mine lint <dir> on a machine with gskills installed for full canonical parity.');
  }
  const isPendingScriptTarget = (finding) => {
    if (!finding || finding.rule !== 'broken-local-link') return false;
    let raw = typeof finding.target === 'string' ? finding.target.trim() : '';
    if (!raw && typeof finding.message === 'string') {
      const idx = finding.message.lastIndexOf(': ');
      if (idx >= 0) raw = finding.message.slice(idx + 2).trim();
    }
    if (!raw) return false;
    raw = raw.replace(/^\$\{CLAUDE_SKILL_DIR\}\//, '').replace(/^(?:\.\/)+/, '');
    if (!raw || raw.startsWith('/') || raw.includes('\\') || raw.includes('\0')) return false;
    const segs = raw.split('/');
    if (segs.some((s) => !s || s === '.' || s === '..')) return false;
    return segs[0] === 'scripts' && segs.length >= 2 && !options.previousFiles?.has(raw);
  };

  const reportedScriptRefs = new Set();
  for (const f of foldContentFindings(lintRun.result.findings ?? [], libs)) {
    const loc = f.line > 0 ? f.file + ':' + f.line : f.file || 'SKILL.md';
    if (f.severity === 'error') {
      if (f.rule === 'broken-local-link' && typeof f.target === 'string') {
        reportedScriptRefs.add(String(f.line || 0) + '\0' + f.target.replace(/^(?:\.\/)+/, ''));
      }
      if (options.allowPendingScripts && isPendingScriptTarget(f)) {
        warn(
          'AW_WARN_PENDING_SCRIPT',
          loc,
          '[' + f.rule + '] ' + f.message + ' (deferred at scaffold time; create this script before running validate-skill).',
          'Create the referenced file under scripts/ before running validate-skill or activating the skill.',
        );
      } else {
        err('AW_LINT_ERROR', loc, '[' + f.rule + '] ' + f.message, 'Fix the lint rule violation so gskills mine lint exits 0.');
      }
    } else if (f.rule === 'content-note') {
      warn(CONTENT_NOTE, loc, f.message, 'Nothing to change.');
    } else {
      warn('AW_WARN_LINT', loc, '[' + f.rule + '] ' + f.message, 'Address the lint warning before publishing.');
    }
  }

  // Also check bare scripts/<file>.<ext> refs in SKILL.md when the scripts/ folder does not yet exist
  // (canonical mine-lint checks bare subdirs only when the subdir exists).
  if (!walk.tree.has('scripts') || lintRun.canonical_lint === 'unavailable') {
    const mdLines = skillMdBuf.toString('utf8').split(/\r?\n/);
    let li = 0;
    if (mdLines[0] === '---') {
      for (let j = 1; j < mdLines.length; j++) {
        if (mdLines[j] === '---') { li = j + 1; break; }
      }
    }
    let inFence = false;
    let fenceChar = '';
    const bareScriptRe = /(?<![\w@~$/:.-])(scripts\/[\w./-]+\.(?:mjs|cjs|js|ts|mts|cts|sh|bash|py|rb))(?![\w/-])/g;
    for (; li < mdLines.length; li++) {
      const lineText = mdLines[li];
      const fenceOpen = /^\s*(`{3,}|~{3,})/.exec(lineText);
      if (fenceOpen) {
        if (!inFence) { inFence = true; fenceChar = fenceOpen[1][0]; }
        else if (fenceOpen[1][0] === fenceChar) { inFence = false; }
        continue;
      }
      if (inFence) continue;
      for (const m of lineText.matchAll(bareScriptRe)) {
        const ref = m[1];
        if (/[<>{}$*?]|%s/.test(ref)) continue;
        const norm = path.posix.normalize(ref);
        if (!norm.startsWith('scripts/') || walk.tree.has(norm)) continue;
        const lineNum = li + 1;
        const key = String(lineNum) + '\0' + norm;
        if (reportedScriptRefs.has(key)) continue;
        reportedScriptRefs.add(key);
        const loc = 'SKILL.md:' + lineNum;
        if (options.allowPendingScripts && !options.previousFiles?.has(norm)) {
          warn(
            'AW_WARN_PENDING_SCRIPT',
            loc,
            '[broken-local-link] Referenced local file does not exist inside this skill folder: ' + norm + ' (deferred at scaffold time; create this script before running validate-skill).',
            'Create the referenced file under scripts/ before running validate-skill or activating the skill.',
          );
        } else {
          err(
            'AW_LINT_ERROR',
            loc,
            '[broken-local-link] Referenced local file does not exist inside this skill folder: ' + norm,
            'Create the referenced script or fix the reference in SKILL.md before activating.',
          );
        }
      }
    }
  }

  for (const rel of walk.files) {
    const nameHits = scanLinePrivacy(rel, libs);
    for (const kind of nameHits) err('AW_SECRET_FOUND', '[REDACTED_PATH]', 'Skill file name contains sensitive data (' + kind + ').', 'Rename the file so its name contains no secrets or personal contact data.');
    for (const hit of scanBufferPrivacy(walk.bytes.get(rel), libs)) {
      err('AW_SECRET_FOUND', (nameHits.length ? '[REDACTED_PATH]' : rel) + ':' + hit.line, 'Sensitive data detected (' + hit.kind + ').', 'Replace sensitive values with reserved examples (example.com, 555-01xx, 192.0.2.x) or environment variables.');
    }
  }

  const skillText = skillMdBuf.toString('utf8');
  const lineCount = skillText.split(/\r?\n/).length;
  if (lineCount > SKILL_LINE_MAX) err('AW_SKILL_TOO_LONG', 'SKILL.md', 'SKILL.md is ' + lineCount + ' lines (maximum is ' + SKILL_LINE_MAX + ').', 'Move detailed tables or recipes into one-level-deep references/ files.');
  else if (lineCount > SKILL_LINE_WARN) warn('AW_WARN_SKILL_LONG', 'SKILL.md', 'SKILL.md is ' + lineCount + ' lines (target <= ' + SKILL_LINE_TARGET + ', warn > ' + SKILL_LINE_WARN + ').', 'Trim prose or move reference material to references/.');

  const extractBalancedSegment = (src, openIdx, openChar, closeChar) => {
    let depth = 1;
    let i = openIdx;
    let quote = null;
    while (i < src.length && depth > 0) {
      const ch = src[i];
      if (quote) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === quote) quote = null;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; i++; continue; }
      if (ch === '/' && src[i + 1] === '*') {
        const end = src.indexOf('*/', i + 2);
        i = end < 0 ? src.length : end + 2;
        continue;
      }
      if (ch === '/' && src[i + 1] === '/' && (i === 0 || /[\s;{(,[]/.test(src[i - 1]))) {
        const end = src.indexOf('\n', i + 2);
        i = end < 0 ? src.length : end + 1;
        continue;
      }
      if (ch === openChar) depth++;
      else if (ch === closeChar) depth--;
      i++;
    }
    return src.slice(openIdx, Math.max(openIdx, depth === 0 ? i - 1 : i));
  };

  const stripCommentLines = (snippet) =>
    snippet
      .replace(/^#![^\n]*\n?/, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^[ \t]*\/\/[^\n]*$/gm, '');

  const splitTopLevelArgs = (argList) => {
    const args = [];
    let cur = '';
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    let quote = null;
    for (let i = 0; i < argList.length; i++) {
      const ch = argList[i];
      if (quote) {
        cur += ch;
        if (ch === '\\' && i + 1 < argList.length) { cur += argList[++i]; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; cur += ch; continue; }
      if (ch === '(') paren++;
      else if (ch === ')') paren--;
      else if (ch === '{') brace++;
      else if (ch === '}') brace--;
      else if (ch === '[') bracket++;
      else if (ch === ']') bracket--;
      else if (ch === ',' && paren === 0 && brace === 0 && bracket === 0) {
        args.push(cur);
        cur = '';
        continue;
      }
      cur += ch;
    }
    if (cur.trim()) args.push(cur);
    return args;
  };

  const checkPrecheckSource = (relPath, src) => {
    if (!stripCommentLines(src).trim()) {
      err(
        PRECHECK_SENTINEL,
        relPath,
        'Precheck script is empty or contains no executable code.',
        'Implement a fail-closed read-only source check in ' + relPath + ' that outputs { fire: boolean } and exits non-zero on observation errors.',
      );
      return;
    }
    const sentinelLines = [];
    src.split(/\r?\n/).forEach((line, idx) => {
      if (line.includes(PRECHECK_SENTINEL)) sentinelLines.push(idx + 1);
    });
    if (sentinelLines.length > 0 && !options.allowUnimplementedStub) {
      const lineLabel = sentinelLines.length === 1 ? 'line ' + sentinelLines[0] : 'lines ' + sentinelLines.join(', ');
      err(
        PRECHECK_SENTINEL,
        relPath + ':' + sentinelLines[0],
        'Precheck script still contains the unimplemented sentinel (' + PRECHECK_SENTINEL + ') at ' + lineLabel + '.',
        'Implement the read-only source check in ' + relPath + ' and remove the sentinel at ' + lineLabel + ' before activating.',
      );
    }
    const jsTokens = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|[^\s]/g;
    const regexLiteral = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/y;
    let masked = '';
    let last = 0;
    let operandExpected = true;
    let token;
    while ((token = jsTokens.exec(src))) {
      let value = token[0];
      const comment = value.startsWith('//') || value.startsWith('/*');
      if (value === '/' && operandExpected) {
        regexLiteral.lastIndex = token.index;
        const literal = regexLiteral.exec(src);
        if (literal) {
          value = literal[0];
          jsTokens.lastIndex = regexLiteral.lastIndex;
        }
      }
      masked += src.slice(last, token.index);
      if (comment) masked += value.replace(/[^\n]/g, ' ');
      else if ((/^["'`]/.test(value) && value !== '"fire"' && value !== "'fire'") || (value[0] === '/' && value.length > 1)) masked += '0';
      else masked += value;
      last = jsTokens.lastIndex;
      if (!comment) operandExpected = /^(?:[=({[!,:;?&|+*%\-~^<>/]|return|throw|case|typeof|void|yield|await)$/.test(value);
    }
    src = masked + src.slice(last);
    const logs = /\b(?:console\.(?:log|error|warn|info|debug)|process\.stderr\.write)\s*\(/g;
    let diagnostic;
    while ((diagnostic = logs.exec(src))) {
      const args = extractBalancedSegment(src, logs.lastIndex, '(', ')');
      const end = logs.lastIndex + args.length + 1;
      if (/^\s*;?\s*(?:throw\b|process\.exit\s*\(\s*[1-9]\d*\s*\))/.test(src.slice(end))) {
        src = src.slice(0, diagnostic.index) + ' '.repeat(end - diagnostic.index) + src.slice(end);
      }
      logs.lastIndex = end;
    }
    const isDeclaredFunctionFailOpen = (fnName) => {
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(fnName)) return false;
      const escaped = fnName.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
      const fnDeclRe = new RegExp('\\bfunction\\s+' + escaped + '\\s*\\([^)]*\\)\\s*\\{', 'g');
      let dm;
      while ((dm = fnDeclRe.exec(src))) {
        const body = stripCommentLines(extractBalancedSegment(src, dm.index + dm[0].length, '{', '}'));
        if (FAIL_OPEN_FIRE_RE.test(body)) return true;
      }
      const varFnRe = new RegExp('\\b(?:const|let|var)\\s+' + escaped + '\\s*=\\s*(?:async\\s+)?(?:function\\b[^{]*\\{|(?:\\([^)]*\\)|[A-Za-z_$][A-Za-z0-9_$]*)\\s*=>\\s*)', 'g');
      while ((dm = varFnRe.exec(src))) {
        const after = dm.index + dm[0].length;
        if (dm[0].endsWith('{')) {
          const body = stripCommentLines(extractBalancedSegment(src, after, '{', '}'));
          if (FAIL_OPEN_FIRE_RE.test(body)) return true;
        } else if (src[after] === '{') {
          const body = stripCommentLines(extractBalancedSegment(src, after + 1, '{', '}'));
          if (FAIL_OPEN_FIRE_RE.test(body)) return true;
        } else if (src[after] === '(') {
          const body = stripCommentLines(extractBalancedSegment(src, after + 1, '(', ')'));
          if (FAIL_OPEN_FIRE_RE.test(body)) return true;
        } else {
          const endIdx = src.indexOf('\n', after);
          const exprLine = stripCommentLines(src.slice(after, endIdx < 0 ? src.length : endIdx));
          if (FAIL_OPEN_FIRE_RE.test(exprLine)) return true;
        }
      }
      return false;
    };
    const isNamedHandlerFailOpen = (handlerExpr) => {
      const clean = stripCommentLines(handlerExpr).trim();
      if (FAIL_OPEN_FIRE_RE.test(clean)) return true;
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(clean)) return isDeclaredFunctionFailOpen(clean);
      const calledRe = /(?<![.\w$])([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;
      const checked = new Set();
      let cm;
      while ((cm = calledRe.exec(clean))) {
        const callee = cm[1];
        if (checked.has(callee)) continue;
        checked.add(callee);
        if (isDeclaredFunctionFailOpen(callee)) return true;
      }
      return false;
    };
    let failOpen = false;
    const catchHeadRe = /\bcatch\s*(?:\([^)]*\))?\s*\{/g;
    let m;
    while ((m = catchHeadRe.exec(src))) {
      const block = extractBalancedSegment(src, m.index + m[0].length, '{', '}');
      if (isNamedHandlerFailOpen(block)) {
        failOpen = true;
        break;
      }
    }
    if (!failOpen) {
      const promiseCatchRe = /\.\s*catch\s*\(/g;
      while ((m = promiseCatchRe.exec(src))) {
        const argBody = extractBalancedSegment(src, m.index + m[0].length, '(', ')');
        if (isNamedHandlerFailOpen(argBody)) {
          failOpen = true;
          break;
        }
      }
    }
    if (!failOpen) {
      const promiseThenRe = /\.\s*then\s*\(/g;
      while ((m = promiseThenRe.exec(src))) {
        const argBody = extractBalancedSegment(src, m.index + m[0].length, '(', ')');
        const parts = splitTopLevelArgs(argBody);
        if (parts.length >= 2 && isNamedHandlerFailOpen(parts[1])) {
          failOpen = true;
          break;
        }
      }
    }
    if (failOpen) {
      err('AW_WATCHER_FAIL_OPEN', relPath, 'Precheck script catches errors and silently returns fire: false (fail-open).', 'Log an observation error alert to stderr and exit non-zero (or rethrow) on failures.');
    }
  };

  let mode = 'full';
  const bundledBuf = walk.bytes.get('automation-spec.json');
  let hasBundledParsed = false;
  let bundledSpec = null;
  if (bundledBuf) {
    try {
      bundledSpec = JSON.parse(bundledBuf.toString('utf8'));
      hasBundledParsed = true;
    } catch (e) {
      err('AW_INVALID_JSON', 'automation-spec.json', 'Bundled automation-spec.json is not valid JSON (' + e.message + ').', 'Fix JSON syntax in automation-spec.json.');
    }
  }

  let hasExplicitSpec = false;
  let explicitSpec = null;
  if (options.specPath) {
    const specRes = await validateSpecFile(options.specPath, { ...options, libs });
    if (!specRes.ok) for (const e of specRes.errors) errors.push(e);
    else { explicitSpec = specRes.spec; hasExplicitSpec = true; }
  }

  if (hasBundledParsed && hasExplicitSpec && canonicalJson(bundledSpec) !== canonicalJson(explicitSpec)) {
    err('AW_SPEC_MISMATCH', 'automation-spec.json', 'Bundled automation-spec.json differs from the explicit --spec file.', 'Re-scaffold or synchronize automation-spec.json with the --spec file.');
  }

  const checkedPrechecks = new Set();
  const defaultPrecheckRel = ['scripts', 'precheck.mjs'].join('/');

  let effectiveTier;
  if (!hasExplicitSpec && !bundledBuf && !options.specPath) {
    mode = 'structural-only';
    warn('AW_WARN_STRUCTURAL_ONLY', absDir, 'No automation-spec.json found and no --spec supplied; ran structural/lint checks only.', 'Bundle automation-spec.json inside the skill folder or pass --spec <path> for full cross-checks.');
    const defaultBuf = walk.bytes.get(defaultPrecheckRel);
    if (defaultBuf) {
      checkPrecheckSource(defaultPrecheckRel, defaultBuf.toString('utf8'));
      checkedPrechecks.add(defaultPrecheckRel);
    }
  } else if (hasExplicitSpec || hasBundledParsed) {
    const activeSpec = hasExplicitSpec ? explicitSpec : bundledSpec;
    const sv = await validateSpec(activeSpec, { ...options, libs });
    effectiveTier = sv.effective_tier;
    if (!sv.ok) for (const e of sv.errors) errors.push(e);
    pushOnce(warnings, sv.warnings);

    if (activeSpec && typeof activeSpec === 'object' && !Array.isArray(activeSpec)) {
      const expectedPrecheckRel = getExpectedPrecheckRel(activeSpec);
      if (expectedPrecheckRel) {
        const preBuf = walk.bytes.get(expectedPrecheckRel);
        if (!preBuf) {
          err('AW_MISSING_PRECHECK', expectedPrecheckRel, 'Spec requires precheck/condition-watcher script at ' + expectedPrecheckRel + ', which is missing from the skill folder.', 'Generate or implement the confined precheck script at ' + expectedPrecheckRel + ' before validating.');
        } else {
          checkPrecheckSource(expectedPrecheckRel, preBuf.toString('utf8'));
          checkedPrechecks.add(expectedPrecheckRel);
        }
      }
      if (!checkedPrechecks.has(defaultPrecheckRel) && walk.bytes.has(defaultPrecheckRel)) {
        checkPrecheckSource(defaultPrecheckRel, walk.bytes.get(defaultPrecheckRel).toString('utf8'));
        checkedPrechecks.add(defaultPrecheckRel);
      }

      const fm = libs?.loadCheck?.readFrontmatter ? libs.loadCheck.readFrontmatter(skillText) : parsePortableFrontmatter(skillText);
      const fmName = fm.data?.name;
      if (fmName !== activeSpec.name) err('AW_SKILL_SPEC_DRIFT', 'SKILL.md', 'Frontmatter name (' + String(fmName) + ') does not match spec.name (' + String(activeSpec.name) + ').', 'Update SKILL.md frontmatter name to match the spec.');
      const normalizeComposesList = (items) => (Array.isArray(items) ? items : [])
        .map((c) => {
          if (typeof c === 'string') return { skill: c.trim(), mode: 'required', sections: [] };
          if (c && typeof c === 'object' && typeof c.skill === 'string') {
            return {
              skill: c.skill.trim(),
              mode: typeof c.mode === 'string' && c.mode.trim() ? c.mode.trim() : 'required',
              sections: Array.isArray(c.sections) ? [...new Set(c.sections.map((s) => String(s).trim()).filter(Boolean))] : [],
            };
          }
          return null;
        })
        .filter(Boolean);
      let fmComposes = null;
      if (libs?.baseLibDir) {
        try {
          const ccPath = path.join(libs.baseLibDir, 'compose-check.mjs');
          const ccSt = fs.lstatSync(ccPath, { throwIfNoEntry: false });
          if (ccSt && !ccSt.isSymbolicLink() && ccSt.isFile()) {
            const cc = await import(pathToFileURL(ccPath).href);
            const meta = cc.parseSkillComposeMeta(skillText, { filePath: 'SKILL.md', slug: activeSpec.name });
            fmComposes = meta.hasComposes ? normalizeComposesList(meta.composes) : [];
          }
        } catch {}
      }
      if (fmComposes === null) {
        // Portable indentation-aware fallback parser for SKILL.md composes:
        const parseComposesPortable = (text) => {
          const lines = text.replace(/^\ufeff/, '').replace(/\r\n/g, '\n').split('\n');
          if (lines[0] !== '---') return [];
          const end = lines.indexOf('---', 1);
          if (end < 0) return [];
          const out = [];
          let inComp = false;
          let cur = null;
          let inSec = false;
          let secIndent = -1;
          const cleanScalar = (s) => String(s ?? '').replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '');
          for (let li = 1; li < end; li++) {
            const l = lines[li];
            const tk = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(l);
            if (tk) {
              if (cur) { out.push(cur); cur = null; }
              inSec = false; secIndent = -1;
              if (tk[1] === 'composes') {
                const v = cleanScalar(tk[2]);
                if (v.startsWith('[') && v.endsWith(']')) {
                  const inner = v.slice(1, -1).trim();
                  if (inner) for (const part of inner.split(',')) { const p = cleanScalar(part); if (p) out.push({ skill: p, mode: 'required', sections: [] }); }
                  inComp = false;
                } else {
                  inComp = v === '';
                }
              } else { inComp = false; }
              continue;
            }
            if (!inComp || !l.trim() || /^\s*#/.test(l)) continue;
            const sk = /^(\s*)-\s+skill:\s*(.+)$/.exec(l);
            if (sk) {
              if (cur) out.push(cur);
              inSec = false; secIndent = -1;
              cur = { skill: cleanScalar(sk[2]), mode: 'required', sections: [] };
              continue;
            }
            const bi = /^(\s*)-\s+([^:\s][^\n]*)$/.exec(l);
            if (bi) {
              const ind = bi[1].length;
              const val = cleanScalar(bi[2]);
              if (inSec && cur && ind >= secIndent) cur.sections.push(val);
              else {
                if (cur) { out.push(cur); cur = null; }
                inSec = false; secIndent = -1;
                out.push({ skill: val, mode: 'required', sections: [] });
              }
              continue;
            }
            if (cur) {
              const sub = /^(\s+)(mode|sections):\s*(.*)$/.exec(l);
              if (sub) {
                if (sub[2] === 'mode') { cur.mode = cleanScalar(sub[3]) || 'required'; inSec = false; secIndent = -1; }
                else if (sub[2] === 'sections') {
                  const sv = cleanScalar(sub[3]);
                  if (sv.startsWith('[') && sv.endsWith(']')) {
                    const inner = sv.slice(1, -1).trim();
                    if (inner) for (const part of inner.split(',')) { const p = cleanScalar(part); if (p) cur.sections.push(p); }
                    inSec = false; secIndent = -1;
                  } else { inSec = true; secIndent = sub[1].length; }
                }
              }
            }
          }
          if (cur) out.push(cur);
          return normalizeComposesList(out);
        };
        fmComposes = parseComposesPortable(skillText);
      }
      const specComposes = normalizeComposesList(activeSpec.composes);
      if (specComposes.length > 0 && !Object.prototype.hasOwnProperty.call(fm.data ?? {}, 'composes')) {
        err('AW_SKILL_SPEC_DRIFT', 'SKILL.md', 'Spec declares composes entries, but SKILL.md frontmatter omits composes:.', 'Re-scaffold SKILL.md or add the matching composes: block to frontmatter.');
      } else if (JSON.stringify(fmComposes) !== JSON.stringify(specComposes)) {
        err(
          'AW_SKILL_SPEC_DRIFT',
          'SKILL.md',
          'SKILL.md frontmatter composes: (' + JSON.stringify(fmComposes) + ') does not match automation-spec.json composes (' + JSON.stringify(specComposes) + ').',
          'Synchronize SKILL.md composes: targets, modes, and sections with automation-spec.json.',
        );
      }
      const fmAudience = fm.data?.audience;
      if (activeSpec.data_sensitivity === 'private_owner' && fmAudience !== 'owner') err('AW_AUDIENCE_MISMATCH', 'SKILL.md', 'data_sensitivity is "private_owner" so SKILL.md frontmatter must set audience: owner.', 'Add "audience: owner" to SKILL.md frontmatter.');
      if (activeSpec.data_sensitivity === 'public' && fmAudience === 'owner') err('AW_AUDIENCE_MISMATCH', 'SKILL.md', 'data_sensitivity is "public" so SKILL.md frontmatter must omit audience: owner.', 'Remove "audience: owner" or set data_sensitivity: "private_owner".');
      if (!/^##\s+Where it stops\b/m.test(skillText)) err('AW_MISSING_STOP_SECTION', 'SKILL.md', 'SKILL.md must include a "## Where it stops" safety boundary section.', 'Add a top-level "## Where it stops" section.');
      if (!/\b(?:done criteria|verification|read[- ]?back|expected state)\b/i.test(skillText)) err('AW_MISSING_DONE_CHECK', 'SKILL.md', 'SKILL.md must document the structured destination verification (done criteria).', 'Include destination, read-back method, and expected state in SKILL.md.');
      const activeSteps = Array.isArray(activeSpec.process?.steps) ? activeSpec.process.steps : [];
      if (sv.effective_tier === 'full' && activeSteps.some((s) => s && typeof s === 'object' && EXTERNAL_SIDE_EFFECTS.has(s.side_effect))) {
        if (!/\b(?:idempotency|claim_before_act|claim-before-act)\b/i.test(skillText)) err('AW_MISSING_IDEMPOTENCY', 'SKILL.md', 'Full-tier side-effecting SKILL.md must document claim-before-act idempotency.', 'Add an Idempotency & state ledger section to SKILL.md.');
        const activeStage = activeSpec.graduation?.current_stage;
        const declaredStages = [...skillText.matchAll(/\*\*Stage:\*\*\s*([123])\b|\*\*Stage\s+([123])\s*\(/gi)].map((dm) =>
          Number(dm[1] ?? dm[2]),
        );
        const conflictingStage = declaredStages.find((st) => st !== activeStage);
        if (activeStage === 1) {
          const hasStage1Boundary = STAGE1_BOUNDARY_RE.test(skillText);
          if (!hasStage1Boundary || conflictingStage !== undefined) {
            err(
              'AW_MISSING_BOUNDARY',
              'SKILL.md',
              conflictingStage !== undefined
                ? 'SKILL.md declares Stage ' + conflictingStage + ', which conflicts with the Stage 1 (Dry-Run only) spec.'
                : 'Stage 1 side-effecting SKILL.md must explicitly state its dry-run / fake-sink / zero-live-writes boundary.',
              'Re-scaffold SKILL.md for Stage 1 or document the Stage 1 dry-run (local/fake sink only, zero live external writes) boundary.',
            );
          }
        } else if (activeStage === 2) {
          const hasStage2Boundary = STAGE2_BOUNDARY_RE.test(skillText);
          if (!hasStage2Boundary || conflictingStage !== undefined) {
            err(
              'AW_MISSING_BOUNDARY',
              'SKILL.md',
              conflictingStage !== undefined
                ? 'SKILL.md declares Stage ' + conflictingStage + ', which conflicts with the Stage 2 (Draft-First / Human-in-the-Loop) spec.'
                : 'Stage 2 side-effecting SKILL.md must state its draft-first / approval / human-in-the-loop boundary.',
              'Re-scaffold SKILL.md for Stage 2 or document the draft-first / owner-approval boundary for every external send/delete/publish step.',
            );
          }
        } else if (conflictingStage !== undefined || (!STAGE1_BOUNDARY_RE.test(skillText) && !STAGE2_BOUNDARY_RE.test(skillText))) {
          err('AW_MISSING_BOUNDARY', 'SKILL.md', 'Side-effecting SKILL.md must state its dry-run / draft-first / approval boundary matching the spec stage.', 'Document the dry-run or human-in-the-loop boundary for every external send/delete/publish step.');
        }
      }
      if (activeSpec.trigger?.payload_trust === 'untrusted' && !/\b(?:isolated|read-only reader|zero side-effect)\b/i.test(skillText)) {
        err('AW_MISSING_READER_ISOLATION', 'SKILL.md', 'SKILL.md for an untrusted-payload workflow must document isolated read-only reader extraction.', 'Describe the isolated read-only reader step before any tool-wielding step.');
      }
    }
  }

  const strictFail = Boolean(options.strict) && warnings.length > 0;
  const ok = errors.length === 0 && !strictFail;
  return {
    ok, command: 'validate-skill', code: ok ? undefined : errors[0]?.code ?? 'AW_STRICT_WARNINGS',
    mode, ...(effectiveTier ? { effective_tier: effectiveTier } : {}), canonical_lint: lintRun.canonical_lint, lines: lineCount,
    errors, warnings, side_effects: 'none', retries_safe: true,
    next_step: ok ? 'Run dry-run proof, then save with gskills mine save.' : undefined,
  };
}

function isConfinedBackupPath(candidate, parentDir, backupsRoot, slug) {
  if (!isNonEmptyString(candidate)) return false;
  const resolved = path.resolve(candidate);
  const base = path.basename(resolved);
  if (!base.startsWith(slug + '.bak-')) return false;
  const parent = path.dirname(resolved);
  return parent === path.resolve(parentDir) || parent === path.resolve(backupsRoot);
}

function checkPendingRecovery(parentDir, slug, libs) {
  const markerPath = path.join(parentDir, '.aw-swap-' + slug + '.json');
  const backupsRoot = path.join(parentDir, '.aw-backups');
  const targetDir = path.join(parentDir, slug);
  const markerStat = fs.lstatSync(markerPath, { throwIfNoEntry: false });
  let orphanedBackups = [];
  for (const dir of [parentDir, backupsRoot]) {
    const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    try {
      for (const n of fs.readdirSync(dir)) {
        if (n.startsWith(slug + '.bak-')) orphanedBackups.push(path.join(dir, n));
      }
    } catch {}
  }
  orphanedBackups.sort();
  const targetExists = Boolean(fs.lstatSync(targetDir, { throwIfNoEntry: false }));
  if (markerStat) {
    if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
      return makeIssue('AW_PATH_UNSAFE', markerPath, 'Recovery marker (.aw-swap-' + slug + '.json) is not a regular file; refusing to read or overwrite.', 'Remove the non-regular recovery marker manually and inspect the target directory before retrying.', libs);
    }
    let markerInfo = null;
    const read = safeReadRegularFile(markerPath, { maxBytes: 65_536, expectedStat: markerStat });
    if (read.ok) {
      try { markerInfo = JSON.parse(read.buffer.toString('utf8')); } catch {}
    }
    const trustedBackup = isConfinedBackupPath(markerInfo?.backup_dir, parentDir, backupsRoot, slug)
      ? path.resolve(markerInfo.backup_dir)
      : orphanedBackups.length
        ? orphanedBackups[orphanedBackups.length - 1]
        : null;
    const guidance = !targetExists && trustedBackup
      ? 'Inspect and restore the backup folder (' + path.relative(parentDir, trustedBackup) + ') back to ' + slug + '/, then remove .aw-swap-' + slug + '.json.'
      : 'Inspect ' + slug + '/' + (trustedBackup ? ' and ' + path.relative(parentDir, trustedBackup) : '') + ', then remove .aw-swap-' + slug + '.json once verified.';
    return makeIssue('AW_RECOVERY_REQUIRED', markerPath, 'Interrupted --force swap marker found (.aw-swap-' + slug + '.json); refusing silent overwrite.', guidance, libs);
  }
  if (!targetExists && orphanedBackups.length > 0) {
    const latestBackup = orphanedBackups[orphanedBackups.length - 1];
    return makeIssue('AW_RECOVERY_REQUIRED', latestBackup, 'Orphaned backup folder found while ' + slug + '/ is missing; refusing silent clobber.', 'Inspect and restore ' + path.relative(parentDir, latestBackup) + ' back to ' + slug + '/ (or remove it if obsolete) before retrying.', libs);
  }
  return null;
}

export async function scaffoldSkill(specPath, options = {}) {
  const libs = options.libs ?? (await loadCanonicalLibs(options));
  const outParent = options.out ? path.resolve(options.out) : null;
  if (!outParent) {
    return { ok: false, command: 'scaffold-skill', code: 'AW_USAGE', errors: [makeIssue('AW_USAGE', '--out', 'scaffold-skill requires --out <parent-dir>.', 'Pass --out ./automation-staging', libs)], warnings: [], side_effects: 'none', retries_safe: true };
  }
  const parentSym = findSymlinkUnderRoot(outParent, options.trustedBases ?? []);
  if (parentSym) {
    return { ok: false, command: 'scaffold-skill', code: 'AW_PATH_UNSAFE', errors: [makeIssue('AW_PATH_UNSAFE', outParent, 'Output parent directory contains a symbolic link.', 'Use a plain local directory for --out.', libs)], warnings: [], side_effects: 'none', retries_safe: true };
  }
  const specRes = await validateSpecFile(specPath, { ...options, libs });
  if (!specRes.ok) {
    return { ok: false, command: 'scaffold-skill', code: specRes.code, errors: specRes.errors, warnings: specRes.warnings, side_effects: 'none', retries_safe: true };
  }
  const spec = specRes.spec;
  const slug = spec.name;
  fs.mkdirSync(outParent, { recursive: true });

  const recoveryIssue = checkPendingRecovery(outParent, slug, libs);
  if (recoveryIssue) {
    return { ok: false, command: 'scaffold-skill', code: 'AW_RECOVERY_REQUIRED', errors: [recoveryIssue], warnings: [], side_effects: 'none', retries_safe: false };
  }

  const targetDir = path.join(outParent, slug);
  const existingTarget = fs.lstatSync(targetDir, { throwIfNoEntry: false });
  if (existingTarget) {
    if (existingTarget.isSymbolicLink()) {
      return { ok: false, command: 'scaffold-skill', code: 'AW_PATH_UNSAFE', errors: [makeIssue('AW_PATH_UNSAFE', targetDir, 'Target skill path is a symbolic link.', 'Remove the symlink or choose a fresh --out directory.', libs)], warnings: [], side_effects: 'none', retries_safe: true };
    }
    if (!options.force) {
      return { ok: false, command: 'scaffold-skill', code: 'AW_TARGET_EXISTS', errors: [makeIssue('AW_TARGET_EXISTS', targetDir, 'Skill folder already exists; refusing to overwrite without --force.', 'Update the existing skill in place, choose a fresh --out parent, or pass --force.', libs)], warnings: [], side_effects: 'none', retries_safe: true };
    }
    const preBackupsRoot = path.join(outParent, '.aw-backups');
    const preBackupsStat = fs.lstatSync(preBackupsRoot, { throwIfNoEntry: false });
    if (preBackupsStat && (preBackupsStat.isSymbolicLink() || !preBackupsStat.isDirectory())) {
      return {
        ok: false, command: 'scaffold-skill', code: 'AW_PATH_UNSAFE',
        errors: [makeIssue('AW_PATH_UNSAFE', preBackupsRoot, 'Backup directory (.aw-backups) is a symbolic link or not a plain directory; refusing --force swap.', 'Remove the unsafe .aw-backups entry before re-running scaffold-skill --force.', libs)],
        warnings: [], side_effects: 'none', retries_safe: true,
      };
    }
  }

  const extractLocalRelativeImports = (jsText) => {
    const stripped = jsText
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^[ \t]*\/\/[^\n]*$/gm, '');
    const specs = [];
    const importRe = /(?:\b(?:import|export)\s+(?:[^'"]*?\bfrom\s+)?|\b(?:import|require)\s*\(\s*)['"](\.\.?\/[^'"\n]+)['"]/g;
    for (const m of stripped.matchAll(importRe)) specs.push(m[1]);
    return [...new Set(specs)];
  };

  const getPreservedPrecheck = (previous, relPath) => {
    const content = previous.bytes.get(relPath);
    if (!content) return { preserved: false };
    const text = content.toString('utf8');
    const executableCode = text
      .replace(/^#![^\n]*\n?/, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^[ \t]*\/\/[^\n]*$/gm, '')
      .trim();
    if (!executableCode || text.includes(PRECHECK_SENTINEL)) return { preserved: false };

    // Transitively collect confined local sibling helper files imported by the preserved precheck.
    const extras = new Map();
    const queue = [{ fromRel: relPath, src: text }];
    const seen = new Set([relPath]);
    while (queue.length > 0) {
      const { fromRel, src } = queue.shift();
      const fromDir = path.posix.dirname(fromRel);
      for (const specStr of extractLocalRelativeImports(src)) {
        const cleaned = specStr.split(/[?#]/)[0];
        if (!cleaned) continue;
        const joined = fromDir === '.' ? cleaned : fromDir + '/' + cleaned;
        const resolved = path.posix.normalize(joined);
        if (!resolved || resolved === '.' || resolved === '..' || resolved.startsWith('../') || RESERVED_SKILL_META_FILES.has(resolved.toLowerCase())) {
          return { preserved: false, unsafeDep: resolved || specStr };
        }
        const candidates = path.posix.extname(resolved)
          ? [resolved]
          : [resolved, resolved + '.mjs', resolved + '.js', resolved + '.cjs', resolved + '.json'];
        const matchedRel = candidates.find((candidate) => previous.bytes.has(candidate));
        if (!matchedRel || RESERVED_SKILL_META_FILES.has(matchedRel.toLowerCase())) return { unsafeDep: resolved };
        if (seen.has(matchedRel)) continue;
        seen.add(matchedRel);
        const dep = previous.bytes.get(matchedRel);
        extras.set(matchedRel, dep);
        if (/\.(?:mjs|cjs|js|ts|mts|cts)$/i.test(matchedRel)) {
          queue.push({ fromRel: matchedRel, src: dep.toString('utf8') });
        }
      }
    }
    return { preserved: true, content, extras };
  };

  const stageRoot = path.join(outParent, '.aw-stage-' + crypto.randomBytes(6).toString('hex'));
  const stagedSlugDir = path.join(stageRoot, slug);
  const hasPrecheck = shouldGeneratePrecheck(spec);
  const precheckRel = hasPrecheck ? getExpectedPrecheckRel(spec) : null;
  const isPrivateOwner = spec.data_sensitivity === 'private_owner';
  const dirMode = isPrivateOwner ? 0o700 : 0o755;
  const fileMode = isPrivateOwner ? 0o600 : 0o644;
  const execMode = isPrivateOwner ? 0o700 : 0o755;
  const warnings = [...specRes.warnings];
  let precheckPreserved = false;
  let precheckStubGenerated = false;
  let stubWarningIndex = -1;

  try {
    fs.mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(stageRoot, 0o700); } catch {}
    fs.mkdirSync(stagedSlugDir, { recursive: true, mode: dirMode });
    try { fs.chmodSync(stagedSlugDir, dirMode); } catch {}
    const skillMdPath = path.join(stagedSlugDir, 'SKILL.md');
    const bundledSpecPath = path.join(stagedSlugDir, 'automation-spec.json');
    fs.writeFileSync(skillMdPath, renderScaffoldSkillMd(spec, specRes.effective_tier, hasPrecheck, libs, precheckRel), { mode: fileMode });
    try { fs.chmodSync(skillMdPath, fileMode); } catch {}
    fs.writeFileSync(bundledSpecPath, JSON.stringify(spec, null, 2) + '\n', { mode: fileMode });
    try { fs.chmodSync(bundledSpecPath, fileMode); } catch {}
    const previous = existingTarget ? walkDirSafely(targetDir, [outParent], existingTarget) : null;
    if (previous && !previous.ok) {
      fs.rmSync(stageRoot, { recursive: true, force: true });
      return { ok: false, command: 'scaffold-skill', code: 'AW_PATH_UNSAFE',
        errors: previous.unsafe.map((entry) => makeIssue('AW_PATH_UNSAFE', entry.file, entry.reason, 'Make the previous folder safe to read before replacing it.', libs)),
        warnings, side_effects: 'none', retries_safe: true };
    }
    let previousSpec = null;
    if (previous?.bytes.has('automation-spec.json')) {
      try { previousSpec = JSON.parse(previous.bytes.get('automation-spec.json').toString('utf8')); } catch {}
    }
    const canCopy = previousSpec?.name === slug && (isPrivateOwner || previousSpec.data_sensitivity === 'public') &&
      (await validateSpec(previousSpec, { libs })).ok;
    const previousPrecheck = canCopy ? getExpectedPrecheckRel(previousSpec) : null;
    const retained = canCopy ? new Map([...previous.bytes].filter(([rel]) =>
      rel.startsWith('scripts/') && rel !== precheckRel && rel !== previousPrecheck)) : new Map();
    if (hasPrecheck && precheckRel) {
      const precheckAbs = path.join(stagedSlugDir, ...precheckRel.split('/'));
      const precheckParent = path.dirname(precheckAbs);
      fs.mkdirSync(precheckParent, { recursive: true, mode: dirMode });
      try { fs.chmodSync(precheckParent, dirMode); } catch {}
      const preserved = canCopy && previousPrecheck === precheckRel ? getPreservedPrecheck(previous, precheckRel) : { preserved: false };
      if (preserved.unsafeDep) {
        fs.rmSync(stageRoot, { recursive: true, force: true });
        return {
          ok: false,
          command: 'scaffold-skill',
          code: 'AW_PATH_UNSAFE',
          errors: [
            makeIssue(
              'AW_PATH_UNSAFE',
              preserved.unsafeDep,
              'Existing precheck script imports a missing, symlinked, reserved, or out-of-folder local dependency (' + preserved.unsafeDep + '); refusing --force swap.',
              'Fix the local import in ' + precheckRel + ' or update the skill manually before re-running scaffold-skill --force.',
              libs,
            ),
          ],
          warnings,
          side_effects: 'none',
          retries_safe: true,
        };
      }
      if (preserved.preserved) {
        fs.writeFileSync(precheckAbs, preserved.content, { mode: execMode });
        try { fs.chmodSync(precheckAbs, execMode); } catch {}
        for (const [rel, buf] of preserved.extras) retained.set(rel, buf);
        precheckPreserved = true;
      } else {
        fs.writeFileSync(precheckAbs, renderPrecheckStub(slug), { mode: execMode });
        try { fs.chmodSync(precheckAbs, execMode); } catch {}
        precheckStubGenerated = true;
        stubWarningIndex = warnings.length;
        warnings.push(makeIssue('AW_WARN_PRECHECK_STUB', precheckRel, 'Generated fail-closed precheck stub throws ' + PRECHECK_SENTINEL + ' until implemented and will fail regular validate-skill.', 'Implement the read-only source check in ' + precheckRel + ' and remove the sentinel before running validate-skill.', libs));
      }
    }

    const claimRel = ['scripts', 'claim.mjs'].join('/');
    if (spec.idempotency?.strategy === 'claim_before_act' && !retained.has(claimRel)) {
      const claimAbs = path.join(stagedSlugDir, ...claimRel.split('/'));
      fs.mkdirSync(path.dirname(claimAbs), { recursive: true, mode: dirMode });
      try { fs.chmodSync(path.dirname(claimAbs), dirMode); } catch {}
      fs.writeFileSync(claimAbs, renderClaimHelper(slug), { mode: execMode });
      try { fs.chmodSync(claimAbs, execMode); } catch {}
    }

    for (const [rel, buf] of retained) {
      const dest = path.join(stagedSlugDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: dirMode });
      fs.writeFileSync(dest, buf, { mode: previous.tree.get(rel).executable ? execMode : fileMode, flag: 'wx' });
    }

    const preCheck = await validateSkill(stagedSlugDir, {
      libs,
      disableCanonicalLint: options.disableCanonicalLint,
      gskillsBin: options.gskillsBin,
      allowUnimplementedStub: true,
      allowPendingScripts: true,
      previousFiles: previous?.bytes,
      siblingSkillsDir: outParent,
      ...(options.installedSkillsDir ? { installedSkillsDir: options.installedSkillsDir } : {}),
      ...(options.state ? { state: options.state } : {}),
      ...(options.env ? { env: options.env } : {}),
      trustedBases: [outParent, ...(options.trustedBases ?? [])],
    });
    if (!preCheck.ok) {
      fs.rmSync(stageRoot, { recursive: true, force: true });
      return { ok: false, command: 'scaffold-skill', code: preCheck.code, canonical_lint: preCheck.canonical_lint, errors: preCheck.errors, warnings: [...warnings, ...preCheck.warnings], side_effects: 'none', retries_safe: true };
    }
    pushOnce(warnings, preCheck.warnings);

    if (!existingTarget) {
      fs.renameSync(stagedSlugDir, targetDir);
      fs.rmSync(stageRoot, { recursive: true, force: true });
      return {
        ok: true, command: 'scaffold-skill', skill_dir: targetDir, canonical_lint: preCheck.canonical_lint,
        precheck_stub_generated: precheckStubGenerated, precheck_preserved: false,
        errors: [], warnings, side_effects: 'complete', retries_safe: false,
        next_step: precheckStubGenerated ? 'Implement ' + precheckRel + ', then run validate-skill ' + targetDir : 'Run validate-skill ' + targetDir,
      };
    }

    const backupsRoot = path.join(outParent, '.aw-backups');
    const backupsPreStat = fs.lstatSync(backupsRoot, { throwIfNoEntry: false });
    if (backupsPreStat && (backupsPreStat.isSymbolicLink() || !backupsPreStat.isDirectory())) {
      fs.rmSync(stageRoot, { recursive: true, force: true });
      return {
        ok: false, command: 'scaffold-skill', code: 'AW_PATH_UNSAFE',
        errors: [makeIssue('AW_PATH_UNSAFE', backupsRoot, 'Backup directory (.aw-backups) is a symbolic link or not a plain directory; refusing --force swap.', 'Remove the unsafe .aw-backups entry before re-running scaffold-skill --force.', libs)],
        warnings, side_effects: 'none', retries_safe: true,
      };
    }
    fs.mkdirSync(backupsRoot, { recursive: true, mode: 0o700 });
    const backupsPostStat = fs.lstatSync(backupsRoot);
    if (backupsPostStat.isSymbolicLink() || !backupsPostStat.isDirectory()) {
      fs.rmSync(stageRoot, { recursive: true, force: true });
      return {
        ok: false, command: 'scaffold-skill', code: 'AW_PATH_UNSAFE',
        errors: [makeIssue('AW_PATH_UNSAFE', backupsRoot, 'Backup directory (.aw-backups) is not a plain directory; refusing --force swap.', 'Remove the unsafe .aw-backups entry before re-running scaffold-skill --force.', libs)],
        warnings, side_effects: 'none', retries_safe: true,
      };
    }
    try { fs.chmodSync(backupsRoot, 0o700); } catch {}
    const backupDir = path.join(backupsRoot, slug + '.bak-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'));
    const markerPath = path.join(outParent, '.aw-swap-' + slug + '.json');
    const writeMarker = (phase) => writeFileAtomic(markerPath, JSON.stringify({ slug, phase, target_dir: targetDir, backup_dir: backupDir, stage_dir: stagedSlugDir, started_at: new Date().toISOString() }, null, 2) + '\n', 0o600);

    writeMarker('backing_up');
    fs.renameSync(targetDir, backupDir);
    writeMarker('publishing');

    try {
      if (options._faultInject === 'before_publish') throw Object.assign(new Error('Injected swap publish failure'), { code: 'EIO' });
      if (options._faultInject === 'crash_leaving_marker') throw Object.assign(new Error('Simulated process crash mid-swap'), { code: 'EIO', _skipRollback: true });
      fs.renameSync(stagedSlugDir, targetDir);
    } catch (swapErr) {
      if (!swapErr._skipRollback) {
        try {
          fs.renameSync(backupDir, targetDir);
          fs.rmSync(markerPath, { force: true });
          fs.rmSync(stageRoot, { recursive: true, force: true });
          return { ok: false, command: 'scaffold-skill', code: 'AW_IO_ERROR', errors: [makeIssue('AW_IO_ERROR', targetDir, 'Publish failed and original skill folder was restored intact (' + swapErr.message + ').', 'Resolve filesystem issue and re-run scaffold-skill.', libs)], warnings, side_effects: 'none', retries_safe: true };
        } catch (rbErr) {
          return { ok: false, command: 'scaffold-skill', code: 'AW_IO_ERROR', backup_path: backupDir, errors: [makeIssue('AW_IO_ERROR', targetDir, 'Publish failed and automatic rollback could not complete (' + rbErr.message + '). Recovery marker preserved.', 'Restore ' + path.relative(outParent, backupDir) + ' to ' + slug + '/ and remove .aw-swap-' + slug + '.json.', libs)], warnings, side_effects: 'partial', retries_safe: false };
        }
      }
      return { ok: false, command: 'scaffold-skill', code: 'AW_IO_ERROR', backup_path: backupDir, errors: [makeIssue('AW_IO_ERROR', targetDir, 'Swap interrupted before publish (' + swapErr.message + '). Recovery marker preserved.', 'Restore ' + path.relative(outParent, backupDir) + ' to ' + slug + '/ and remove .aw-swap-' + slug + '.json.', libs)], warnings, side_effects: 'partial', retries_safe: false };
    }

    fs.rmSync(markerPath, { force: true });
    fs.rmSync(stageRoot, { recursive: true, force: true });
    const backupRel = path.relative(outParent, backupDir);
    if (precheckStubGenerated && stubWarningIndex >= 0) {
      warnings[stubWarningIndex] = makeIssue(
        'AW_WARN_PRECHECK_STUB',
        precheckRel,
        'Generated fail-closed precheck stub throws ' + PRECHECK_SENTINEL + ' until implemented and will fail regular validate-skill (previous folder backed up at ' + backupRel + ').',
        'Implement the read-only source check in ' + precheckRel + ' (or inspect backup at ' + backupRel + ') and remove the sentinel before running validate-skill.',
        libs,
      );
    }
    return {
      ok: true, command: 'scaffold-skill', skill_dir: targetDir, backup_path: backupDir, canonical_lint: preCheck.canonical_lint,
      precheck_stub_generated: precheckStubGenerated, precheck_preserved: precheckPreserved,
      ...(precheckPreserved ? { precheck_path: precheckRel } : {}),
      errors: [], warnings, side_effects: 'complete', retries_safe: false,
      next_step: precheckStubGenerated
        ? 'Implement ' + precheckRel + ' (previous folder backed up at ' + backupRel + '), then run validate-skill ' + targetDir
        : precheckPreserved
          ? 'Preserved existing ' + precheckRel + ' (previous folder backed up at ' + backupRel + '); run validate-skill ' + targetDir
          : 'Run validate-skill ' + targetDir,
    };
  } catch (e) {
    try { fs.rmSync(stageRoot, { recursive: true, force: true }); } catch {}
    throw e;
  }
}

export function claimActionAtomic(stateDir, key, metadata = {}) {
  if (!isNonEmptyString(key)) throw new Error('AW_IDEMPOTENCY_INVALID: key must be a non-empty string');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(stateDir, 0o700); } catch {}
  const hash = crypto.createHash('sha256').update(key).digest('hex');
  const claimPath = path.join(stateDir, hash + '.claim.json');
  const payload = { key_hash: hash, state: 'pending', claimed_at: new Date().toISOString(), ...metadata };
  try {
    writeFileExclusive(claimPath, JSON.stringify(payload, null, 2) + '\n', 0o600);
    return { claimed: true, claim_path: claimPath, record: payload };
  } catch (e) {
    if (e.code === 'EEXIST') {
      const read = safeReadRegularFile(claimPath, { maxBytes: 1 << 20 });
      let existing = null;
      if (read.ok) {
        try {
          const parsed = JSON.parse(read.buffer.toString('utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && isNonEmptyString(parsed.state)) {
            existing = parsed;
          }
        } catch {}
      }
      if (!existing) {
        return { claimed: false, duplicate: false, corrupt: true, claim_path: claimPath, existing: null };
      }
      return { claimed: false, duplicate: true, corrupt: false, claim_path: claimPath, existing };
    }
    throw e;
  }
}

export function updateClaimStateAtomic(claimPath, nextState, extra = {}) {
  const read = safeReadRegularFile(claimPath, { maxBytes: 1 << 20 });
  if (!read.ok) throw new Error('AW_IO_ERROR: cannot read claim file (' + read.reason + ')');
  const current = JSON.parse(read.buffer.toString('utf8'));
  const updated = { ...current, ...extra, state: nextState, updated_at: new Date().toISOString() };
  writeFileAtomic(claimPath, JSON.stringify(updated, null, 2) + '\n', 0o600);
  return updated;
}

export function sanitizeAlertError(err, libs = null) {
  const rawMsg = err instanceof Error ? err.message : String(err ?? 'observation failure');
  const stripped = rawMsg.slice(0, 4096)
    .replace(/(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi, '[REDACTED_AUTH]')
    .replace(ALERT_PRIVKEY_RE, '[REDACTED_KEY]')
    .replace(ALERT_TOKEN_RE, '[REDACTED_TOKEN]')
    .replace(ALERT_SECRET_ASSIGN_RE, '$1$2[REDACTED_SECRET]')
    .replace(/https?:\/\/[^\s]+/gi, '[REDACTED_URL]');
  return redactSensitiveText(stripped, libs).slice(0, 200);
}

function sanitizeAlertCode(err, libs = null) {
  const rawCode =
    err && typeof err === 'object' && typeof err.code === 'string' && err.code.trim()
      ? err.code.trim()
      : err instanceof Error && typeof err.name === 'string' && err.name.trim()
        ? err.name.trim()
        : 'OBSERVATION_ERROR';
  const scrubbed = sanitizeAlertError(rawCode, libs);
  return scrubbed === rawCode && /^[A-Za-z0-9_.-]{1,64}$/.test(scrubbed) ? scrubbed : 'OBSERVATION_ERROR';
}

export async function runConditionWatcher(observeFn, { onAlert, libs = null } = {}) {
  try {
    const result = await observeFn();
    if (!result || typeof result.fire !== 'boolean') {
      throw new Error('Observation returned invalid shape (expected { fire: boolean })');
    }
    return { ok: true, exitCode: 0, ...result };
  } catch (err) {
    const alert = {
      ok: false,
      exitCode: 1,
      on_observation_error: 'alert',
      error_code: sanitizeAlertCode(err, libs),
      error: sanitizeAlertError(err, libs),
    };
    if (typeof onAlert === 'function') onAlert(alert);
    return alert;
  }
}

export function writeSanitizedTrace(err, libs = null, options = {}) {
  const dir = options.traceDir ?? os.tmpdir();
  const tracePath = path.join(dir, 'automate-workflow-trace-' + Date.now() + '-' + crypto.randomBytes(6).toString('hex') + '.log');
  const rawBody = 'timestamp: ' + new Date().toISOString() + '\ncode: ' + (err?.code ?? 'AW_UNEXPECTED') + '\nmessage: ' + (err?.message ?? String(err)) + '\nstack:\n' + (err?.stack ?? '') + '\n';
  const safeBody = redactSensitiveText(rawBody, libs);
  try {
    fs.writeFileSync(tracePath, safeBody, { flag: 'wx', mode: 0o600 });
    try { fs.chmodSync(tracePath, 0o600); } catch {}
    return { ok: true, trace_path: tracePath };
  } catch (writeErr) {
    const fallbackLine = 'AW_TRACE_FALLBACK: could not write trace file (' + (writeErr?.code ?? 'IO') + '): ' + redactSensitiveText(err?.message ?? String(err), libs);
    return { ok: false, trace_path: null, fallback: fallbackLine };
  }
}

function renderClaimHelper(slug) {
  return [
    '#!/usr/bin/env node',
    '// Zero-dependency atomic wx claim-before-act helper generated for ' + slug + '.',
    'import crypto from "node:crypto";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";',
    '',
    'function claimFile(stateDir, key) {',
    '  const hash = crypto.createHash("sha256").update(String(key)).digest("hex");',
    '  return { hash, file: path.join(stateDir, hash + ".claim.json") };',
    '}',
    '',
    'export function claimAction(stateDir, key, meta = {}) {',
    '  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });',
    '  const { hash, file } = claimFile(stateDir, key);',
    '  const record = { key_hash: hash, state: "pending", claimed_at: new Date().toISOString(), ...meta };',
    '  try {',
    '    fs.writeFileSync(file, JSON.stringify(record, null, 2) + "\\n", { flag: "wx", mode: 0o600 });',
    '    try { fs.chmodSync(file, 0o600); } catch {}',
    '    return { ok: true, claimed: true, duplicate: false, claim_path: file, record };',
    '  } catch (e) {',
    '    if (e?.code === "EEXIST") {',
    '      let existing = null;',
    '      try { existing = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}',
    '      if (!existing || typeof existing !== "object" || typeof existing.state !== "string") {',
    '        return { ok: false, claimed: false, duplicate: false, corrupt_claim: true, error: "corrupt_claim", claim_path: file };',
    '      }',
    '      return { ok: true, claimed: false, duplicate: true, claim_path: file, existing };',
    '    }',
    '    throw e;',
    '  }',
    '}',
    '',
    'export function updateClaim(stateDir, key, status, extra = {}) {',
    '  const { hash, file } = claimFile(stateDir, key);',
    '  const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { key_hash: hash };',
    '  const next = { ...prev, state: status, updated_at: new Date().toISOString(), ...extra };',
    '  const tmp = file + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp";',
    '  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\\n", { flag: "wx", mode: 0o600 });',
    '  try { fs.chmodSync(tmp, 0o600); } catch {}',
    '  fs.renameSync(tmp, file);',
    '  return { ok: true, claim_path: file, record: next };',
    '}',
    '',
    'function realOrAbs(p) { try { return fs.realpathSync(p); } catch { return path.resolve(p); } }',
    'const isMain = Boolean(process.argv[1]) && realOrAbs(process.argv[1]) === realOrAbs(fileURLToPath(import.meta.url));',
    'if (isMain) {',
    '  const [cmd, stateDir, key, status] = process.argv.slice(2);',
    '  if (cmd === "claim" && stateDir && key) { console.log(JSON.stringify(claimAction(stateDir, key), null, 2)); }',
    '  else if (cmd === "update" && stateDir && key && status) { console.log(JSON.stringify(updateClaim(stateDir, key, status), null, 2)); }',
    '  else { console.error("usage: claim.mjs claim <state-dir> <key> | update <state-dir> <key> <status>"); process.exit(2); }',
    '}',
    '',
  ].join('\n');
}

export async function dryRunSkill(skillDir, options = {}) {
  const libs = options.libs ?? (await loadCanonicalLibs(options));
  const val = await validateSkill(skillDir, { ...options, libs });
  if (!val.ok) {
    return {
      ok: false,
      command: 'dry-run',
      code: val.code || 'AW_DRY_RUN_FAILED',
      skill_dir: val.skill_dir,
      errors: val.errors,
      warnings: val.warnings,
      side_effects: 'none',
      retries_safe: true,
    };
  }
  const absSkill = val.skill_dir || val.dir || path.resolve(skillDir);
  const specFile = options.specPath ? path.resolve(options.specPath) : path.join(absSkill, 'automation-spec.json');
  if (!fs.existsSync(specFile)) {
    return {
      ok: false,
      command: 'dry-run',
      code: 'AW_MISSING_SPEC',
      skill_dir: absSkill,
      errors: [makeIssue('AW_MISSING_SPEC', 'spec', 'Missing automation-spec.json for dry-run at ' + specFile + '.', 'Pass --spec <spec-path> or scaffold the skill with its spec.', libs)],
      warnings: val.warnings,
      side_effects: 'none',
      retries_safe: true,
    };
  }
  let spec;
  try {
    spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
  } catch (e) {
    return {
      ok: false,
      command: 'dry-run',
      code: 'AW_INVALID_SPEC',
      skill_dir: absSkill,
      errors: [makeIssue('AW_INVALID_SPEC', 'spec', 'Could not parse spec JSON: ' + (e?.message || String(e)), 'Fix JSON syntax in ' + specFile + '.', libs)],
      warnings: val.warnings,
      side_effects: 'none',
      retries_safe: true,
    };
  }
  let evidence = null;
  if (options.evidencePath) {
    try {
      evidence = JSON.parse(fs.readFileSync(path.resolve(options.evidencePath), 'utf8'));
      if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) throw new Error('evidence must be a JSON object');
    } catch (e) {
      return {
        ok: false,
        command: 'dry-run',
        code: 'AW_INVALID_EVIDENCE',
        skill_dir: absSkill,
        errors: [makeIssue('AW_INVALID_EVIDENCE', 'evidence', 'Could not read --evidence JSON: ' + (e?.message || String(e)), 'Pass a JSON object with { cases_tested, destination_readback_verified, passed }.', libs)],
        warnings: val.warnings,
        side_effects: 'none',
        retries_safe: true,
      };
    }
  }
  const tier = val.effective_tier || spec.risk_tier || 'light';
  const usesClaim = spec.idempotency?.strategy === 'claim_before_act';
  const examples = Array.isArray(spec.examples) ? spec.examples : [];
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-dry-run-'));
  const specRawText = fs.readFileSync(specFile, 'utf8');
  const skillMdPath = path.join(absSkill, 'SKILL.md');
  const digestHash = crypto.createHash('sha256');
  const collectDigestFiles = (dir, relBase = '') => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (ent.name.startsWith('.') || ent.name === 'node_modules' || ent.isSymbolicLink()) continue;
      const abs = path.join(dir, ent.name);
      const rel = relBase ? relBase + '/' + ent.name : ent.name;
      if (ent.isDirectory()) out.push(...collectDigestFiles(abs, rel));
      else if (ent.isFile() && !/\.(?:jsonl|log)$/i.test(ent.name)) out.push({ rel, abs });
    }
    return out;
  };
  for (const f of collectDigestFiles(absSkill)) {
    digestHash.update(f.rel + '\0');
    digestHash.update(fs.readFileSync(f.abs));
    digestHash.update('\n---\n');
  }
  const workflowDigest = digestHash.digest('hex');
  let duplicateSuppressed = false;
  let claimHelperVerified = false;
  let observationErrorChecked = false;
  try {
    if (usesClaim) {
      const claimDir = path.join(tmpBase, 'claims');
      const k1 = (spec.name || 'skill') + ':dry-run-1';
      const k2 = (spec.name || 'skill') + ':dry-run-2';
      const helperPath = path.join(absSkill, 'scripts', 'claim.mjs');
      if (!fs.existsSync(helperPath)) {
        return {
          ok: false, command: 'dry-run', code: 'AW_DRY_RUN_FAILED', skill_dir: absSkill,
          errors: [makeIssue('AW_DRY_RUN_FAILED', 'idempotency', 'Missing required claim helper (' + path.join('scripts', 'claim.mjs') + ') for claim_before_act strategy; dry-run will not substitute an internal implementation.', 'Re-scaffold or restore the generated claim helper before running dry-run.', libs)],
          warnings: val.warnings, side_effects: 'none', retries_safe: true,
        };
      }
      const helperLst = fs.lstatSync(helperPath);
      if (helperLst.isSymbolicLink() || !helperLst.isFile()) {
        return {
          ok: false, command: 'dry-run', code: 'AW_DRY_RUN_FAILED', skill_dir: absSkill,
          errors: [makeIssue('AW_DRY_RUN_FAILED', 'idempotency', 'The claim helper must be a regular file inside the skill folder.', 'Replace the symlink with the generated claim.mjs file.', libs)],
          warnings: val.warnings, side_effects: 'none', retries_safe: true,
        };
      }
      const expectedHelper = renderClaimHelper(spec.name);
      const actualHelper = fs.readFileSync(helperPath, 'utf8');
      if (actualHelper !== expectedHelper) {
        return {
          ok: false, command: 'dry-run', code: 'AW_DRY_RUN_CUSTOM_HELPER', skill_dir: absSkill,
          errors: [makeIssue('AW_DRY_RUN_CUSTOM_HELPER', 'idempotency', 'The claim helper differs from the canonical generated helper; dry-run refuses to import untrusted or customized skill code into the host process.', 'Verify custom claim.mjs in an isolated credential-free test harness or regenerate the canonical claim helper.', libs)],
          warnings: val.warnings, side_effects: 'none', retries_safe: true,
        };
      }
      // Canonical helper bytes verified: exercise the exact matching atomic wx + corrupt-claim semantics without importing skill code.
      const c1 = claimActionAtomic(claimDir, k1, { dry_run: true });
      const dup = claimActionAtomic(claimDir, k1, { dry_run: true });
      const c2 = claimActionAtomic(claimDir, k2, { dry_run: true });
      const upd = updateClaimStateAtomic(c1.claim_path, 'verified_done', { dry_run: true });
      const corruptKey = (spec.name || 'skill') + ':dry-run-corrupt';
      const corruptHash = crypto.createHash('sha256').update(corruptKey).digest('hex');
      fs.writeFileSync(path.join(claimDir, corruptHash + '.claim.json'), '', { mode: 0o600 });
      const corruptRes = claimActionAtomic(claimDir, corruptKey, { dry_run: true });
      claimHelperVerified = Boolean(c1.claimed && dup.duplicate && !dup.claimed && c2.claimed && upd.state === 'verified_done' && corruptRes.corrupt === true && !corruptRes.duplicate && !corruptRes.claimed);
      duplicateSuppressed = claimHelperVerified;
      if (!duplicateSuppressed) {
        return {
          ok: false, command: 'dry-run', code: 'AW_DRY_RUN_FAILED', skill_dir: absSkill,
          errors: [makeIssue('AW_DRY_RUN_FAILED', 'idempotency', 'Atomic wx claim duplicate-suppression or corrupt-claim check failed.', 'Verify claim state directory permissions and idempotency configuration.', libs)],
          warnings: val.warnings, side_effects: 'none', retries_safe: true,
        };
      }
    }
    const expectedPreRel = getExpectedPrecheckRel(spec);
    const needsWatcherCheck = Boolean(expectedPreRel);
    if (needsWatcherCheck) {
      const preRel = expectedPreRel;
      const preAbs = path.resolve(absSkill, preRel);
      const relCheck = path.relative(absSkill, preAbs);
      if (!fs.existsSync(preAbs) || relCheck.startsWith('..') || path.isAbsolute(relCheck) || fs.lstatSync(preAbs).isSymbolicLink()) {
        return {
          ok: false, command: 'dry-run', code: 'AW_DRY_RUN_FAILED', skill_dir: absSkill,
          errors: [makeIssue('AW_DRY_RUN_FAILED', 'trigger', 'Missing or out-of-root condition-watcher precheck script: ' + preRel, 'Create the precheck script inside the skill folder.', libs)],
          warnings: val.warnings, side_effects: 'none', retries_safe: true,
        };
      }
      const preText = fs.readFileSync(preAbs, 'utf8');
      const swallowsErrors = /catch\s*(?:\([^)]*\))?\s*\{\s*return\s*\{[^}]*fire\s*:\s*false/.test(preText)
        || /catch\s*(?:\([^)]*\))?\s*\{\s*process\.exit\(\s*0\s*\)/.test(preText);
      const isAlwaysIdleStub = /^\s*export\s+(?:async\s+)?function\s+observe\s*\([^)]*\)\s*\{\s*return\s*\{\s*fire\s*:\s*false\s*\}\s*;?\s*\}\s*$/.test(preText);
      const w = await runConditionWatcher(() => { throw new Error('simulated observation failure'); });
      const harnessFailsClosed = w.ok === false && w.exitCode === 1 && w.on_observation_error === 'alert' && w.fire !== true;
      observationErrorChecked = Boolean(harnessFailsClosed && !swallowsErrors && (Boolean(options.structuralOnly) ? true : !isAlwaysIdleStub));
      if (!observationErrorChecked) {
        return {
          ok: false, command: 'dry-run', code: 'AW_DRY_RUN_FAILED', skill_dir: absSkill,
          errors: [makeIssue('AW_DRY_RUN_FAILED', 'trigger', swallowsErrors ? 'Precheck script silently catches errors and returns fire: false or exit 0.' : 'Precheck script is an always-idle stub and has not proven fail-closed observation error handling.', 'Ensure the real precheck fails closed (non-zero exit / alert) when observation fails.', libs)],
          warnings: val.warnings, side_effects: 'none', retries_safe: true,
        };
      }
    }
    const specRunLog = spec.data_and_feedback?.run_log;
    const rawLog = options.runLog || (typeof specRunLog === 'string' ? specRunLog : specRunLog?.path) || path.join(tmpBase, 'runs.jsonl');
    const resolvedLog = rawLog.startsWith('~/') ? path.join(os.homedir(), rawLog.slice(2)) : path.resolve(rawLog);
    const resolveNearestReal = (p) => {
      const rest = [];
      let cur = path.resolve(p);
      while (!fs.existsSync(cur)) {
        const parent = path.dirname(cur);
        if (parent === cur) break;
        rest.unshift(path.basename(cur));
        cur = parent;
      }
      return path.join(fs.existsSync(cur) ? fs.realpathSync(cur) : cur, ...rest);
    };
    const isUnsafeLogTarget = () => {
      if (!/\.(?:jsonl|log)$/i.test(resolvedLog)) return 'run_log destination must end with .jsonl or .log';
      let cur = resolvedLog;
      while (true) {
        try {
          const st = fs.lstatSync(cur);
          if (st.isSymbolicLink()) return 'run_log path must not traverse or target a symlink';
          if (cur === resolvedLog && !st.isFile()) return 'run_log destination exists and is not a regular file';
          break;
        } catch (err) {
          if (err?.code !== 'ENOENT') return 'cannot inspect run_log destination: ' + (err?.message || String(err));
          const parent = path.dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
      }
      const realLog = resolveNearestReal(resolvedLog);
      const protectedPaths = [specFile, skillMdPath];
      if (options.evidencePath) protectedPaths.push(path.resolve(options.evidencePath));
      for (const pp of protectedPaths) {
        if (fs.existsSync(pp) && realLog === fs.realpathSync(pp)) return 'run_log destination aliases a protected workflow input file';
      }
      const realSkill = fs.realpathSync(absSkill);
      if (realLog === realSkill || realLog.startsWith(realSkill + path.sep)) return 'run_log destination must stay outside the skill package directory';
      return null;
    };
    const logDestErr = isUnsafeLogTarget();
    if (logDestErr) {
      return {
        ok: false,
        command: 'dry-run',
        code: 'AW_PATH_UNSAFE',
        skill_dir: absSkill,
        errors: [makeIssue('AW_PATH_UNSAFE', 'data_and_feedback.run_log', logDestErr + ': ' + rawLog, 'Use a regular .jsonl or .log path outside the skill package (for example ~/.local/state/gskills/run-logs/<slug>/runs.jsonl).', libs)],
        warnings: val.warnings,
        side_effects: 'none',
        retries_safe: true,
      };
    }
    const isPrivate = spec.data_sensitivity === 'private_owner';
    const minCases = tier === 'full' ? 2 : 1;
    const structuralOnly = Boolean(options.structuralOnly);
    const evidenceErrors = [];
    let validatedCasesTested = 0;
    if (evidence) {
      if (evidence.skill !== spec.name) evidenceErrors.push('evidence.skill must match spec.name (' + JSON.stringify(spec.name) + ')');
      if (evidence.workflow_digest !== workflowDigest) evidenceErrors.push('evidence.workflow_digest must match current workflow digest (' + workflowDigest + ')');
      if (typeof evidence.destination !== 'string' || !evidence.destination.trim()) evidenceErrors.push('evidence.destination must name the verified fake or staging destination');
      const caseList = Array.isArray(evidence.case_ids) ? evidence.case_ids.filter((c) => typeof c === 'string' && c.trim()).map((c) => c.trim()) : [];
      const distinctCases = new Set(caseList);
      if (distinctCases.size < minCases) evidenceErrors.push('evidence.case_ids must list at least ' + minCases + ' distinct case identifier(s)');
      if (needsWatcherCheck && evidence.observation_error_verified !== true) evidenceErrors.push('evidence.observation_error_verified must be true for condition_watcher workflows');
      const rawCasesTested = evidence.cases_tested;
      const validCasesCount = typeof rawCasesTested === 'number' && Number.isInteger(rawCasesTested) && rawCasesTested >= minCases && distinctCases.size >= rawCasesTested;
      if (validCasesCount) validatedCasesTested = rawCasesTested;
      if (evidence.passed !== true || evidence.destination_readback_verified !== true || !validCasesCount) {
        evidenceErrors.push('evidence must report passed: true, destination_readback_verified: true, and an integer cases_tested >= ' + minCases + ' backed by distinct case_ids');
      }
    }
    const rolloutVerified = Boolean(evidence && evidenceErrors.length === 0);
    const record = {
      ts: new Date().toISOString(),
      event: 'first_dry_run',
      mode: evidence ? 'rollout_proof' : 'structural_self_check',
      skill: spec.name,
      workflow_digest: workflowDigest,
      risk_tier: tier,
      stage: spec.graduation?.current_stage ?? 1,
      examples_declared: examples.length,
      cases_tested: validatedCasesTested,
      destination_readback_verified: evidence ? Boolean(evidence.destination_readback_verified) : false,
      duplicate_suppressed: usesClaim ? duplicateSuppressed : null,
      claim_helper_verified: usesClaim ? claimHelperVerified : null,
      observation_error_checked: observationErrorChecked,
      structural_passed: true,
      passed: rolloutVerified,
    };
    if (evidence && evidenceErrors.length) {
      return {
        ok: false,
        command: 'dry-run',
        code: 'AW_INVALID_EVIDENCE',
        skill_dir: absSkill,
        run_log: resolvedLog,
        record,
        errors: evidenceErrors.map((msg) => makeIssue('AW_INVALID_EVIDENCE', 'evidence', msg, 'Re-run against the current workflow revision and include skill, workflow_digest, destination, integer cases_tested, and distinct case_ids in --evidence.', libs)),
        warnings: val.warnings,
        side_effects: 'none',
        retries_safe: true,
      };
    }
    fs.mkdirSync(path.dirname(resolvedLog), { recursive: true, mode: isPrivate ? 0o700 : 0o755 });
    fs.appendFileSync(resolvedLog, JSON.stringify(record) + '\n', { mode: isPrivate ? 0o600 : 0o644 });
    if (!evidence && !structuralOnly) {
      return {
        ok: false,
        command: 'dry-run',
        code: 'AW_DRY_RUN_EVIDENCE_REQUIRED',
        skill_dir: absSkill,
        run_log: resolvedLog,
        record,
        errors: [makeIssue(
          'AW_DRY_RUN_EVIDENCE_REQUIRED',
          'dry-run',
          'Structural self-check passed, but rollout proof requires --evidence <json> bound to skill "' + spec.name + '", workflow_digest "' + workflowDigest + '", destination, and at least ' + minCases + ' distinct case_ids.',
          'Run the workflow against a local or fake sink, write the bound proof JSON, and re-run with --evidence <json> (or pass --structural-only to record a structural precheck without clearing rollout proof).',
          libs,
        )],
        warnings: val.warnings,
        side_effects: 'local_write',
        retries_safe: true,
      };
    }
    if (evidence && !rolloutVerified) {
      return {
        ok: false,
        command: 'dry-run',
        code: 'AW_DRY_RUN_FAILED',
        skill_dir: absSkill,
        run_log: resolvedLog,
        record,
        errors: [makeIssue(
          'AW_DRY_RUN_FAILED',
          'dry-run',
          'Rollout proof evidence did not satisfy gate requirements (need cases_tested >= ' + minCases + ', destination_readback_verified: true, passed: true).',
          'Verify at least ' + minCases + ' synthetic case(s) with destination read-back before re-running dry-run --evidence.',
          libs,
        )],
        warnings: val.warnings,
        side_effects: 'local_write',
        retries_safe: true,
      };
    }
    return {
      ok: true,
      command: 'dry-run',
      skill_dir: absSkill,
      run_log: resolvedLog,
      record,
      errors: [],
      warnings: val.warnings,
      side_effects: 'local_write',
      retries_safe: true,
    };
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

const USAGE = [
  'Usage: node automate.mjs <command> [options]',
  '',
  'Commands:',
  '  init <spec-path> --name <slug> [--tier light|full] [--force] [--json]',
  '  validate-spec <spec-path> [--json]',
  '  scaffold-skill <spec-path> --out <parent-dir> [--force] [--json]',
  '  validate-skill <skill-dir> [--spec <spec-path>] [--strict] [--json]',
  '  dry-run <skill-dir> [--spec <spec-path>] [--run-log <jsonl>] [--evidence <json> | --structural-only] [--json]',
].join('\n');

function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') flags.help = true;
    else if (a === '--json') flags.json = true;
    else if (a === '--force') flags.force = true;
    else if (a === '--strict') flags.strict = true;
    else if (a === '--structural-only') flags['structural-only'] = true;
    else if (a === '--name' || a === '--tier' || a === '--out' || a === '--spec' || a === '--run-log' || a === '--evidence') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) return { error: 'Missing value for ' + a };
      flags[a.slice(2)] = val;
    } else if (a.startsWith('-')) return { error: 'Unknown option: ' + a };
    else positionals.push(a);
  }
  return { command: positionals[0] ?? null, args: positionals.slice(1), flags };
}

function formatHumanOutput(res) {
  const lines = [];
  if (res.ok) {
    lines.push('OK (' + res.command + ')' + (res.canonical_lint ? ' [canonical_lint: ' + res.canonical_lint + ']' : ''));
    if (res.spec_path) lines.push('  spec: ' + res.spec_path);
    if (res.skill_dir) lines.push('  skill: ' + res.skill_dir);
    if (res.backup_path) lines.push('  backup: ' + res.backup_path);
    if (res.precheck_preserved) lines.push('  precheck: preserved existing implementation (' + (res.precheck_path || DEFAULT_PRECHECK_REL) + ')');
    if (res.next_step) lines.push('  next: ' + res.next_step);
  }
  const errLines = [];
  for (const e of res.errors ?? []) {
    errLines.push('ERROR ' + e.code + ' [' + e.path + ']: ' + e.message);
    if (e.fix) errLines.push('  fix: ' + e.fix);
  }
  for (const w of res.warnings ?? []) {
    errLines.push('WARN  ' + w.code + ' [' + w.path + ']: ' + w.message);
    if (w.fix) errLines.push('  fix: ' + w.fix);
  }
  if (!res.ok && (res.errors?.length ?? 0) === 0 && res.code === 'AW_STRICT_WARNINGS') {
    const n = res.warnings?.length ?? 0;
    errLines.push(
      'FAIL (' + res.command + ' --strict): ' + n + ' warning' + (n === 1 ? '' : 's') +
      ' treated as error under --strict (0 errors, code ' + res.code + ').',
    );
  }
  return { stdout: lines.join('\n'), stderr: errLines.join('\n') };
}

export async function runCli(argv, io = {}) {
  const out = io.stdout ?? ((s) => process.stdout.write(s + '\n'));
  const errOut = io.stderr ?? ((s) => process.stderr.write(s + '\n'));
  const rt = checkRuntimeVersion(io.versions ?? process.versions);
  if (!rt.ok) { errOut('ERROR AW_RUNTIME: ' + rt.message); return 3; }

  const parsed = parseCliArgs(argv);
  const wantJson = Boolean(parsed.flags?.json);
  if (parsed.flags?.help || (!parsed.command && !parsed.error)) { out(USAGE); return 0; }
  if (parsed.error) {
    const res = { ok: false, command: parsed.command ?? 'usage', code: 'AW_USAGE', errors: [makeIssue('AW_USAGE', 'cli', parsed.error, USAGE)], warnings: [], side_effects: 'none', retries_safe: true };
    if (wantJson) out(JSON.stringify(res, null, 2));
    else errOut('ERROR AW_USAGE: ' + parsed.error + '\n' + USAGE);
    return 2;
  }

  let libs = null;
  try {
    libs = await loadCanonicalLibs(io.libOptions ?? {});
    const usageFail = (cmd, msg) => {
      const u = { ok: false, command: cmd, code: 'AW_USAGE', errors: [makeIssue('AW_USAGE', 'cli', msg, USAGE, libs)], warnings: [], side_effects: 'none', retries_safe: true };
      if (wantJson) out(JSON.stringify(u, null, 2));
      else errOut('ERROR AW_USAGE: ' + msg);
      return 2;
    };
    let res;
    if (parsed.command === 'init') {
      if (parsed.args.length !== 1 || !parsed.flags.name) return usageFail('init', 'init expects <spec-path> --name <slug>.');
      res = await initSpec(parsed.args[0], { ...(io.libOptions ?? {}), libs, name: parsed.flags.name, tier: parsed.flags.tier ?? 'light', force: Boolean(parsed.flags.force) });
    } else if (parsed.command === 'validate-spec') {
      if (parsed.args.length !== 1) return usageFail('validate-spec', 'validate-spec expects <spec-path>.');
      const r = await validateSpecFile(parsed.args[0], { ...(io.libOptions ?? {}), libs });
      const { spec: _omit, ...publicRes } = r;
      res = publicRes;
    } else if (parsed.command === 'scaffold-skill') {
      if (parsed.args.length !== 1 || !parsed.flags.out) return usageFail('scaffold-skill', 'scaffold-skill expects <spec-path> --out <parent-dir>.');
      res = await scaffoldSkill(parsed.args[0], { ...(io.libOptions ?? {}), libs, out: parsed.flags.out, force: Boolean(parsed.flags.force) });
    } else if (parsed.command === 'validate-skill') {
      if (parsed.args.length !== 1) return usageFail('validate-skill', 'validate-skill expects <skill-dir>.');
      res = await validateSkill(parsed.args[0], { ...(io.libOptions ?? {}), libs, specPath: parsed.flags.spec, strict: Boolean(parsed.flags.strict) });
    } else if (parsed.command === 'dry-run') {
      if (parsed.args.length !== 1) return usageFail('dry-run', 'dry-run expects <skill-dir>.');
      res = await dryRunSkill(parsed.args[0], { ...(io.libOptions ?? {}), libs, specPath: parsed.flags.spec, runLog: parsed.flags['run-log'], evidencePath: parsed.flags.evidence, structuralOnly: Boolean(parsed.flags['structural-only']) });
    } else {
      return usageFail(parsed.command, 'Unknown command: ' + parsed.command);
    }

    if (wantJson) out(JSON.stringify(res, null, 2));
    else {
      const fmt = formatHumanOutput(res);
      if (fmt.stdout) out(fmt.stdout);
      if (fmt.stderr) errOut(fmt.stderr);
    }
    if (res.ok) return 0;
    if (res.code === 'AW_USAGE') return 2;
    if (res.code === 'AW_IO_ERROR') return 3;
    return 1;
  } catch (e) {
    const trace = writeSanitizedTrace(e, libs, io.traceOptions ?? {});
    const res = {
      ok: false, command: parsed.command ?? 'unknown', code: 'AW_UNEXPECTED',
      errors: [makeIssue('AW_UNEXPECTED', 'runtime', 'Unexpected runtime error (' + (e?.code ?? 'ERR') + '): ' + (e?.message ?? String(e)), trace.ok ? 'Inspect sanitized trace at ' + trace.trace_path : 'Retry in a writable temporary directory.', libs)],
      warnings: [], side_effects: 'partial', retries_safe: false, trace: trace.trace_path ?? undefined,
    };
    if (wantJson) out(JSON.stringify(res, null, 2));
    else {
      errOut('ERROR AW_UNEXPECTED: ' + res.errors[0].message);
      if (trace.ok) errOut('  trace: ' + trace.trace_path);
      else errOut('  ' + trace.fallback);
    }
    return 3;
  }
}

function resolveRealOrAbs(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}
const isEntrypoint = Boolean(process.argv[1]) && resolveRealOrAbs(process.argv[1]) === resolveRealOrAbs(SCRIPT_FILE);
if (isEntrypoint) {
  runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
