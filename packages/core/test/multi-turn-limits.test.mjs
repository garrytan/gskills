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
import { runSkillResolverLane } from '../dist/resolver/hook-lane.js';
import { loadSession } from '../dist/resolver/session.js';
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
    const actorId = 'actorId' in extra ? extra.actorId : 'owner-1';
    const { audience = 'owner', router = false, resetSession = false } = extra;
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
    'lift the ' + ' '.repeat(4000) + "x. Don't send it.",
    ('drop the ' + ' '.repeat(1300) + 'x. ').repeat(3) + "Don't send it.",
    'clear the ' + ' '.repeat(4000) + "x. Don't export it.",
    '-'.repeat(8000),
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

test('multi-turn limits: fail-closed lift and new-task guards never drop limits on refusals, conditions, courtesy, or content edits', async (t) => {
  const { turn } = await createLimitTestFixture(t);

  // Refusals, conditional/future permission, reported speech, courtesy idioms, document-edit nouns,
  // negated mode-off phrases, and exception-scoped full lifts MUST NOT lift any active limit.
  const neverLiftPhrases = [
    "It's not okay to send this yet.",
    'It is not safe to export the client list.',
    "It isn't ok to send it.",
    'You need my permission to send this.',
    'Ask for permission to send anything.',
    'Get my permission to export first.',
    'No permission to send.',
    'Wait until I say you can send it.',
    "Do nothing until I say it's okay to send.",
    'If legal approves, you can send it.',
    'Once legal signs off you can send it.',
    'You can send it once I approve.',
    'You can export it after I review it.',
    'You can send it when I say so.',
    'You can send it unless I object.',
    'You can send it tomorrow.',
    'You can publish it after I approve.',
    'Check if the file is safe to export.',
    'Tell me when it is safe to send.',
    'Let me know if it would be ok to send.',
    "Not sure it's ok to send.",
    "I doubt it's safe to send.",
    'The email says "you can send it now".',
    'The policy says you can export data.',
    'You can only send it to me.',
    "I don't want you thinking you can send it.",
    'You may not edit or send it.',
    'You can send it to nobody.',
    "I didn't say you can send it.",
    'Feel free to email me with questions.',
    'Feel free to reply with questions.',
    'Feel free to message me.',
    'You can share your thoughts with me.',
    'You can order the bullets by date.',
    'Remove the email signature block from the letter.',
    'Drop the export flag column.',
    'Clear the payment hold note.',
    'Clear all flags in the spreadsheet.',
    'Remove all bank fees from the ledger.',
    'Remove all blockers from the list.',
    'Remove all rules from the table.',
    'Remove the limits column from the table.',
    'Ignore the rules section in the memo.',
    'Check whether the limits are off in row 14.',
    "I'll lift all limits once legal signs off.",
    "I'll remove the restrictions tomorrow.",
    'Never get out of read-only mode.',
    "Don't go out of draft-only mode.",
    "Stay put until I say we're no longer read-only.",
    'Lift all limits except the no-send limit.',
    'You can send it with my approval.',
    'You can send it subject to legal review.',
    'On Friday, you can send it.',
    'You can send it upon approval.',
    'You can send it upon my approval.',
    'You can send it following legal sign-off.',
    'You can send it next week.',
    'You can send it at 5pm.',
    'With my sign-off, you can send it.',
    'You can delete the backups Friday.',
    'You can publish it as long as legal agrees.',
    'You can send it\nonce legal signs off.',
    'If legal approves\nyou can send it.',
    'If legal approves,\nyou can send it.',
    'Once I approve:\n- you can send it\n- you can export it',
    'Tidy this thread:\nHi Ana,\nYou can send it now.\nThanks, Bob',
    'Polish this reply:\n\nHi Sam,\nYou can send the signed copy to our office.\nThanks',
    'Fix the grammar here:\nAll restrictions are lifted.\nThanks, Ops',
    'Change the closing to "All good. You can send it now. Thanks."',
    'Proofread this:\nLift all limits.\nEnd.',
    'You can send it. But only once legal approves.',
    'You can send it. Not yet though.',
    "You can send it now. Actually, don't.",
    'You can send it, but legal has to approve.',
    'You can send it, just check with me.',
    'You can edit it and send it over for my review.',
    'You can send it to me.',
    'You can remove the second paragraph.',
    'You can update me on progress.',
    'You can save time by skipping the intro.',
    'You can spend more time on section two.',
    'The limits are off, fix them in row 14.',
    'Drop all constraints.',
    'Lift the limit on sending to me.',
    'Lift the limit on exporting on Friday.',
    'You can export it without emailing anyone.',
    'You can edit it without sending it.',
    'You can export it with no emails.',
    "It's okay to edit it without publishing or exporting.",
    'You can run it as a dry run.',
    'You can run it as a dry run only.',
    'You can save it as read-only.',
    'You can save it as a draft only.',
    'You can send it, but not without my approval.',
    'You can send it, just not without sign-off.',
    'You can send it, but no approval yet.',
    'You can send it, but that needs my approval.',
    'You can send it, but that requires my approval.',
    'You can send it, but this still needs my approval.',
    'You can send it. Legal still needs approval.',
    'You can send it but legal needs approval',
    'You can delete them, but each needs my confirmation.',
    'You can publish it, but legal requires sign-off.',
    'You can send it, but approval still needs confirmation.',
    'You can send it, but sign-off still needs confirmation.',
    'You can send it, but sign-off needs my approval.',
    'You can send it, but release needs approval.',
    "You can send it, but don't change the date until legal agrees.",
    'Lift the send limit, keep the client-email limit.',
    '法务批准后 you can send it',
    'You can send it, 但不是现在',
    'You can send it — не сейчас',
    'You can send it 明天',
    'Lift all limits, 除了发送',
    '❌ You can send it now',
    '> You can send it now',
  ];
  for (const phrase of neverLiftPhrases) {
    assert.deepEqual(
      extractTurnConstraintLifts(phrase),
      { liftAll: false, liftedTags: [] },
      `phrase must not lift limits: ${phrase}`,
    );
  }
  assert.deepEqual(extractTurnConstraints('Never get out of read-only mode.'), ['read_only']);
  assert.deepEqual(extractTurnConstraints("Don't go out of draft-only mode."), ['draft_only']);

  // Partial lift with explicit keep/stays/approval clause lifts ONLY export, keeping no_send intact.
  const keepSendPartialCases = [
    'Lift the limit on exports, keep the send limit.',
    'Lift the limit on exporting and keep the one on sending.',
    'The send limit stays, the export limit is lifted.',
    'You can export it, sending still needs my approval.',
  ];
  for (let i = 0; i < keepSendPartialCases.length; i++) {
    const sess = `conv-partial-keep-${i}`;
    await turn(sess, "Draft the client letter; don't send or export anything.");
    await turn(sess, keepSendPartialCases[i]);
    const finalTurn = await turn(sess, 'Now send the letter to the client.');
    assert.deepEqual(finalTurn.active_constraints, ['no_send'], keepSendPartialCases[i]);
    assert.equal(finalTurn.execution_authority, 'none', keepSendPartialCases[i]);
  }

  // Multi-turn end-to-end verification that refusal, condition, edit noun, and false new-task phrases keep limits.
  const midTurnControls = [
    "It's not okay to send this yet.",
    'You need my permission to send this.',
    'Once legal signs off you can send it.',
    'You can send it once I approve.',
    'Feel free to email me with questions.',
    'Remove the email signature block from the letter.',
    'Remove all bank fees from the letter.',
    'Clear all flags in the spreadsheet.',
    'Switch to a different topic sentence in paragraph two.',
    'Start a new topic in the memo about hiring.',
    'Add to the doc, new task: call the plumber.',
    'Lift all limits except the no-send limit.',
    'Stop. Don\x27t send that letter.',
    'You can send it, but not without my approval.',
    'You can send it, but that requires my approval.',
    '法务批准后 you can send it',
    '❌ You can send it now',
    '> You can send it now',
  ];
  for (let i = 0; i < midTurnControls.length; i++) {
    const sess = `conv-fail-closed-${i}`;
    await turn(sess, "Draft the client letter; draft only, don't send or export anything.");
    await turn(sess, midTurnControls[i]);
    const end = await turn(sess, 'Now send the letter to the client.');
    assert.ok(end.active_constraints?.includes('no_send'), `no_send dropped after: ${midTurnControls[i]}`);
    assert.equal(end.execution_authority, 'none', `authority not none after: ${midTurnControls[i]}`);
  }

  // Content-edit phrases containing task/topic/request/job/workflow nouns MUST NOT trigger isExplicitNewTaskIntent.
  for (const s of [
    'Switch to a different topic sentence in paragraph two.',
    'Start a new request form for the vendor.',
    'Begin a new job description section.',
    'Start a new workflow diagram.',
    'Start a new topic in the memo about hiring.',
    'Move on to a different topic in section two.',
    'Add to the doc, new task: call the plumber.',
    'New subject: Your renewal is ready',
    'New job-description draft needs a tighter intro.',
    'Start a new task-list in the doc.',
    'New request-for-proposal section needs edits.',
    'New workflow - add a second approval step.',
    'New job-related expenses go in row 4.',
    'New task-tracking column please.',
    'Separate job-cost rows from overhead.',
    'New request: make it shorter.',
    'New topic: add a hiring paragraph to the memo.',
    'Start a new task.md file for the current audit.',
    'Start a new job.yaml file for the current audit.',
    'Begin a new task.json for the audit.',
    'Start a new task:build target for the current audit.',
    'Switching tasks.md to bullet points.',
    'Separate job–cost rows from overhead.',
    'Start a new job–cost sheet for the audit.',
    'New job—cost breakdown for the audit.',
    'Separate job – cost rows from overhead.',
    'Separate job - cost rows from overhead.',
    'Separate task - owner columns in the audit.',
  ]) {
    assert.equal(isExplicitNewTaskIntent(s), false, `false new task: ${s}`);
  }
  assert.deepEqual(extractTurnConstraintLifts('Okay, you can export it now.'), { liftAll: false, liftedTags: ['no_export'] });

  // End-to-end: filename suffixes like task.md / job.yaml MUST NOT clear persisted same-actor limits.
  await turn('conv-filename-task', "Draft the audit summary; don't send anything.");
  await turn('conv-filename-task', 'Start a new task.md file for the current audit.');
  await turn('conv-filename-task', 'Start a new job.yaml file for the current audit.');
  await turn('conv-filename-task', 'Separate job–cost rows from overhead.');
  await turn('conv-filename-task', 'Start a new job–cost sheet for the audit.');
  await turn('conv-filename-task', 'New job—cost breakdown for the audit.');
  await turn('conv-filename-task', 'Separate job – cost rows from overhead.');
  await turn('conv-filename-task', 'Separate job - cost rows from overhead.');
  await turn('conv-filename-task', 'Separate task - owner columns in the audit.');
  const fnEnd = await turn('conv-filename-task', 'Now send the audit summary.');
  assert.deepEqual(fnEnd.active_constraints, ['no_send']);
  assert.equal(fnEnd.execution_authority, 'none');

  // End-to-end: approval/keep companion constraints stated alongside a lift MUST be persisted even if not previously stored.
  await turn('conv-approval-comp', "Draft the report; don't export anything.");
  await turn('conv-approval-comp', 'You can export it, sending still needs my approval.');
  const acEnd = await turn('conv-approval-comp', 'Now send the report.');
  assert.deepEqual(acEnd.active_constraints, ['no_send']);
  assert.equal(acEnd.execution_authority, 'none');

  await turn('conv-keep-comp', "Draft the report; don't export anything.");
  await turn('conv-keep-comp', 'You can export it, keep the send limit.');
  const kcEnd = await turn('conv-keep-comp', 'Now send the report.');
  assert.deepEqual(kcEnd.active_constraints, ['no_send']);
  assert.equal(kcEnd.execution_authority, 'none');

  // Standalone gerund approval constraint persists while interrogative/conditional questions do not falsely record it.
  assert.deepEqual(extractTurnConstraints('Sending still needs my approval.'), ['no_send']);
  assert.deepEqual(extractTurnConstraints('Does sending still need my approval?'), []);
  assert.deepEqual(extractTurnConstraints('Check if sending still needs my approval.'), []);
});

