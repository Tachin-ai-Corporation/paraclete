// Tests for agent/services/brain/intake.mjs: each pending intake is claimed, its turn ledgered, checked
// for an approval reply, classified with its conversation and what is in flight, and routed. A
// respond may ground its draft on one read the brain offers; a failure puts the intake back, then
// fails it for good.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { start as startFirestore } from '../../../fakes/firestore-server.mjs';
import { createClient } from '../../../../agent/storage/firestore.mjs';
import { COLLECTIONS } from '../../../../agent/storage/collections.mjs';
import { loadContracts } from '../../../../config/contracts.mjs';
import { createVertexText } from '../../../../agent/providers/vertex-text.mjs';
import { createEnvelopeStore } from '../../../../agent/services/brain/envelope-store.mjs';
import { createGatewayClient } from '../../../../agent/services/brain/gateway-client.mjs';
import { brainSettings } from '../../../../agent/services/brain/settings.mjs';
import { createIntake, isAutomatedIntake, MAX_INTAKE_ATTEMPTS, RESPOND_READS } from '../../../../agent/services/brain/intake.mjs';
import { startFakeGateway } from './fake-gateway.mjs';
import { writeIntake } from './harness.mjs';

const NOW = Date.parse('2026-10-17T12:00:00.000Z');
const settings = brainSettings(loadContracts());
let firestore;
let db;
before(async () => {
  firestore = await startFirestore();
  db = createClient({ projectId: firestore.projectId, firestoreHost: firestore.origin, getAccessToken: async () => 't', logger: () => {} });
});
after(() => firestore.stop());
beforeEach(() => firestore.reset());

const vertexText = createVertexText({ projectId: 'your-gcp-project', fetch: async () => { throw new Error('no network'); }, getAccessToken: async () => 't', logger: () => {} });

async function setup({ classify, compose = 'Grounded.', approval = null, ack = 'On it.', decisions = null } = {}) {
  const gw = await startFakeGateway({
    respond: (turn) => {
      if (turn.user.includes('"mode":"classify"')) {
        if (classify instanceof Error) return { status: 500, error: classify.message };
        return typeof classify === 'function' ? classify(turn) : JSON.stringify(classify);
      }
      if (turn.user.includes('"mode":"respond_compose"')) return JSON.stringify({ reasoning: 'r', response: compose });
      return '';
    },
  });
  const store = createEnvelopeStore({ db, clock: () => NOW, defaultProjectId: () => 'general' });
  const calls = { handlers: [], recalls: [], acks: 0, approvals: 0 };
  const route = (name) => async (...args) => { calls.handlers.push([name, args]); };
  const intake = createIntake({
    db, store,
    gateway: createGatewayClient({ url: gw.url, token: gw.token }),
    enforceSchema: (raw, mode) => vertexText.enforceSchema(raw, mode),
    notifier: {
      extractCurrentMessage: (t) => t,
      generateAck: async () => { calls.acks += 1; return ack; },
    },
    memory: { recall: async (q, c) => { calls.recalls.push(c); return { recalled: calls.recalls.length === 1 ? 'ambient' : 'enriched' }; } },
    memoryFiles: { workingMemory: () => '', deepTruths: () => '' },
    handlers: { newMission: route('newMission'), attach: route('attach'), continueMission: route('continueMission'), cancel: route('cancel'), respond: route('respond') },
    approvalReplies: { handle: async () => { calls.approvals += 1; return approval; } },
    decisions,
    capabilityMap: () => '## motor\n- Shell',
    settings,
    clock: () => NOW,
  });
  return { gw, store, intake, calls, stop: () => gw.stop() };
}

test('only reads of the agent\'s own work can ground a respond', () => {
  assert.deepEqual(Object.keys(RESPOND_READS), ['recent_work']);
  assert.deepEqual(settings.respondReads, ['recent_work']);
});

