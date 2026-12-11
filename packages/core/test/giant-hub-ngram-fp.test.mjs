import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildSkillIndex, openCatalog } from '@gskills/core/resolver';
import { IndexReader } from '@gskills/core/resolver/index-format';
import { catalogFile } from '@gskills/core/resolver/paths';
import { NGRAM_BETA, NGRAM_FLOOR } from '../dist/resolver/ngram.js';
import { hubNgramBonus, maxIdf, rankIndex } from '../dist/resolver/rank.js';
import { runtime } from './runtime.mjs';

function makeHost(root) {
  return {
    ...runtime(root),
    hostId: 'gskills',
    hostVersion: '1.1.1',
    rebuildCommandPrefix: ['gskills'],
    allowedRebuildPrefixes: ['gskills'],
  };
}

const PAD_NOUNS = [
  'alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel',
  'india', 'juliet', 'kilo', 'lima', 'mike', 'november', 'oscar', 'papa',
  'quebec', 'romeo', 'sierra', 'tango', 'uniform', 'victor', 'whiskey', 'xray',
  'yankee', 'zulu', 'amber', 'basalt', 'cedar', 'drift', 'ember', 'flint',
];

const PAD_VERBS = [
  'audit', 'verify', 'inspect', 'compile', 'export', 'parse', 'route', 'trace',
  'stage', 'sync', 'bundle', 'digest', 'filter', 'merge', 'prune', 'index',
];

