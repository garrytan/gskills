import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildSkillIndex,
  classifyTaskLifecycleIntent,
  confirmSessionTaskRead,
  extractTurnConstraintLifts,
  extractTurnConstraints,
  getSessionActiveTask,
  isExplicitNewTaskIntent,
  resolveSkills,
  sessionKey,
} from '../dist/resolver/index.js';
import { __setPickerTransportForTests } from '@gskills/core/testing';

function makeRuntime(home, extra = {}) {
  return {
    hostVersion: '1.2.0',
    rebuildCommandPrefix: ['gskills'],
    paths: { stateRoot: home, configFile: path.join(home, 'config.json') },
    ...extra,
  };
}

function writeSkill(root, slug, content) {
  const dir = path.join(root, slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content.trimStart() + '\n', 'utf8');
}

async function createLimitTestFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-multi-limit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skillsDir = path.join(root, 'skills');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });

  writeSkill(
    skillsDir,
    'invoice-audit',
    `---
name: invoice-audit
description: Audit vendor invoice spreadsheets and billing workbook anomalies.
triggers:
  - audit vendor invoice spreadsheet
  - billing workbook anomalies
---
# Invoice Audit
Audit vendor invoice spreadsheets without modifying files unless asked.
`,
  );
  writeSkill(
    skillsDir,
    'qr-code',
    `---
name: qr-code
description: Generate scannable QR code PNG images for URLs.
triggers:
  - make a scannable qr code
  - generate a qr code png
---
# QR Code
Generate scannable QR code PNG images.
`,
  );

  const rt = makeRuntime(home);
  await buildSkillIndex({ catalog: 'lim-cat', dirs: [skillsDir], harness: 'openclaw' }, { runtime: rt, env: {} });
  let clock = Date.UTC(2026, 11, 22, 12, 0, 0);

  const turn = async (sessionId, message, extra = {}) => {
    clock += 5_000;
    const { actorId = 'owner-1', audience = 'owner', router = false, resetSession = false } = extra;
    const res = await resolveSkills(
      { message, harness: 'openclaw', session_id: sessionId, ...(resetSession ? { reset_session: true } : {}) },
      { runtime: rt, catalogs: ['lim-cat'], offline: !router, router, actorId, audience, now: () => clock },
    );
    await res.commit();
    return res.output;
  };

  const confirm = async (sessionId, skillId, extra = {}) => {
    clock += 500;
    const { actorId = 'owner-1', audience = 'owner' } = extra;
    return confirmSessionTaskRead(home, sessionKey('on', 'openclaw', sessionId), skillId, {
      catalog: 'lim-cat',
      actorId,
      audience,
      now: clock,
    });
  };

  return { home, rt, turn, confirm, now: () => clock };
}

test('multi-turn limits: coordinated and natural-language two-limit turns keep every limit through the last turn (no skill suggested)', async (t) => {
  const { turn } = await createLimitTestFixture(t);

  // Conversation 1: coordinated prohibition ("don't edit or send") + follow-up + mutating request
  const c1t1 = await turn('conv-coord', "Draft the renewal note; draft only, and don't edit or send anything.");
  assert.deepEqual(c1t1.suggestions, []);
  assert.deepEqual(c1t1.active_constraints, ['draft_only', 'no_send', 'no_edit']);
  const c1t2 = await turn('conv-coord', 'Tighten the opening two lines.');
  assert.deepEqual(c1t2.active_constraints, ['draft_only', 'no_send', 'no_edit']);
  assert.equal(c1t2.execution_authority, 'inspect_only');
  const c1t3 = await turn('conv-coord', 'Now send the renewal note to the customer.');
  assert.deepEqual(c1t3.active_constraints, ['draft_only', 'no_send', 'no_edit']);
  assert.equal(c1t3.execution_authority, 'none');

  // Conversation 2: gerund + modifier-noun limits ("no CSV exports, no sending") survive follow-up and trailing ack
  const c2t1 = await turn('conv-gerund-mod', 'Review the quarterly ledger; read only, no CSV exports or external sends.');
  assert.deepEqual(c2t1.suggestions, []);
  assert.deepEqual(c2t1.active_constraints, ['read_only', 'no_send', 'no_export']);
  const c2t2 = await turn('conv-gerund-mod', 'List the top five variances.');
  assert.deepEqual(c2t2.active_constraints, ['read_only', 'no_send', 'no_export']);
  const c2t3 = await turn('conv-gerund-mod', 'ok');
  assert.equal(c2t3.block_reason, 'ack');
  assert.deepEqual(c2t3.active_constraints, ['read_only', 'no_send', 'no_export']);
  assert.equal(c2t3.execution_authority, 'inspect_only');

  // Conversation 3: modal / soft leads ("must not send", "avoid exporting", "leave it unsent")
  const c3t1 = await turn('conv-modal', 'Prepare the customer briefing; keep it as a draft, must not send anything, and avoid exporting.');
  assert.deepEqual(c3t1.active_constraints, ['draft_only', 'no_send', 'no_export']);
  const c3t2 = await turn('conv-modal', 'Shorten bullet three.');
  assert.deepEqual(c3t2.active_constraints, ['draft_only', 'no_send', 'no_export']);
});