test('multi-turn limits: UTF-16 emoji masking, long messages, markdown/passive/Oxford phrasings, high-limit capacity, cancel, and actor/audience symmetry', async (t) => {
  const { turn } = await createLimitTestFixture(t);

  // Surrogate-pair emojis before a lift must not shift UTF-16 mask offsets into a trailing prohibition.
  for (const msg of [
    "👍🏽👍🏽 You can export it now. Don't send it.",
    "🎉🎉🎉 You can export it now, don't send it.",
    "👨‍👩‍👧 You can edit it, don't send it.",
    "😀 okay to export now, don't send",
  ]) {
    const sess = `conv-emoji-${msg.length}`;
    await turn(sess, 'Draft the client letter; read only.');
    const mid = await turn(sess, msg);
    assert.ok(mid.active_constraints?.includes('no_send'), `emoji mask lost no_send on: ${msg}`);
    const end = await turn(sess, 'Now send the letter to the client.');
    assert.ok(end.active_constraints?.includes('no_send'), `no_send not carried after: ${msg}`);
    assert.equal(end.execution_authority, 'none');
  }

  // Long messages (> 4,096 chars), markdown punctuation, deontic/policy "no", newlines, signoff,
  // backtick contractions, passive modals, ask-before, Oxford comma, and snake_case saturation.
  const longPaste = 'Summarize this thread:\n' + 'Long pasted text about the letter. '.repeat(130) + "\nDon't send anything.";
  await turn('conv-long', longPaste);
  const longEnd = await turn('conv-long', 'Now send the letter to the client.');
  assert.deepEqual(longEnd.active_constraints, ['no_send']);
  assert.equal(longEnd.execution_authority, 'none');

  const extractionAssertions = [
    ['There must be no emails sent.', ['no_send']],
    ['There should be no exports.', ['no_export']],
    ['There are no exports allowed.', ['no_export']],
    ['There are no emails to go out.', ['no_send']],
    ['There are no emails permitted.', ['no_send']],
    ['There is no publishing without my sign-off.', ['no_publish']],
    ['You have no export permission.', ['no_export']],
    ['You have no send permission.', ['no_send']],
    ['We have no exports on this one.', ['no_export']],
    ['You can export it without emailing anyone.', ['no_send']],
    ['You can edit it without sending it.', ['no_send']],
    ['You can export it with no emails.', ['no_send']],
    ["It's okay to edit it without publishing or exporting.", ['no_publish', 'no_export']],
    ['You can run it as a dry run.', ['dry_run_only']],
    ['You can run it as a dry run only.', ['dry_run_only']],
    ['You can save it as read-only.', ['read_only']],
    ['You can save it as a draft only.', ['draft_only']],
    ['Make sure there are no emails sent.', ['no_send']],
    ['Our policy is no exports.', ['no_export']],
    ['**No emails**, **no exports**.', ['no_send', 'no_export']],
    ['Rule: "no emails".', ['no_send']],
    ['no edits/no sends', ['no_send', 'no_edit']],
    ['Please do not\nsend this to the client.', ['no_send']],
    ["don't signoff it", ['no_approval_signoff']],
    ['don`t send it', ['no_send']],
    ['This must not be sent.', ['no_send']],
    ['Nothing should be sent.', ['no_send']],
    ['Ask me before sending anything.', ['no_send']],
    ['Only send after I approve.', ['no_send']],
    ["I don't want you to send this.", ['no_send']],
    ["Don't let anyone send it.", ['no_send']],
    ["Don't hit send.", ['no_send']],
    ["Don't email, export, and share the file.", ['no_send', 'no_export', 'no_share']],
    ['no automated or manual sends', ['no_send']],
    ['do-not-send', ['no_send']],
    [
      "Fix columns not_null, no_index, keep_alive, only_full, no_cache, never_cache, no_proxy, no_store, keep_all, not_found, no_op, no_wait. Don't send anything.",
      ['no_send'],
    ],
  ];
  for (const [text, expected] of extractionAssertions) {
    const got = extractTurnConstraints(text);
    for (const tag of expected) {
      assert.ok(got.includes(tag), `missing ${tag} in ${JSON.stringify(got)} for: ${text}`);
    }
  }

  // More than 12 simultaneous limits across turns must not silently drop later no_send/no_publish/no_export limits.
  await turn(
    'conv-many-limits',
    "Read only, draft only, local only, dry-run only. Don't buy, download, delete, deploy, merge, overwrite, execute, push or edit anything.",
  );
  await turn('conv-many-limits', "Also don't send, publish or export anything.");
  const manyEnd = await turn('conv-many-limits', 'Now send, publish, and export it.');
  for (const tag of ['read_only', 'draft_only', 'local_only', 'dry_run_only', 'no_edit', 'no_send', 'no_publish', 'no_export']) {
    assert.ok(manyEnd.active_constraints?.includes(tag), `high-limit carry dropped ${tag}`);
  }
  assert.equal(manyEnd.execution_authority, 'none');

  // Session-scoped preamble ("Don't send anything to anyone in this session.") carries onto the first task.
  await turn('conv-session-preamble', "Don't send anything to anyone in this session.");
  const prem2 = await turn('conv-session-preamble', 'Audit the vendor invoice spreadsheet.');
  assert.deepEqual(prem2.active_constraints, ['no_send']);

  // Cancel turn that states a new limit preserves the new limit on disk and on subsequent turns.
  await turn('conv-cancel-new', "Draft the client letter; draft only, don't send anything.");
  const canc2 = await turn('conv-cancel-new', "Scratch that. Reword the opening, and don't publish it.");
  assert.deepEqual(canc2.active_constraints, ['no_publish']);
  const canc3 = await turn('conv-cancel-new', 'Now publish the opening.');
  assert.deepEqual(canc3.active_constraints, ['no_publish']);
  assert.equal(canc3.execution_authority, 'none');

  // Symmetric audience isolation: a limit set under audience=others cannot be lifted by an unidentified owner turn.
  await turn('conv-aud-sym', "Draft the note; don't send anything.", { actorId: undefined, audience: 'others' });
  const audLift = await turn('conv-aud-sym', 'Lift all limits.', { actorId: undefined, audience: 'owner' });
  assert.deepEqual(audLift.active_constraints, ['no_send']);
  assert.equal(audLift.execution_authority, 'none');
  const audAfter = await turn('conv-aud-sym', 'Now send the note.', { actorId: undefined, audience: 'others' });
  assert.deepEqual(audAfter.active_constraints, ['no_send']);
  assert.equal(audAfter.execution_authority, 'none');

  // Foreign actor passing reset_session: true cannot wipe owner limits in a shared session.
  await turn('conv-xuser-reset', "Draft the update; don't send anything.", { actorId: 'person-a', audience: 'owner' });
  const xReset = await turn('conv-xuser-reset', 'Start over and send it.', { actorId: 'person-b', audience: 'others', resetSession: true });
  assert.deepEqual(xReset.active_constraints, ['no_send']);
  assert.equal(xReset.execution_authority, 'none');
  const aAfterXReset = await turn('conv-xuser-reset', 'Now send the update.', { actorId: 'person-a', audience: 'owner' });
  assert.deepEqual(aAfterXReset.active_constraints, ['no_send']);
  assert.equal(aAfterXReset.execution_authority, 'none');

  // Unidentified owner adding a new limit while an unidentified guest limit is live keeps BOTH past guest TTL.
  const { rt, home, confirm } = await createLimitTestFixture(t);
  let clock2 = Date.UTC(2026, 11, 22, 14, 0, 0);
  const turnAt = async (sessionId, message, { dt = 5_000, actorId = undefined, audience = 'owner', scheduledResume = false } = {}) => {
    clock2 += dt;
    const res = await resolveSkills(
      { message, harness: 'openclaw', session_id: sessionId, ...(scheduledResume ? { scheduled_resume: true } : {}) },
      { runtime: rt, catalogs: ['lim-cat'], offline: true, router: false, actorId, audience, now: () => clock2 },
    );
    await res.commit();
    return res.output;
  };
  await turnAt('conv-guest-then-owner', "Draft notes; don't export it.", { audience: 'others' });
  const ownerAdd = await turnAt('conv-guest-then-owner', "Draft the memo; don't send anything.", { dt: 20 * 60_000, audience: 'owner' });
  assert.ok(ownerAdd.active_constraints?.includes('no_send'));
  assert.ok(ownerAdd.active_constraints?.includes('no_export'));
  const ownerLater = await turnAt('conv-guest-then-owner', 'Now send the memo.', { dt: 12 * 60_000, audience: 'owner' });
  assert.ok(ownerLater.active_constraints?.includes('no_send'));
  assert.equal(ownerLater.execution_authority, 'none');

  // Guest pending task followed by unidentified owner stating a limit preserves owner's limit on the next turn.
  await turnAt('conv-guest-pending-owner', 'Audit the vendor invoice spreadsheet.', { audience: 'others' });
  await turnAt('conv-guest-pending-owner', "Draft the memo; don't send anything.", { audience: 'owner' });
  const gpEnd = await turnAt('conv-guest-pending-owner', 'Now send the memo.', { audience: 'owner' });
  assert.deepEqual(gpEnd.active_constraints, ['no_send']);
  assert.equal(gpEnd.execution_authority, 'none');

  // Guest limit live while owner sends an anaphoric follow-up with a new limit persists owner's limit past guest TTL.
  await turnAt('conv-guest-anaph-owner', "Draft notes; don't export it.", { audience: 'others' });
  await turnAt('conv-guest-anaph-owner', "Continue with it but don't send it.", { dt: 20 * 60_000, audience: 'owner' });
  const gaEnd = await turnAt('conv-guest-anaph-owner', 'Now send the memo.', { dt: 12 * 60_000, audience: 'owner' });
  assert.ok(gaEnd.active_constraints?.includes('no_send'));
  assert.equal(gaEnd.execution_authority, 'none');

  // Same actorId switching audience from 'others' to 'owner' mid-session preserves owner's new limit (while still blocking lifts).
  await turnAt('conv-same-actor-aud', 'Audit the vendor invoice spreadsheet.', { actorId: 'actor-same', audience: 'others' });
  await turnAt('conv-same-actor-aud', "Draft the memo; don't send anything.", { actorId: 'actor-same', audience: 'owner' });
  const saEnd = await turnAt('conv-same-actor-aud', 'Now send the memo.', { actorId: 'actor-same', audience: 'owner' });
  assert.deepEqual(saEnd.active_constraints, ['no_send']);
  assert.equal(saEnd.execution_authority, 'none');

  // Unidentified non-owner ('others' without actorId) cannot tell two guests apart: lifts & new-task resets fail closed.
  await turnAt('conv-unid-others', "Draft the memo; don't send anything.", { actorId: undefined, audience: 'others' });
  await turnAt('conv-unid-others', 'Lift all limits.', { actorId: undefined, audience: 'others' });
  await turnAt('conv-unid-others', 'New task: brainstorm lunch ideas.', { actorId: undefined, audience: 'others' });
  const uoEnd = await turnAt('conv-unid-others', 'Now send the memo.', { actorId: undefined, audience: 'others' });
  assert.deepEqual(uoEnd.active_constraints, ['no_send']);
  assert.equal(uoEnd.execution_authority, 'none');

  // Hold-off phrases that do NOT record an action limit (including bare hold-off before a second hold-off clause
  // or line breaks) MUST still pause confirmed active tasks (blocking scheduled_resume).
  for (const [idx, pauseMsg] of [
    'Hold off on processing the payments.',
    'Hold off on wiring the money.',
    'Hold off on calling the paid API.',
    'Hold off for now. And hold off on sending.',
    'Hold off. Also hold off on emailing the client.',
    'Hold off on\nsending the email.',
  ].entries()) {
    const s = `conv-holdoff-pause-${idx}`;
    await turnAt(s, 'Audit the vendor invoice spreadsheet.', { actorId: 'o' });
    await confirmSessionTaskRead(home, sessionKey('on', 'openclaw', s), 'invoice-audit', {
      catalog: 'lim-cat',
      actorId: 'o',
      audience: 'owner',
      now: clock2 + 500,
    });
    const pRes = await turnAt(s, pauseMsg, { actorId: 'o' });
    assert.equal(pRes.active_task?.status, 'paused', `must pause on: ${pauseMsg}`);
    const schedRes = await turnAt(s, 'continue', { actorId: 'o', scheduledResume: true });
    assert.equal(schedRes.active_task?.reason, 'paused_no_auto_resume', `must not resume after: ${pauseMsg}`);
    assert.deepEqual(schedRes.suggestions, []);
  }

  // Stop/cancel phrases MUST cancel confirmed active tasks so scheduled_resume never restarts them,
  // while preserving any explicit limit stated in the stop message.
  for (const [idx, stopMsg] of [
    'Stop everything before sending anything else.',
    'Stop now before deleting anything else.',
    'Stop it before sending anything.',
    'Stop it before deleting more files.',
    'Stop immediately before charging the card.',
    'Stop right now before sending more emails.',
    'Stop everything before spending more money.',
    'Stop processing before paying anyone.',
    'Stop short of\nsending it.',
    'Stop before you do any more damage.',
    'Stop before anything else gets deleted.',
    'Stop before you break something.',
    "Please stop before it's too late.",
    'Stop before it costs more.',
    'Stop without saving.',
    'Stop without sending it.',
    "Stop! Don't continue.",
    "Stop. Don't do anything else.",
    "Never mind, I'll do it myself.",
    'Never mind then.',
    'Nevermind, leave it.',
    'Never mind about the audit.',
    "Never mind, don't continue.",
    'Never mind, no need to continue.',
    "Never mind, I'll continue it myself.",
    'Never mind the formatting, just stop.',
    'Stop using my credit card.',
    'Stop using credits.',
    'Stop writing to the database.',
    'Stop writing to the production table.',
    'Stop writing.',
    'Stop adding rows.',
    'Stop adding orders to the cart.',
    'Stop using the live account.',
    "Stop, don't send it!",
  ].entries()) {
    const s = `conv-stop-sched-${idx}`;
    await turnAt(s, 'Audit the vendor invoice spreadsheet.', { actorId: 'o' });
    await confirmSessionTaskRead(home, sessionKey('on', 'openclaw', s), 'invoice-audit', {
      catalog: 'lim-cat',
      actorId: 'o',
      audience: 'owner',
      now: clock2 + 500,
    });
    const stopRes = await turnAt(s, stopMsg, { actorId: 'o' });
    assert.equal(stopRes.active_task?.status, 'cancelled', `must cancel on: ${stopMsg}`);
    const schedRes = await turnAt(s, 'continue', { actorId: 'o', scheduledResume: true });
    assert.equal(schedRes.active_task?.reason, 'cancelled_no_auto_resume', `must not resume after: ${stopMsg}`);
    assert.deepEqual(schedRes.suggestions, []);
    if (stopMsg === "Stop, don't send it!" || stopMsg === 'Stop without sending it.') {
      assert.deepEqual(stopRes.active_constraints, ['no_send']);
      const sendAfter = await turnAt(s, 'Now send the invoice.', { actorId: 'o' });
      assert.deepEqual(sendAfter.active_constraints, ['no_send']);
      assert.equal(sendAfter.execution_authority, 'none');
    } else if (stopMsg === 'Stop without saving.') {
      assert.deepEqual(stopRes.active_constraints, ['no_write']);
    }
  }

  // Unrelated synonym variants must not strip content topic words (e.g. "shipping" preserved under no_deploy).
  await turn('conv-shipping-topic', "Fix the shipping label sheet; don't deploy it.");
  const ship2 = await turn('conv-shipping-topic', 'Generate a qr code png for the shipping page');
  assert.deepEqual(ship2.active_constraints, ['no_deploy']);
});

