// Tests for roles/support-specialist/skills/support-triage/: support-ledger, support-propose, and
// gmail-reply commands with in-memory/temp storage and fake Gmail + Firestore dependencies.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fakeDb } from '../../../../agent/services/ears/fake-db.mjs';
import { WORK_SCHEMA } from '../../../../../agent/work/work-schema.mjs';
import { validate } from '../../../../../agent/work/validate-schema.mjs';
import * as supportLedger from '../../../../../roles/support-specialist/skills/support-triage/support-ledger.mjs';
import * as supportPropose from '../../../../../roles/support-specialist/skills/support-triage/support-propose.mjs';
import * as gmailReply from '../../../../../roles/support-specialist/skills/support-triage/gmail-reply.mjs';
import * as supportPreflight from '../../../../../roles/support-specialist/skills/support-triage/support-preflight.mjs';

const NOW = Date.parse('2026-11-24T15:00:00Z');
const scratch = () => mkdtempSync(join(tmpdir(), 'support-triage-'));

function capture(fn) {
  let out = '';
  let err = '';
  const stdout = { write: (s) => { out += s; } };
  const stderr = { write: (s) => { err += s; } };
  return fn(stdout, stderr).then((code) => ({ code, out, err }));
}

const SAMPLE_MESSAGE = {
  id: 'msg-101',
  threadId: 'th-101',
  from: 'Customer <customer@example.net>',
  replyTo: 'customer@example.net',
  to: 'support@example.com',
  subject: 'SOC 2 report request',
  date: 'Tue, 24 Nov 2026 14:30:00 +0000',
  messageIdHeader: '<cust-101@example.net>',
  references: '',
  autoSubmitted: '',
  precedence: '',
  text: 'Can you share your latest SOC 2 Type II report?',
  html: false,
  attachments: [],
};

describe('support-ledger', () => {
  test('--help prints usage and check/get/list/skip manage message state', async () => {
    const ledgerFile = join(scratch(), 'ledger.json');
    const help = await capture((stdout, stderr) => supportLedger.main(['--help'], { stdout, stderr, ledgerFile }));
    assert.equal(help.code, 0);
    assert.match(help.out, /^Usage: support-ledger/);

    const check1 = await capture((stdout, stderr) => supportLedger.main(['check', 'msg-101', 'msg-102', '--json'], { stdout, stderr, ledgerFile }));
    assert.equal(check1.code, 0);
    assert.deepEqual(JSON.parse(check1.out).entries.map((e) => e.status), ['new', 'new']);

    const skip = await capture((stdout, stderr) => supportLedger.main(['skip', 'msg-102', '--reason', 'Automated bounce', '--soc2', '--json'], { stdout, stderr, ledgerFile, now: () => NOW }));
    assert.equal(skip.code, 0);
    assert.equal(JSON.parse(skip.out).status, 'skipped');

    const get = await capture((stdout, stderr) => supportLedger.main(['get', 'msg-102', '--json'], { stdout, stderr, ledgerFile }));
    assert.equal(get.code, 0);
    assert.equal(JSON.parse(get.out).skipReason, 'Automated bounce');

    const list = await capture((stdout, stderr) => supportLedger.main(['list', '--status', 'skipped', '--json'], { stdout, stderr, ledgerFile }));
    assert.equal(list.code, 0);
    assert.deepEqual(JSON.parse(list.out).entries.map((e) => e.messageId), ['msg-102']);

    const bad = await capture((stdout, stderr) => supportLedger.main(['bad-cmd'], { stdout, stderr, ledgerFile }));
    assert.equal(bad.code, 2);

    const multiSkip = await capture((stdout, stderr) => supportLedger.main(
      ['skip', 'msg-201', 'msg-202', 'msg-203', '--reason', 'Historical test mail', '--json'],
      { stdout, stderr, ledgerFile, now: () => NOW + 1000 },
    ));
    assert.equal(multiSkip.code, 0, multiSkip.err);
    const multiOut = JSON.parse(multiSkip.out);
    assert.equal(multiOut.count, 3);
    assert.deepEqual(multiOut.entries.map((e) => e.messageId), ['msg-201', 'msg-202', 'msg-203']);
    const checkMulti = await capture((stdout, stderr) => supportLedger.main(
      ['check', 'msg-201', 'msg-202', 'msg-203', '--json'],
      { stdout, stderr, ledgerFile },
    ));
    assert.deepEqual(JSON.parse(checkMulti.out).entries.map((e) => e.status), ['skipped', 'skipped', 'skipped']);
  });
});