const HUB_DOMAINS = [
  {
    id: 'hub-mail',
    desc: 'Consolidated messaging workspace for inbox sorting, team updates, campaign outreach, and call recaps',
    children: [
      { slug: 'inbox-sort', title: 'Inbox Sort', desc: 'Triage unread mail threads, prioritize urgent senders, and draft responses', body: 'Fetch unread inbox items, score urgency, and draft replies.', triggers: ['sort unread inbox', 'check unread mail', 'triage my email', 'draft inbox reply', 'email', 'inbox', 'unread mail', 'priority mail check', 'clear inbox backlog', 'sort inbox messages'] },
      { slug: 'outreach-note', title: 'Outreach Note', desc: 'Compose personalized outreach notes and follow-up cadences', body: 'Gather prospect context and write short outreach emails.', triggers: ['draft outreach email', 'write cold intro', 'prospect outreach sequence', 'follow up', 'follow up email', 'warm intro draft', 'intro email note', 'outreach cadence'] },
      { slug: 'call-recap', title: 'Call Recap', desc: 'Summarize call transcripts into owners, decisions, and action lists', body: 'Extract decisions, owners, and due dates from call notes.', triggers: ['summarize call transcript', 'meeting notes recap', 'summarize team call notes', 'meeting recap', 'action items from call', 'recap today meeting'] },
      { slug: 'team-digest', title: 'Team Digest', desc: 'Compile partner status digests and executive milestone notes', body: 'Aggregate project milestones, blockers, and periodic KPIs.', triggers: ['partner digest draft', 'status update draft', 'project update', 'status update', 'milestone digest', 'compile executive notes'] },
      { slug: 'social-thread', title: 'Social Thread', desc: 'Draft multi-post launch threads and announcement copy', body: 'Structure hook, key proof points, and concise thread posts.', triggers: ['write launch thread', 'draft social thread', 'thread', 'announcement post', 'post', 'social copy', 'launch announcement'] },
      { slug: 'stakeholder-brief', title: 'Stakeholder Brief', desc: 'Prepare monthly board and advisor briefing packets', body: 'Summarize revenue trend, burn, milestones, and asks.', triggers: ['monthly stakeholder brief', 'advisor update draft', 'board packet summary', 'quarterly update', 'stakeholder letter'] },
    ],
  },
  {
    id: 'hub-treasury',
    desc: 'Consolidated treasury hub for ledger audits, invoice exports, runway forecasts, and tax filings',
    children: [
      { slug: 'ledger-audit', title: 'Ledger Audit', desc: 'Audit quarterly general ledger variances across regional entities', body: 'Compare ledger balances, spot anomalies, and list variance lines.', triggers: ['audit quarterly ledger variances', 'ledger variance audit', 'reconcile general ledger', 'audit ledger', 'ledger check', 'quarterly ledger review'] },
      { slug: 'invoice-export', title: 'Invoice Export', desc: 'Export monthly billing invoices to CSV for accounting close', body: 'Generate normalized invoice CSV exports with tax columns.', triggers: ['export monthly invoice csv', 'download invoice csv', 'billing export', 'invoice csv', 'monthly invoices', 'export billing ledger'] },
      { slug: 'runway-forecast', title: 'Runway Forecast', desc: 'Calculate net cash runway and burn rate scenarios', body: 'Project cash balance across hiring and revenue cases.', triggers: ['calculate cash runway', 'cash burn forecast', 'months of runway', 'runway scenario', 'burn rate model'] },
      { slug: 'equity-dilution', title: 'Equity Dilution', desc: 'Model cap table ownership and option pool dilution rounds', body: 'Compute post-money ownership across priced rounds.', triggers: ['model cap table dilution', 'cap table scenario', 'option pool modeling', 'equity dilution table', 'dilution waterfall'] },
      { slug: 'payroll-filing', title: 'Payroll Filing', desc: 'Verify quarterly payroll tax withholdings and state filings', body: 'Check employer tax tables and quarterly withholding totals.', triggers: ['quarterly payroll tax withholdings', 'payroll tax check', 'verify payroll withholdings', 'state tax filing', 'payroll reconciliation'] },
      { slug: 'fx-reconcile', title: 'FX Reconcile', desc: 'Reconcile multi-currency treasury accounts and exchange drift', body: 'Match settlement rates against spot benchmarks.', triggers: ['reconcile multi currency balances', 'fx balance check', 'currency settlement diff', 'multi currency ledger', 'foreign exchange drift'] },
    ],
  },
  {
    id: 'hub-build',
    desc: 'Consolidated software engineering hub for code review, deployments, CI triage, migrations, and incident reports',
    children: [
      { slug: 'queue-replay', title: 'Queue Replay', desc: 'Inspect and replay failed dead letter queue payloads safely', body: 'Validate idempotency keys and replay dead letter messages.', triggers: ['replay dead letter queue', 'inspect dead letter payloads', 'dlq replay', 'failed queue messages', 'retry worker queue'] },
      { slug: 'diff-review', title: 'Diff Review', desc: 'Review pull request diffs for logic defects and edge cases', body: 'Inspect changed hunks, test coverage, and failure modes.', triggers: ['review this pull request diff', 'code review diff', 'inspect pr changes', 'audit pull request', 'review branch diff'] },
      { slug: 'prod-deploy', title: 'Prod Deploy', desc: 'Run staged service rollouts and post-deploy health checks', body: 'Verify canary metrics before promoting production traffic.', triggers: ['deploy service to production', 'promote release canary', 'production rollout', 'ship service build', 'deploy check'] },
      { slug: 'ci-triage', title: 'CI Triage', desc: 'Diagnose failing CI jobs and isolate flaky test runs', body: 'Parse build logs and separate code regressions from infra flakes.', triggers: ['diagnose ci failure', 'why did ci fail', 'triage build log', 'failing pipeline check', 'inspect test failure'] },
      { slug: 'schema-safety', title: 'Schema Safety', desc: 'Audit SQL migration scripts for table locks and rollback safety', body: 'Flag blocking ALTER TABLE statements and unsafe backfills.', triggers: ['check sql migration safety', 'audit schema migration', 'sql alter table lock', 'migration rollback check', 'database migration safety'] },
      { slug: 'incident-report', title: 'Incident Report', desc: 'Write blameless incident timelines and follow-up action items', body: 'Document root cause, customer impact, and remediation owners.', triggers: ['write incident postmortem', 'draft outage timeline', 'incident review doc', 'postmortem template', 'outage root cause'] },
    ],
  },
  {
    id: 'hub-studio',
    desc: 'Consolidated media hub for audio transcripts, video briefs, screenshot analysis, image editing, and link readers',
    children: [
      { slug: 'audio-notes', title: 'Audio Notes', desc: 'Summarize podcast episodes and long audio transcripts', body: 'Extract key arguments, timestamps, and quotes from transcripts.', triggers: ['summarize podcast transcript', 'podcast summary', 'podcast', 'audio transcript notes', 'episode takeaways', 'listen podcast'] },
      { slug: 'video-brief', title: 'Video Brief', desc: 'Summarize recorded talks and video chapters', body: 'Break long talks into concise section highlights.', triggers: ['summarize talk video', 'video summary', 'video', 'watch video recap', 'talk highlights', 'clip breakdown'] },
      { slug: 'screen-inspect', title: 'Screen Inspect', desc: 'Analyze UI screenshots for layout defects and visual polish', body: 'Check spacing, alignment, contrast, and typography issues.', triggers: ['analyze this screenshot', 'screenshot review', 'screenshot', 'inspect ui capture', 'check screen layout', 'visual bug review'] },
      { slug: 'photo-resize', title: 'Photo Resize', desc: 'Resize, crop, and convert photo assets for web delivery', body: 'Batch resize images and strip EXIF metadata.', triggers: ['resize this photo', 'crop photo asset', 'photo', 'convert image format', 'compress photo', 'image resize'] },
      { slug: 'article-reader', title: 'Article Reader', desc: 'Extract structured summaries from saved article links', body: 'Fetch clean text and synthesize core claims.', triggers: ['read this article link', 'article summary', 'article', 'article link', 'summarize web page', 'reading list digest'] },
      { slug: 'music-mix', title: 'Music Mix', desc: 'Curate focus and workout playlists by tempo and mood', body: 'Sequence tracks with smooth BPM transitions.', triggers: ['build workout playlist', 'curate focus mix', 'playlist', 'music mix', 'running songs'] },
    ],
  },
  {
    id: 'hub-itinerary',
    desc: 'Consolidated travel and local hub for flights, hotels, dining bookings, trip plans, and weather forecasts',
    children: [
      { slug: 'flight-watch', title: 'Flight Watch', desc: 'Track live flight departures, gate changes, and delays', body: 'Check airline schedules, gates, and connection buffers.', triggers: ['check my flight status', 'flight delay check', 'flight', 'flight gate update', 'track flight arrival', 'boarding status'] },
      { slug: 'dining-book', title: 'Dining Book', desc: 'Search neighborhood restaurants and reserve dinner tables', body: 'Compare menus, seating times, and reservation slots.', triggers: ['book a dinner reservation', 'find dinner spot', 'dinner', 'restaurant table', 'dinner plans', 'reserve table'] },
      { slug: 'weather-check', title: 'Weather Check', desc: 'Check hourly and multi-day weather forecasts by city', body: 'Summarize precipitation risk, wind, and temperature swings.', triggers: ['check weather forecast for Portland', 'hourly weather', 'weather', 'weather forecast', 'rain forecast', 'weekend weather'] },
      { slug: 'trip-plan', title: 'Trip Plan', desc: 'Draft day-by-day weekend trip itineraries and packing lists', body: 'Organize transit, neighborhoods, and timed stops.', triggers: ['plan weekend trip itinerary', 'summer trip planner', 'trip', 'plan trip', 'travel itinerary', 'coast getaway'] },
      { slug: 'hotel-compare', title: 'Hotel Compare', desc: 'Compare hotel locations, nightly rates, and cancellation rules', body: 'Score lodging options by transit access and total cost.', triggers: ['compare hotel options', 'find hotel near downtown', 'hotel', 'lodging comparison', 'book hotel room'] },
      { slug: 'cafe-finder', title: 'Cafe Finder', desc: 'Locate quiet coffee shops with Wi-Fi and power outlets', body: 'Rank nearby cafes by seating, hours, and noise.', triggers: ['find nearby coffee shops', 'grab coffee nearby', 'coffee', 'coffee shop', 'espresso spot', 'cafe with wifi'] },
    ],
  },
  {
    id: 'hub-planner',
    desc: 'Consolidated personal planner hub for calendars, reminders, morning briefings, and weekly reviews',
    children: [
      { slug: 'cal-slots', title: 'Calendar Slots', desc: 'Find open calendar blocks across multiple time zones', body: 'Inspect busy windows and propose conflict-free slots.', triggers: ['check calendar availability', 'find open meeting slot', 'calendar', 'schedule time', 'open calendar slots', 'availability check'] },
      { slug: 'reminder-set', title: 'Reminder Set', desc: 'Schedule timed reminders and recurring task nudges', body: 'Parse relative dates and create follow-up alerts.', triggers: ['remind me tomorrow morning', 'set task reminder', 'remind', 'follow up reminder', 'ping me Monday', 'recurring nudge'] },
      { slug: 'morning-brief', title: 'Morning Brief', desc: 'Compile a daily morning briefing of priorities and events', body: 'List top three goals, meetings, and pending replies.', triggers: ['good morning briefing', 'daily morning plan', 'morning', 'today schedule', 'start of day brief'] },
      { slug: 'weekly-retro', title: 'Weekly Retro', desc: 'Run a structured Friday weekly review of open loops', body: 'Audit completed tasks, stale projects, and next week focus.', triggers: ['run weekly review', 'friday retro checklist', 'weekly review', 'weekend review', 'open loops audit'] },
      { slug: 'habit-log', title: 'Habit Log', desc: 'Track daily sleep, reading, and workout streaks', body: 'Log completions and highlight weekly consistency trends.', triggers: ['log daily habit streak', 'sleep tracker update', 'sleep', 'habit check', 'reading log'] },
      { slug: 'parcel-watch', title: 'Parcel Watch', desc: 'Check shipping carrier status for incoming deliveries', body: 'Look up tracking updates and expected delivery dates.', triggers: ['track package delivery', 'parcel status check', 'package', 'delivery eta', 'shipment update'] },
    ],
  },
  {
    id: 'hub-intel',
    desc: 'Consolidated research hub for web discovery, company diligence, paper verification, and competitor tracking',
    children: [
      { slug: 'company-diligence', title: 'Company Diligence', desc: 'Compile public financials, filings, and executive history', body: 'Gather revenue metrics, market cap, and recent filings.', triggers: ['search company financials', 'public filings lookup', 'company diligence', 'financial profile', 'annual report summary'] },
      { slug: 'claim-verify', title: 'Claim Verify', desc: 'Verify citations and statistical claims against primary papers', body: 'Cross-check sample sizes, methodology, and source tables.', triggers: ['verify this academic claim', 'check paper citation', 'fact check study', 'primary source lookup', 'verify statistic'] },
      { slug: 'market-scan', title: 'Market Scan', desc: 'Compare competitor pricing tiers and product launches', body: 'Track feature matrices and public changelog updates.', triggers: ['competitor pricing matrix', 'market landscape scan', 'compare rival products', 'competitive brief', 'launch tracker'] },
      { slug: 'patent-search', title: 'Patent Search', desc: 'Search prior art abstracts and patent classification codes', body: 'Summarize independent claims and filing dates.', triggers: ['search prior art patents', 'patent abstract lookup', 'check patent filings', 'prior art scan', 'cpc class search'] },
      { slug: 'news-watch', title: 'News Watch', desc: 'Monitor industry headlines and regulatory announcements', body: 'Group breaking stories and highlight primary links.', triggers: ['industry news roundup', 'regulatory headline watch', 'news briefing', 'sector news scan', 'policy update watch'] },
      { slug: 'book-notes', title: 'Book Notes', desc: 'Synthesize chapter takeaways and key concepts from books', body: 'Organize core frameworks and chapter citations.', triggers: ['summarize book chapters', 'book chapter notes', 'book', 'reading notes', 'book recommendation summary'] },
    ],
  },
  {
    id: 'hub-infra',
    desc: 'Consolidated operations hub for cloud spend audits, backup checksums, disk diagnostics, and DNS authentication',
    children: [
      { slug: 'spend-audit', title: 'Spend Audit', desc: 'Identify idle cloud instances and anomalous compute spend', body: 'Break down daily spend by service, region, and tag.', triggers: ['cloud cost audit', 'find idle instances', 'compute spend spike', 'aws bill breakdown', 'cost anomaly report'] },
      { slug: 'backup-verify', title: 'Backup Verify', desc: 'Verify backup snapshot checksums and restore readiness', body: 'Compare SHA-256 manifests against stored archive blobs.', triggers: ['verify snapshot checksums', 'backup integrity audit', 'check archive sha256', 'restore drill check', 'snapshot manifest verify'] },
      { slug: 'disk-health', title: 'Disk Health', desc: 'Inspect server disk utilization, inode pressure, and log growth', body: 'Flag large directories, stale rotated logs, and full mounts.', triggers: ['check server disk usage', 'disk space diagnostic', 'inode exhaustion check', 'mount usage report', 'find large log files'] },
      { slug: 'dns-auth', title: 'DNS Auth', desc: 'Audit domain DKIM, SPF, and DMARC mail authentication records', body: 'Validate TXT syntax, lookup counts, and alignment policy.', triggers: ['verify dkim spf dmarc', 'email dns audit', 'check dmarc alignment', 'spf lookup limit', 'dkim selector check'] },
      { slug: 'cert-expiry', title: 'Cert Expiry', desc: 'Check TLS certificate expiration dates and chain validity', body: 'Inspect leaf validity, SAN entries, and intermediate chains.', triggers: ['check tls certificate expiry', 'ssl cert chain audit', 'renew expiring certs', 'inspect tls san', 'certificate health'] },
      { slug: 'key-rotation', title: 'Key Rotation', desc: 'Plan zero-downtime API credential and signing key rotation', body: 'Stage dual keys, verify traffic cutover, and revoke old keys.', triggers: ['rotate api keys', 'signing key rotation', 'credential rollover plan', 'revoke stale token', 'secret rotation checklist'] },
    ],
  },
];

