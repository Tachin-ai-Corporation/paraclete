// Tests for roles/support-specialist/skills/support-desk/desk-forward.mjs: resolving ticket
// inbound Gmail messages, forwarding with attachments to allowlisted internal routes, logging
// internal audit notes, optional ticket close-out without external reply, and duplicate guards.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as deskForward from '../../../../../roles/support-specialist/skills/support-desk/desk-forward.mjs';

const NOW = Date.parse('2026-12-09T15:30:00Z');
const scratch = () => mkdtempSync(join(tmpdir(), 'desk-forward-'));

function capture(fn) {
  let out = '';
  let err = '';
  const stdout = { write: (s) => { out += s; } };
  const stderr = { write: (s) => { err += s; } };
  return fn(stdout, stderr).then((code) => ({ code, out, err }));
}

const PROJECT_DOC = {
  id: 'support',
  context: {
    intake_address: { kind: 'resource', ref: 'support@example.com' },
    outbound_send_as: { kind: 'resource', ref: 'support@example.com' },
    forwarding_routes: {
      kind: 'convention',
      ref: 'support-forwarding-routes',
      routes: [
        {
          id: 'finance',
          address: 'finance@example.com',
          department: 'Finance & Accounting',
        },
      ],
    },
  },
};

const TICKET_DATA = {
  ticket: {
    id: 'tkt_1234',
    ticketNumber: 'TKT-1026',
    inboxAddress: 'support@example.com',
    gmailThreadId: '1a2577f5322011d8',
    subject: 'Purchase Order PO-100',
    status: 'needs_review',
    requester: { email: 'vendor@example.org' },
  },
  messages: [
    {
      id: 'msg_1a2577f5322011d8',
      gmailMessageId: '1a2577f5322011d8',
      kind: 'inbound_email',
      fromEmail: 'vendor@example.org',
      subject: 'Purchase Order PO-100',
    },
  ],
};

describe('desk-forward', () => {
  test('forwards ticket inbound email with attachments, logs internal note, resolves ticket with --close, and never calls sendReply', async () => {
    const ledgerFile = join(scratch(), 'ledger.json');
    const ops = [];
    const client = {
      getTicket: async (id) => { ops.push(['getTicket', id]); return TICKET_DATA; },
      addNote: async (id, body) => { ops.push(['addNote', id, body]); return { ok: true }; },
      updateTicket: async (id, patch) => { ops.push(['updateTicket', id, patch]); return { ok: true }; },
      sendReply: async () => { throw new Error('must never reply externally'); },
    };
    const gmail = {
      account: 'agent@example.com',
      forwardMessage: async (opts) => {
        ops.push(['forwardMessage', opts]);
        return {
          id: 'fwd-99',
          threadId: 'th-fwd-99',
          from: opts.from,
          to: opts.to,
          subject: 'Fwd: Purchase Order PO-100',
          attachmentCount: 3,
          attachments: [
            { filename: 'Invoice1218.pdf', mimeType: 'application/pdf', size: 61308, inline: false },
            { filename: 'PO-100.pdf', mimeType: 'application/pdf', size: 6384, inline: false },
            { filename: 'Checklist.pdf', mimeType: 'application/pdf', size: 386197, inline: false },
          ],
        };
      },
    };

    const res = await capture((stdout, stderr) => deskForward.main(
      ['TKT-1026', '--to', 'finance@example.com', '--auto', '--close', '--reason', 'Workday PO routed to Finance; no support reply needed', '--note', 'Workday PO delivery for A/R.', '--json'],
      { stdout, stderr, client, gmail, ledgerFile, projectDoc: PROJECT_DOC, now: () => NOW },
    ));
    assert.equal(res.code, 0, res.err);
    const out = JSON.parse(res.out);
    assert.equal(out.ticketId, 'TKT-1026');
    assert.equal(out.sentMessageId, 'fwd-99');
    assert.equal(out.attachmentCount, 3);
    assert.equal(out.closed, true);
    assert.equal(out.status, 'resolved');

    const fwdCall = ops.find(([k]) => k === 'forwardMessage');
    assert.equal(fwdCall[1].messageId, '1a2577f5322011d8');
    assert.equal(fwdCall[1].from, 'support@example.com');
    assert.equal(fwdCall[1].to, 'finance@example.com');

    const noteCall = ops.find(([k]) => k === 'addNote');
    assert.equal(noteCall[1], 'tkt_1234');
    assert.match(noteCall[2].body, /\[Auto-Forwarded -> finance@example\.com\]/);
    assert.match(noteCall[2].body, /Invoice1218\.pdf/);

    const statusCall = ops.find(([k]) => k === 'updateTicket');
    assert.equal(statusCall[1], 'tkt_1234');
    assert.equal(statusCall[2].status, 'resolved');
  });

  test('keeps ticket open when --close is omitted and blocks duplicate forwards', async () => {
    const ledgerFile = join(scratch(), 'ledger.json');
    const ops = [];
    const client = {
      getTicket: async () => TICKET_DATA,
      addNote: async (id, body) => { ops.push(['addNote', id, body]); return { ok: true }; },
      updateTicket: async (id, patch) => { ops.push(['updateTicket', id, patch]); return { ok: true }; },
    };
    const gmail = {
      account: 'agent@example.com',
      forwardMessage: async (opts) => ({
        id: 'fwd-100',
        threadId: 'th-fwd-100',
        from: opts.from,
        to: opts.to,
        subject: 'Fwd: Purchase Order PO-100',
        attachmentCount: 0,
        attachments: [],
      }),
    };

    const res = await capture((stdout, stderr) => deskForward.main(
      ['TKT-1026', '--to', 'finance@example.com', '--json'],
      { stdout, stderr, client, gmail, ledgerFile, projectDoc: PROJECT_DOC, now: () => NOW },
    ));
    assert.equal(res.code, 0, res.err);
    assert.equal(ops.some(([k]) => k === 'updateTicket'), false);

    // Second attempt blocked by duplicate note marker (even without shared ledger).
    const alreadyNotedClient = {
      ...client,
      getTicket: async () => ({
        ...TICKET_DATA,
        messages: [
          ...TICKET_DATA.messages,
          { id: 'n1', kind: 'internal_note', textBody: '[Auto-Forwarded -> finance@example.com]\n- Done.' },
        ],
      }),
    };
    const dup = await capture((stdout, stderr) => deskForward.main(
      ['TKT-1026', '--to', 'finance@example.com'],
      { stdout, stderr, client: alreadyNotedClient, gmail, ledgerFile: join(scratch(), 'fresh.json'), projectDoc: PROJECT_DOC },
    ));
    assert.equal(dup.code, 1);
    assert.match(dup.err, /already forwarded to finance@example\.com/);
  });
});