describe('support-propose', () => {
  test('--help prints usage, queues Chat notification envelope, records draft, and deduplicates retries', async () => {
    const ledgerFile = join(scratch(), 'ledger.json');
    const db = fakeDb();
    const gmail = { account: 'agent@example.org', getMessage: async () => SAMPLE_MESSAGE };

    const help = await capture((stdout, stderr) => supportPropose.main(['--help'], { stdout, stderr }));
    assert.equal(help.code, 0);
    assert.match(help.out, /^Usage: support-propose/);

    const body = 'Hello,\n\nWe can share our SOC 2 report under NDA. Let us know the signer email.';
    const first = await capture((stdout, stderr) => supportPropose.main(
      ['msg-101', '--space', 'AAA', '--soc2', '--summary', 'Customer asked for SOC 2 report', '--mission', 'w-m1', '--body', body, '--json'],
      { stdout, stderr, gmail, db, workCollection: 'work', ledgerFile, now: () => NOW },
    ));
    assert.equal(first.code, 0);
    const firstOut = JSON.parse(first.out);
    assert.equal(firstOut.workId, 'w-proposal-msg-101');
    assert.equal(firstOut.space, 'spaces/AAA');
    assert.equal(firstOut.revision, 1);

    const env = db.get('work/w-proposal-msg-101');
    assert.ok(env, 'proposal notification envelope written to Firestore');
    assert.equal(validate(WORK_SCHEMA, env).valid, true, 'proposal envelope conforms to WORK_SCHEMA');
    assert.equal(env.type, 'R');
    assert.equal(env.memory_written, true);
    assert.equal(env.delivery_status, 'pending');
    assert.deepEqual(env.delivery_address, { channel: 'gchat', space: 'spaces/AAA', thread: null });
    assert.equal(env.source_meta.notification_type, 'proposal');
    assert.match(env.output, /msg-101/);
    assert.match(env.output, /\[SOC 2\]/);
    assert.match(env.output, /We can share our SOC 2 report under NDA/);

    // Identical retry does not post a duplicate Chat notification.
    const dup = await capture((stdout, stderr) => supportPropose.main(
      ['msg-101', '--space', 'spaces/AAA', '--soc2', '--body', body, '--json'],
      { stdout, stderr, gmail, db, workCollection: 'work', ledgerFile, now: () => NOW + 1000 },
    ));
    assert.equal(dup.code, 0, dup.err);
    assert.equal(JSON.parse(dup.out).duplicate, true);
    assert.equal(db.docs.size, 1);

    // Revision in an existing thread writes revision 2 into that thread.
    const rev = await capture((stdout, stderr) => supportPropose.main(
      ['msg-101', '--space', 'spaces/AAA', '--thread', 'spaces/AAA/threads/t9', '--stdin', '--json'],
      { stdout, stderr, gmail, db, workCollection: 'work', ledgerFile, stdinText: 'Updated draft text.', now: () => NOW + 2000 },
    ));
    assert.equal(rev.code, 0, rev.err);
    const revOut = JSON.parse(rev.out);
    assert.equal(revOut.workId, 'w-proposal-msg-101-r2');
    assert.equal(revOut.revision, 2);
    assert.equal(db.get('work/w-proposal-msg-101-r2').delivery_address.thread, 'spaces/AAA/threads/t9');
  });
});