const LEAF_SPECS = [
  { id: 'stripe-dispute', desc: 'Compile Stripe chargeback evidence packets for payment disputes', trig: 'compile stripe chargeback evidence packet' },
  { id: 'figma-tokens', desc: 'Export Figma design tokens into Tailwind CSS custom properties', trig: 'export figma tokens to tailwind css' },
  { id: 'playwright-e2e', desc: 'Author Playwright end-to-end browser tests for checkout flows', trig: 'write playwright e2e test for checkout' },
  { id: 'postgres-vacuum', desc: 'Diagnose PostgreSQL table bloat and autovacuum lag', trig: 'diagnose postgres table bloat and autovacuum' },
  { id: 'redis-eviction', desc: 'Analyze Redis memory fragmentation and key eviction spikes', trig: 'analyze redis memory eviction spike' },
  { id: 'graphql-codegen', desc: 'Configure GraphQL codegen for typed client query hooks', trig: 'run graphql codegen for typed query hooks' },
  { id: 'sentry-triage', desc: 'Triage Sentry exception groups from the latest release', trig: 'triage sentry errors from latest release' },
  { id: 'cloudflare-waf', desc: 'Author Cloudflare WAF expressions to block abusive scrapers', trig: 'configure cloudflare waf rule to block scraping' },
  { id: 'biome-lint', desc: 'Configure Biome formatting and linting for TypeScript monorepos', trig: 'configure biome lint config for typescript monorepo' },
  { id: 'cargo-bench', desc: 'Run Rust Criterion microbenchmark comparisons across commits', trig: 'run rust criterion benchmark comparison' },
  { id: 'helm-lint', desc: 'Lint Helm charts and inspect rendered Kubernetes manifest diffs', trig: 'lint helm chart and inspect rendered manifest diff' },
  { id: 'kafka-lag', desc: 'Inspect Kafka consumer group lag and partition rebalance state', trig: 'check kafka consumer group lag and rebalance' },
];

