// Tests for roles/knowledge-curator/skills/knowledge-desk CLIs: kb-desk-inbox, kb-desk-stage,
// kb-desk-conflict, kb-desk-chase, and kb-desk-audit.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { main as inboxMain } from '../../../../../roles/knowledge-curator/skills/knowledge-desk/kb-desk-inbox.mjs';
import { main as stageMain } from '../../../../../roles/knowledge-curator/skills/knowledge-desk/kb-desk-stage.mjs';
import { main as conflictMain } from '../../../../../roles/knowledge-curator/skills/knowledge-desk/kb-desk-conflict.mjs';
import { main as chaseMain } from '../../../../../roles/knowledge-curator/skills/knowledge-desk/kb-desk-chase.mjs';
import { main as engageMain } from '../../../../../roles/knowledge-curator/skills/knowledge-desk/kb-desk-engage.mjs';
import { main as auditMain } from '../../../../../roles/knowledge-curator/skills/knowledge-desk/kb-desk-audit.mjs';
import { createKnowledgeDeskClient } from '../../../../../agent/providers/knowledge-desk.mjs';

function captureIo() {
  let out = '';
  let err = '';
  return {
    stdout: new Writable({ write(chunk, _e, cb) { out += chunk.toString(); cb(); } }),
    stderr: new Writable({ write(chunk, _e, cb) { err += chunk.toString(); cb(); } }),
    getOut: () => out,
    getErr: () => err,
  };
}

