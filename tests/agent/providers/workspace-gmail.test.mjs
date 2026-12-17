// Tests for agent/providers/workspace-gmail.mjs: search pages up to the limit and reads each match's
// headers; a message is read as text (the plain part, else the HTML part turned into text, in its
// charset), attachments are numbered and fetched; a thread comes oldest first; read calls use the
// gmail.readonly token while sendReply builds a threaded RFC 2822 message and posts with gmail.send.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createGmailClient, parseMessage, summarizeMessage, htmlToText, decodeEntities, extractEmailAddress,
  encodeHeaderValue, buildReplyMime, buildForwardMime, sanitizeMimeFilename, sharedMailboxDraftUrl,
  sharedMailboxThreadUrl, queryIncludesSpamTrash, isGroupDelivery, resolveReplyRecipient,
} from '../../../agent/providers/workspace-gmail.mjs';
import { INSTANCE, json, googleError, fakeTokens, fakeGoogle } from './workspace-fakes.mjs';

const b64 = (text, encoding = 'utf8') => Buffer.from(text, encoding).toString('base64url');
const client = (google) => createGmailClient({ instance: INSTANCE, fetch: google.fetch, getDwdToken: fakeTokens() });

const MESSAGE = {
  id: 'm1', threadId: 't1', labelIds: ['INBOX', 'UNREAD'], internalDate: '1792419120000', snippet: 'Here&#39;s the plan',
  payload: {
    mimeType: 'multipart/mixed',
    headers: [
      { name: 'From', value: 'Pat Example <pat@example.com>' }, { name: 'To', value: 'agent@example.com' },
      { name: 'Reply-To', value: 'reply@example.com' },
      { name: 'Subject', value: 'Q3 plan' }, { name: 'Date', value: 'Mon, 19 Oct 2026 09:12:00 -0500' },
      { name: 'Message-ID', value: '<msg-1@example.com>' },
      { name: 'References', value: '<msg-0@example.com>' },
      { name: 'List-Id', value: '<list.example.com>' },
      { name: 'List-Unsubscribe', value: '<mailto:unsub@example.com>' },
      { name: 'Return-Path', value: '<pat@example.com>' },
    ],
    parts: [
      {
        mimeType: 'multipart/alternative',
        parts: [
          { partId: '0.0', mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset="UTF-8"' }], body: { data: b64('Hi,\r\nHere’s the plan.\r\n') } },
          { partId: '0.1', mimeType: 'text/html', body: { data: b64('<p>Hi,</p><p>Here’s the plan.</p>') } },
        ],
      },
      { partId: '1', mimeType: 'application/pdf', filename: 'plan.pdf', headers: [{ name: 'Content-Disposition', value: 'attachment; filename="plan.pdf"' }], body: { attachmentId: 'att-1', size: 2048 } },
      { partId: '2', mimeType: 'image/png', filename: 'logo.png', headers: [{ name: 'Content-Disposition', value: 'inline' }], body: { data: b64('png-bytes'), size: 9 } },
    ],
  },
};

describe('reading a message', () => {
  test('headers, the plain text part, and attachments numbered in order', () => {
    const m = parseMessage(MESSAGE);
    assert.equal(m.from, 'Pat Example <pat@example.com>');
    assert.equal(m.replyTo, 'reply@example.com');
    assert.equal(m.internalDate, 1792419120000);
    assert.equal(m.listId, '<list.example.com>');
    assert.equal(m.listUnsubscribe, '<mailto:unsub@example.com>');
    assert.equal(m.returnPath, '<pat@example.com>');
    assert.equal(m.messageIdHeader, '<msg-1@example.com>');
    assert.equal(m.references, '<msg-0@example.com>');
    assert.equal(m.subject, 'Q3 plan');
    assert.equal(m.snippet, "Here's the plan");
    assert.equal(m.text, 'Hi,\nHere’s the plan.');
    assert.equal(m.html, false);
    assert.deepEqual(m.attachments.map((a) => [a.index, a.filename, a.mimeType, a.size, a.attachmentId, a.inline]), [
      [1, 'plan.pdf', 'application/pdf', 2048, 'att-1', false],
      [2, 'logo.png', 'image/png', 9, null, true],
    ]);
  });

  test('an HTML-only message is turned into text; a declared charset is honored', () => {
    const html = parseMessage({ id: 'm2', payload: { mimeType: 'text/html', body: { data: b64('<html><head><style>p{}</style></head><body><h1>Agenda</h1><ul><li>One &amp; two</li><li><a href="https://example.com/doc">the doc</a></li></ul><p>Bye<br>Pat</p></body></html>') } } });
    assert.equal(html.html, true);
    assert.equal(html.text, 'Agenda\n\n- One & two\n- the doc (https://example.com/doc)\n\nBye\nPat');
    const latin = parseMessage({ id: 'm3', payload: { mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset=ISO-8859-1' }], body: { data: b64('café', 'latin1') } } });
    assert.equal(latin.text, 'café');
  });

  test('htmlToText and entities on their own', () => {
    assert.equal(htmlToText('<script>x()</script><div>A</div><div>B &nbsp; C</div><!-- note -->'), 'A\nB C');
    assert.equal(htmlToText('<a href="mailto:pat@example.com">Pat</a>'), 'Pat');
    assert.equal(decodeEntities('&lt;b&gt; &#x41;&#66; &mdash; &unknown;'), '<b> AB — &unknown;');
  });
});

describe('the mailbox', () => {
  test('search lists matching ids, then reads each one\'s headers, read only', async () => {
    const google = fakeGoogle([
      ['GET', '/gmail/v1/users/me/messages', (call) => (call.params.get('pageToken')
        ? json({ messages: [{ id: 'm3' }], resultSizeEstimate: 3 })
        : json({ messages: [{ id: 'm1' }, { id: 'm2' }], nextPageToken: 'n2', resultSizeEstimate: 3 }))],
      ['GET', /^\/gmail\/v1\/users\/me\/messages\/(m\d)$/, (call, m) => json({ ...MESSAGE, id: m[1], payload: { headers: MESSAGE.payload.headers } })],
    ]);
    const found = await client(google).search({ query: 'from:pat@example.com newer_than:7d', limit: 3 });
    assert.deepEqual(found.messages.map((m) => [m.id, m.subject, m.from]), [['m1', 'Q3 plan', 'Pat Example <pat@example.com>'], ['m2', 'Q3 plan', 'Pat Example <pat@example.com>'], ['m3', 'Q3 plan', 'Pat Example <pat@example.com>']]);
    assert.equal(found.capped, false);
    assert.equal(found.estimate, 3);
    assert.equal(google.calls[0].url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages?q=from%3Apat%40example.com+newer_than%3A7d&maxResults=3');
    const meta = google.calls.find((c) => c.path.endsWith('/m1'));
    assert.equal(meta.url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/m1?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=Delivered-To&metadataHeaders=List-Id&metadataHeaders=Mailing-list');
    assert.ok(google.calls.every((c) => c.method === 'GET' && c.headers.Authorization === 'Bearer tok-gmail.readonly'));
  });

  test('search and listThreads set includeSpamTrash for in:anywhere/spam/trash and summarizeMessage exposes delivery headers', async () => {
    assert.equal(queryIncludesSpamTrash('to:support@example.com in:anywhere'), true);
    assert.equal(queryIncludesSpamTrash('label:spam'), true);
    assert.equal(queryIncludesSpamTrash('in:trash newer_than:7d'), true);
    assert.equal(queryIncludesSpamTrash('in:inbox'), false);

    const groupRaw = {
      ...MESSAGE,
      id: 'm-grp',
      payload: {
        ...MESSAGE.payload,
        headers: [
          ...MESSAGE.payload.headers,
          { name: 'Delivered-To', value: 'agent@example.com' },
          { name: 'Mailing-list', value: 'list support@example.com; contact support+owners@example.com' },
          { name: 'X-Original-Sender', value: 'pat@example.org' },
          { name: 'Authentication-Results', value: 'mx.google.com; arc=pass; spf=pass; dmarc=fail' },
          { name: 'ARC-Authentication-Results', value: 'i=1; mx.google.com; dkim=pass header.i=@example.org' },
        ],
      },
    };
    const parsed = parseMessage(groupRaw);
    assert.equal(parsed.deliveredTo, 'agent@example.com');
    assert.equal(parsed.mailingList, 'list support@example.com; contact support+owners@example.com');
    assert.equal(parsed.authenticationResults, 'mx.google.com; arc=pass; spf=pass; dmarc=fail');
    assert.deepEqual(parsed.arcAuthenticationResults, ['i=1; mx.google.com; dkim=pass header.i=@example.org']);
    assert.equal(parsed.xOriginalSender, 'pat@example.org');

    const summary = summarizeMessage(groupRaw);
    assert.equal(summary.deliveredTo, 'agent@example.com');
    assert.equal(summary.listId, '<list.example.com>');
    assert.equal(summary.mailingList, 'list support@example.com; contact support+owners@example.com');

    assert.equal(isGroupDelivery(parsed, ['support@example.com']), true);
    assert.equal(isGroupDelivery(parsed, [], ['example.com']), true);
    assert.equal(isGroupDelivery(parsed, ['other@example.net'], ['example.net']), false);

    const google = fakeGoogle([
      ['GET', '/gmail/v1/users/me/messages', () => json({ messages: [{ id: 'm-grp' }] })],
      ['GET', '/gmail/v1/users/me/messages/m-grp', () => json(groupRaw)],
      ['GET', '/gmail/v1/users/me/threads', () => json({ threads: [{ id: 't1' }] })],
      ['GET', '/gmail/v1/users/me/threads/t1', () => json({ id: 't1', messages: [groupRaw] })],
    ]);
    const g = client(google);
    await g.search({ query: 'to:support@example.com in:anywhere', limit: 5 });
    assert.equal(google.calls[0].params.get('includeSpamTrash'), 'true');
    await g.listThreads({ query: 'in:spam', limit: 5 });
    assert.equal(google.calls[2].params.get('includeSpamTrash'), 'true');
  });

  test('search says when more match than the limit', async () => {
    const google = fakeGoogle([
      ['GET', '/gmail/v1/users/me/messages', () => json({ messages: [{ id: 'm1' }], nextPageToken: 'more', resultSizeEstimate: 40 })],
      ['GET', /messages\/m1$/, () => json({ id: 'm1', payload: { headers: [] } })],
    ]);
    const found = await client(google).search({ query: 'in:inbox', limit: 1 });
    assert.equal(found.capped, true);
    assert.equal(found.estimate, 40);
  });

  test('a message, a thread and an attachment', async () => {
    const google = fakeGoogle([
      ['GET', '/gmail/v1/users/me/messages/m1', () => json(MESSAGE)],
      ['GET', '/gmail/v1/users/me/threads/t1', () => json({ id: 't1', messages: [MESSAGE, { ...MESSAGE, id: 'm9' }] })],
      ['GET', '/gmail/v1/users/me/messages/m1/attachments/att-1', () => json({ size: 3, data: b64('pdf') })],
    ]);
    const gmail = client(google);
    const m = await gmail.getMessage('m1');
    assert.equal(google.calls[0].params.get('format'), 'full');
    assert.equal((await gmail.getAttachment('m1', m.attachments[0])).toString(), 'pdf');
    assert.equal((await gmail.getAttachment('m1', m.attachments[1])).toString(), 'png-bytes', 'a small attachment comes inside the message');
    const thread = await gmail.getThread('t1');
    assert.deepEqual(thread.messages.map((x) => x.id), ['m1', 'm9']);
  });

  test('listThreads pages through matching thread ids and fetches full threads read only', async () => {
    const google = fakeGoogle([
      ['GET', '/gmail/v1/users/me/threads', (call) => (call.params.get('pageToken')
        ? json({ threads: [{ id: 't2' }], nextPageToken: 'extra', resultSizeEstimate: 5 })
        : json({ threads: [{ id: 't1' }], nextPageToken: 'p2', resultSizeEstimate: 5 }))],
      ['GET', /^\/gmail\/v1\/users\/me\/threads\/(t\d)$/, (call, m) => json({
        id: m[1],
        messages: [{ ...MESSAGE, id: `m-${m[1]}`, threadId: m[1] }],
      })],
    ]);
    const listed = await client(google).listThreads({ query: 'to:support@example.com', limit: 2 });
    assert.equal(listed.threads.length, 2);
    assert.deepEqual(listed.threads.map((t) => [t.id, t.messages[0].id]), [['t1', 'm-t1'], ['t2', 'm-t2']]);
    assert.equal(listed.capped, true);
    assert.equal(listed.estimate, 5);
    assert.equal(google.calls[0].params.get('q'), 'to:support@example.com');
    assert.equal(google.calls[0].params.get('maxResults'), '2');
    assert.ok(google.calls.every((c) => c.method === 'GET' && c.headers.Authorization === 'Bearer tok-gmail.readonly'));
  });

  test('a wrong id says the message is not in the mailbox, not that it is unshared', async () => {
    const google = fakeGoogle([['GET', /messages\/nope$/, () => googleError(404, 'notFound', 'Requested entity was not found.')]]);
    await assert.rejects(client(google).getMessage('nope'), (err) => err.kind === 'not_found'
      && /^There is no message nope in the mailbox of agent@example\.com: .*gmail-search/.test(err.message));
  });
});

describe('sending threaded replies', () => {
  test('extractEmailAddress, encodeHeaderValue and buildReplyMime produce RFC 2822 headers and UTF-8 body', () => {
    assert.equal(extractEmailAddress('Pat Example <Pat@Example.COM>'), 'pat@example.com');
    assert.equal(extractEmailAddress('pat@example.com'), 'pat@example.com');
    assert.throws(() => encodeHeaderValue('ok\r\nBcc: evil@example.com'), /line breaks/);
    const encodedAddr = encodeHeaderValue('Zoë <zoe@example.com>');
    assert.ok(encodedAddr.startsWith('=?UTF-8?B?') && encodedAddr.endsWith('<zoe@example.com>'));

    const original = parseMessage(MESSAGE);
    const built = buildReplyMime({
      original,
      from: 'Support <support@example.com>',
      body: 'Thanks — we have received your request.',
    });
    assert.equal(built.to, 'reply@example.com', 'prefers Reply-To over From');
    assert.equal(built.subject, 'Re: Q3 plan');
    assert.equal(built.references, '<msg-0@example.com> <msg-1@example.com>');
    assert.match(built.mime, /^From: Support <support@example\.com>\r\nTo: reply@example\.com\r\nSubject: Re: Q3 plan\r\nIn-Reply-To: <msg-1@example\.com>\r\nReferences: <msg-0@example\.com> <msg-1@example\.com>\r\n/m);
    const decoded = Buffer.from(built.raw, 'base64url').toString('utf8');
    assert.equal(decoded, built.mime);

    const noDupRe = buildReplyMime({ original: { ...original, subject: 'Re: Already prefixed' }, body: 'Noted.' });
    assert.equal(noDupRe.subject, 'Re: Already prefixed');

    // Google Group Reply-To skipped in favor of From, and DMARC From rewrite unwrapped via X-Original-Sender.
    const groupMsg = {
      ...original,
      from: 'Customer <cust@example.net>',
      replyTo: 'support@example.com',
      listId: '<support.example.com>',
      mailingList: 'list support@example.com; contact support+owners@example.com',
    };
    assert.equal(resolveReplyRecipient(groupMsg, { from: 'support@example.com' }), 'Customer <cust@example.net>');
    const dmarcMsg = {
      ...original,
      from: "'Customer' via Support <support@example.com>",
      replyTo: 'support@example.com',
      xOriginalSender: 'cust@example.net',
      listId: '<support.example.com>',
      mailingList: 'list support@example.com; contact support+owners@example.com',
    };
    assert.equal(resolveReplyRecipient(dmarcMsg, { from: 'support@example.com' }), 'cust@example.net');
  });

  test('sendReply reads with gmail.readonly and posts to messages/send with gmail.send', async () => {
    const google = fakeGoogle([
      ['GET', '/gmail/v1/users/me/messages/m1', () => json(MESSAGE)],
      ['POST', '/gmail/v1/users/me/messages/send', () => json({ id: 'sent-1', threadId: 't1', labelIds: ['SENT'] })],
    ]);
    const sent = await client(google).sendReply({
      messageId: 'm1',
      from: 'support@example.com',
      body: 'Hello Pat,\nYour ticket is resolved.',
    });
    assert.deepEqual(sent, {
      id: 'sent-1',
      threadId: 't1',
      labelIds: ['SENT'],
      to: 'reply@example.com',
      from: 'support@example.com',
      cc: '',
      subject: 'Re: Q3 plan',
      inReplyTo: '<msg-1@example.com>',
    });
    assert.equal(google.calls[0].headers.Authorization, 'Bearer tok-gmail.readonly');
    assert.equal(google.calls[1].headers.Authorization, 'Bearer tok-gmail.send');
    assert.equal(google.calls[1].json().threadId, 't1');
    const rawMime = Buffer.from(google.calls[1].json().raw, 'base64url').toString('utf8');
    assert.match(rawMime, /^From: support@example\.com/m);
  });

  test('sharedMailbox URLs, threaded drafts (create/update/send/delete), and shared mailbox access calls use expected scopes', async () => {
    assert.equal(sharedMailboxDraftUrl('Agent@Example.com', 't1'), 'https://mail.google.com/mail/b/agent%40example.com/u/0/#drafts/t1');
    assert.equal(sharedMailboxDraftUrl('Agent@Example.com'), 'https://mail.google.com/mail/b/agent%40example.com/u/0/#drafts');
    assert.equal(sharedMailboxThreadUrl('agent@example.com', 't1'), 'https://mail.google.com/mail/b/agent%40example.com/u/0/#all/t1');

    const google = fakeGoogle([
      ['GET', '/gmail/v1/users/me/drafts', () => json({ drafts: [{ id: 'r-1' }], resultSizeEstimate: 1 })],
      ['GET', '/gmail/v1/users/me/messages/m1', () => json(MESSAGE)],
      ['POST', '/gmail/v1/users/me/drafts', () => json({ id: 'd-1', message: { id: 'dm-1', threadId: 't1' } })],
      ['PUT', '/gmail/v1/users/me/drafts/d-1', () => json({ id: 'd-1', message: { id: 'dm-2', threadId: 't1' } })],
      ['GET', '/gmail/v1/users/me/drafts/d-1', () => json({ id: 'd-1', message: { id: 'dm-2', threadId: 't1', payload: { mimeType: 'text/plain', headers: [], body: { data: b64('Edited in Gmail') } } } })],
      ['POST', '/gmail/v1/users/me/drafts/send', () => json({ id: 'sent-2', threadId: 't1', labelIds: ['SENT'] })],
      ['DELETE', '/gmail/v1/users/me/drafts/d-1', () => new Response(null, { status: 204 })],
      ['GET', '/gmail/v1/users/me/settings/delegates', () => json({ delegates: [{ delegateEmail: 'Staff@Example.com', verificationStatus: 'accepted' }] })],
      ['POST', '/gmail/v1/users/me/settings/delegates', () => json({ delegateEmail: 'two@example.com', verificationStatus: 'accepted' })],
      ['DELETE', '/gmail/v1/users/me/settings/delegates/two%40example.com', () => new Response(null, { status: 204 })],
    ]);
    const g = client(google);

    const listed = await g.listDrafts({ checkComposeScope: true });
    assert.equal(listed.drafts.length, 1);
    assert.equal(google.calls[0].headers.Authorization, 'Bearer tok-gmail.compose');

    const created = await g.createReplyDraft({ messageId: 'm1', from: 'support@example.com', body: 'First draft' });
    assert.equal(created.id, 'd-1');
    assert.equal(created.draftUrl, 'https://mail.google.com/mail/b/agent%40example.com/u/0/#drafts/t1');

    const updated = await g.updateReplyDraft('d-1', { messageId: 'm1', from: 'support@example.com', body: 'Second draft' });
    assert.equal(updated.messageId, 'dm-2');

    const fetched = await g.getDraft('d-1');
    assert.equal(fetched.message.text, 'Edited in Gmail');

    const sentDraft = await g.sendDraft('d-1');
    assert.equal(sentDraft.id, 'sent-2');

    await g.deleteDraft('d-1');

    const access = await g.listMailboxAccess();
    assert.deepEqual(access.users, [{ email: 'staff@example.com', verificationStatus: 'accepted' }]);
    await g.grantMailboxAccess('two@example.com');
    await g.revokeMailboxAccess('two@example.com');
  });

  test('buildForwardMime builds plain and multipart/mixed attachment forwards without external thread leakage', async () => {
    const parsed = parseMessage({
      ...MESSAGE,
      payload: {
        ...MESSAGE.payload,
        headers: [
          { name: 'From', value: "'Vendor No-Reply' via support <support@example.com>" },
          { name: 'To', value: 'support@example.com' },
          { name: 'Reply-To', value: 'billing-noreply@example.org' },
          { name: 'X-Original-Sender', value: 'billing-noreply@example.org' },
          { name: 'Subject', value: 'Purchase Order PO-100' },
          { name: 'Date', value: 'Tue, 8 Dec 2026 21:11:29 +0000' },
          { name: 'Message-ID', value: '<po-100@example.org>' },
          { name: 'References', value: '<ref-0@example.org>' },
        ],
      },
    });

    const plain = buildForwardMime({
      original: parsed,
      to: 'finance@example.com',
      from: 'support@example.com',
      note: 'Routing PO to Finance.',
    });
    assert.equal(plain.subject, 'Fwd: Purchase Order PO-100');
    assert.equal(plain.attachmentCount, 0);
    assert.doesNotMatch(plain.mime, /^In-Reply-To:/m);
    assert.doesNotMatch(plain.mime, /^References:/m);
    assert.match(plain.mime, /^From: support@example\.com\r\nTo: finance@example\.com\r\nSubject: Fwd: Purchase Order PO-100\r\n/m);

    const pdfBytes = Buffer.from('%PDF-1.4\nSample invoice content\n%%EOF', 'utf8');
    const logoBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const cleanName = sanitizeMimeFilename('Invoice "1218"\r\n.pdf');
    assert.equal(cleanName.asciiName, 'Invoice 1218 .pdf');

    const withAtts = buildForwardMime({
      original: parsed,
      attachments: [
        { filename: 'Invoice1218.pdf', mimeType: 'application/pdf', bytes: pdfBytes },
        { filename: 'Logo.jpg', mimeType: 'image/jpeg', bytes: logoBytes },
      ],
      to: 'finance@example.com',
      from: 'support@example.com',
      note: 'Routing PO + PDF attachments.',
      boundary: 'test_boundary_123',
    });
    assert.equal(withAtts.attachmentCount, 2);
    assert.match(withAtts.mime, /Content-Type: multipart\/mixed; boundary="test_boundary_123"/);
    assert.match(withAtts.mime, /Content-Disposition: attachment; filename="Invoice1218\.pdf"/);
    assert.match(withAtts.mime, /Content-Disposition: attachment; filename="Logo\.jpg"/);
    assert.equal(withAtts.mime.includes(pdfBytes.toString('base64')), true);
    assert.equal(withAtts.mime.includes(logoBytes.toString('base64')), true);

    assert.throws(() => buildForwardMime({
      original: parsed,
      attachments: [{ filename: 'huge.bin', mimeType: 'application/octet-stream', bytes: Buffer.alloc(21 * 1024 * 1024) }],
      to: 'finance@example.com',
    }), /20 MiB/);
  });

  test('forwardMessage fetches message and external attachments and posts standalone raw message via gmail.send', async () => {
    const pdfPayload = Buffer.from('%PDF-1.4\nPO-101\n%%EOF', 'utf8');
    const google = fakeGoogle([
      ['GET', '/gmail/v1/users/me/messages/m1', () => json(MESSAGE)],
      ['GET', '/gmail/v1/users/me/messages/m1/attachments/att-1', () => json({ data: pdfPayload.toString('base64url'), size: pdfPayload.length })],
      ['POST', '/gmail/v1/users/me/messages/send', () => json({ id: 'fwd-1', threadId: 'th-fwd-1', labelIds: ['SENT'] })],
    ]);
    const sent = await client(google).forwardMessage({
      messageId: 'm1',
      to: 'finance@example.com',
      from: 'support@example.com',
      note: 'Internal finance routing.',
    });
    assert.equal(sent.id, 'fwd-1');
    assert.equal(sent.threadId, 'th-fwd-1');
    assert.equal(sent.to, 'finance@example.com');
    assert.equal(sent.from, 'support@example.com');
    assert.equal(sent.subject, 'Fwd: Q3 plan');
    assert.equal(sent.attachmentCount, 2);
    assert.deepEqual(sent.attachments.map((a) => [a.filename, a.mimeType, a.size]), [
      ['plan.pdf', 'application/pdf', pdfPayload.length],
      ['logo.png', 'image/png', 9],
    ]);

    const postCall = google.calls.find((c) => c.method === 'POST');
    assert.equal(postCall.headers.Authorization, 'Bearer tok-gmail.send');
    const postBody = postCall.json();
    assert.equal(postBody.threadId, undefined, 'forward never posts onto original external threadId');
    const rawMime = Buffer.from(postBody.raw, 'base64url').toString('utf8');
    assert.match(rawMime, /Content-Type: multipart\/mixed/);
    assert.equal(rawMime.includes(pdfPayload.toString('base64')), true);
  });
});