test('a message is claimed, ledgered, classified with what is in flight, and routed to a new mission', async () => {
  const t = await setup({ classify: { classification: 'new_mission', reasoning: 'work', instruction: 'Write the quarterly report' } });
  try {
    await db.write(`${COLLECTIONS.work}/w-live`, { id: 'w-live', type: 'M', parent_id: null, status: 'blocked', instruction: 'Sync the calendar', blocker: 'no access', created_at: '2026-10-17T11:00:00.000Z' });
    await writeIntake(db, { text: 'Please write the report' });
    assert.equal(await t.intake.poll(), 1);
    const [name, [intake, decision, opts]] = t.calls.handlers[0];
    assert.equal(name, 'newMission');
    assert.equal(decision.instruction, 'Write the quarterly report');
    assert.equal(opts.ackText, 'On it.');
    assert.equal(intake._thread_key, 'th-1');
    assert.deepEqual(opts.memory, { recalled: 'ambient\n\n---\n\nenriched' }, 'mission-bound work gets a second, sharper recall');
    const classify = t.gw.turns[0];
    assert.match(classify.user, /"active_envelopes":\[\{"id":"w-live"[^\]]*"status":"blocked","blocker":"no access"/);
    assert.match(classify.user, /"respond_reads_available":\[\{"id":"recent_work"/);
    const turn = await db.read(`${COLLECTIONS.threads}/th-1/turns/m1`);
    assert.deepEqual([turn.role, turn.name, turn.text], ['user', 'Person', 'Please write the report']);
    assert.equal(t.calls.approvals, 1, 'checked for an approval reply first');
    assert.equal((await db.read(`${COLLECTIONS.intake}/i-dashboard-m1`)).status, 'claimed', 'the handler consumes it');
  } finally {
    await t.stop();
  }
});

test('an approval reply never reaches the classifier', async () => {
  const t = await setup({ approval: 'approved' });
  try {
    await writeIntake(db, { text: 'approve' });
    await t.intake.poll();
    assert.equal(t.gw.turns.length, 0);
    assert.equal(t.calls.handlers.length, 0);
  } finally {
    await t.stop();
  }
});

test('a Chat message brings its conversation with it', async () => {
  const t = await setup({ classify: { classification: 'attach', reasoning: 'follow-up', attach_to: 'w-1' } });
  try {
    await writeIntake(db, {
      id: 'i-gchat-spaces~A~messages~1', text: 'and the second one', source: 'gchat', thread: 'spaces/A/threads/T',
      extra: { conversation_ctx: JSON.stringify({ block: '## Conversation\n[agent] Two drafts are ready.', last_agent_text: 'Two drafts are ready.', cue_text: 'drafts' }) },
    });
    await t.intake.poll();
    assert.match(t.gw.turns[0].user, /"conversation_context":"## Conversation\\n\[agent\] Two drafts are ready\."/);
    assert.match(t.gw.turns[0].user, /"last_agent_reply":"Two drafts are ready\."/);
    assert.equal(t.calls.handlers[0][0], 'attach');
    assert.equal(t.calls.handlers[0][1][2].conversation, '## Conversation\n[agent] Two drafts are ready.');
  } finally {
    await t.stop();
  }
});

test('a respond grounded on its read is answered; a read the brain does not offer makes it a mission', async () => {
  const t = await setup({
    classify: (turn) => JSON.stringify(turn.user.includes('"inbound":{"text":"what did you do')
      ? { classification: 'respond', reasoning: 'r', response: 'Draft', reads: ['recent_work'] }
      : { classification: 'respond', reasoning: 'r', response: 'Draft', reads: ['agent_roster'] }),
    compose: 'This week I wrote two reports.',
  });
  try {
    await writeIntake(db, { text: 'what did you do this week?' });
    await t.intake.poll();
    assert.deepEqual(t.calls.handlers.map((h) => [h[0], h[1][2]]), [['respond', 'This week I wrote two reports.']]);
    assert.equal(t.calls.acks, 0, 'a respond needs no acknowledgment');
    assert.match(t.gw.turns[1].user, /\[TOOL RESULT: recent_work\]\\n## Recent Work/);

    await writeIntake(db, { id: 'i-dashboard-m2', text: 'who else works here?', at: '2026-10-17T12:01:00.000Z' });
    await t.intake.poll();
    assert.equal(t.calls.handlers[1][0], 'newMission', 'never sent ungrounded');
    assert.equal(t.calls.handlers[1][1][2].ackText, 'On it.');
  } finally {
    await t.stop();
  }
});

test('an intake that keeps failing is put back, then failed for good with the reason', async () => {
  const t = await setup({ classify: new Error('both models failed') });
  try {
    await writeIntake(db, { text: 'Please write the report' });
    for (let i = 1; i < MAX_INTAKE_ATTEMPTS; i++) {
      await t.intake.poll();
      const intake = await db.read(`${COLLECTIONS.intake}/i-dashboard-m1`);
      assert.deepEqual([intake.status, intake.retry_count], ['pending', i]);
    }
    await t.intake.poll();
    const failed = await db.read(`${COLLECTIONS.intake}/i-dashboard-m1`);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /Failed 3 times: classification failed: "HTTP 500"/);
    assert.equal(await t.intake.poll(), 0);
  } finally {
    await t.stop();
  }
});

test('an intake a gone process had claimed goes back to pending, counted as an attempt', async () => {
  const t = await setup({ classify: { classification: 'new_mission', reasoning: 'r' } });
  try {
    await writeIntake(db, { text: 'x', extra: { status: 'claimed' } });
    await writeIntake(db, { id: 'i-dashboard-m2', text: 'y', extra: { status: 'consumed' } });
    await t.intake.recover();
    const back = await db.read(`${COLLECTIONS.intake}/i-dashboard-m1`);
    assert.deepEqual([back.status, back.retry_count], ['pending', 1]);
    assert.equal((await db.read(`${COLLECTIONS.intake}/i-dashboard-m2`)).status, 'consumed');
  } finally {
    await t.stop();
  }
});

test('the agent\'s own intakes get no acknowledgment', async () => {
  const t = await setup({ classify: { classification: 'new_mission', reasoning: 'r', instruction: 'internal note' } });
  try {
    await writeIntake(db, { text: 'internal note', source: 'system' });
    await t.intake.poll();
    assert.equal(t.calls.acks, 0);
    assert.equal(t.calls.handlers[0][1][2].ackText, null);
    assert.equal(t.calls.recalls.length, 1, 'no second recall when the classifier adds no new cues');
  } finally {
    await t.stop();
  }
});

test('automated system senders get no acknowledgment and yield priority to interactive human intakes', async () => {
  const t = await setup({ classify: { classification: 'new_mission', reasoning: 'r', instruction: 'handle item' } });
  try {
    await writeIntake(db, { id: 'i-dashboard-sys1', text: 'automated event', sender: 'webhook-system', at: '2026-10-17T12:00:00.000Z' });
    await writeIntake(db, { id: 'i-dashboard-human1', text: 'human question', sender: 'person@example.com', at: '2026-10-17T12:01:00.000Z' });
    assert.equal(await t.intake.poll(), 2);
    assert.deepEqual(t.calls.handlers.map((h) => h[1][0].id), ['i-dashboard-human1', 'i-dashboard-sys1'], 'human intake classified first');
    assert.equal(t.calls.handlers[0][1][2].ackText, 'On it.');
    assert.equal(t.calls.handlers[1][1][2].ackText, null, 'automated sender receives no conversational ack');
    assert.equal(t.calls.acks, 1);
  } finally {
    await t.stop();
  }
});

test('Decision2 fast-paths clear new_mission, continue, and cancel without calling Cortex classify', async () => {
  let d2Mode = 'new';
  const decisions = {
    async decide() {
      if (d2Mode === 'fail') return { ok: false, error: 'timeout' };
      if (d2Mode === 'respond') {
        return {
          ok: true, durationMs: 140,
          answers: {
            classification: { choice: 'respond', probabilities: { respond: 0.97 } },
            self_contained: { noul: 0.9 },
            stakes: { choice: 'routine', probabilities: { routine: 0.95 } },
            is_routine_lookup: { noul: 0.05 },
          },
        };
      }
      if (d2Mode === 'continue') {
        return {
          ok: true, durationMs: 150,
          answers: {
            classification: { choice: 'continue', probabilities: { continue: 0.96 } },
            active_target: { choice: 'A1', probabilities: { A1: 0.95, none: 0.05 } },
          },
        };
      }
      if (d2Mode === 'cancel') {
        return {
          ok: true, durationMs: 130,
          answers: {
            classification: { choice: 'cancel', probabilities: { cancel: 0.96 } },
            active_target: { choice: 'A1', probabilities: { A1: 0.95, none: 0.05 } },
          },
        };
      }
      return {
        ok: true, durationMs: 160,
        answers: {
          classification: { choice: 'new_mission', probabilities: { new_mission: 0.97, respond: 0.01, attach: 0.01, continue: 0.01, cancel: 0 } },
          self_contained: { noul: 0.95 },
          stakes: { choice: 'routine', probabilities: { routine: 0.95 } },
          is_routine_lookup: { noul: 0.92 },
        },
      };
    },
  };
  const t = await setup({
    classify: { classification: 'respond', reasoning: 'fallback', response: 'Good morning!' },
    decisions,
  });
  try {
    // 1. Confident new_mission lookup fast-paths with 0 gateway turns.
    await writeIntake(db, { id: 'i-dashboard-f1', text: 'Check today calendar events', at: '2026-10-17T12:00:00.000Z' });
    await t.intake.poll();
    assert.equal(t.gw.turns.length, 0);
    assert.equal(t.calls.handlers[0][0], 'newMission');
    assert.equal(t.calls.handlers[0][1][1].intent, 'lookup');

    // 2. Confident continue against needs_input fast-paths cleanly.
    await db.write(`${COLLECTIONS.work}/w-ask`, { id: 'w-ask', type: 'M', parent_id: null, status: 'needs_input', instruction: 'Draft policy', created_at: '2026-10-17T11:00:00.000Z' });
    d2Mode = 'continue';
    await writeIntake(db, { id: 'i-dashboard-f2', text: 'Use 90 days retention', at: '2026-10-17T12:01:00.000Z' });
    await t.intake.poll();
    assert.equal(t.gw.turns.length, 0);
    assert.deepEqual([t.calls.handlers[1][0], t.calls.handlers[1][1][1].continue_mission], ['continueMission', 'w-ask']);

    // 3. Confident cancel fast-paths cleanly.
    d2Mode = 'cancel';
    await writeIntake(db, { id: 'i-dashboard-f3', text: 'Cancel the policy draft', at: '2026-10-17T12:02:00.000Z' });
    await t.intake.poll();
    assert.equal(t.gw.turns.length, 0);
    assert.deepEqual([t.calls.handlers[2][0], t.calls.handlers[2][1][1].cancel_target], ['cancel', 'w-ask']);

    // 4. respond escalates to Cortex classify, and Decision2 failure also fails open.
    d2Mode = 'respond';
    await writeIntake(db, { id: 'i-dashboard-f4', text: 'Thanks!', at: '2026-10-17T12:03:00.000Z' });
    await t.intake.poll();
    d2Mode = 'fail';
    await writeIntake(db, { id: 'i-dashboard-f5', text: 'Hi there', at: '2026-10-17T12:04:00.000Z' });
    await t.intake.poll();
    assert.equal(t.gw.turns.length, 2);
    assert.equal(t.calls.handlers[3][0], 'respond');
    assert.equal(t.calls.handlers[4][0], 'respond');
  } finally {
    await t.stop();
  }
});

test('isAutomatedIntake suppresses quick-acks for structured peer-agent engagement pings', () => {
  assert.equal(isAutomatedIntake({ id: 'i-dashboard-m-kb-engage-eng_123', source: 'dashboard', source_meta: {} }), true);
  assert.equal(isAutomatedIntake({ id: 'i-1', source: 'dashboard', source_meta: { address: { channel: 'dashboard', thread: 't-kb-engage-feeder_agent_a' } } }), true);
  assert.equal(isAutomatedIntake({ id: 'i-2', source: 'dashboard', source_meta: { channel_msg_id: 'm-kb-engage-eng_abc' } }), true);
  assert.equal(isAutomatedIntake({ id: 'i-3', source: 'dashboard', source_meta: { peer_agent: true } }), true);
  assert.equal(isAutomatedIntake({ id: 'i-4', source: 'dashboard', source_meta: { sender_type: 'agent' } }), true);
  assert.equal(isAutomatedIntake({ id: 'i-5', source: 'dashboard', source_meta: { kind: 'kb_engagement' } }), true);
  assert.equal(isAutomatedIntake({ id: 'i-human', source: 'dashboard', source_meta: { sender: 'alice@example.com', address: { channel: 'dashboard', thread: 't-human-1' } } }), false);
});