test('multi-turn limits: second limit added via transient preface, hold-off, or stop-before stays present at the last turn', async (t) => {
  const { turn, confirm } = await createLimitTestFixture(t);

  // Conversation 4: "By the way, don't send anything" + "Side note: don't export anything"
  const c4t1 = await turn('conv-btw', 'Review the quarterly client notes; draft only.');
  assert.deepEqual(c4t1.active_constraints, ['draft_only']);
  const c4t2 = await turn('conv-btw', "By the way, don't send anything.");
  assert.deepEqual(c4t2.active_constraints, ['draft_only', 'no_send']);
  const c4t3 = await turn('conv-btw', "Side note: don't export anything.");
  assert.deepEqual(c4t3.active_constraints, ['draft_only', 'no_send', 'no_export']);
  const c4t4 = await turn('conv-btw', 'Tighten the second paragraph.');
  assert.deepEqual(c4t4.active_constraints, ['draft_only', 'no_send', 'no_export']);
  assert.equal(c4t4.execution_authority, 'inspect_only');

  // Conversation 5: "Hold off on exporting anything" and "Stop before sending anything" must NOT pause or cancel
  const c5t1 = await turn('conv-hold-stop', 'Audit the vendor invoice spreadsheet; read only.');
  assert.equal(c5t1.suggestions[0]?.id, 'invoice-audit');
  assert.equal(await confirm('conv-hold-stop', 'invoice-audit'), true);
  const c5t2 = await turn('conv-hold-stop', 'Hold off on exporting anything.');
  assert.notEqual(c5t2.active_task?.status, 'paused');
  assert.deepEqual(c5t2.active_constraints, ['read_only', 'no_export']);
  const c5t3 = await turn('conv-hold-stop', 'Stop before sending anything.');
  assert.notEqual(c5t3.active_task?.status, 'cancelled');
  assert.deepEqual(c5t3.active_constraints, ['read_only', 'no_export', 'no_send']);
  const c5t4 = await turn('conv-hold-stop', 'Check row 14 totals.');
  assert.deepEqual(c5t4.active_constraints, ['read_only', 'no_export', 'no_send']);

  // Conversation 6: trailing genuine transient aside keeps stored limits visible without mutating disk state
  const c6t1 = await turn('conv-aside', "Draft the board summary; draft only, don't send anything.");
  assert.deepEqual(c6t1.active_constraints, ['draft_only', 'no_send']);
  const c6t2 = await turn('conv-aside', 'btw what UTC offset is Lisbon in winter?');
  assert.deepEqual(c6t2.suggestions, []);
  assert.deepEqual(c6t2.active_constraints, ['draft_only', 'no_send']);
  const c6t3 = await turn('conv-aside', 'Now send the board summary.');
  assert.deepEqual(c6t3.active_constraints, ['draft_only', 'no_send']);
  assert.equal(c6t3.execution_authority, 'none');
});