describe('gmail-reply', () => {
  test('sends approved draft from ledger, blocks duplicate send unless --allow-followup, and blocks loops/auto-responders', async () => {
    const ledgerFile = join(scratch(), 'ledger.json');
    const db = fakeDb();
    const sends = [];
    const gmail = {
      account: 'agent@example.org',
      getMessage: async () => SAMPLE_MESSAGE,
      sendReply: async (opts) => {
        sends.push(opts);
        return {
          id: `sent-${sends.length}`,
          threadId: opts.original.threadId,
          labelIds: ['SENT'],
          to: opts.to || opts.original.replyTo || opts.original.from,
          from: opts.from || 'agent@example.org',
          cc: opts.cc || '',
          subject: `Re: ${opts.original.subject}`,
          inReplyTo: opts.original.messageIdHeader,
        };
      },
    };

    const help = await capture((stdout, stderr) => gmailReply.main(['--help'], { stdout, stderr }));
    assert.equal(help.code, 0);
    assert.match(help.out, /^Usage: gmail-reply/);

    // First queue a draft via support-propose.
    const prop = await capture((stdout, stderr) => supportPropose.main(
      ['msg-101', '--space', 'spaces/AAA', '--soc2', '--body', 'Approved draft reply.', '--json'],
      { stdout, stderr, gmail, db, workCollection: 'work', ledgerFile, now: () => NOW },
    ));
    assert.equal(prop.code, 0, prop.err);

    // Send using --use-draft and custom --from group alias.
    const sent = await capture((stdout, stderr) => gmailReply.main(
      ['msg-101', '--from', 'support@example.com', '--use-draft', '--json'],
      { stdout, stderr, gmail, ledgerFile, now: () => NOW + 5000 },
    ));
    assert.equal(sent.code, 0, sent.err);
    const sentJson = JSON.parse(sent.out);
    assert.equal(sentJson.sentMessageId, 'sent-1');
    assert.equal(sentJson.from, 'support@example.com');
    assert.equal(sentJson.to, 'customer@example.net');
    assert.equal(sends[0].body, 'Approved draft reply.');

    // Duplicate send without --allow-followup fails safely.
    const dup = await capture((stdout, stderr) => gmailReply.main(
      ['msg-101', '--from', 'support@example.com', '--body', 'Oops duplicate'],
      { stdout, stderr, gmail, ledgerFile },
    ));
    assert.equal(dup.code, 1);
    assert.match(dup.err, /already replied to/);
    assert.equal(sends.length, 1);

    // Followup with --allow-followup succeeds.
    const follow = await capture((stdout, stderr) => gmailReply.main(
      ['msg-101', '--from', 'support@example.com', '--allow-followup', '--stdin', '--json'],
      { stdout, stderr, gmail, ledgerFile, stdinText: 'Second approved follow-up.', now: () => NOW + 9000 },
    ));
    assert.equal(follow.code, 0);
    assert.equal(sends.length, 2);

    // Safety blocks: Auto-Submitted, noreply, and self-loop.
    const autoMail = { ...SAMPLE_MESSAGE, id: 'msg-auto', autoSubmitted: 'auto-replied' };
    const blockAuto = await capture((stdout, stderr) => gmailReply.main(
      ['msg-auto', '--from', 'support@example.com', '--body', 'hi', '--auto'],
      { stdout, stderr, gmail: { ...gmail, getMessage: async () => autoMail }, ledgerFile },
    ));
    assert.equal(blockAuto.code, 1);
    assert.match(blockAuto.err, /Auto-Submitted/);

    const noreplyMail = { ...SAMPLE_MESSAGE, id: 'msg-noreply', from: 'noreply@example.net', replyTo: '' };
    const blockNoreply = await capture((stdout, stderr) => gmailReply.main(
      ['msg-noreply', '--from', 'support@example.com', '--body', 'hi'],
      { stdout, stderr, gmail: { ...gmail, getMessage: async () => noreplyMail }, ledgerFile },
    ));
    assert.equal(blockNoreply.code, 1);
    assert.match(blockNoreply.err, /no-reply/);

    const selfMail = { ...SAMPLE_MESSAGE, id: 'msg-self', from: 'support@example.com', replyTo: '' };
    const blockSelf = await capture((stdout, stderr) => gmailReply.main(
      ['msg-self', '--from', 'support@example.com', '--body', 'hi'],
      { stdout, stderr, gmail: { ...gmail, getMessage: async () => selfMail }, ledgerFile },
    ));
    assert.equal(blockSelf.code, 1);
    assert.match(blockSelf.err, /outbound alias/);

    // Own Google Group delivery (Precedence: list + List-Id/Mailing-list + group Reply-To) replies safely to original sender.
    const groupMail = {
      ...SAMPLE_MESSAGE,
      id: 'msg-own-group',
      from: 'Customer <customer@example.org>',
      replyTo: 'support@example.com',
      precedence: 'list',
      listId: '<support.example.com>',
      mailingList: 'list support@example.com; contact support+owners@example.com',
    };
    const okGroup = await capture((stdout, stderr) => gmailReply.main(
      ['msg-own-group', '--from', 'support@example.com', '--body', 'Group reply', '--json'],
      { stdout, stderr, gmail: { ...gmail, getMessage: async () => groupMail }, ledgerFile, now: () => NOW + 12_000 },
    ));
    assert.equal(okGroup.code, 0, okGroup.err);
    assert.equal(JSON.parse(okGroup.out).to, 'Customer <customer@example.org>');

    // External mailing-list (Precedence: list + foreign List-Id) is still blocked.
    const externalListMail = {
      ...SAMPLE_MESSAGE,
      id: 'msg-ext-list',
      precedence: 'list',
      listId: '<newsletter.example.net>',
      mailingList: 'list newsletter@example.net',
    };
    const blockList = await capture((stdout, stderr) => gmailReply.main(
      ['msg-ext-list', '--from', 'support@example.com', '--body', 'hi'],
      { stdout, stderr, gmail: { ...gmail, getMessage: async () => externalListMail }, ledgerFile },
    ));
    assert.equal(blockList.code, 1);
    assert.match(blockList.err, /Precedence: list/);
  });

  test('tracks approved_as_is vs edited_before_send and support-ledger stats summarizes quality', async () => {
    const ledgerFile = join(scratch(), 'ledger.json');
    const db = fakeDb();
    const gmail = {
      account: 'agent@example.org',
      getMessage: async (id) => ({ ...SAMPLE_MESSAGE, id }),
      sendReply: async (opts) => ({
        id: `sent-${opts.original.id}`,
        threadId: opts.original.threadId,
        labelIds: ['SENT'],
        to: opts.original.replyTo,
        from: opts.from,
        cc: '',
        subject: `Re: ${opts.original.subject}`,
        inReplyTo: opts.original.messageIdHeader,
      }),
    };

    // Dry-run proposal previews in Chat without blocking live ledger check.
    const dry = await capture((stdout, stderr) => supportPropose.main(
      ['msg-dry', '--space', 'spaces/AAA', '--dry-run', '--would-auto-reply', '--body', 'Preview draft', '--json'],
      { stdout, stderr, gmail, db, workCollection: 'work', ledgerFile, now: () => NOW },
    ));
    assert.equal(dry.code, 0, dry.err);
    assert.equal(JSON.parse(dry.out).dryRun, true);
    assert.match(db.get('work/w-dryrun-msg-dry').output, /\[DRY RUN — NO EMAIL SENT\]/);

    const checkDry = await capture((stdout, stderr) => supportLedger.main(
      ['check', 'msg-dry', '--json'],
      { stdout, stderr, ledgerFile },
    ));
    assert.equal(JSON.parse(checkDry.out).entries[0].status, 'new');

    const getDry = await capture((stdout, stderr) => supportLedger.main(
      ['get', 'msg-dry'],
      { stdout, stderr, ledgerFile },
    ));
    assert.equal(getDry.code, 0);
    assert.match(getDry.out, /Dry-run preview reply:\nPreview draft/);

    // Approving a dry-run preview via --use-draft promotes cleanly to sent (approved_as_is).
    const approveDry = await capture((stdout, stderr) => gmailReply.main(
      ['msg-dry', '--from', 'support@example.com', '--use-draft', '--json'],
      { stdout, stderr, gmail, ledgerFile, now: () => NOW + 60_000 },
    ));
    assert.equal(approveDry.code, 0, approveDry.err);
    assert.equal(JSON.parse(approveDry.out).resolution, 'approved_as_is');

    // Approved without edits -> approved_as_is
    await capture((stdout, stderr) => supportPropose.main(
      ['msg-1', '--space', 'spaces/AAA', '--body', 'Clean draft', '--json'],
      { stdout, stderr, gmail, db, workCollection: 'work', ledgerFile, now: () => NOW },
    ));
    const r1 = await capture((stdout, stderr) => gmailReply.main(
      ['msg-1', '--from', 'support@example.com', '--use-draft', '--json'],
      { stdout, stderr, gmail, ledgerFile, now: () => NOW + 120_000 },
    ));
    assert.equal(JSON.parse(r1.out).resolution, 'approved_as_is');

    // Edited before send -> edited_before_send
    await capture((stdout, stderr) => supportPropose.main(
      ['msg-2', '--space', 'spaces/AAA', '--soc2', '--body', 'Initial draft', '--json'],
      { stdout, stderr, gmail, db, workCollection: 'work', ledgerFile, now: () => NOW },
    ));
    const r2 = await capture((stdout, stderr) => gmailReply.main(
      ['msg-2', '--from', 'support@example.com', '--stdin', '--json'],
      { stdout, stderr, gmail, ledgerFile, stdinText: 'Edited final reply', now: () => NOW + 240_000 },
    ));
    assert.equal(JSON.parse(r2.out).resolution, 'edited_before_send');

    // Auto-replied
    await capture((stdout, stderr) => gmailReply.main(
      ['msg-3', '--from', 'support@example.com', '--auto', '--body', 'Standard policy answer', '--json'],
      { stdout, stderr, gmail, ledgerFile, now: () => NOW + 300_000 },
    ));

    const stats = await capture((stdout, stderr) => supportLedger.main(
      ['stats', '--days', '7', '--json'],
      { stdout, stderr, ledgerFile, now: () => NOW + 400_000 },
    ));
    assert.equal(stats.code, 0, stats.err);
    const parsedStats = JSON.parse(stats.out);
    assert.equal(parsedStats.total, 4);
    assert.equal(parsedStats.dryRunPreviews, 0);
    assert.equal(parsedStats.byResolution.approved_as_is, 2);
    assert.equal(parsedStats.byResolution.edited_before_send, 1);
    assert.equal(parsedStats.byResolution.auto_replied, 1);
    assert.equal(Math.round(parsedStats.unmodifiedApprovalRate * 100), 67);
    assert.equal(parsedStats.medianReviewLatencySeconds, 180);
    assert.equal(parsedStats.recentEdited[0].messageId, 'msg-2');
  });
});