describe('knowledge-desk skill CLIs', () => {
  test('every knowledge-desk CLI answers --help cleanly', async () => {
    for (const fn of [inboxMain, stageMain, conflictMain, chaseMain, engageMain, auditMain]) {
      const io = captureIo();
      const code = await fn(['--help'], io);
      assert.equal(code, 0);
      assert.match(io.getOut(), /Usage:/);
    }
  });

  test('inbox, stage, conflict, chase, and audit CLIs call Knowledge Desk client methods cleanly', async () => {
    const calls = [];
    const client = {
      listSubmissions: async (q) => { calls.push(['listSubmissions', q]); return { submissions: [{ id: 'sub_1', submissionNumber: 'KB-SUB-1001', status: 'pending_agent', kind: 'precedent_candidate', originApp: 'legal_desk' }] }; },
      updateSubmission: async (id, b) => { calls.push(['updateSubmission', id, b]); return { ok: true }; },
      stageReview: async (b) => { calls.push(['stageReview', b]); return { ok: true, review: { id: 'rev_1' } }; },
      updateReview: async (id, b) => { calls.push(['updateReview', id, b]); return { ok: true, review: { id } }; },
      reportConflict: async (b) => { calls.push(['reportConflict', b]); return { ok: true, conflict: { id: 'conf_1' } }; },
      upsertChase: async (b) => { calls.push(['upsertChase', b]); return { ok: true, chase: { id: 'chase_1' } }; },
      verifyAudit: async () => { calls.push(['verifyAudit']); return { verified: true, checkedEvents: 5 }; },
    };

    assert.equal(await inboxMain(['list', '--status', 'pending_agent', '--json'], { ...captureIo(), client }), 0);
    assert.equal(await inboxMain(['status', 'sub_1', '--to', 'quarantine', '--prompt-injection', '--json'], { ...captureIo(), client }), 0);
    assert.equal(await stageMain([
      'create',
      '--submission-id', 'sub_1',
      '--action-type', 'publish_new_precedent',
      '--title', 'Publish Retention Answer',
      '--summary', 'Scrubbed PII and verified quote.',
      '--category', 'privacy',
      '--proposal-json', '{"question":"Retention?","approvedAnswer":"30 days."}',
      '--json',
    ], { ...captureIo(), client }), 0);
    assert.equal(await stageMain(['update', 'rev_1', '--category', 'security', '--note', 'Reclassified via Copilot', '--json'], { ...captureIo(), client }), 0);
    assert.equal(await conflictMain([
      'report',
      '--source-id', 'src_1',
      '--source-title', 'Security Posture',
      '--precedent-id', 'prec_1',
      '--precedent-question', 'Breach SLA?',
      '--severity', 'high',
      '--source-claim', '24 hours',
      '--precedent-claim', '48 hours',
      '--explanation', 'Security doc tightened SLA to 24 hours.',
      '--stage-review',
      '--json',
    ], { ...captureIo(), client }), 0);
    assert.equal(await chaseMain([
      'upsert',
      '--source-id', 'src_soc2',
      '--owner-email', 'sec-owner@example.com',
      '--channel', 'gchat',
      '--status', 'pending_reply',
      '--json',
    ], { ...captureIo(), client }), 0);
    assert.equal(await auditMain(['verify', '--json'], { ...captureIo(), client }), 0);

    assert.equal(calls.length, 7);
    assert.equal(calls[1][2].promptInjectionHit, true);
    assert.equal(calls[2][1].sanitizedProposal.category, 'privacy');
    assert.equal(calls[3][2].category, 'security');
    assert.equal(calls[4][1].stageReview, true);

    const stageCalls = [];
    const ownerCleanClient = { stageReview: async (b) => { stageCalls.push(b); return { ok: true, review: { id: 'rev_2' } }; } };
    assert.equal(await stageMain([
      'create',
      '--submission-id', 'sub_2',
      '--action-type', 'publish_pulse_update',
      '--title', 'Clean Owner Test',
      '--summary', 'Ensures placeholder redacted ownerEmail is stripped.',
      '--proposal-json', '{"ownerEmail":"[redacted-email]","abstract":"Clean abstract"}',
      '--json',
    ], { ...captureIo(), client: ownerCleanClient }), 0);
    assert.equal(stageCalls[0].sanitizedProposal.ownerEmail, '');

    const rejectCalls = [];
    const rejectClient = { stageReview: async (b) => { rejectCalls.push(b); return { ok: true, review: { id: 'rev_rej_1' } }; } };
    assert.equal(await stageMain([
      'create',
      '--submission-id', 'sub_noise',
      '--action-type', 'reject_submission',
      '--title', 'Reject Unsolicited Pitch',
      '--summary', 'Unsolicited sales outreach with no organizational knowledge.',
      '--proposal-json', '{"rejectionReason":"Unsolicited outreach"}',
      '--json',
    ], { ...captureIo(), client: rejectClient }), 0);
    assert.equal(rejectCalls[0].actionType, 'reject_submission');
    assert.equal(rejectCalls[0].recommendedOptionId, 'opt_reject');
  });

  test('kb-desk-engage due, send, and collect dispatch peer check-ins cleanly', async () => {
    const calls = [];
    const client = {
      listEngagements: async (q) => { calls.push(['listEngagements', q]); return { dueCount: 1, dueFeeders: [{ id: 'f_1', agentName: 'Ava' }], engagements: [] }; },
      createEngagement: async (b) => { calls.push(['createEngagement', b]); return { ok: true, count: 1, engagements: [{ id: 'eng_1' }] }; },
      collectEngagements: async () => { calls.push(['collectEngagements']); return { checked: 1, collected: 1 }; },
    };
    assert.equal(await engageMain(['due', '--json'], { ...captureIo(), client }), 0);
    assert.equal(await engageMain(['send', '--due-only', '--topic', 'Weekly Updates', '--json'], { ...captureIo(), client }), 0);
    assert.equal(await engageMain(['collect', '--json'], { ...captureIo(), client }), 0);
    assert.equal(calls[0][1].dueOnly, 'true');
    assert.equal(calls[1][1].dueOnly, true);
    assert.equal(calls[1][1].topic, 'Weekly Updates');
    assert.equal(calls[2][0], 'collectEngagements');
  });

  test('kb-desk-inbox list highlights generic ingestion anomalies and repeat/duplicate badges', async () => {
    const io = captureIo();
    const client = {
      listSubmissions: async () => ({
        submissions: [
          {
            id: 'sub_canon',
            submissionNumber: 'KB-SUB-2001',
            status: 'pending_agent',
            kind: 'source_doc',
            originApp: 'drive_watch',
            suppressedRepeatCount: 3,
            rawPayload: { title: 'Laptop Inventory' },
          },
          {
            id: 'sub_dup',
            submissionNumber: 'KB-SUB-2002',
            status: 'pending_agent',
            kind: 'source_doc',
            originApp: 'agent_feeder',
            duplicateOfSubmissionId: 'sub_canon',
            rawPayload: { title: 'Laptop Inventory' },
          },
        ],
        ingestionAnomalies: [
          {
            kind: 'repeat_loop',
            severity: 'high',
            title: 'Laptop Inventory',
            driveId: 'drv_123',
            count: 5,
            suppressedCount: 3,
            origins: ['drive_watch', 'agent_feeder'],
            feeders: ['feeder_1'],
            probableCause: 'Drive watch hash differs from published source summary.',
          },
        ],
      }),
    };

    assert.equal(await inboxMain(['list'], { ...io, client }), 0);
    const text = io.getOut();
    assert.match(text, /## Ingestion Anomalies Detected/);
    assert.match(text, /HIGH repeat_loop.*Laptop Inventory.*count=5, suppressed=3/);
    assert.match(text, /KB-SUB-2001 \[pending_agent\].*\[REPEAT x4\]/);
    assert.match(text, /KB-SUB-2002 \[pending_agent\].*\[DUP of sub_canon\]/);
  });

  test('kb-desk-stage create supports publish_concept with or without --submission-id and client exposes concept endpoints', async () => {
    const staged = [];
    const client = { stageReview: async (b) => { staged.push(b); return { ok: true, review: { id: 'rev_con_1' } }; } };
    assert.equal(await stageMain([
      'create',
      '--action-type', 'publish_concept',
      '--title', 'acme-cloud',
      '--summary', 'Human requested lowercase canonical product name.',
      '--category', 'product',
      '--proposal-json', '{"canonical":"acme-cloud","aliases":["AcmeCloud"],"kind":"product","mode":"auto_normalize"}',
      '--json',
    ], { ...captureIo(), client }), 0);
    assert.equal(staged[0].actionType, 'publish_concept');
    assert.equal(staged[0].submissionId, undefined);
    assert.equal(staged[0].sanitizedProposal.canonical, 'acme-cloud');

    assert.equal(await stageMain([
      'create',
      '--submission-id', 'sub_brand_1',
      '--action-type', 'publish_concept',
      '--title', 'acme-cloud',
      '--summary', 'Learned from brand naming guide.',
      '--proposal-json', '{"canonical":"acme-cloud","aliases":["AcmeCloud"]}',
      '--json',
    ], { ...captureIo(), client }), 0);
    assert.equal(staged[1].submissionId, 'sub_brand_1');

    const seen = [];
    const kdClient = createKnowledgeDeskClient({
      url: 'https://kb.example.com',
      getIdToken: async () => 'tok_test',
      fetch: async (url, init) => {
        seen.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null });
        return new Response(JSON.stringify({ ok: true, concepts: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    await kdClient.listConcepts({ kind: 'product' });
    await kdClient.upsertConcept({ canonical: 'acme-cloud', aliases: ['AcmeCloud'] });
    await kdClient.retireConcept('con_1', { reason: 'deprecated' });
    await kdClient.applyConcepts({ dryRun: true });
    assert.equal(seen[0].method, 'GET');
    assert.match(seen[0].url, /\/api\/v1\/concepts\?kind=product/);
    assert.equal(seen[1].method, 'POST');
    assert.match(seen[1].url, /\/api\/v1\/concepts$/);
    assert.equal(seen[2].method, 'DELETE');
    assert.match(seen[2].url, /\/api\/v1\/concepts\/con_1$/);
    assert.equal(seen[3].method, 'POST');
    assert.match(seen[3].url, /\/api\/v1\/concepts\/apply$/);
  });
});