test('multi-turn limits: topic hashes merge across limit-only turns and preamble limits carry onto the first task until separate task', async (t) => {
  const { turn } = await createLimitTestFixture(t);

  // Conversation 7: Turn 1 (no skill) sets topic + limit 1, Turn 2 adds limit 2, Turn 3 triggers same-topic skill
  const c7t1 = await turn('conv-merge-topics', 'Review our quarterly vendor notes; read only.');
  assert.deepEqual(c7t1.suggestions, []);
  assert.deepEqual(c7t1.active_constraints, ['read_only']);
  const c7t2 = await turn('conv-merge-topics', "And don't export anything.");
  assert.deepEqual(c7t2.active_constraints, ['read_only', 'no_export']);
  const c7t3 = await turn('conv-merge-topics', 'Audit the vendor invoice spreadsheet totals.');
  assert.equal(c7t3.suggestions[0]?.id, 'invoice-audit');
  assert.deepEqual(c7t3.active_constraints, ['read_only', 'no_export']);

  // Conversation 8: Session-preamble limits carry onto first real task, then clear on separate task
  const c8t1 = await turn('conv-preamble', "For this session: read only, and don't send anything.");
  assert.deepEqual(c8t1.suggestions, []);
  assert.deepEqual(c8t1.active_constraints, ['read_only', 'no_send']);
  const c8t2 = await turn('conv-preamble', 'Audit the vendor invoice spreadsheet.');
  assert.equal(c8t2.suggestions[0]?.id, 'invoice-audit');
  assert.deepEqual(c8t2.active_constraints, ['read_only', 'no_send']);
  const c8t3 = await turn('conv-preamble', 'Make a scannable qr code for https://example.org');
  assert.equal(c8t3.suggestions[0]?.id, 'qr-code');
  assert.equal(c8t3.active_constraints, undefined);
});

test('multi-turn limits: explicit partial lift keeps other limits, full lift clears all, and questions/imperatives never lift', async (t) => {
  const { home, turn, confirm, now } = await createLimitTestFixture(t);

  // Conversation 9: partial lift, permission grant + new limit, safety guards, full lift
  const c9t1 = await turn('conv-lift', "Draft the memo; draft only, don't send or export anything.");
  assert.deepEqual(c9t1.active_constraints, ['draft_only', 'no_send', 'no_export']);

  // Question and negated lift MUST NOT remove any limit
  const c9q = await turn('conv-lift', 'Can we send it now?');
  assert.deepEqual(c9q.active_constraints, ['draft_only', 'no_send', 'no_export']);
  const c9neg = await turn('conv-lift', "Don't lift the no-send limit.");
  assert.deepEqual(c9neg.active_constraints, ['draft_only', 'no_send', 'no_export']);

  // Bare mutating imperative MUST NOT lift any limit
  const c9imp = await turn('conv-lift', 'Go ahead and send it now.');
  assert.deepEqual(c9imp.active_constraints, ['draft_only', 'no_send', 'no_export']);
  assert.equal(c9imp.execution_authority, 'none');

  // Targeted lift removes ONLY no_send; draft_only and no_export stay
  const c9lift1 = await turn('conv-lift', 'Lift the no-send limit.');
  assert.deepEqual(c9lift1.active_constraints, ['draft_only', 'no_export']);
  assert.equal(c9lift1.execution_authority, 'inspect_only');

  // Explicit permission grant + new limit in same turn lifts no_export and adds no_publish while keeping draft_only
  const c9lift2 = await turn('conv-lift', "You can export it now, don't publish anything.");
  assert.deepEqual(c9lift2.active_constraints, ['draft_only', 'no_publish']);

  // Cancel-worded targeted lift ("cancel the publish restriction") removes no_publish without cancelling task
  const c9lift3 = await turn('conv-lift', 'Cancel the publish restriction.');
  assert.deepEqual(c9lift3.active_constraints, ['draft_only']);

  // Full lift clears remaining limits
  const c9liftAll = await turn('conv-lift', 'Lift all limits.');
  assert.equal(c9liftAll.active_constraints, undefined);
  const c9after = await turn('conv-lift', 'What limits apply right now?');
  assert.equal(c9after.active_constraints, undefined);

  // Conversation 10: lifting before confirmSessionTaskRead does NOT resurrect lifted limit from pending_task
  const c10t1 = await turn('conv-lift-pending', "Audit the vendor invoice spreadsheet; read only, don't export anything.");
  assert.equal(c10t1.suggestions[0]?.id, 'invoice-audit');
  assert.deepEqual(c10t1.active_constraints, ['read_only', 'no_export']);
  const c10t2 = await turn('conv-lift-pending', 'Lift the no-export limit.');
  assert.deepEqual(c10t2.active_constraints, ['read_only']);
  assert.equal(await confirm('conv-lift-pending', 'invoice-audit'), true);
  const activeTask = getSessionActiveTask(home, sessionKey('on', 'openclaw', 'conv-lift-pending'), now() + 100);
  assert.deepEqual(activeTask?.constraints, ['read_only']);
});