const HUB_TARGET_QUERIES = [
  ['audit quarterly ledger variances', 'hub-treasury'],
  ['export monthly invoice csv', 'hub-treasury'],
  ['calculate cash runway', 'hub-treasury'],
  ['model cap table dilution', 'hub-treasury'],
  ['quarterly payroll tax withholdings', 'hub-treasury'],
  ['reconcile multi currency balances', 'hub-treasury'],
  ['replay dead letter queue', 'hub-build'],
  ['review this pull request diff', 'hub-build'],
  ['deploy service to production', 'hub-build'],
  ['why did ci fail', 'hub-build'],
  ['check sql migration safety', 'hub-build'],
  ['write incident postmortem', 'hub-build'],
  ['summarize podcast transcript', 'hub-studio'],
  ['analyze this screenshot', 'hub-studio'],
  ['resize this photo', 'hub-studio'],
  ['read this article link', 'hub-studio'],
  ['build workout playlist', 'hub-studio'],
  ['check my flight status', 'hub-itinerary'],
  ['book a dinner reservation', 'hub-itinerary'],
  ['check weather forecast for Portland', 'hub-itinerary'],
  ['plan weekend trip itinerary', 'hub-itinerary'],
  ['compare hotel options', 'hub-itinerary'],
  ['find nearby coffee shops', 'hub-itinerary'],
  ['check calendar availability', 'hub-planner'],
  ['remind me tomorrow morning', 'hub-planner'],
  ['good morning briefing', 'hub-planner'],
  ['run weekly review', 'hub-planner'],
  ['track package delivery', 'hub-planner'],
  ['sort unread inbox', 'hub-mail'],
  ['draft outreach email', 'hub-mail'],
  ['summarize call transcript', 'hub-mail'],
  ['search company financials', 'hub-intel'],
  ['verify this academic claim', 'hub-intel'],
  ['cloud cost audit', 'hub-infra'],
  ['verify snapshot checksums', 'hub-infra'],
  ['check server disk usage', 'hub-infra'],
  ['verify dkim spf dmarc', 'hub-infra'],
  ['rotate api keys', 'hub-infra'],
  ['Before the board meeting Thursday, can you audit quarterly ledger variances across our four regional entities and flag anything above 5 percent?', 'hub-treasury'],
  ['One worker crashed overnight and piled up 400 jobs. Help me inspect and replay dead letter queue payloads without double-charging.', 'hub-build'],
  ['Before we merge the billing refactor, can you check sql migration safety on this ALTER TABLE statement so we do not lock production writes?', 'hub-build'],
  ['Can you verify dkim spf dmarc records on our sending domain after the DNS provider switch?', 'hub-infra'],
];

const LEAF_TARGET_QUERIES = [
  ['compile stripe chargeback evidence packet for payment dispute', 'stripe-dispute'],
  ['export figma tokens to tailwind css variables', 'figma-tokens'],
  ['write playwright e2e test for checkout flow', 'playwright-e2e'],
  ['diagnose postgres table bloat and autovacuum lag', 'postgres-vacuum'],
  ['analyze redis memory eviction spike', 'redis-eviction'],
  ['run graphql codegen for typed query hooks', 'graphql-codegen'],
  ['triage sentry errors from latest release', 'sentry-triage'],
  ['configure cloudflare waf rule to block scraping', 'cloudflare-waf'],
  ['configure biome lint config for typescript monorepo', 'biome-lint'],
  ['run rust criterion benchmark comparison', 'cargo-bench'],
  ['lint helm chart and inspect rendered manifest diff', 'helm-lint'],
  ['check kafka consumer group lag and partition rebalance', 'kafka-lag'],
];

const DIRECT_NO_SKILL = [
  'hey how are you doing today?',
  'what is the difference between TCP and UDP?',
  'can you explain how compound interest works?',
  'write a short limerick about autumn rain',
  'how does quicksort compare to mergesort?',
  'what temperature should I roast salmon at?',
  'who won the 1994 chess olympiad?',
  'how many kilometers are in a half marathon?',
  'why do maple leaves turn crimson in October?',
  'is Ceres classified as a dwarf planet?',
  'how does an induction cooktop heat a pan?',
  'why is quartz transparent while copper is opaque?',
  'what makes sourdough starter bubble after feeding?',
  'why do cats knead blankets when relaxed?',
  'what is the capital city of Croatia?',
  'explain the CAP theorem in simple terms',
  'what is the difference between a mutex and a semaphore?',
  'how do active noise cancelling headphones cancel hum?',
  'why does slicing shallots make eyes sting?',
  'how many bones are in the human foot?',
  'just checking if you are still around',
  'wait did I mention that yesterday or last month?',
  'haha that is genuinely hilarious',
  'follow up question on what you just explained about closures',
  'could you make that explanation a bit shorter and clearer?',
  'what do you think of this wording for my speaker bio?',
  'give me five lighthearted trivia questions for trivia night',
  'what is a crisp synonym for ubiquitous?',
  'how do you pronounce gnocchi correctly?',
  'why does espresso make me restless after four pm?',
  'tell me a cheesy pun about relational tables',
  'how should I season a carbon steel skillet?',
  'how long does sunlight take to reach Mars?',
  'can you convert 68 fahrenheit into celsius?',
  'what decade was the first transistor built?',
  'why do sunsets look amber near the horizon?',
  'explain asymmetric encryption to a fifth grader',
  'what is the difference between discrete and discreet?',
  'how do glider wings generate lift without an engine?',
  'any good neck stretches after typing all afternoon?',
];

