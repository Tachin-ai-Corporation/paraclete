// Tests for roles/support-specialist/skills/support-desk/ CLI commands.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as deskTickets from '../../../../../roles/support-specialist/skills/support-desk/desk-tickets.mjs';
import * as deskTriage from '../../../../../roles/support-specialist/skills/support-desk/desk-triage.mjs';
import * as deskDraft from '../../../../../roles/support-specialist/skills/support-desk/desk-draft.mjs';
import * as deskReply from '../../../../../roles/support-specialist/skills/support-desk/desk-reply.mjs';
import * as deskNote from '../../../../../roles/support-specialist/skills/support-desk/desk-note.mjs';
import * as deskPolicy from '../../../../../roles/support-specialist/skills/support-desk/desk-policy.mjs';
import * as deskAudit from '../../../../../roles/support-specialist/skills/support-desk/desk-audit.mjs';

function capture(fn) {
  let out = '';
  let err = '';
  const stdout = { write: (s) => { out += s; } };
  const stderr = { write: (s) => { err += s; } };
  return fn(stdout, stderr).then((code) => ({ code, out, err }));
}

describe('support-desk skill CLIs', () => {
  test('ticket, triage, draft, reply, note, policy, and audit commands delegate cleanly to the client', async () => {
    const ops = [];
    const client = {
      listTickets: async (q) => { ops.push(['listTickets', q]); return { tickets: [{ id: 'tkt_1', ticketNumber: 'TKT-1001', status: 'needs_review', priority: 'high', subject: 'Login help', requester: { email: 'user@example.org' }, inboxAddress: 'support@example.com' }] }; },
      getTicket: async (id) => { ops.push(['getTicket', id]); return { ticket: { id, ticketNumber: 'TKT-1001', status: 'new', priority: 'medium', subject: 'Help' }, messages: [] }; },
      updateTicket: async (id, patch) => { ops.push(['updateTicket', id, patch]); return { ok: true }; },
      recordTriage: async (id, body) => { ops.push(['recordTriage', id, body]); return { ok: true }; },
      saveDraft: async (id, body) => { ops.push(['saveDraft', id, body]); return { ok: true, draft: { revision: 2 } }; },
      sendReply: async (id, body) => { ops.push(['sendReply', id, body]); return { ok: true, sentMessageId: 'gm-1' }; },
      addNote: async (id, body) => { ops.push(['addNote', id, body]); return { ok: true }; },
      listPolicies: async () => { ops.push(['listPolicies']); return { policies: [{ id: 'pol_soc2', name: 'SOC 2', framework: 'soc2', guardrails: { blockAutoReply: true } }] }; },
      syncPolicyDoc: async (body) => { ops.push(['syncPolicyDoc', body]); return { ok: true }; },
      queryAuditEvents: async (q) => { ops.push(['queryAuditEvents', q]); return { events: [{ eventId: 'evt_1' }] }; },
      getAuditTrace: async (id) => { ops.push(['getAuditTrace', id]); return { traceId: id, events: [] }; },
      getTicketInteractions: async (id) => { ops.push(['getTicketInteractions', id]); return { ticketId: id, events: [] }; },
      getAuditStats: async (q) => { ops.push(['getAuditStats', q]); return { totalEvents: 5 }; },
      verifyAuditChain: async (q) => { ops.push(['verifyAuditChain', q]); return { verified: true, eventsChecked: 5 }; },
      exportAuditBundle: async (b) => { ops.push(['exportAuditBundle', b]); return { exportUrl: 'https://example.com/bundle.json' }; },
    };
    const docs = {
      get: async () => ({
        title: 'Support Policy',
        body: { content: [{ paragraph: { elements: [{ textRun: { content: 'Always verify identity.\n' } }] } }] },
      }),
    };

    const r1 = await capture((stdout, stderr) => deskTickets.main(['list', '--status', 'open', '--json'], { stdout, stderr, client }));
    assert.equal(r1.code, 0, r1.err);
    assert.equal(JSON.parse(r1.out).tickets[0].id, 'tkt_1');
    assert.equal(ops[0][1].detail, 'compact');

    const richClient = {
      listTickets: async (q) => {
        ops.push(['listTicketsRich', q]);
        return {
          tickets: [{
            id: 'tkt_2',
            ticketNumber: 'TKT-1002',
            status: 'needs_review',
            priority: 'high',
            subject: 'Draft check',
            _name: 'projects/p/databases/support-desk/documents/tickets/tkt_2',
            _updateTime: '2026-12-03T00:00:00Z',
            activeDraft: { revision: 2, updatedAt: '2026-12-03T00:00:00Z', body: 'Very long draft body', initialBody: 'Very long draft body' },
          }],
        };
      },
    };
    const rCompact = await capture((stdout, stderr) => deskTickets.main(['list', '--json'], { stdout, stderr, client: richClient }));
    assert.equal(rCompact.code, 0, rCompact.err);
    const compactRow = JSON.parse(rCompact.out).tickets[0];
    assert.equal(compactRow.hasDraft, true);
    assert.equal(compactRow.draftRevision, 2);
    assert.equal(compactRow.activeDraft, undefined);
    assert.equal(compactRow._name, undefined);

    const rFull = await capture((stdout, stderr) => deskTickets.main(['list', '--full', '--json'], { stdout, stderr, client: richClient }));
    assert.equal(rFull.code, 0, rFull.err);
    assert.equal(JSON.parse(rFull.out).tickets[0].activeDraft.body, 'Very long draft body');

    const r2 = await capture((stdout, stderr) => deskTriage.main(['TKT-1001', '--priority', 'high', '--category', 'access', '--summary', 'Cannot log in', '--compliance-tags', 'soc2:cc6', '--sensitivity', 'confidential', '--json'], { stdout, stderr, client }));
    assert.equal(r2.code, 0, r2.err);

    const r3 = await capture((stdout, stderr) => deskDraft.main(['TKT-1001', '--from', 'support@example.com', '--stdin', '--json'], { stdout, stderr, client, stdinText: 'Proposed response' }));
    assert.equal(r3.code, 0, r3.err);

    const r4 = await capture((stdout, stderr) => deskReply.main(['TKT-1001', '--use-draft', '--close', '--json'], { stdout, stderr, client }));
    assert.equal(r4.code, 0, r4.err);

    const r5 = await capture((stdout, stderr) => deskNote.main(['TKT-1001', '--body', '@staff checked account history', '--json'], { stdout, stderr, client }));
    assert.equal(r5.code, 0, r5.err);

    const r6 = await capture((stdout, stderr) => deskPolicy.main(['sync-doc', 'doc-1234567890', '--json'], { stdout, stderr, client, docs }));
    assert.equal(r6.code, 0, r6.err);

    const r7 = await capture((stdout, stderr) => deskAudit.main(['verify', '--from', '2026-12-01'], { stdout, stderr, client }));
    assert.equal(r7.code, 0, r7.err);

    const r8 = await capture((stdout, stderr) => deskAudit.main(['trace', 'TKT-1001'], { stdout, stderr, client }));
    assert.equal(r8.code, 0, r8.err);

    assert.equal(ops.some(([k]) => k === 'recordTriage'), true);
    assert.equal(ops.some(([k, id, b]) => k === 'sendReply' && id === 'TKT-1001' && b.useDraft === true && b.nextStatus === 'resolved'), true);
    assert.equal(ops.some(([k, b]) => k === 'syncPolicyDoc' && b.title === 'Support Policy'), true);
    assert.equal(ops.some(([k, id]) => k === 'getTicketInteractions' && id === 'TKT-1001'), true);
  });
});
