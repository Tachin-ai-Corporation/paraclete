// Tests for roles/support-specialist/skills/support-triage/support-inbox.mjs: strictly read-only
// inbox scanning, thread-level unanswered vs colleague-replied vs reopened vs automated vs internal
// classification, aging/domain/topic summaries, snapshot status queries, and full thread views.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fakeDb } from '../../../../agent/services/ears/fake-db.mjs';
import { WORK_SCHEMA } from '../../../../../agent/work/work-schema.mjs';
import { validate } from '../../../../../agent/work/validate-schema.mjs';
import { createGmailClient } from '../../../../../agent/providers/workspace-gmail.mjs';
import { fakeGoogle, fakeTokens, INSTANCE, json, googleError } from '../../../../agent/providers/workspace-fakes.mjs';
import * as supportInbox from '../../../../../roles/support-specialist/skills/support-triage/support-inbox.mjs';
import { saveLedger } from '../../../../../roles/support-specialist/skills/support-triage/support-ledger.mjs';

const NOW = Date.parse('2026-11-30T18:00:00Z');
const scratch = () => mkdtempSync(join(tmpdir(), 'support-inbox-'));

function capture(fn) {
  let out = '';
  let err = '';
  const stdout = { write: (s) => { out += s; } };
  const stderr = { write: (s) => { err += s; } };
  return fn(stdout, stderr).then((code) => ({ code, out, err }));
}

function makeRawMsg({
  id,
  threadId,
  from,
  replyTo = '',
  to = 'support@example.com',
  subject = 'Help request',
  hoursAgo = 10,
  text = 'Body text',
  labelIds = ['INBOX'],
  autoSubmitted = '',
  precedence = '',
  listId = '',
  mailingList = '',
  xOriginalSender = '',
  listUnsubscribe = '',
  returnPath = '',
}) {
  const internalDate = String(NOW - hoursAgo * 3_600_000);
  const headers = [
    { name: 'From', value: from },
    { name: 'To', value: to },
    { name: 'Subject', value: subject },
    { name: 'Date', value: new Date(Number(internalDate)).toUTCString() },
  ];
  if (replyTo) headers.push({ name: 'Reply-To', value: replyTo });
  if (autoSubmitted) headers.push({ name: 'Auto-Submitted', value: autoSubmitted });
  if (precedence) headers.push({ name: 'Precedence', value: precedence });
  if (listId) headers.push({ name: 'List-Id', value: listId });
  if (mailingList) headers.push({ name: 'Mailing-list', value: mailingList });
  if (xOriginalSender) headers.push({ name: 'X-Original-Sender', value: xOriginalSender });
  if (listUnsubscribe) headers.push({ name: 'List-Unsubscribe', value: listUnsubscribe });
  if (returnPath) headers.push({ name: 'Return-Path', value: returnPath });
  return {
    id,
    threadId,
    labelIds,
    internalDate,
    snippet: text,
    payload: {
      mimeType: 'text/plain',
      headers,
      body: { data: Buffer.from(text, 'utf8').toString('base64url') },
    },
  };
}