const GROUP_CHAT_NO_SKILL = [
  'hey everyone, anyone free for dinner later this week? saw the weather is supposed to clear up after our team chat',
  'haha yeah I listened to that podcast on my flight back, totally agree with the point about keeping teams small',
  'just checking in with folks before the weekend - let me know if anyone wants to grab coffee after the meeting',
  'love that photo from the trail! reminds me I still need to plan our summer trip and book something near the coast',
  'lol what a wild thread, I sent the article link to my sister too and she had the exact same reaction',
  'quick status update from my side: finally caught up on sleep and ready for Monday, hope everyone had a smooth week!',
  'oh nice screenshot! yeah the colors look much crisper than the old version we had last month',
  'my flight got bumped by twenty minutes so I grabbed a coffee by the gate, see you all at dinner',
  'honestly the weather has been so moody all week, glad we moved the picnic indoors',
  'thanks for sharing that book recommendation, I stayed up way too late reading the opening three chapters',
  'anyone else notice how quiet downtown feels on Friday afternoons lately?',
  'we should totally do another board game evening next month once everyone is back in town',
  'sorry I missed the start of the hangout, traffic over the bridge was completely jammed',
  'just picked up fresh peaches from the corner market, best batch of the whole summer',
  'my dog learned how to nudge open the pantry door and I am honestly impressed',
  'has anyone tried the new ramen counter on fourth street? heard the broth is great',
  'winding down after a long week, going to cook pasta and put on an old movie tonight',
  'happy birthday Alex! hope you have an awesome celebration with the family this weekend',
  'whoops wrong chat, meant to ask my neighbor whether they borrowed the ladder',
  'yeah I am down for a Saturday hike if the trails dry out by Friday evening',
  'anyone want half of this giant sourdough loaf before I freeze the rest?',
  'just got back from the dentist and my jaw still feels half asleep, typing with one eye shut',
  'the sunset from the roof was unreal tonight, bright orange across the whole skyline',
  'remember when we thought four hours was plenty of time to assemble that bookshelf?',
  'heading out for a quick run before the drizzle starts, catch up with everyone tonight',
  'did anyone leave a blue umbrella by the coat rack after yesterday lunch?',
  'my cat just walked straight across the keyboard and sent three pages of gibberish',
  'feeling grateful we wrapped that marathon week in one piece, huge props to everyone',
  'if anyone is heading to the hardware store later could you grab a pack of AA batteries?',
  'just finished rearranging the living room furniture and it feels twice as spacious',
  'weirdly proud of how clean the kitchen looks right now, probably lasts twenty minutes',
  'congrats on finishing the 10k Sam! that split time on the hills was wild',
  'anyone have a solid guacamole recipe that does not go brown by halftime?',
  'just saw two hawks circling over the park on my morning walk',
  'still thinking about those roasted carrots from dinner last Friday, need to recreate them',
  'sorry for the radio silence today, been buried in errands since eight this morning',
  'this cold brew concentrate is way stronger than the label suggested, wide awake now',
  'let me know when you land safely and we can meet downstairs by the lobby',
  'finally fixed that squeaky hinge on the back porch door, tiny victory of the day',
  'anyone else getting hyped for the long holiday weekend? zero alarms set for Monday',
  'trying to decide between cycling along the river or just reading on the patio all afternoon',
  'my tomato plants finally started turning red after six weeks of looking stubbornly green',
  'just realized I left my sunglasses on the kitchen counter right after getting on the train',
  'what a comeback in the fourth quarter, almost woke up the whole apartment cheering',
  'thinking about baking focaccia tomorrow morning if the dough behaves overnight',
  'thanks again for watering the ferns while I was away, they look healthier than before',
  'just heard thunder rolling in from the west, good thing I brought the laundry inside',
  'anyone know a reliable bike shop near the park for a quick brake cable tune?',
  'wrapping up for the evening, hope everyone gets a solid night of rest!',
  'see you all at noon by the fountain, I will bring extra sparkling water',
];

function buildGiantHubCatalog(root, { triggersPerHub, includeRefs }) {
  for (let hi = 0; hi < HUB_DOMAINS.length; hi++) {
    const hub = HUB_DOMAINS[hi];
    const hubDir = join(root, hub.id);
    mkdirSync(hubDir, { recursive: true });
    const hoisted = [];
    for (const ch of hub.children) {
      for (const t of ch.triggers) hoisted.push(t);
    }
    let padIdx = 0;
    while (hoisted.length < triggersPerHub) {
      const ch = hub.children[padIdx % hub.children.length];
      const v = PAD_VERBS[Math.floor(padIdx / PAD_NOUNS.length) % PAD_VERBS.length];
      const n = PAD_NOUNS[padIdx % PAD_NOUNS.length];
      hoisted.push(v + ' ' + ch.slug.replace(/-/g, ' ') + ' ' + n + ' queue');
      padIdx++;
    }
    const trigYaml = hoisted.slice(0, triggersPerHub).map((t) => '  - ' + JSON.stringify(t)).join('\n');
    const bodyLines = ['# ' + hub.id, '', hub.desc, '', '## Workflows', ''];
    for (const ch of hub.children) bodyLines.push('- ' + ch.title + ' (' + ch.slug + ')');
    writeFileSync(
      join(hubDir, 'SKILL.md'),
      '---\nname: ' + hub.id + '\ndescription: ' + JSON.stringify(hub.desc) + '\ntriggers:\n' + trigYaml + '\n---\n' + bodyLines.join('\n') + '\n',
    );
    if (includeRefs) {
      const refDir = join(hubDir, 'references');
      mkdirSync(refDir, { recursive: true });
      for (const ch of hub.children) {
        const refTrigs = ch.triggers.map((t) => '- ' + t).join('\n');
        writeFileSync(
          join(refDir, ch.slug + '.md'),
          '---\ndescription: ' + JSON.stringify(ch.desc) + '\n---\n# ' + ch.title + '\n\n## When to use\n\n' + refTrigs + '\n\n## Procedure\n\n' + ch.body + '\n',
        );
      }
      const refOnlyPhrases = [
        'postmaster quarantine bounce audit for stalled relay queues past SLA',
        'treasury wire reversal audit for stalled clearinghouse batches past SLA',
        'canary rollback circuit breaker for stalled region cutovers past SLA',
        'warehouse backfill lineage audit for stalled partition snapshots past SLA',
        'incident warroom scribe handoff for stalled sev1 bridges past SLA',
        'design token contrast audit for stalled accessibility reviews past SLA',
        'contract redline indemnity audit for stalled vendor renewals past SLA',
        'payroll withholding reconciliation for stalled quarter close batches past SLA',
      ];
      const refOnlyPhrase = refOnlyPhrases[hi];
      writeFileSync(
        join(refDir, 'escalation-playbook.md'),
        '---\ndescription: ' + JSON.stringify(refOnlyPhrase) + '\n---\n# Escalation Playbook\n\n## Procedure\n\nRun ' + refOnlyPhrase + '.\n',
      );
    }
  }

  for (const leaf of LEAF_SPECS) {
    const d = join(root, leaf.id);
    mkdirSync(d, { recursive: true });
    writeFileSync(
      join(d, 'SKILL.md'),
      '---\nname: ' + leaf.id + '\ndescription: ' + JSON.stringify(leaf.desc) + '\ntriggers:\n  - ' + JSON.stringify(leaf.trig) + '\n---\n# ' + leaf.id + '\n' + leaf.desc + '\n',
    );
  }
  const padCount = 334 - HUB_DOMAINS.length - LEAF_SPECS.length;
  for (let i = 0; i < padCount; i++) {
    const tag = 'k' + String(i).padStart(3, '0');
    const id = 'leaf-catalog-' + tag;
    const d = join(root, id);
    mkdirSync(d, { recursive: true });
    writeFileSync(
      join(d, 'SKILL.md'),
      '---\nname: ' + id + '\ndescription: ' + JSON.stringify('Specialized catalog helper ' + tag + ' for deterministic batch pipeline') + '\ntriggers:\n  - ' + JSON.stringify('run catalog helper ' + tag) + '\n---\n# ' + id + '\n',
    );
  }
}