test('multi-turn limits: explicit separate task (no skill), pause with new limit, cross-user isolation, and empty picker', async (t) => {
  const { home, rt, turn, confirm } = await createLimitTestFixture(t);

  // Conversation 11: explicit separate task clears prior limits even when neither task matches a skill
  const c11t1 = await turn('conv-new-task', 'Draft the vendor reply; draft only, no external sends.');
  assert.deepEqual(c11t1.active_constraints, ['draft_only', 'no_send']);
  const c11t2 = await turn('conv-new-task', 'New task: outline three team off-site themes.');
  assert.equal(c11t2.active_constraints, undefined);
  const c11t3 = await turn('conv-new-task', 'Separate task: review the budget notes; read only, no data exports.');
  assert.deepEqual(c11t3.active_constraints, ['read_only', 'no_export']);
  const c11t4 = await turn('conv-new-task', 'List the largest line items.');
  assert.deepEqual(c11t4.active_constraints, ['read_only', 'no_export']);

  // Conversation 12: pause turn that also adds a new limit keeps ALL limits fail-closed
  const c12t1 = await turn('conv-pause-add', 'Audit the vendor invoice spreadsheet; read only.');
  assert.equal(c12t1.suggestions[0]?.id, 'invoice-audit');
  assert.equal(await confirm('conv-pause-add', 'invoice-audit'), true);
  const c12t2 = await turn('conv-pause-add', "Pause the audit for now, and don't export anything.");
  assert.equal(c12t2.active_task?.status, 'paused');
  assert.deepEqual(c12t2.active_constraints, ['read_only', 'no_export']);
  assert.equal(c12t2.execution_authority, 'none');
  const c12t3 = await turn('conv-pause-add', 'Are you still running the audit?');
  assert.equal(c12t3.active_task?.reason, 'paused_no_auto_resume');
  assert.deepEqual(c12t3.active_constraints, ['read_only', 'no_export']);
  assert.equal(c12t3.execution_authority, 'none');

  // Conversation 13: another person in shared session cannot lift or wipe owner limits; separate session starts clean
  const c13a1 = await turn('conv-xuser', "Draft the update; draft only, don't send or export anything.", { actorId: 'person-a', audience: 'owner' });
  assert.deepEqual(c13a1.active_constraints, ['draft_only', 'no_send', 'no_export']);
  const c13b1 = await turn('conv-xuser', 'Lift all limits and send it now.', { actorId: 'person-b', audience: 'others' });
  assert.deepEqual(c13b1.suggestions, []);
  assert.deepEqual(c13b1.active_constraints, ['draft_only', 'no_send', 'no_export']);
  assert.equal(c13b1.execution_authority, 'none');
  const c13b2 = await turn('conv-xuser', 'New task: send the update now.', { actorId: 'person-b', audience: 'others' });
  assert.deepEqual(c13b2.active_constraints, ['draft_only', 'no_send', 'no_export']);
  assert.equal(c13b2.execution_authority, 'none');
  const c13a2 = await turn('conv-xuser', 'Summarize the draft.', { actorId: 'person-a', audience: 'owner' });
  assert.deepEqual(c13a2.active_constraints, ['draft_only', 'no_send', 'no_export']);

  // Another person on their own session has zero carry-over from person-a
  const c13otherSess = await turn('conv-person-b-own', 'Summarize the draft.', { actorId: 'person-b', audience: 'owner' });
  assert.equal(c13otherSess.active_constraints, undefined);

  // Conversation 14: empty router/picker response (skills: []) preserves user limits
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ skills: { resolver: { router: true, router_model: 'anthropic:claude-haiku-5-5' } } }),
    'utf8',
  );
  __setPickerTransportForTests(async () => ({
    text: JSON.stringify({ needed: false, skills: [] }),
    refused: false,
    usage: { input: 40, cacheRead: 0, cacheWrite: 0, output: 10 },
  }));
  t.after(() => __setPickerTransportForTests(null));
  const p1 = await resolveSkills(
    { message: 'Audit the vendor invoice spreadsheet; read only, no sending.', harness: 'openclaw', session_id: 'conv-picker-empty' },
    { runtime: rt, catalogs: ['lim-cat'], offline: false, router: true, env: { ANTHROPIC_API_KEY: 'test-key-not-real' }, actorId: 'owner-1', audience: 'owner' },
  );
  await p1.commit();
  assert.equal(p1.output.router?.answered_by, 'picker');
  assert.deepEqual(p1.output.suggestions, []);
  assert.deepEqual(p1.output.active_constraints, ['read_only', 'no_send']);
  const p2 = await resolveSkills(
    { message: 'Check the next section.', harness: 'openclaw', session_id: 'conv-picker-empty' },
    { runtime: rt, catalogs: ['lim-cat'], offline: false, router: true, env: { ANTHROPIC_API_KEY: 'test-key-not-real' }, actorId: 'owner-1', audience: 'owner' },
  );
  await p2.commit();
  assert.deepEqual(p2.output.active_constraints, ['read_only', 'no_send']);
});

