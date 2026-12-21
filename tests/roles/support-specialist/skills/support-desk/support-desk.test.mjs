// Tests for roles/support-specialist/skills/support-desk/ CLI commands.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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

    const rRes = await capture((stdout, stderr) => deskTickets.main([
      'status', 'TKT-1001', '--to', 'resolved', '--resolution', 'no_action_needed', '--reason', 'One-way vendor notice', '--json',
    ], { stdout, stderr, client }));
    assert.equal(rRes.code, 0, rRes.err);
    assert.equal(
      ops.some(([k, id, b]) => k === 'updateTicket' && id === 'TKT-1001' && b.status === 'resolved' && b.resolution === 'no_action_needed' && b.reason === 'One-way vendor notice'),
      true,
    );

    const rBadRes = await capture((stdout, stderr) => deskTickets.main([
      'status', 'TKT-1001', '--to', 'resolved', '--resolution', 'bogus',
    ], { stdout, stderr, client }));
    assert.equal(rBadRes.code, 2);
  });

  test('desk-tickets snapshot combines policies, active/aging tickets, and optional Gmail sync deltas', async () => {
    const nowMs = Date.parse('2026-12-10T15:00:00Z');
    const dir = mkdtempSync(join(tmpdir(), 'desk-snap-'));
    try {
      const ledgerFile = join(dir, 'ledger.json');
      const client = {
        listPolicies: async () => ({ policies: [{ id: 'pol_ai_hitl', name: 'HITL', enabled: true }, { id: 'pol_off', name: 'Off', enabled: false }] }),
        listTickets: async ({ status } = {}) => {
          if (status === 'new,open,needs_review,reopened,escalated') {
            return { counts: { active: 1, waiting_on_customer: 1 }, tickets: [] };
          }
          if (status === 'waiting_on_customer') {
            return {
              tickets: [{
                id: 'tkt_wait1',
                ticketNumber: 'TKT-1025',
                status: 'waiting_on_customer',
                priority: 'medium',
                lastActionAt: '2026-12-08T14:00:00Z',
              }],
            };
          }
          if (status === 'spam_quarantine') {
            return {
              tickets: [
                {
                  id: 'tkt_quar_bounce',
                  ticketNumber: 'TKT-1030',
                  status: 'spam_quarantine',
                  requester: { email: 'mailer-daemon@example.org' },
                  createdAt: '2026-12-10T10:00:00Z',
                },
                {
                  id: 'tkt_quar_missed',
                  ticketNumber: 'TKT-1029',
                  status: 'spam_quarantine',
                  subject: 'New missed call from (555) 123-4567.',
                  requester: { email: 'voice-noreply@example.net' },
                  createdAt: '2026-12-10T10:30:00Z',
                },
                {
                  id: 'tkt_quar_vm',
                  ticketNumber: 'TKT-1034',
                  status: 'spam_quarantine',
                  subject: 'New voicemail from (555) 234-5678',
                  requester: { email: 'voice-noreply@example.net' },
                  createdAt: '2026-12-10T11:30:00Z',
                },
                {
                  id: 'tkt_quar_relay',
                  ticketNumber: 'TKT-1033',
                  status: 'spam_quarantine',
                  quarantineReason: 'relayed_group_dmarc_fail_unconfigured',
                  requester: { email: 'customer@example.org' },
                  createdAt: '2026-12-10T11:00:00Z',
                  gmailThreadId: 'thr_quarantined',
                },
              ],
            };
          }
          return {
            counts: { all: 10 },
            tickets: [{ id: 'tkt_wait1', gmailThreadId: 'thr_synced' }],
          };
        },
      };
      const gmail = {
        account: 'agent@example.com',
        listSendAs: async () => ({ aliases: [{ sendAsEmail: 'support@example.com', isPrimary: false }] }),
        listThreads: async () => ({
          capped: false,
          threads: [
            {
              id: 'thr_synced',
              messages: [{ id: 'm1', from: 'cust@example.org', subject: 'Synced ticket', date: '2026-12-10T10:00:00Z', internalDate: Date.parse('2026-12-10T10:00:00Z'), labelIds: ['INBOX'] }],
            },
            {
              id: 'thr_unsynced',
              messages: [{ id: 'm2', from: 'newcust@example.org', subject: 'Missed sync inquiry', date: '2026-12-10T12:00:00Z', internalDate: Date.parse('2026-12-10T12:00:00Z'), labelIds: ['INBOX'] }],
            },
            {
              id: 'thr_quarantined',
              messages: [{ id: 'm3', from: 'customer@example.org', subject: 'Quarantined inquiry', date: '2026-12-10T11:00:00Z', internalDate: Date.parse('2026-12-10T11:00:00Z'), labelIds: ['SPAM'] }],
            },
          ],
        }),
      };

      const res = await capture((stdout, stderr) => deskTickets.main([
        'snapshot', '--intake', 'support@example.com', '--days', '2', '--waiting-hours', '24', '--json',
      ], { stdout, stderr, client, gmail, ledgerFile, now: () => nowMs }));

      assert.equal(res.code, 0, res.err);
      const out = JSON.parse(res.out);
      assert.equal(out.policiesCount, 1);
      assert.equal(out.agingWaitingTickets.length, 1);
      assert.equal(out.agingWaitingTickets[0].ticketNumber, 'TKT-1025');
      assert.deepEqual(out.recentQuarantinedTickets.map((t) => t.ticketNumber), ['TKT-1034', 'TKT-1033']);
      assert.equal(out.inboxCheck.scannedThreads, 3);
      assert.deepEqual(out.inboxCheck.unsyncedExternalThreads.map((t) => t.threadId), ['thr_unsynced']);
      assert.equal(out.quietQueue, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('desk-draft records proposedBody in support-ledger and desk-audit edits surfaces human draft diffs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'desk-edits-'));
    try {
      const ledgerFile = join(dir, 'ledger.json');
      const nowMs = Date.parse('2026-12-10T15:00:00Z');
      const client = {
        saveDraft: async () => ({ ok: true, gmailMessageId: 'gm_in_1', draft: { revision: 1 } }),
        getAuditStats: async () => ({ hitl: { approvedAsIs: 1, editedBeforeSend: 2, unmodifiedAcceptanceRate: 0.33 } }),
        queryAuditEvents: async () => ({
          events: [{
            action: 'human.draft_edited',
            ticketId: 'tkt_gm_in_1',
            ticketNumber: 'TKT-1030',
            gmailMessageId: 'gm_out_1',
            timestamp: '2026-12-09T18:00:00Z',
            actor: { email: 'staff@example.com' },
            diff: { initialDraftLength: 36, sentLength: 18 },
          }],
        }),
        getTicketInteractions: async () => ({
          messages: [
            { kind: 'inbound_email', gmailMessageId: 'gm_in_1', textBody: 'Need help logging in.' },
            { kind: 'outbound_email', gmailMessageId: 'gm_out_1', textBody: 'Please reset here.' },
          ],
        }),
      };

      const draftRes = await capture((stdout, stderr) => deskDraft.main([
        'TKT-1030', '--from', 'support@example.com', '--body', 'Please click Reset Password on the page.', '--json',
      ], { stdout, stderr, client, ledgerFile, now: () => nowMs }));
      assert.equal(draftRes.code, 0, draftRes.err);

      const editsRes = await capture((stdout, stderr) => deskAudit.main([
        'edits', '--days', '7', '--json',
      ], { stdout, stderr, client, ledgerFile, now: () => nowMs }));
      assert.equal(editsRes.code, 0, editsRes.err);
      const summary = JSON.parse(editsRes.out);
      assert.equal(summary.editedCount, 1);
      assert.equal(summary.medianLengthDeltaPct, -50);
      assert.equal(summary.edits[0].proposedBody, 'Please click Reset Password on the page.');
      assert.equal(summary.edits[0].sentBody, 'Please reset here.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