test('hubNgramBonus: identity for normal skills (M<=16) and logarithmic multiple-testing dampening for giant phrase hubs', () => {
  const sim = 0.25;
  const raw = NGRAM_BETA * (sim - NGRAM_FLOOR);

  // Below/at floor and NaN always yield 0
  assert.equal(hubNgramBonus(0, 2), 0);
  assert.equal(hubNgramBonus(NGRAM_FLOOR, 2), 0);
  assert.equal(hubNgramBonus(-0.1, 256), 0);
  assert.equal(hubNgramBonus(Number.NaN, 2), 0);

  // Normal skills up to and including M=16 are bit-identical to raw bonus
  for (const m of [0, 1, 2, 8, 16]) {
    assert.equal(hubNgramBonus(sim, m), raw, 'expected exact identity for M=' + m);
  }

  // Phrase-count dampening (M > 16) is strictly monotonic and matches 1 / (1 + ln(M/16))
  const mValues = [17, 32, 64, 128, 256];
  let prev = raw;
  for (const m of mValues) {
    const got = hubNgramBonus(sim, m);
    const expected = raw / (1 + Math.log(m / 16));
    assert.ok(Math.abs(got - expected) < 1e-12, 'unexpected phrase dampening for M=' + m);
    assert.ok(got < prev && got > 0, 'phrase dampening must decrease strictly at M=' + m);
    prev = got;
  }
});

test('rankIndex: normal skills (M<=16, even with >4 references) keep exact ngramBonus while giant phrase hubs dampen both BM25 and boostedDocs fallback paths', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'core-hub-ng-inv-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = makeHost(join(root, 'state'));
  const skillsDir = join(root, 'skills');

  // 1. Ordinary leaf skill (M=2, C=0)
  mkdirSync(join(skillsDir, 'webhook-leaf'), { recursive: true });
  writeFileSync(
    join(skillsDir, 'webhook-leaf', 'SKILL.md'),
    '---\nname: webhook-leaf\ndescription: Inspect webhook delivery signatures\ntriggers:\n  - webhook signature check\n  - webhook retry inspector\n---\n# webhook-leaf\n',
  );

  // 2. Boundary normal skill (M_parent=16, C=4): 16 distinct parent triggers + 4 reference files
  mkdirSync(join(skillsDir, 'boundary-normal', 'references'), { recursive: true });
  const bTrigs = [
    'webhook boundary check',
    ...Array.from({ length: 15 }, (_, i) => 'webhook ' + PAD_NOUNS[i] + ' check'),
  ];
  writeFileSync(
    join(skillsDir, 'boundary-normal', 'SKILL.md'),
    '---\nname: boundary-normal\ndescription: Boundary webhook validation helper\ntriggers:\n' + bTrigs.map((x) => '  - ' + JSON.stringify(x)).join('\n') + '\n---\n# boundary-normal\n',
  );
  for (let i = 0; i < 4; i++) {
    writeFileSync(join(skillsDir, 'boundary-normal', 'references', 'section-' + PAD_NOUNS[20 + i] + '.md'), '# Section ' + PAD_NOUNS[20 + i] + '\n\nReference notes.\n');
  }

  // 3. Giant phrase hub (M=256, C=0) with webhook compound tokens so boostedDocs fires on "web hook"
  mkdirSync(join(skillsDir, 'giant-phrase-hub'), { recursive: true });
  const hubTrigs = [];
  for (let i = 0; i < 256; i++) {
    const v = PAD_VERBS[Math.floor(i / PAD_NOUNS.length) % PAD_VERBS.length];
    const n = PAD_NOUNS[i % PAD_NOUNS.length];
    hubTrigs.push(i < 128 ? 'webhook ' + v + ' ' + n : 'route ' + v + ' ' + n);
  }
  writeFileSync(
    join(skillsDir, 'giant-phrase-hub', 'SKILL.md'),
    '---\nname: giant-phrase-hub\ndescription: Giant webhook hub\ntriggers:\n' + hubTrigs.map((x) => '  - ' + JSON.stringify(x)).join('\n') + '\n---\n# giant-phrase-hub\n',
  );

  // 4. Normal skill with 8 unrelated reference appendices (M<=16, C=8): child references are NOT indexed in ngramSkillText,
  //    so adding appendices must NOT dampen its compound-spacing match ("web hook" -> webhook) below top_gate 0.60.
  mkdirSync(join(skillsDir, 'webhook-appendices', 'references'), { recursive: true });
  writeFileSync(
    join(skillsDir, 'webhook-appendices', 'SKILL.md'),
    '---\nname: webhook-appendices\ndescription: Inspect webhook delivery signatures\ntriggers:\n  - webhook signature check\n  - webhook retry inspector\n---\n# webhook-appendices\n',
  );
  for (let i = 0; i < 8; i++) {
    writeFileSync(join(skillsDir, 'webhook-appendices', 'references', 'appendix-' + String(i).padStart(2, '0') + '.md'), '# Appendix\n\nArchival compliance appendix ' + PAD_NOUNS[i] + '.\n');
  }

  // Pad catalog for realistic IDF
  for (let i = 0; i < 40; i++) {
    const id = 'pad-item-' + String(i).padStart(2, '0');
    mkdirSync(join(skillsDir, id), { recursive: true });
    writeFileSync(join(skillsDir, id, 'SKILL.md'), '---\nname: ' + id + '\ndescription: Unrelated helper ' + i + '\n---\n');
  }

  await buildSkillIndex({ catalog: 'inv', dirs: [skillsDir], harness: 'codex' }, { runtime: host, env: {} });
  const ix = IndexReader.open(catalogFile(host.paths.stateRoot, 'inv', 'index.bin'));
  t.after(() => ix.close());

  const findDoc = (id) => {
    for (let d = 0; d < ix.n; d++) if (ix.meta(d).id === id) return d;
    throw new Error('missing doc ' + id);
  };
  const dLeaf = findDoc('webhook-leaf');
  const dBound = findDoc('boundary-normal');
  const dPhraseHub = findDoc('giant-phrase-hub');
  const dAppendices = findDoc('webhook-appendices');
  assert.equal(ix.docParentPhraseCount[dLeaf], 2);
  assert.equal(ix.docRefCount[dLeaf], 0);
  assert.equal(ix.docParentPhraseCount[dBound], 16);
  assert.equal(ix.docRefCount[dBound], 4);
  assert.equal(ix.docParentPhraseCount[dPhraseHub], 256);
  assert.equal(ix.docRefCount[dPhraseHub], 0);
  assert.equal(ix.docParentPhraseCount[dAppendices], 2);
  assert.equal(ix.docRefCount[dAppendices], 8);

  const denom = maxIdf(ix.n);

  // Path A: BM25 + n-gram match ("webhook signature check")
  const bmRes = rankIndex(ix, 'webhook signature check');
  for (const d of [dLeaf, dBound, dPhraseHub, dAppendices]) {
    const row = bmRes.ranked.find((r) => r.doc === d);
    assert.ok(row && row.bm25 > 0, 'expected BM25 hit for ' + ix.meta(d).id);
    const M = ix.docParentPhraseCount[d];
    const expectedBonus = hubNgramBonus(row.ngramSim, M);
    assert.ok(Math.abs((row.ratio - row.bm25 / denom) - expectedBonus) < 1e-12);
    if (M <= 16 && row.ngramSim > NGRAM_FLOOR) {
      assert.equal(expectedBonus, NGRAM_BETA * (row.ngramSim - NGRAM_FLOOR));
    }
  }
  const leafBmRow = bmRes.ranked.find((r) => r.doc === dLeaf);
  assert.ok(leafBmRow.ngramSim > NGRAM_FLOOR, 'normal skill must exercise non-zero n-gram bonus');

  // Path B: boostedDocs n-gram-only fallback ("web hook" has zero exact BM25 token hits against "webhook")
  const ngRes = rankIndex(ix, 'web hook');
  for (const d of [dLeaf, dBound, dPhraseHub, dAppendices]) {
    const row = ngRes.ranked.find((r) => r.doc === d);
    assert.ok(row, 'expected boostedDocs hit for ' + ix.meta(d).id);
    assert.equal(row.bm25, 0, ix.meta(d).id + ' should enter via boostedDocs fallback with bm25=0');
    assert.ok(row.ngramSim > NGRAM_FLOOR, ix.meta(d).id + ' must have ngramSim > NGRAM_FLOOR');
    const M = ix.docParentPhraseCount[d];
    const raw = NGRAM_BETA * (row.ngramSim - NGRAM_FLOOR);
    const expected = hubNgramBonus(row.ngramSim, M);
    assert.equal(row.ratio, expected, 'boostedDocs ratio must match hubNgramBonus for ' + ix.meta(d).id);
    if (M <= 16) {
      assert.equal(row.ratio, raw, 'normal skill boostedDocs ratio must be byte-identical to raw even with >4 refs');
    } else {
      assert.ok(row.ratio < raw * 0.6, 'giant phrase hub boostedDocs ratio must be dampened for ' + ix.meta(d).id);
    }
  }

  // Compound-spacing recall regression: isolated catalog with webhook (1 parent trigger) + 8 unrelated appendices
  // carrying 24 child-only triggers (docPhraseCount=25 > 16, docParentPhraseCount=1 <= 16) must stay >= top_gate 0.60
  const isoDir = join(root, 'iso-webhook');
  mkdirSync(join(isoDir, 'webhook', 'references'), { recursive: true });
  writeFileSync(
    join(isoDir, 'webhook', 'SKILL.md'),
    '---\nname: webhook\ndescription: Configure webhook signing secrets\ntriggers:\n  - webhook\n---\n# webhook\n',
  );
  for (let i = 0; i < 8; i++) {
    const childTrigs = [0, 1, 2].map((j) => '- archive compliance appendix ' + i + ' topic ' + PAD_NOUNS[(i * 3 + j) % PAD_NOUNS.length]).join('\n');
    writeFileSync(
      join(isoDir, 'webhook', 'references', 'appendix-' + i + '.md'),
      '# Appendix ' + i + '\n\n## When to use\n\n' + childTrigs + '\n\n## Notes\n\nUnrelated archival appendix ' + i + '.\n',
    );
  }
  for (let i = 0; i < 40; i++) {
    const id = 'iso-pad-' + String(i).padStart(2, '0');
    mkdirSync(join(isoDir, id), { recursive: true });
    writeFileSync(join(isoDir, id, 'SKILL.md'), '---\nname: ' + id + '\ndescription: Unrelated helper ' + i + '\n---\n');
  }
  await buildSkillIndex({ catalog: 'iso', dirs: [isoDir], harness: 'openclaw' }, { runtime: host, env: {} });
  const isoIx = IndexReader.open(catalogFile(host.paths.stateRoot, 'iso', 'index.bin'));
  const isoHandle = openCatalog(['iso'], { runtime: host, env: {} });
  t.after(() => { isoHandle.close(); isoIx.close(); });
  const isoTop = rankIndex(isoIx, 'web hook').ranked[0];
  assert.ok(isoTop && isoIx.meta(isoTop.doc).id === 'webhook');
  assert.equal(isoTop.bm25, 0);
  assert.equal(isoIx.docRefCount[isoTop.doc], 8);
  assert.ok(isoIx.docPhraseCount[isoTop.doc] >= 25, 'expected >=25 total phrases including 24 child-only triggers, got ' + isoIx.docPhraseCount[isoTop.doc]);
  assert.equal(isoIx.docParentPhraseCount[isoTop.doc], 1);
  assert.equal(isoTop.ratio, NGRAM_BETA * (isoTop.ngramSim - NGRAM_FLOOR));
  assert.ok(isoTop.ratio >= 0.6, 'webhook with 24 unrelated child-ref triggers must stay >= top_gate 0.60 for "web hook", got ' + isoTop.ratio);
  const isoRes = await isoHandle.resolve({ message: 'web hook', harness: 'openclaw', top_k: 3 });
  assert.equal(isoRes.output.suggestions[0]?.id, 'webhook');
  assert.equal(isoRes.output.block_reason, null);
});