describe('support-preflight', () => {
  test('verifies intake, sendAs, readable doc, agent-owned sheet, and --init-soc2-sheet', async () => {
    const db = fakeDb();
    const docs = {
      get: async () => ({
        title: 'Support Policy',
        body: { content: [{ paragraph: { elements: [{ textRun: { content: 'Auto-reply rule\n' } }] } }] },
      }),
    };
    const sheets = {
      account: 'agent@example.com',
      file: async () => ({ id: 'sheet-1', name: 'SOC 2 Log', ownedByMe: true, webViewLink: 'https://docs.google.com/spreadsheets/d/sheet-1' }),
      owns: (f) => f.ownedByMe === true,
      info: async () => ({ properties: { title: 'SOC 2 Log' }, sheets: [{ properties: { title: 'Log' } }] }),
      values: async () => ({ range: "'Log'!1:5", values: [['Timestamp', 'Message ID']] }),
      create: async ({ title }) => ({ id: 'new-sheet-1', name: title, webViewLink: 'https://docs.google.com/spreadsheets/d/new-sheet-1' }),
      shareDomain: async (id, opts) => {
        shareCalls.push({ id, ...opts });
        return { permissionId: 'perm-1', ...opts };
      },
    };
    const shareCalls = [];
    const gmail = {
      account: 'agent@example.com',
      search: async () => ({ messages: [{ id: 'm1' }] }),
      listDrafts: async () => ({ drafts: [{ id: 'd1' }], estimate: 1 }),
      listMailboxAccess: async () => ({ users: [{ email: 'staff@example.com', verificationStatus: 'accepted' }] }),
      listSendAs: async () => ({
        aliases: [
          { sendAsEmail: 'agent@example.com', isPrimary: true, verificationStatus: 'accepted' },
          { sendAsEmail: 'support@example.com', isPrimary: false, verificationStatus: 'accepted' },
        ],
      }),
    };

    const okRun = await capture((stdout, stderr) => supportPreflight.main([
      '--intake', 'support@example.com',
      '--from', 'support@example.com',
      '--space', 'spaces/AAA',
      '--policy-doc', 'https://docs.google.com/document/d/doc-1234567890/edit',
      '--soc2-sheet', 'https://docs.google.com/spreadsheets/d/sheet-1234567890/edit',
      '--ping-chat',
      '--json',
    ], { stdout, stderr, gmail, docs, sheets, db, workCollection: 'work', now: () => NOW }));
    assert.equal(okRun.code, 0, okRun.err);
    const okParsed = JSON.parse(okRun.out);
    assert.equal(okParsed.ok, true);
    const draftsCheck = okParsed.checks.find((c) => c.check === 'gmail_drafts');
    assert.equal(draftsCheck.ok, true);
    assert.deepEqual(draftsCheck.sharedWith, ['staff@example.com']);
    assert.equal(db.docs.size, 1);

    // Non-owned SOC 2 Sheet fails with actionable fix
    const notOwner = await capture((stdout, stderr) => supportPreflight.main([
      '--intake', 'support@example.com',
      '--from', 'support@example.com',
      '--space', 'spaces/AAA',
      '--policy-doc', 'doc-1234567890',
      '--soc2-sheet', 'sheet-1234567890',
      '--json',
    ], { stdout, stderr, gmail, docs, sheets: { ...sheets, owns: () => false }, db }));
    assert.equal(notOwner.code, 1);
    const notOwnerCheck = JSON.parse(notOwner.out).checks.find((c) => c.check === 'soc2_sheet');
    assert.equal(notOwnerCheck.ok, false);
    assert.match(notOwnerCheck.error, /--init-soc2-sheet/);

    // --init-soc2-sheet creates an agent-owned sheet and shares commenter access with the agent domain
    const initRun = await capture((stdout, stderr) => supportPreflight.main([
      '--intake', 'support@example.com',
      '--from', 'support@example.com',
      '--space', 'spaces/AAA',
      '--policy-doc', 'doc-1234567890',
      '--init-soc2-sheet', 'SOC 2 Audit Log',
      '--json',
    ], { stdout, stderr, gmail, docs, sheets, db }));
    assert.equal(initRun.code, 0, initRun.err);
    const initOut = JSON.parse(initRun.out);
    assert.equal(initOut.createdSheet.id, 'new-sheet-1');
    assert.deepEqual(initOut.createdSheet.sharedWithDomain, { domain: 'example.com', role: 'commenter' });
    assert.deepEqual(shareCalls, [{ id: 'new-sheet-1', domain: 'example.com', role: 'commenter' }]);

    // --no-share-domain skips domain permission creation; --share-domain overrides target domain
    shareCalls.length = 0;
    const noShareRun = await capture((stdout, stderr) => supportPreflight.main([
      '--intake', 'support@example.com',
      '--from', 'support@example.com',
      '--space', 'spaces/AAA',
      '--policy-doc', 'doc-1234567890',
      '--init-soc2-sheet', 'SOC 2 Private Log',
      '--no-share-domain',
      '--json',
    ], { stdout, stderr, gmail, docs, sheets, db }));
    assert.equal(noShareRun.code, 0, noShareRun.err);
    assert.equal(shareCalls.length, 0);

    const customShareRun = await capture((stdout, stderr) => supportPreflight.main([
      '--intake', 'support@example.com',
      '--from', 'support@example.com',
      '--space', 'spaces/AAA',
      '--policy-doc', 'doc-1234567890',
      '--soc2-sheet', 'sheet-1234567890',
      '--share-domain', 'example.org',
      '--share-role', 'reader',
      '--json',
    ], { stdout, stderr, gmail, docs, sheets, db }));
    assert.equal(customShareRun.code, 0, customShareRun.err);
    assert.deepEqual(shareCalls, [{ id: 'sheet-1234567890', domain: 'example.org', role: 'reader' }]);

    // SENT-only intake matches warn explicitly about Google Group Each email delivery.
    const sentOnlyGmail = {
      ...gmail,
      search: async ({ query }) => (query.includes('in:anywhere')
        ? { messages: [{ id: 'm-sent-1', labelIds: ['SENT'] }, { id: 'm-sent-2', labelIds: ['SENT'] }] }
        : { messages: [] }),
    };
    const sentOnlyRun = await capture((stdout, stderr) => supportPreflight.main([
      '--intake', 'support@example.com',
      '--from', 'support@example.com',
      '--space', 'spaces/AAA',
      '--policy-doc', 'doc-1234567890',
      '--soc2-sheet', 'sheet-1234567890',
      '--json',
    ], { stdout, stderr, gmail: sentOnlyGmail, docs, sheets, db }));
    assert.equal(sentOnlyRun.code, 0, sentOnlyRun.err);
    const intakeWarn = JSON.parse(sentOnlyRun.out).checks.find((c) => c.check === 'intake_mailbox');
    assert.equal(intakeWarn.warning, 'sent_only_no_inbound_group_delivery');
    assert.equal(intakeWarn.inboundDeliveryVerified, false);
    assert.match(intakeWarn.detail, /Each email/);
  });
});