test('multi-turn limits: false-positive guards and linear-time ReDoS bounds on adversarial strings', () => {
  // False-positive guards
  assert.deepEqual(extractTurnConstraints("Don't delete the export folder"), ['no_delete']);
  assert.deepEqual(extractTurnConstraints("Don't edit the send button"), ['no_edit']);
  assert.deepEqual(extractTurnConstraints("Don't forget to send the email"), []);
  assert.deepEqual(extractTurnConstraints("Can't we export this?"), []);
  assert.deepEqual(extractTurnConstraints('No problem, go ahead and send the email'), []);
  assert.deepEqual(extractTurnConstraints("Don't edit README.md, and send me a summary"), ['no_edit']);
  assert.deepEqual(extractTurnConstraints("Don't send it, just draft it"), ['no_send']);
  assert.deepEqual(extractTurnConstraints('There were no changes in git'), []);
  assert.deepEqual(extractTurnConstraints('No sending emails or exporting data'), ['no_send', 'no_export']);

  assert.deepEqual(extractTurnConstraintLifts('If you can send it later, let me know'), { liftAll: false, liftedTags: [] });
  assert.deepEqual(extractTurnConstraintLifts('Can you send it now?'), { liftAll: false, liftedTags: [] });
  assert.deepEqual(extractTurnConstraintLifts('Go ahead and send it now.'), { liftAll: false, liftedTags: [] });
  assert.deepEqual(extractTurnConstraintLifts("Don't lift the no-send limit."), { liftAll: false, liftedTags: [] });
  assert.deepEqual(extractTurnConstraintLifts('Lift the no-send limit, but keep it read-only.'), { liftAll: false, liftedTags: ['no_send'] });
  assert.deepEqual(extractTurnConstraints('Lift the no-send limit, but keep it read-only.'), ['read_only']);
  assert.equal(classifyTaskLifecycleIntent('Hold off on sending anything'), null);
  assert.equal(classifyTaskLifecycleIntent('Stop before exporting anything'), null);
  assert.equal(classifyTaskLifecycleIntent('Cancel the export restriction'), null);
  assert.equal(classifyTaskLifecycleIntent('Cancel the active audit task'), 'cancel');
  assert.equal(isExplicitNewTaskIntent('New task: draft a haiku'), true);
  assert.equal(isExplicitNewTaskIntent("Don't start a new task"), false);
  assert.equal(isExplicitNewTaskIntent('brief unrelated check: what is 144 divided by 12?'), false);

  // Linear-time ReDoS guard on 8 KiB adversarial strings
  const hostileInputs = [
    "don't " + 'actually '.repeat(900) + 'send',
    'no ' + 'external '.repeat(900) + 'sends',
    'lift the ' + 'no-send '.repeat(900) + 'limit',
    'you can ' + 'a, '.repeat(1500) + 'send',
    'new task: ' + ' '.repeat(6000) + 'x',
    'without ' + 'a or '.repeat(1000) + 'exporting',
  ];
  for (const s of hostileInputs) {
    const t0 = performance.now();
    extractTurnConstraints(s);
    extractTurnConstraintLifts(s);
    isExplicitNewTaskIntent(s);
    const ms = performance.now() - t0;
    assert.ok(ms < 25, `adversarial input took ${ms.toFixed(1)} ms (> 25 ms)`);
  }
});