test('fm256 frontmatter-only giant hubs (256 hoisted triggers, 0 refs): curbs group-chat FP and scatter while keeping targeted hub and leaf recall', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'core-hub-fm256-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = makeHost(join(root, 'state'));
  const skillsDir = join(root, 'skills');
  buildGiantHubCatalog(skillsDir, { triggersPerHub: 256, includeRefs: false });
  await buildSkillIndex({ catalog: 'fm256', dirs: [skillsDir], harness: 'openclaw' }, { runtime: host, env: {} });

  const ix = IndexReader.open(catalogFile(host.paths.stateRoot, 'fm256', 'index.bin'));
  const handle = openCatalog(['fm256'], { runtime: host, env: {} });
  t.after(() => { handle.close(); ix.close(); });

  // Verify all 8 hubs actually hold ~256 distinct phrase units and 0 child refs
  for (const hub of HUB_DOMAINS) {
    let found = -1;
    for (let d = 0; d < ix.n; d++) if (ix.meta(d).id === hub.id) { found = d; break; }
    assert.ok(found >= 0 && ix.docPhraseCount[found] >= 250 && ix.docRefCount[found] === 0);
  }

  // Multi-topic casual scatter turn must be blocked by weak_top_match (and prove raw undampened bonus would have crossed 0.60)
  const scatterMsg = GROUP_CHAT_NO_SKILL[0];
  const scatter = await handle.resolve({ message: scatterMsg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
  assert.deepEqual(scatter.output.suggestions, []);
  assert.equal(scatter.output.block_reason, 'weak_top_match');

  const scatterRank = rankIndex(ix, scatterMsg);
  const topHub = scatterRank.ranked.find((r) => ix.docPhraseCount[r.doc] > 16);
  assert.ok(topHub && topHub.ngramSim > NGRAM_FLOOR, 'scatter turn must exercise giant-hub n-gram bonus');
  assert.ok(topHub.ratio < 0.6, 'dampened scatter hub ratio must stay below top_gate 0.60, got ' + topHub.ratio);
  const rawUndampenedRatio = (topHub.ratio - hubNgramBonus(topHub.ngramSim, ix.docParentPhraseCount[topHub.doc])) + NGRAM_BETA * (topHub.ngramSim - NGRAM_FLOOR);
  assert.ok(rawUndampenedRatio >= 0.6, 'test must be non-vacuous: undampened ratio ' + rawUndampenedRatio + ' should cross 0.60');

  let directFp = 0;
  for (const msg of DIRECT_NO_SKILL) {
    const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
    if (r.output.suggestions.length > 0) directFp++;
  }
  assert.equal(directFp, 0, 'fm256 direct no-skill FP must be 0, got ' + directFp + '/' + DIRECT_NO_SKILL.length);

  let groupFp = 0;
  for (const msg of GROUP_CHAT_NO_SKILL) {
    const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
    if (r.output.suggestions.length > 0) groupFp++;
  }
  assert.ok(groupFp / GROUP_CHAT_NO_SKILL.length <= 0.15, 'fm256 group-chat FP must stay <= 15%, got ' + groupFp + '/' + GROUP_CHAT_NO_SKILL.length);

  let hubTop1 = 0;
  for (const [msg, want] of HUB_TARGET_QUERIES) {
    const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
    if (r.output.suggestions[0]?.id === want && r.output.block_reason === null) hubTop1++;
  }
  assert.ok(hubTop1 / HUB_TARGET_QUERIES.length >= 0.95, 'fm256 targeted hub recall must stay >= 95%, got ' + hubTop1 + '/' + HUB_TARGET_QUERIES.length);

  let leafTop1 = 0;
  for (const [msg, want] of LEAF_TARGET_QUERIES) {
    const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
    if (r.output.suggestions[0]?.id === want && r.output.block_reason === null) leafTop1++;
  }
  assert.ok(leafTop1 / LEAF_TARGET_QUERIES.length >= 0.95, 'fm256 leaf recall must stay >= 95%, got ' + leafTop1 + '/' + LEAF_TARGET_QUERIES.length);
});

test('hubbed334-style giant hubs (220 hoisted triggers + references/*.md): curbs group-chat FP with clear scatter headroom and keeps ref-only recall', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'core-hub-334-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = makeHost(join(root, 'state'));
  const skillsDir = join(root, 'skills');
  buildGiantHubCatalog(skillsDir, { triggersPerHub: 220, includeRefs: true });
  await buildSkillIndex({ catalog: 'hubbed334', dirs: [skillsDir], harness: 'openclaw' }, { runtime: host, env: {} });

  const ix = IndexReader.open(catalogFile(host.paths.stateRoot, 'hubbed334', 'index.bin'));
  const handle = openCatalog(['hubbed334'], { runtime: host, env: {} });
  t.after(() => { handle.close(); ix.close(); });

  const scatterMsg = GROUP_CHAT_NO_SKILL[0];
  const scatter = await handle.resolve({ message: scatterMsg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
  assert.deepEqual(scatter.output.suggestions, []);
  assert.equal(scatter.output.block_reason, 'weak_top_match');
  const scatterTop = rankIndex(ix, scatterMsg).ranked[0];
  assert.ok(scatterTop && scatterTop.ratio < 0.585, 'hubbed334 scatter top ratio must hold clear headroom below 0.60, got ' + scatterTop?.ratio);
  const rawUndampened = (scatterTop.ratio - hubNgramBonus(scatterTop.ngramSim, ix.docParentPhraseCount[scatterTop.doc])) + NGRAM_BETA * (scatterTop.ngramSim - NGRAM_FLOOR);
  assert.ok(rawUndampened >= 0.6, 'hubbed334 scatter test must be non-vacuous: undampened ratio ' + rawUndampened + ' should cross 0.60');

  let directFp = 0;
  for (const msg of DIRECT_NO_SKILL) {
    const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
    if (r.output.suggestions.length > 0) directFp++;
  }
  assert.ok(directFp / DIRECT_NO_SKILL.length <= 0.1, 'hubbed334 direct FP must stay <= 10%, got ' + directFp + '/' + DIRECT_NO_SKILL.length);

  let groupFp = 0;
  for (const msg of GROUP_CHAT_NO_SKILL) {
    const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
    if (r.output.suggestions.length > 0) groupFp++;
  }
  assert.ok(groupFp / GROUP_CHAT_NO_SKILL.length <= 0.15, 'hubbed334 group-chat FP must stay <= 15%, got ' + groupFp + '/' + GROUP_CHAT_NO_SKILL.length);

  let hubTop1 = 0;
  for (const [msg, want] of HUB_TARGET_QUERIES) {
    const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
    if (r.output.suggestions[0]?.id === want && r.output.block_reason === null) hubTop1++;
  }
  assert.ok(hubTop1 / HUB_TARGET_QUERIES.length >= 0.95, 'hubbed334 targeted hub recall must stay >= 95%, got ' + hubTop1 + '/' + HUB_TARGET_QUERIES.length);

  // Reference-only child queries (absent from parent frontmatter and never naming hub.id) must recall their owning hub
  const refOnlyQueries = [
    ['postmaster quarantine bounce audit for stalled relay queues', HUB_DOMAINS[0].id],
    ['treasury wire reversal audit for stalled clearinghouse batches', HUB_DOMAINS[1].id],
    ['canary rollback circuit breaker for stalled region cutovers', HUB_DOMAINS[2].id],
    ['warehouse backfill lineage audit for stalled partition snapshots', HUB_DOMAINS[3].id],
  ];
  for (const [msg, want] of refOnlyQueries) {
    assert.ok(!msg.includes(want), 'reference-only query must not contain explicit hub id ' + want);
    const r = await handle.resolve({
      message: msg,
      harness: 'openclaw',
      top_k: 3,
      min_match_strength: 'description',
    });
    assert.equal(r.output.suggestions[0]?.id, want);
    assert.equal(r.output.block_reason, null);
  }

  let leafTop1 = 0;
  for (const [msg, want] of LEAF_TARGET_QUERIES) {
    const r = await handle.resolve({ message: msg, harness: 'openclaw', top_k: 3, min_match_strength: 'description' });
    if (r.output.suggestions[0]?.id === want && r.output.block_reason === null) leafTop1++;
  }
  assert.ok(leafTop1 / LEAF_TARGET_QUERIES.length >= 0.95, 'hubbed334 leaf recall must stay >= 95%, got ' + leafTop1 + '/' + LEAF_TARGET_QUERIES.length);
});