describe('threaded Gmail drafts & --no-chat sync', () => {
  test('support-propose creates/updates real Gmail Drafts, supports --no-chat, and gmail-reply/skip keep drafts in sync', async () => {
    const ledgerFile = join(scratch(), 'ledger.json');
    const db = fakeDb();
    const draftStore = new Map();
    const deletedDrafts = [];
    const sentDrafts = [];
    let nextDraftNum = 1;
    let threadMessages = [SAMPLE_MESSAGE];

    const gmail = {
      account: 'agent@example.org',
      getMessage: async (id) => ({ ...SAMPLE_MESSAGE, id }),
      getThread: async () => ({ id: SAMPLE_MESSAGE.threadId, messages: threadMessages }),
      listSendAs: async () => ({
        aliases: [
          { sendAsEmail: 'agent@example.org', isPrimary: true, verificationStatus: 'accepted' },
          { sendAsEmail: 'support@example.com', isPrimary: false, verificationStatus: 'accepted' },
        ],
      }),
      createReplyDraft: async ({ body, from }) => {
        const id = `dr-${nextDraftNum++}`;
        const rec = { id, threadId: SAMPLE_MESSAGE.threadId, from: from || gmail.account, text: body, draftUrl: `https://mail.google.com/mail/b/agent%40example.org/u/0/#drafts/${SAMPLE_MESSAGE.threadId}` };
        draftStore.set(id, rec);
        return rec;
      },
      updateReplyDraft: async (draftId, { body, from }) => {
        const cur = draftStore.get(draftId);
        if (!cur) throw Object.assign(new Error('not found'), { kind: 'not_found' });
        cur.text = body;
        cur.from = from || cur.from;
        return { ...cur };
      },
      getDraft: async (draftId) => {
        const cur = draftStore.get(draftId);
        if (!cur) throw Object.assign(new Error('not found'), { kind: 'not_found' });
        return { id: draftId, message: { id: 'dm-1', threadId: cur.threadId, text: cur.text } };
      },
      sendDraft: async (draftId) => {
        const cur = draftStore.get(draftId);
        if (!cur) throw Object.assign(new Error('not found'), { kind: 'not_found' });
        draftStore.delete(draftId);
        sentDrafts.push(draftId);
        return { id: `sent-draft-${sentDrafts.length}`, threadId: cur.threadId, labelIds: ['SENT'] };
      },
      deleteDraft: async (draftId) => {
        draftStore.delete(draftId);
        deletedDrafts.push(draftId);
      },
      sendReply: async () => { throw new Error('sendReply should not run when sendDraft handles the live draft'); },
    };

    // 1. Propose with --no-chat saves a threaded Gmail Draft with auto-detected support@example.com From alias without writing a Chat envelope.
    const prop = await capture((stdout, stderr) => supportPropose.main(
      ['msg-g1', '--no-chat', '--body', 'Initial draft reply.', '--json'],
      { stdout, stderr, gmail, db, workCollection: 'work', ledgerFile, now: () => NOW },
    ));
    assert.equal(prop.code, 0, prop.err);
    const propJson = JSON.parse(prop.out);
    assert.equal(propJson.chatPosted, false);
    assert.equal(propJson.draftFrom, 'support@example.com');
    assert.equal(propJson.gmailDraftId, 'dr-1');
    assert.match(propJson.gmailDraftUrl, /#drafts\/th-101$/);
    assert.equal(db.docs.size, 0);

    // 2. Revising in Chat updates existing draft dr-1 and posts link in Chat message.
    const rev = await capture((stdout, stderr) => supportPropose.main(
      ['msg-g1', '--space', 'spaces/AAA', '--thread', 'spaces/AAA/threads/t1', '--body', 'Revised draft reply.', '--json'],
      { stdout, stderr, gmail, db, workCollection: 'work', ledgerFile, now: () => NOW + 1000 },
    ));
    assert.equal(rev.code, 0, rev.err);
    assert.equal(JSON.parse(rev.out).gmailDraftId, 'dr-1');
    assert.equal(draftStore.get('dr-1').text, 'Revised draft reply.');
    assert.match(db.get('work/w-proposal-msg-g1-r2').output, /Gmail Draft \(open via profile switcher/);

    // 3. Simulate human editing dr-1 directly in Gmail, then approving via gmail-reply --use-draft -> sends edited text!
    draftStore.get('dr-1').text = 'Human polished this right inside Gmail Drafts.';
    const sent = await capture((stdout, stderr) => gmailReply.main(
      ['msg-g1', '--use-draft', '--json'],
      { stdout, stderr, gmail, ledgerFile, now: () => NOW + 5000 },
    ));
    assert.equal(sent.code, 0, sent.err);
    assert.deepEqual(sentDrafts, ['dr-1']);
    assert.equal(JSON.parse(sent.out).resolution, 'edited_before_send');
    assert.equal(JSON.parse(sent.out).from, 'support@example.com');

    // 4. support-ledger skip cleans up any unsent Gmail Draft cleanly.
    const propSkip = await capture((stdout, stderr) => supportPropose.main(
      ['msg-g2', '--no-chat', '--body', 'Will be skipped', '--json'],
      { stdout, stderr, gmail, db, workCollection: 'work', ledgerFile, now: () => NOW + 6000 },
    ));
    assert.equal(JSON.parse(propSkip.out).gmailDraftId, 'dr-2');
    const skipRes = await capture((stdout, stderr) => supportLedger.main(
      ['skip', 'msg-g2', '--reason', 'Colleague handled', '--json'],
      { stdout, stderr, gmail, ledgerFile, now: () => NOW + 7000 },
    ));
    assert.equal(skipRes.code, 0, skipRes.err);
    assert.deepEqual(deletedDrafts, ['dr-2']);

    // 5. Missing gmail.compose scope during rollout warns cleanly without failing support-propose.
    const noComposeGmail = {
      ...gmail,
      createReplyDraft: async () => { throw Object.assign(new Error('missing gmail.compose'), { kind: 'scope' }); },
    };
    const warnProp = await capture((stdout, stderr) => supportPropose.main(
      ['msg-g3', '--space', 'spaces/AAA', '--body', 'Fallback draft', '--json'],
      { stdout, stderr, gmail: noComposeGmail, db, workCollection: 'work', ledgerFile, now: () => NOW + 8000 },
    ));
    assert.equal(warnProp.code, 0, warnProp.err);
    assert.match(JSON.parse(warnProp.out).gmailDraftWarning, /gmail\.compose/);

    // 6. If a colleague already hit Send in Gmail Drafts (draft 404 + newer team reply in thread), gmail-reply --use-draft records sent_in_gmail without duplicating!
    await capture((stdout, stderr) => supportPropose.main(
      ['msg-g4', '--no-chat', '--from', 'support@example.com', '--body', 'Draft to send manually', '--json'],
      { stdout, stderr, gmail, db, workCollection: 'work', ledgerFile, now: () => NOW + 9000 },
    ));
    draftStore.clear();
    threadMessages = [
      { ...SAMPLE_MESSAGE, id: 'msg-g4' },
      { ...SAMPLE_MESSAGE, id: 'msg-manual-sent', from: 'support@example.com', text: 'Already sent from Gmail Drafts!' },
    ];
    const dedup = await capture((stdout, stderr) => gmailReply.main(
      ['msg-g4', '--use-draft', '--json'],
      { stdout, stderr, gmail, ledgerFile, now: () => NOW + 10_000 },
    ));
    assert.equal(dedup.code, 0, dedup.err);
    assert.equal(JSON.parse(dedup.out).resolution, 'sent_in_gmail');
  });
});