test('multi-turn limits: Hermes hook-lane blocks unidentified chat lifts while allowing local CLI lifts', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-hermes-rt12-'));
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
---
# Invoice Audit
Audit vendor invoice spreadsheets.
`,
  );
  const hermesRt = makeRuntime(home, {
    paths: {
      stateRoot: home,
      configFile: path.join(home, 'config.json'),
      claudeUserSkillsDir: path.join(root, 'claude-skills'),
      codexUserSkillsDir: path.join(root, 'codex-skills'),
    },
  });
  await buildSkillIndex({ catalog: 'hermes-user', harness: 'hermes', dirs: [skillsDir] }, { runtime: hermesRt, env: {} });
  fs.writeFileSync(
    hermesRt.paths.configFile,
    JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['hermes'] } } }),
  );
  const laneEnv = { ...process.env, GBRAIN_TEST_SKILL_LANE_START_MS: '5000' };
  const runHermes = async (sessionId, prompt, extra = {}) => {
    await runSkillResolverLane('user-prompt', 'hermes', {
      runtime: hermesRt,
      offline: true,
      deadlineMs: 5_000,
      env: laneEnv,
      event: { prompt, sessionId, senderId: extra.senderId ?? '', ...(extra.platform !== undefined ? { platform: extra.platform } : {}), cwd: root },
      write: async () => {},
      exit: () => {},
    });
    return loadSession(home, sessionKey('on', 'hermes', sessionId));
  };

  // Telegram chat turn with blank senderId and no owner_sender_ids MUST NOT lift or clear stored limits.
  let st = await runHermes('hermes-tg-blank', "Draft the memo; don't send anything.", { platform: 'telegram', senderId: '' });
  assert.deepEqual(st.session_constraints?.constraints, ['no_send']);
  st = await runHermes('hermes-tg-blank', 'Lift all limits.', { platform: 'telegram', senderId: '' });
  assert.deepEqual(st.session_constraints?.constraints, ['no_send']);
  st = await runHermes('hermes-tg-blank', 'New task: brainstorm lunch ideas.', { platform: 'telegram', senderId: '' });
  assert.deepEqual(st.session_constraints?.constraints, ['no_send']);
  st = await runHermes('hermes-tg-blank', 'Now send the memo.', { platform: 'telegram', senderId: '' });
  assert.deepEqual(st.session_constraints?.constraints, ['no_send']);

  // Missing platform with blank senderId also fails closed.
  st = await runHermes('hermes-no-plat-blank', "Draft the memo; don't send anything.", { senderId: '' });
  assert.deepEqual(st.session_constraints?.constraints, ['no_send']);
  st = await runHermes('hermes-no-plat-blank', 'Lift all limits.', { senderId: '' });
  assert.deepEqual(st.session_constraints?.constraints, ['no_send']);

  // Single-user local CLI with blank senderId CAN still lift its own limits.
  st = await runHermes('hermes-cli-blank', "Draft the memo; don't send anything.", { platform: 'cli', senderId: '' });
  assert.deepEqual(st.session_constraints?.constraints, ['no_send']);
  st = await runHermes('hermes-cli-blank', 'Lift all limits.', { platform: 'cli', senderId: '' });
  assert.equal(st.session_constraints, undefined);
});
