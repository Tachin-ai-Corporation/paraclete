// Tests for roles/support-specialist/skills/support-triage/gmail-forward.mjs: allowlisted internal
// department routing, external-domain refusal, self-loop refusal, duplicate-forward guard, and
// forwarded ledger tracking.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as gmailForward from '../../../../../roles/support-specialist/skills/support-triage/gmail-forward.mjs';
import * as supportLedger from '../../../../../roles/support-specialist/skills/support-triage/support-ledger.mjs';

const NOW = Date.parse('2026-12-09T15:00:00Z');
const scratch = () => mkdtempSync(join(tmpdir(), 'gmail-forward-'));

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
      summary: 'Allowlisted internal department destinations.',
      routes: [
        {
          id: 'finance',
          address: 'finance@example.com',
          department: 'Finance & Accounting',
          what_goes_here: 'Purchase orders, invoices, remittance notices.',
          no_reply_close_when: 'Automated ERP/Workday notifications or pure finance docs.',
        },
      ],
    },
  },
};

const SAMPLE_MESSAGE = {
  id: 'msg-po-1',
  threadId: 'th-po-1',
  from: "'No Reply' <support@example.com>",
  replyTo: 'vendor@example.org',
  to: 'support@example.com',
  subject: 'Purchase Order PO-100',
  date: 'Tue, 8 Dec 2026 21:11:29 +0000',
  text: 'Please find purchase order PO-100 attached.',
  attachments: [{ index: 1, filename: 'Invoice1.pdf', mimeType: 'application/pdf', size: 1024 }],
};

describe('gmail-forward', () => {
  test('forwards allowlisted internal destination with attachments, updates ledger, and blocks duplicates', async () => {
    const ledgerFile = join(scratch(), 'ledger.json');
    const calls = [];
    const gmail = {
      account: 'agent@example.com',
      getMessage: async (id) => { calls.push(['getMessage', id]); return SAMPLE_MESSAGE; },
      forwardMessage: async (opts) => {
        calls.push(['forwardMessage', opts]);
        return {
          id: 'fwd-msg-1',
          threadId: 'th-fwd-1',
          from: opts.from,
          to: opts.to,
          cc: opts.cc || '',
          subject: 'Fwd: Purchase Order PO-100',
          attachmentCount: 1,
          attachments: [{ filename: 'Invoice1.pdf', mimeType: 'application/pdf', size: 1024, inline: false }],
        };
      },
    };

    const ok = await capture((stdout, stderr) => gmailForward.main(
      ['msg-po-1', '--to', 'finance@example.com', '--auto', '--note', 'Purchase Order for Finance.', '--json'],
      { stdout, stderr, gmail, ledgerFile, projectDoc: PROJECT_DOC, now: () => NOW },
    ));
    assert.equal(ok.code, 0, ok.err);
    const out = JSON.parse(ok.out);
    assert.equal(out.sentMessageId, 'fwd-msg-1');
    assert.equal(out.to, 'finance@example.com');
    assert.equal(out.attachmentCount, 1);
    assert.equal(out.department, 'Finance & Accounting');
    assert.equal(calls[1][1].from, 'support@example.com');

    const check = await capture((stdout, stderr) => supportLedger.main(
      ['check', 'msg-po-1', '--json'],
      { stdout, stderr, ledgerFile },
    ));
    assert.equal(JSON.parse(check.out).entries[0].status, 'forwarded');

    const stats = await capture((stdout, stderr) => supportLedger.main(
      ['stats', '--json'],
      { stdout, stderr, ledgerFile, now: () => NOW + 1000 },
    ));
    assert.equal(JSON.parse(stats.out).byStatus.forwarded, 1);

    const dup = await capture((stdout, stderr) => gmailForward.main(
      ['msg-po-1', '--to', 'finance@example.com'],
      { stdout, stderr, gmail, ledgerFile, projectDoc: PROJECT_DOC, now: () => NOW + 2000 },
    ));
    assert.equal(dup.code, 1);
    assert.match(dup.err, /already forwarded to finance@example\.com/);
  });

  test('refuses external domains, unallowlisted internal addresses, self-loops, and --auto --force', async () => {
    const ledgerFile = join(scratch(), 'ledger.json');
    let forwardCalls = 0;
    const gmail = {
      account: 'agent@example.com',
      getMessage: async () => SAMPLE_MESSAGE,
      forwardMessage: async () => { forwardCalls += 1; return { id: 'never' }; },
    };

    const external = await capture((stdout, stderr) => gmailForward.main(
      ['msg-po-1', '--to', 'outsider@example.net', '--auto'],
      { stdout, stderr, gmail, ledgerFile, projectDoc: PROJECT_DOC },
    ));
    assert.equal(external.code, 1);
    assert.match(external.err, /outside organization internal domains/);

    const unallowlisted = await capture((stdout, stderr) => gmailForward.main(
      ['msg-po-1', '--to', 'sales@example.com', '--auto'],
      { stdout, stderr, gmail, ledgerFile, projectDoc: PROJECT_DOC },
    ));
    assert.equal(unallowlisted.code, 1);
    assert.match(unallowlisted.err, /not in the configured forwarding_routes allowlist/);

    const selfLoop = await capture((stdout, stderr) => gmailForward.main(
      ['msg-po-1', '--to', 'support@example.com', '--force'],
      { stdout, stderr, gmail, ledgerFile, projectDoc: PROJECT_DOC },
    ));
    assert.equal(selfLoop.code, 1);
    assert.match(selfLoop.err, /self-loop/);

    const autoForce = await capture((stdout, stderr) => gmailForward.main(
      ['msg-po-1', '--to', 'outsider@example.net', '--auto', '--force'],
      { stdout, stderr, gmail, ledgerFile, projectDoc: PROJECT_DOC },
    ));
    assert.equal(autoForce.code, 1);
    assert.match(autoForce.err, /cannot combine --auto and --force/);

    assert.equal(forwardCalls, 0);
  });
});
