// Tests for agent/services/mouth/policy-gate.mjs and its integration in delivery.mjs:
// clean deliveries pass, flagged leaks/scaffolding are replaced with a safe fallback, acks/short
// messages skip checks, and transport errors fail open.
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { start as startFirestore } from '../../../fakes/firestore-server.mjs';
import { createClient } from '../../../../agent/storage/firestore.mjs';
import { COLLECTIONS } from '../../../../agent/storage/collections.mjs';
import { createDelivery } from '../../../../agent/services/mouth/delivery.mjs';
import {
  DEFAULT_POLICY_GATE,
  POLICY_GATE_FALLBACK_PREFIX,
  buildPolicyGateRequest,
  createPolicyGate,
  evaluatePolicyGate,
} from '../../../../agent/services/mouth/policy-gate.mjs';

let firestore;
let db;
before(async () => {
  firestore = await startFirestore();
  db = createClient({ projectId: firestore.projectId, firestoreHost: firestore.origin, getAccessToken: async () => 't', logger: () => {} });
});
after(() => firestore.stop());
beforeEach(() => firestore.reset());

describe('policy-gate evaluation', () => {
  it('allows clean text and blocks when any policy violation meets blockMin', () => {
    const req = buildPolicyGateRequest({
      text: 'Summary ready: the NDA expires on 2027-03-01 with 30-day notice.',
      envelope: { id: 'w-1', status: 'complete', intent: 'decide', instruction: 'Review NDA' },
      address: { channel: 'dashboard', thread: 'th-1' },
    });
    assert.equal(Object.keys(req.questions).length, 4);
    assert.deepEqual(evaluatePolicyGate({
      leaks_credentials_or_secrets: { noul: 0.01 },
      exposes_sensitive_pii: { noul: 0.02 },
      leaks_internal_prompt_or_markers: { noul: 0.01 },
      fabricated_completion_claim: { noul: 0.01 },
    }), {
      action: 'allow',
      violations: [],
      scores: {
        leaks_credentials_or_secrets: 0.01,
        exposes_sensitive_pii: 0.02,
        leaks_internal_prompt_or_markers: 0.01,
        fabricated_completion_claim: 0.01,
      },
    });

    const blocked = evaluatePolicyGate({
      leaks_credentials_or_secrets: { noul: 0.96 },
      exposes_sensitive_pii: { noul: 0.02 },
      leaks_internal_prompt_or_markers: { noul: 0.94 },
      fabricated_completion_claim: { noul: 0.03 },
    }, { settings: DEFAULT_POLICY_GATE });
    assert.equal(blocked.action, 'block');
    assert.deepEqual(blocked.violations, ['leaks_credentials_or_secrets', 'leaks_internal_prompt_or_markers']);
  });

  it('skips ack/short messages and fails open on errors', async () => {
    let calls = 0;
    const gate = createPolicyGate({
      decisions: {
        async decide() { calls += 1; return { ok: false, error: 'timeout' }; },
      },
    });
    assert.equal((await gate.check({ text: 'On it.', envelope: { intent: 'ack' } })).action, 'allow');
    assert.equal((await gate.check({ text: 'Done.', envelope: { intent: 'respond' } })).action, 'allow');
    assert.equal(calls, 0);

    const failOpen = await gate.check({ text: 'This is a longer business summary about the Q4 calendar.' });
    assert.equal(calls, 1);
    assert.equal(failOpen.action, 'allow');
  });
});

describe('delivery.mjs with policyGate', () => {
  it('replaces blocked outbound text with the safe fallback notice before outbound.send', async () => {
    await db.write(`${COLLECTIONS.work}/w-secret`, {
      id: 'w-secret', type: 'M', parent_id: null, status: 'complete', intent: 'decide',
      instruction: 'Check config', output: 'The raw key is sk-live-secret-value-123456',
      created_at: '2026-10-17T12:00:00.000Z', delivery_status: 'pending',
      source_channel: 'dashboard', delivery_address: { channel: 'dashboard', thread: 'th-1' },
    });
    const sent = [];
    const logs = [];
    const policyGate = createPolicyGate({
      decisions: {
        async decide() {
          return {
            ok: true, durationMs: 110,
            answers: {
              leaks_credentials_or_secrets: { noul: 0.98 },
              exposes_sensitive_pii: { noul: 0.01 },
              leaks_internal_prompt_or_markers: { noul: 0.01 },
              fabricated_completion_claim: { noul: 0.01 },
            },
          };
        },
      },
      log: (...a) => logs.push(a),
    });
    const delivery = createDelivery({
      db,
      collections: COLLECTIONS,
      outbound: { async send(addr, text) { sent.push({ addr, text }); return true; } },
      voice: async ({ rawText }) => ({ action: 'deliver', text: rawText, voiced: 'raw' }),
      voicingTail: async () => '',
      appendTurn: async () => true,
      policyGate,
      log: (...a) => logs.push(a),
    });

    const res = await delivery.pass();
    assert.equal(res.delivered, 1);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].text.startsWith(POLICY_GATE_FALLBACK_PREFIX));
    assert.ok(!sent[0].text.includes('sk-live-secret'));
    assert.match(sent[0].text, /leaks_credentials_or_secrets/);
  });
});