describe('support-inbox', () => {
  test('--help prints usage and invalid flags exit 2', async () => {
    const help = await capture((stdout, stderr) => supportInbox.main(['--help'], { stdout, stderr }));
    assert.equal(help.code, 0);
    assert.match(help.out, /^Usage: support-inbox/);

    const missingSub = await capture((stdout, stderr) => supportInbox.main([], { stdout, stderr }));
    assert.equal(missingSub.code, 2);

    const badScan = await capture((stdout, stderr) => supportInbox.main(['scan', '--days', '0'], { stdout, stderr }));
    assert.equal(badScan.code, 2);

    const badThread = await capture((stdout, stderr) => supportInbox.main(['thread'], { stdout, stderr }));
    assert.equal(badThread.code, 2);

    const missingSnap = await capture((stdout, stderr) => supportInbox.main(['status'], {
      stdout,
      stderr,
      snapshotFile: join(scratch(), 'missing.json'),
    }));
    assert.equal(missingSnap.code, 1);
    assert.match(missingSnap.err, /run `support-inbox scan` first/);
  });

  test('scan classifies unanswered, colleague-replied, reopened, automated, internal, and ledger-linked threads read-only', async () => {
    const dir = scratch();
    const snapshotFile = join(dir, 'inbox-snapshot.json');
    const ledgerFile = join(dir, 'ledger.json');

    saveLedger(ledgerFile, {
      entries: {
        'm-pending': { messageId: 'm-pending', status: 'pending_review', updatedAt: '2026-11-30T16:00:00Z' },
        'm-ledger-sent': { messageId: 'm-ledger-sent', status: 'sent', updatedAt: '2026-11-30T16:00:00Z' },
        'm-ledger-skip': { messageId: 'm-ledger-skip', status: 'skipped', updatedAt: '2026-11-30T16:00:00Z' },
      },
    });

    const threadsData = {
      't-unanswered-old': [
        makeRawMsg({ id: 'm-old', threadId: 't-unanswered-old', from: 'Pat Customer <pat@example.org>', subject: 'SOC 2 access request', hoursAgo: 80, labelIds: ['INBOX', 'UNREAD'], text: 'Need latest SOC 2 report' }),
      ],
      't-colleague-replied': [
        makeRawMsg({ id: 'm-c1', threadId: 't-colleague-replied', from: 'Sam Buyer <sam@example.org>', subject: 'Re: SOC 2 access request', hoursAgo: 30, text: 'Question on NDA' }),
        makeRawMsg({ id: 'm-c2', threadId: 't-colleague-replied', from: 'Alex Staff <alex@example.com>', to: 'sam@example.org', subject: 'Re: SOC 2 access request', hoursAgo: 20, text: 'Sent NDA link over!' }),
      ],
      't-reopened': [
        makeRawMsg({ id: 'm-r1', threadId: 't-reopened', from: 'Dana Lee <dana@example.net>', subject: 'Login SSO issue', hoursAgo: 48, text: 'SAML error' }),
        makeRawMsg({ id: 'm-r2', threadId: 't-reopened', from: 'Support <support@example.com>', to: 'dana@example.net', subject: 'Re: Login SSO issue', hoursAgo: 24, text: 'Can you share IdP metadata?' }),
        makeRawMsg({ id: 'm-r3', threadId: 't-reopened', from: 'Dana Lee <dana@example.net>', subject: 'Re: Login SSO issue', hoursAgo: 10, text: 'Attached here, still failing' }),
      ],
      't-pending-review': [
        makeRawMsg({ id: 'm-pending', threadId: 't-pending-review', from: 'Chris <chris@example.org>', subject: 'Billing invoice question', hoursAgo: 2, text: 'Need copy of October invoice' }),
      ],
      't-automated': [
        makeRawMsg({ id: 'm-auto1', threadId: 't-automated', from: 'No Reply <noreply@example.net>', subject: 'Monthly digest', hoursAgo: 5, listUnsubscribe: '<mailto:unsub@example.net>' }),
        makeRawMsg({ id: 'm-auto2', threadId: 't-automated', from: 'mailer-daemon@example.net', subject: 'Delivery Status Notification', hoursAgo: 4, autoSubmitted: 'auto-replied', returnPath: '<>' }),
      ],
      't-internal': [
        makeRawMsg({ id: 'm-int1', threadId: 't-internal', from: 'Alex Staff <alex@example.com>', to: 'support@example.com', subject: 'Handoff notes', hoursAgo: 6, text: 'FYI weekend coverage' }),
      ],
      't-ledger-sent': [
        makeRawMsg({ id: 'm-ledger-sent', threadId: 't-ledger-sent', from: 'Jordan <jordan@example.org>', subject: 'API rate limit', hoursAgo: 15, text: 'What is our rate limit?' }),
      ],
      't-ledger-skip': [
        makeRawMsg({ id: 'm-ledger-skip', threadId: 't-ledger-skip', from: 'Promo <promo@example.net>', subject: 'SEO offer', hoursAgo: 12, text: 'Buy backlinks' }),
      ],
      't-webform-unanswered': [
        makeRawMsg({
          id: 'm-wf-1',
          threadId: 't-webform-unanswered',
          from: 'Support Relay <agent@example.com>',
          replyTo: 'Sara <sara@example.org>',
          subject: '[MEDIUM] External portal ticket',
          hoursAgo: 20,
          text: 'User cannot log in',
        }),
      ],
      't-webform-replied': [
        makeRawMsg({
          id: 'm-wfr-1',
          threadId: 't-webform-replied',
          from: 'agent@example.com',
          replyTo: 'Alicia <alicia@example.net>',
          subject: '[MEDIUM] Fax dashboard status',
          hoursAgo: 30,
          text: 'Discharge faxes question',
        }),
        makeRawMsg({
          id: 'm-wfr-2',
          threadId: 't-webform-replied',
          from: 'Support <support@example.com>',
          to: 'alicia@example.net',
          subject: 'Re: [MEDIUM] Fax dashboard status',
          hoursAgo: 18,
          text: 'Good morning Alicia, clarified!',
        }),
      ],
      't-webform-internal': [
        makeRawMsg({
          id: 'm-wfi-1',
          threadId: 't-webform-internal',
          from: 'agent@example.com',
          replyTo: 'alex@example.com',
          subject: '[HIGH] Internal QA ticket',
          hoursAgo: 14,
          text: 'Testing portal ticket',
        }),
      ],
    };

    const google = fakeGoogle([
      ['GET', '/gmail/v1/users/me/settings/sendAs', () => json({
        sendAs: [
          { sendAsEmail: 'agent@example.com', isPrimary: true, verificationStatus: 'accepted' },
          { sendAsEmail: 'support@example.com', isPrimary: false, verificationStatus: 'accepted' },
        ],
      })],
      ['GET', '/gmail/v1/users/me/threads', () => json({
        threads: Object.keys(threadsData).map((id) => ({ id })),
        resultSizeEstimate: Object.keys(threadsData).length,
      })],
      ['GET', /^\/gmail\/v1\/users\/me\/threads\/([^/]+)$/, (call, m) => json({
        id: m[1],
        messages: threadsData[m[1]],
      })],
    ]);
    const gmail = createGmailClient({ instance: INSTANCE, fetch: google.fetch, getDwdToken: fakeTokens() });

    const scanRes = await capture((stdout, stderr) => supportInbox.main(
      ['scan', '--intake', 'support@example.com', '--limit', '50', '--json'],
      { stdout, stderr, gmail, snapshotFile, ledgerFile, now: () => NOW },
    ));
    assert.equal(scanRes.code, 0, scanRes.err);

    // Strictly read-only: every Gmail API request used GET with gmail.readonly token.
    assert.ok(google.calls.length > 0);
    assert.ok(google.calls.every((c) => c.method === 'GET' && c.headers.Authorization === 'Bearer tok-gmail.readonly'));

    const snap = JSON.parse(scanRes.out);
    assert.equal(snap.mailbox, 'agent@example.com');
    assert.equal(snap.query, '(to:support@example.com OR cc:support@example.com OR list:support@example.com)');
    assert.equal(snap.omittedAutomated, 1);
    assert.deepEqual(snap.counts, {
      total: 11,
      unanswered: 4,
      reopened: 1,
      pendingReview: 1,
      replied: 3,
      skipped: 1,
      automated: 1,
      internal: 2,
    });
    assert.deepEqual(snap.aging, {
      under4h: 1,
      h4to24: 2,
      d1to3: 0,
      over3d: 1,
      oldestWaitingHours: 80,
    });

    // Automated noise is omitted from --json output by default (still counted & saved in snapshot).
    assert.equal(snap.threads.some((t) => t.state === 'automated'), false);

    // Unanswered threads are sorted longest waiting first.
    const unansweredIds = snap.threads.filter((t) => t.state === 'unanswered').map((t) => [t.threadId, t.reopened, t.pendingReview]);
    assert.deepEqual(unansweredIds, [
      ['t-unanswered-old', false, false],
      ['t-webform-unanswered', false, false],
      ['t-reopened', true, false],
      ['t-pending-review', false, true],
    ]);

    const byId = Object.fromEntries(snap.threads.map((t) => [t.threadId, t]));
    assert.equal(byId['t-colleague-replied'].state, 'replied');
    assert.equal(byId['t-colleague-replied'].teamReplyCount, 1);
    assert.equal(byId['t-webform-unanswered'].requesterEmail, 'sara@example.org');
    assert.equal(byId['t-webform-unanswered'].relayedBy, 'agent@example.com');
    assert.equal(byId['t-webform-replied'].state, 'replied');
    assert.equal(byId['t-webform-replied'].requesterEmail, 'alicia@example.net');
    assert.equal(byId['t-webform-internal'].state, 'internal');
    assert.equal(byId['t-ledger-sent'].state, 'replied');
    assert.equal(byId['t-ledger-skip'].state, 'skipped');
    assert.equal(byId['t-internal'].state, 'internal');

    assert.equal(snap.topicClusters[0].topic, 'SOC 2 access request');
    assert.equal(snap.topicClusters[0].threads, 2);
    assert.equal(snap.topicClusters[0].unanswered, 1);

    // Passing --include-automated returns automated threads in --json stdout too.
    const includeAutoRes = await capture((stdout, stderr) => supportInbox.main(
      ['scan', '--intake', 'support@example.com', '--limit', '50', '--include-automated', '--json'],
      { stdout, stderr, gmail, snapshotFile, ledgerFile, now: () => NOW },
    ));
    assert.equal(includeAutoRes.code, 0, includeAutoRes.err);
    const fullSnap = JSON.parse(includeAutoRes.out);
    assert.equal(fullSnap.threads.filter((t) => t.state === 'automated').length, 1);

    // `status --state unanswered` reads back from saved snapshot.
    const statusRes = await capture((stdout, stderr) => supportInbox.main(
      ['status', '--state', 'unanswered'],
      { stdout, stderr, snapshotFile },
    ));
    assert.equal(statusRes.code, 0, statusRes.err);
    assert.match(statusRes.out, /Threads \(unanswered, showing 4\)/);
    assert.match(statusRes.out, /UNANSWERED\/REOPENED/);
    assert.match(statusRes.out, /t-unanswered-old/);

    // `thread` resolves by message id fallback if given a Gmail message id and tags message roles.
    const threadGoogle = fakeGoogle([
      ['GET', '/gmail/v1/users/me/threads/m-r3', () => googleError(404, 'notFound', 'Not found')],
      ['GET', '/gmail/v1/users/me/messages/m-r3', () => json(threadsData['t-reopened'][2])],
      ['GET', '/gmail/v1/users/me/threads/t-reopened', () => json({ id: 't-reopened', messages: threadsData['t-reopened'] })],
    ]);
    const threadGmail = createGmailClient({ instance: INSTANCE, fetch: threadGoogle.fetch, getDwdToken: fakeTokens() });
    const threadRes = await capture((stdout, stderr) => supportInbox.main(
      ['thread', 'm-r3', '--intake', 'support@example.com'],
      { stdout, stderr, gmail: threadGmail, ledgerFile, now: () => NOW },
    ));
    assert.equal(threadRes.code, 0, threadRes.err);
    assert.match(threadRes.out, /Thread t-reopened: .*state=unanswered \(reopened\)/);
    assert.match(threadRes.out, /=== Message 1\/3 \[EXTERNAL\] ===/);
    assert.match(threadRes.out, /=== Message 2\/3 \[OUR TEAM\] ===/);
    assert.match(threadRes.out, /=== Message 3\/3 \[EXTERNAL\] ===/);
  });

  test('--our-domain keeps primary agent domain and post queues a valid Chat briefing envelope', async () => {
    const dir = scratch();
    const snapshotFile = join(dir, 'inbox-snapshot.json');
    const ledgerFile = join(dir, 'ledger.json');
    const threadsData = {
      't-primary-team': [
        makeRawMsg({ id: 'm-p1', threadId: 't-primary-team', from: 'Primary Staff <sam@example.com>', subject: 'Internal ping', hoursAgo: 3 }),
      ],
      't-secondary-team': [
        makeRawMsg({ id: 'm-s1', threadId: 't-secondary-team', from: 'Sister Co <alex@example.net>', subject: 'Secondary domain note', hoursAgo: 2 }),
      ],
      't-customer': [
        makeRawMsg({ id: 'm-ext1', threadId: 't-customer', from: 'Customer <pat@example.org>', subject: 'Need help', hoursAgo: 1 }),
      ],
    };
    const google = fakeGoogle([
      ['GET', '/gmail/v1/users/me/threads', () => json({ threads: Object.keys(threadsData).map((id) => ({ id })), resultSizeEstimate: 3 })],
      ['GET', /^\/gmail\/v1\/users\/me\/threads\/([^/]+)$/, (call, m) => json({ id: m[1], messages: threadsData[m[1]] })],
    ]);
    const gmail = createGmailClient({ instance: INSTANCE, fetch: google.fetch, getDwdToken: fakeTokens() });

    const scanRes = await capture((stdout, stderr) => supportInbox.main(
      ['scan', '--our-domain', 'example.net', '--json'],
      { stdout, stderr, gmail, snapshotFile, ledgerFile, now: () => NOW },
    ));
    assert.equal(scanRes.code, 0, scanRes.err);
    const snap = JSON.parse(scanRes.out);
    assert.equal(snap.ourDomains.includes('example.com'), true);
    assert.equal(snap.ourDomains.includes('example.net'), true);
    assert.equal(snap.counts.internal, 2);
    assert.equal(snap.counts.unanswered, 1);

    const db = fakeDb();
    const postRes = await capture((stdout, stderr) => supportInbox.main(
      ['post', '--space', 'AAA', '--thread', 'spaces/AAA/threads/t1', '--title', 'Backlog briefing', '--stdin', '--json'],
      { stdout, stderr, db, workCollection: 'work', stdinText: 'Setup complete; 1 open ticket.', now: () => NOW },
    ));
    assert.equal(postRes.code, 0, postRes.err);
    const postOut = JSON.parse(postRes.out);
    assert.equal(postOut.workId, `w-inbox-post-${NOW}`);
    assert.equal(postOut.space, 'spaces/AAA');
    assert.equal(postOut.thread, 'spaces/AAA/threads/t1');

    const env = db.get(`work/w-inbox-post-${NOW}`);
    assert.equal(validate(WORK_SCHEMA, env).valid, true);
    assert.equal(env.delivery_status, 'pending');
    assert.deepEqual(env.delivery_address, { channel: 'gchat', space: 'spaces/AAA', thread: 'spaces/AAA/threads/t1' });
    assert.equal(env.source_meta.notification_type, 'inbox_update');
    assert.equal(env.source_meta.preformatted, true);
    assert.equal(env.output, 'Setup complete; 1 open ticket.');
  });

  test('Google Group Each email deliveries classify external customers properly and SENT-only intake scans warn cleanly', async () => {
    const dir = scratch();
    const threadsData = {
      't-group-direct': [
        makeRawMsg({
          id: 'm-gd1',
          threadId: 't-group-direct',
          from: 'Clinic User <clinic@example.org>',
          to: 'support@example.com',
          subject: 'Patient access help',
          hoursAgo: 3,
          precedence: 'list',
          listId: '<support.example.com>',
          mailingList: 'list support@example.com; contact support+owners@example.com',
          listUnsubscribe: '<mailto:unsub@example.net>',
        }),
      ],
      't-group-dmarc': [
        makeRawMsg({
          id: 'm-gd2',
          threadId: 't-group-dmarc',
          from: "'Pat External' via Support <support@example.com>",
          replyTo: 'support@example.com',
          to: 'support@example.com',
          xOriginalSender: 'pat@example.net',
          subject: 'NPI onboarding question',
          hoursAgo: 2,
          precedence: 'list',
          listId: '<support.example.com>',
          mailingList: 'list support@example.com; contact support+owners@example.com',
        }),
      ],
    };
    const google = fakeGoogle([
      ['GET', '/gmail/v1/users/me/settings/sendAs', () => json({
        sendAs: [
          { sendAsEmail: 'agent@example.com', isPrimary: true, verificationStatus: 'accepted' },
          { sendAsEmail: 'support@example.com', isPrimary: false, verificationStatus: 'accepted' },
        ],
      })],
      ['GET', '/gmail/v1/users/me/threads', () => json({ threads: Object.keys(threadsData).map((id) => ({ id })), resultSizeEstimate: 2 })],
      ['GET', /^\/gmail\/v1\/users\/me\/threads\/([^/]+)$/, (call, m) => json({ id: m[1], messages: threadsData[m[1]] })],
    ]);
    const gmail = createGmailClient({ instance: INSTANCE, fetch: google.fetch, getDwdToken: fakeTokens() });

    const groupScan = await capture((stdout, stderr) => supportInbox.main(
      ['scan', '--intake', 'support@example.com', '--json'],
      { stdout, stderr, gmail, snapshotFile: join(dir, 'snap1.json'), ledgerFile: join(dir, 'ledger.json'), now: () => NOW },
    ));
    assert.equal(groupScan.code, 0, groupScan.err);
    const parsed = JSON.parse(groupScan.out);
    assert.deepEqual(parsed.warnings, []);
    assert.equal(parsed.counts.unanswered, 2);
    assert.equal(parsed.counts.automated, 0);
    const byId = Object.fromEntries(parsed.threads.map((t) => [t.threadId, t]));
    assert.equal(byId['t-group-direct'].requesterEmail, 'clinic@example.org');
    assert.equal(byId['t-group-direct'].groupDelivered, true);
    assert.equal(byId['t-group-dmarc'].requesterEmail, 'pat@example.net');
    assert.equal(byId['t-group-dmarc'].requesterName, 'Pat External');

    // SENT-only scan emits an actionable Each email warning.
    const sentOnlyThreads = {
      't-sent-only': [
        makeRawMsg({
          id: 'm-so1',
          threadId: 't-sent-only',
          from: 'agent@example.com',
          replyTo: 'customer@example.org',
          to: 'support@example.com',
          labelIds: ['SENT'],
          hoursAgo: 4,
        }),
      ],
    };
    const sentOnlyGoogle = fakeGoogle([
      ['GET', '/gmail/v1/users/me/threads', () => json({ threads: [{ id: 't-sent-only' }], resultSizeEstimate: 1 })],
      ['GET', /^\/gmail\/v1\/users\/me\/threads\/t-sent-only$/, () => json({ id: 't-sent-only', messages: sentOnlyThreads['t-sent-only'] })],
    ]);
    const sentOnlyGmail = createGmailClient({ instance: INSTANCE, fetch: sentOnlyGoogle.fetch, getDwdToken: fakeTokens() });
    const sentScan = await capture((stdout, stderr) => supportInbox.main(
      ['scan', '--intake', 'support@example.com', '--json'],
      { stdout, stderr, gmail: sentOnlyGmail, snapshotFile: join(dir, 'snap2.json'), ledgerFile: join(dir, 'ledger.json'), now: () => NOW },
    ));
    assert.equal(sentScan.code, 0, sentScan.err);
    const sentParsed = JSON.parse(sentScan.out);
    assert.equal(sentParsed.threads[0].sentOnly, true);
    assert.equal(sentParsed.warnings.length, 1);
    assert.match(sentParsed.warnings[0], /SENT folder/);
    assert.match(sentParsed.warnings[0], /Each email/);
  });

  test('classifies DMARC-rewritten voicemail relays as unanswered external callback work while keeping missed calls automated', async () => {
    const dir = scratch();
    const threadsData = {
      't-voicemail': [
        makeRawMsg({
          id: 'm-vm-1',
          threadId: 't-voicemail',
          from: "'Google Voice' via support <support@example.com>",
          to: 'staff@example.com',
          xOriginalSender: 'voice-noreply@example.net',
          subject: 'New voicemail from (555) 234-5678',
          hoursAgo: 1,
          text: 'Transcript: Hi, please call me back about my lab kit.',
          precedence: 'list',
          listId: '<support.example.com>',
          mailingList: 'list support@example.com; contact support+owners@example.com',
        }),
      ],
      't-missed': [
        makeRawMsg({
          id: 'm-miss-1',
          threadId: 't-missed',
          from: "'Google Voice' via support <support@example.com>",
          to: 'staff@example.com',
          xOriginalSender: 'voice-noreply@example.net',
          subject: 'New missed call from (555) 123-4567.',
          hoursAgo: 1,
          text: 'You missed a call from (555) 123-4567.',
          precedence: 'list',
          listId: '<support.example.com>',
          mailingList: 'list support@example.com; contact support+owners@example.com',
        }),
      ],
    };
    const google = fakeGoogle([
      ['GET', '/gmail/v1/users/me/settings/sendAs', () => json({
        sendAs: [
          { sendAsEmail: 'agent@example.com', isPrimary: true, verificationStatus: 'accepted' },
          { sendAsEmail: 'support@example.com', isPrimary: false, verificationStatus: 'accepted' },
        ],
      })],
      ['GET', '/gmail/v1/users/me/threads', () => json({ threads: Object.keys(threadsData).map((id) => ({ id })), resultSizeEstimate: 2 })],
      ['GET', /^\/gmail\/v1\/users\/me\/threads\/([^/]+)$/, (call, m) => json({ id: m[1], messages: threadsData[m[1]] })],
    ]);
    const gmail = createGmailClient({ instance: INSTANCE, fetch: google.fetch, getDwdToken: fakeTokens() });

    const scan = await capture((stdout, stderr) => supportInbox.main(
      ['scan', '--intake', 'support@example.com', '--include-automated', '--json'],
      { stdout, stderr, gmail, snapshotFile: join(dir, 'snap-vm.json'), ledgerFile: join(dir, 'ledger.json'), now: () => NOW },
    ));
    assert.equal(scan.code, 0, scan.err);
    const out = JSON.parse(scan.out);
    const byId = Object.fromEntries(out.threads.map((t) => [t.threadId, t]));
    assert.equal(byId['t-voicemail'].state, 'unanswered');
    assert.equal(byId['t-voicemail'].requesterEmail, 'voice-noreply@example.net');
    assert.equal(byId['t-missed'].state, 'automated');
  });
});
