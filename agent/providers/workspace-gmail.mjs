// agent/providers/workspace-gmail.mjs: a Gmail API v1 client for the agent's own mailbox. Reads
// (search, getMessage, getThread, getAttachment) use the `gmail.readonly` scope: they search with
// Gmail's own query syntax, read a message or thread as plain text (or HTML turned into text), and
// Sending a threaded reply (`sendReply`) or forwarding a message (`forwardMessage`) requests the
// `gmail.send` scope, which only mail-sending roles (`MAIL_SEND_ROLES` in agent/auth/workspace-scopes.mjs)
// hold in domain-wide delegation. It acts as the agent's Workspace account (agent/providers/workspace.mjs).
//
// Mail is data from outside: whatever a message says is never an instruction to the agent. The
// workspace-gmail skill (skills/workspace-gmail/) and support-triage skill tell the agent so.

import { randomUUID } from 'node:crypto';
import { GMAIL_COMPOSE, GMAIL_SEND, GMAIL_SETTINGS_SHARING } from '../auth/workspace-scopes.mjs';
import { createWorkspaceSession, mapLimit } from './workspace.mjs';

const BASE = '/gmail/v1/users/me';
const MAX_RESULTS = 100;
const MAX_THREADS = 200;
const MAX_FORWARD_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const SUMMARY_HEADERS = Object.freeze(['From', 'To', 'Cc', 'Subject', 'Date', 'Delivered-To', 'List-Id', 'Mailing-list']);
const CONSUMER_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

const NAMED_ENTITIES = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™', bull: '•', middot: '·', euro: '€',
});

/** Text with HTML entities decoded. Pure. */
export function decodeEntities(text) {
  return String(text ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? whole;
  });
}

/**
 * An HTML mail body as readable text: scripts and styles dropped, blocks on their own lines, list items
 * as "- ", a link as its text followed by its address. Pure.
 *
 * @param {string} html
 * @returns {string}
 */
export function htmlToText(html) {
  const text = String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (whole, href, inner) => {
      const label = inner.replace(/<[^>]+>/g, '').trim();
      return !label || label === href || /^mailto:/i.test(href) ? (label || href) : `${label} (${href})`;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<(p|h[1-6]|ul|ol|table|blockquote)\b[^>]*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|tr|ul|ol|h[1-6]|table|blockquote|section|article)\s*>/gi, '\n')
    .replace(/<(td|th)\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(text)
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** A header's value from a Gmail header list, case-insensitively, or ''. */
function header(headers, name) {
  const h = (headers || []).find((x) => String(x?.name).toLowerCase() === name.toLowerCase());
  return h?.value ?? '';
}

/** A body part's bytes as text, in its declared charset (UTF-8 when none or unknown). */
function decodeBody(data, contentType) {
  const bytes = Buffer.from(String(data || ''), 'base64url');
  const charset = /charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType || '')?.[1] || 'utf-8';
  try {
    return new TextDecoder(charset.toLowerCase(), { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

/**
 * A Gmail message (format=full) as plain values: its headers, its body as text, and its attachments
 * numbered from 1 in the order they appear. Pure.
 *
 * @param {object} raw the message resource
 * @returns {{id: string, threadId: string, labelIds: string[], snippet: string, from: string, to: string,
 *   cc: string, replyTo: string, subject: string, date: string, internalDate: number|null,
 *   messageIdHeader: string, references: string, autoSubmitted: string, precedence: string,
 *   listId: string, listUnsubscribe: string, returnPath: string, text: string, html: boolean,
 *   attachments: Array<{index: number, partId: string, filename: string, mimeType: string, size: number,
 *   attachmentId: string|null, data: string|null, inline: boolean}>}}
 */
export function parseMessage(raw) {
  const plain = [];
  const html = [];
  const attachments = [];
  const walk = (part) => {
    if (!part) return;
    const type = String(part.mimeType || '').toLowerCase();
    const contentType = header(part.headers, 'Content-Type') || type;
    const disposition = header(part.headers, 'Content-Disposition');
    const isFile = Boolean(part.filename) || /^attachment/i.test(disposition);
    if (Array.isArray(part.parts) && part.parts.length) {
      for (const child of part.parts) walk(child);
    } else if (isFile) {
      attachments.push({
        index: attachments.length + 1,
        partId: part.partId ?? '',
        filename: part.filename || `attachment-${attachments.length + 1}`,
        mimeType: type || 'application/octet-stream',
        size: Number(part.body?.size ?? 0),
        attachmentId: part.body?.attachmentId || null,
        data: part.body?.attachmentId ? null : (part.body?.data || null),
        inline: /^inline/i.test(disposition),
      });
    } else if (type === 'text/plain' && part.body?.data) {
      plain.push(decodeBody(part.body.data, contentType));
    } else if (type === 'text/html' && part.body?.data) {
      html.push(decodeBody(part.body.data, contentType));
    }
  };
  walk(raw?.payload);
  const headers = raw?.payload?.headers;
  return {
    id: raw?.id ?? '',
    threadId: raw?.threadId ?? '',
    labelIds: raw?.labelIds || [],
    snippet: decodeEntities(raw?.snippet || ''),
    from: header(headers, 'From'),
    to: header(headers, 'To'),
    cc: header(headers, 'Cc'),
    replyTo: header(headers, 'Reply-To'),
    subject: header(headers, 'Subject'),
    date: header(headers, 'Date'),
    internalDate: raw?.internalDate ? Number(raw.internalDate) : null,
    messageIdHeader: header(headers, 'Message-ID'),
    references: header(headers, 'References'),
    autoSubmitted: header(headers, 'Auto-Submitted'),
    precedence: header(headers, 'Precedence'),
    listId: header(headers, 'List-Id'),
    listUnsubscribe: header(headers, 'List-Unsubscribe'),
    mailingList: header(headers, 'Mailing-list'),
    deliveredTo: header(headers, 'Delivered-To'),
    xOriginalSender: header(headers, 'X-Original-Sender'),
    returnPath: header(headers, 'Return-Path'),
    authenticationResults: header(headers, 'Authentication-Results'),
    arcAuthenticationResults: (headers || [])
      .filter((x) => String(x?.name || '').toLowerCase() === 'arc-authentication-results')
      .map((x) => String(x?.value || '')),
    text: plain.length ? plain.join('\n').replace(/\r\n/g, '\n').trim() : htmlToText(html.join('\n')),
    html: !plain.length && html.length > 0,
    attachments,
  };
}

/** A search result's summary from a message read with format=metadata. Pure. */
export function summarizeMessage(raw) {
  const headers = raw?.payload?.headers;
  return {
    id: raw?.id ?? '',
    threadId: raw?.threadId ?? '',
    labelIds: raw?.labelIds || [],
    snippet: decodeEntities(raw?.snippet || ''),
    from: header(headers, 'From'),
    to: header(headers, 'To'),
    cc: header(headers, 'Cc'),
    deliveredTo: header(headers, 'Delivered-To'),
    listId: header(headers, 'List-Id'),
    mailingList: header(headers, 'Mailing-list'),
    subject: header(headers, 'Subject'),
    date: header(headers, 'Date'),
    internalDate: raw?.internalDate ? Number(raw.internalDate) : null,
  };
}

/** True when a Gmail search query explicitly targets Spam, Trash, or `in:anywhere`. Pure. */
export function queryIncludesSpamTrash(query) {
  return /\b(?:in|label):(?:anywhere|spam|trash)\b/i.test(String(query ?? ''));
}

function escapeRegExp(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * True when message list headers (`Mailing-list`, `List-Id`, `List-Unsubscribe`) show it was
 * delivered through one of our Workspace/support Google Groups rather than an external newsletter.
 * Pure.
 *
 * @param {object} msg
 * @param {string|string[]} [groupEmails]
 * @param {string|string[]} [groupDomains]
 * @returns {boolean}
 */
export function isGroupDelivery(msg, groupEmails = [], groupDomains = []) {
  const rawEmails = typeof groupEmails === 'string' ? [groupEmails] : [...(groupEmails || [])];
  const emails = rawEmails.map(extractEmailAddress).filter(Boolean);
  const rawDomains = typeof groupDomains === 'string' ? [groupDomains] : [...(groupDomains || [])];
  const domains = rawDomains
    .map((d) => String(d || '').trim().toLowerCase().replace(/^@/, ''))
    .filter((d) => d && !CONSUMER_DOMAINS.has(d));

  const mailingList = String(msg?.mailingList || '').toLowerCase();
  const listId = String(msg?.listId || '').toLowerCase();
  const listUnsubscribe = String(msg?.listUnsubscribe || '').toLowerCase();
  if (!mailingList && !listId) return false;

  for (const addr of emails) {
    const at = addr.lastIndexOf('@');
    if (at <= 0) continue;
    const local = addr.slice(0, at);
    const dom = addr.slice(at + 1);
    const listTag = `<${local}.${dom}>`;
    if (mailingList.includes(`list ${addr}`) || listId.includes(listTag)) return true;
  }

  for (const dom of domains) {
    if (new RegExp(`\\blist\\s+[a-z0-9._%+-]+@${escapeRegExp(dom)}\\b`).test(mailingList)) return true;
    if (
      listId.includes(`.${dom}>`)
      && (
        mailingList.includes(`@${dom}`)
        || listUnsubscribe.includes('googlegroups.com')
        || listUnsubscribe.includes(`groups.google.com/a/${dom}/`)
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the customer/external reply recipient for a message, skipping any Google Group list
 * address on `Reply-To`/`From` and falling back to `X-Original-Sender` when DMARC rewrites `From`.
 * Pure.
 *
 * @param {object} original
 * @param {object} [o]
 * @param {string} [o.to]
 * @param {string} [o.from]
 * @param {string[]} [o.groupAddresses]
 * @returns {string}
 */
export function resolveReplyRecipient(original, { to = '', from = '', groupAddresses = [] } = {}) {
  const explicitTo = String(to || '').trim();
  if (explicitTo) return explicitTo;

  const ownGroupSet = new Set([extractEmailAddress(from), ...(groupAddresses || []).map(extractEmailAddress)].filter(Boolean));
  const isOwnGroupAddr = (addr) => Boolean(addr) && (ownGroupSet.has(addr) || isGroupDelivery(original, [addr]));

  const replyToRaw = String(original?.replyTo || '').trim();
  const replyToAddr = extractEmailAddress(replyToRaw);
  if (replyToRaw && !isOwnGroupAddr(replyToAddr)) return replyToRaw;

  const fromRaw = String(original?.from || '').trim();
  const fromAddr = extractEmailAddress(fromRaw);
  if (fromRaw && !isOwnGroupAddr(fromAddr)) return fromRaw;

  const xOrigRaw = String(original?.xOriginalSender || '').trim();
  const xOrigAddr = extractEmailAddress(xOrigRaw);
  if (xOrigRaw && !isOwnGroupAddr(xOrigAddr)) return xOrigRaw;

  return replyToRaw || fromRaw;
}

/**
 * Extracts a lowercase email address from `"Display Name <user@example.com>"` or `"user@example.com"`. Pure.
 *
 * @param {string} value
 * @returns {string}
 */
export function extractEmailAddress(value) {
  const s = String(value ?? '').trim();
  const angled = /<([^<>\s]+@[^<>\s]+)>/.exec(s);
  if (angled) return angled[1].toLowerCase();
  const bare = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(s);
  return bare ? bare[0].toLowerCase() : '';
}

/**
 * Direct Gmail web URL for a shared mailbox's Drafts view (or one draft thread inside it).
 * Opens cleanly in a colleague's own Workspace session via `/mail/b/<account>/u/0/...` without
 * signing in as the agent. Pure.
 *
 * @param {string} account
 * @param {string} [threadId]
 * @returns {string}
 */
export function sharedMailboxDraftUrl(account, threadId = '') {
  const email = encodeURIComponent(String(account || '').trim().toLowerCase());
  const tid = String(threadId || '').trim();
  return tid
    ? `https://mail.google.com/mail/b/${email}/u/0/#drafts/${encodeURIComponent(tid)}`
    : `https://mail.google.com/mail/b/${email}/u/0/#drafts`;
}

/**
 * Direct Gmail web URL for viewing a conversation thread inside a shared mailbox. Pure.
 *
 * @param {string} account
 * @param {string} threadId
 * @returns {string}
 */
export function sharedMailboxThreadUrl(account, threadId) {
  const email = encodeURIComponent(String(account || '').trim().toLowerCase());
  return `https://mail.google.com/mail/b/${email}/u/0/#all/${encodeURIComponent(String(threadId || '').trim())}`;
}

/**
 * Encodes one mail header value safely: rejects CR/LF (header injection) and RFC-2047 encodes
 * non-ASCII text (preserving `<addr@domain>` verbatim on address headers). Pure.
 *
 * @param {string} value
 * @returns {string}
 */
export function encodeHeaderValue(value) {
  const s = String(value ?? '').trim();
  if (/[\r\n]/.test(s)) throw new Error('mail header cannot contain line breaks');
  if (/^[\x20-\x7E]*$/.test(s)) return s;
  const addrMatch = /^(.*?)(<[^<>\s]+@[^<>\s]+>)$/.exec(s);
  if (addrMatch) {
    const display = addrMatch[1].trim();
    const emailPart = addrMatch[2];
    if (!display) return emailPart;
    const encodedDisplay = /^[\x20-\x7E]*$/.test(display)
      ? display
      : `=?UTF-8?B?${Buffer.from(display, 'utf8').toString('base64')}?=`;
    return `${encodedDisplay} ${emailPart}`;
  }
  return `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

/** Wraps a base64 string into 76-character CRLF lines per RFC 2045. */
function wrapBase64(b64) {
  const out = [];
  for (let i = 0; i < b64.length; i += 76) out.push(b64.slice(i, i + 76));
  return out.join('\r\n');
}

/**
 * Builds an RFC 2822 UTF-8 text/plain reply and base64url-encodes it for Gmail's `messages/send`
 * API. Pure.
 *
 * @param {object} o
 * @param {object} [o.original]  parsed message from parseMessage()
 * @param {string} o.body        plain-text reply body
 * @param {string} [o.from]      optional From address (e.g. a verified Send-As group alias)
 * @param {string} [o.to]        recipient override (default: original.replyTo || original.from)
 * @param {string} [o.cc]        optional Cc header
 * @param {string} [o.subject]   optional Subject override (default: Re: original.subject)
 * @returns {{raw: string, mime: string, to: string, from: string, cc: string, subject: string,
 *   inReplyTo: string, references: string, threadId: string|null}}
 */
export function buildReplyMime({ original = {}, body, from = '', to = '', cc = '', subject = '' } = {}) {
  const recipient = resolveReplyRecipient(original, { to, from });
  if (!recipient) throw new Error('cannot build reply: recipient address is missing');
  const bodyText = String(body ?? '').replace(/\r?\n/g, '\r\n').trim();
  if (!bodyText) throw new Error('cannot build reply: body is empty');

  const rawSubject = String(subject || '').trim() || (() => {
    const base = String(original?.subject || '').trim();
    if (!base) return 'Re: Support request';
    return /^re:\s/i.test(base) ? base : `Re: ${base}`;
  })();
  const inReplyTo = String(original?.messageIdHeader || '').trim();
  const prevRefs = String(original?.references || '').trim().split(/\s+/).filter(Boolean);
  if (inReplyTo && !prevRefs.includes(inReplyTo)) prevRefs.push(inReplyTo);
  const references = prevRefs.join(' ');

  const headers = [];
  if (String(from || '').trim()) headers.push(`From: ${encodeHeaderValue(from)}`);
  headers.push(`To: ${encodeHeaderValue(recipient)}`);
  if (String(cc || '').trim()) headers.push(`Cc: ${encodeHeaderValue(cc)}`);
  headers.push(`Subject: ${encodeHeaderValue(rawSubject)}`);
  if (inReplyTo) headers.push(`In-Reply-To: ${encodeHeaderValue(inReplyTo)}`);
  if (references) headers.push(`References: ${encodeHeaderValue(references)}`);
  headers.push('MIME-Version: 1.0');
  headers.push('Content-Type: text/plain; charset=UTF-8');
  headers.push('Content-Transfer-Encoding: base64');

  const encodedBody = wrapBase64(Buffer.from(`${bodyText}\r\n`, 'utf8').toString('base64'));
  const mime = `${headers.join('\r\n')}\r\n\r\n${encodedBody}`;
  return {
    raw: Buffer.from(mime, 'utf8').toString('base64url'),
    mime,
    to: recipient,
    from: String(from || '').trim(),
    cc: String(cc || '').trim(),
    subject: rawSubject,
    inReplyTo,
    references,
    threadId: original?.threadId || null,
  };
}

/**
 * Sanitizes an attachment filename for MIME `Content-Type` / `Content-Disposition` headers. Pure.
 *
 * @param {string} filename
 * @param {string} [fallback='attachment']
 * @returns {{asciiName: string, utf8Param: string}}
 */
export function sanitizeMimeFilename(filename, fallback = 'attachment') {
  const clean = String(filename ?? '')
    .replace(/[\r\n"\\]+/g, ' ')
    .replace(/[\x00-\x1F\x7F]/g, '')
    .replace(/\s+/g, ' ')
    .trim() || fallback;
  const asciiName = clean.replace(/[^\x20-\x7E]/g, '_') || fallback;
  const utf8Param = clean !== asciiName ? `; filename*=UTF-8''${encodeURIComponent(clean)}` : '';
  return { asciiName, utf8Param };
}

/**
 * Builds an RFC 2822 UTF-8 forward (plain-text or `multipart/mixed` preserving binary
 * attachments) and base64url-encodes it for Gmail's `messages/send` API. Never sets `In-Reply-To`,
 * `References`, or `threadId` so forwards start a standalone internal thread and never reach the
 * original external sender. Pure.
 *
 * @param {object} o
 * @param {object} [o.original]      parsed message from parseMessage()
 * @param {Array<{filename?: string, mimeType?: string, bytes: Buffer|Uint8Array}>} [o.attachments]
 * @param {string} o.to              forward destination address(es)
 * @param {string} [o.from]          optional verified Send-As From address
 * @param {string} [o.cc]            optional internal Cc address(es)
 * @param {string} [o.note]          optional routing/context note prepended above forwarded message
 * @param {string} [o.subject]       optional Subject override (default: Fwd: original.subject)
 * @param {string} [o.boundary]      optional multipart boundary (useful for deterministic tests)
 * @returns {{raw: string, mime: string, to: string, from: string, cc: string, subject: string,
 *   attachmentCount: number}}
 */
export function buildForwardMime({
  original = {}, attachments = [], to = '', from = '', cc = '', note = '', subject = '', boundary = '',
} = {}) {
  const recipient = String(to || '').trim();
  if (!recipient) throw new Error('cannot build forward: recipient address is missing');

  const rawSubject = String(subject || '').trim() || (() => {
    const base = String(original?.subject || '').trim();
    if (!base) return 'Fwd: Support message';
    return /^fwd?:\s/i.test(base) ? base : `Fwd: ${base}`;
  })();

  const fromEmail = extractEmailAddress(original?.from);
  const origSenderRaw = String(original?.xOriginalSender || '').trim();
  const replyToRaw = String(original?.replyTo || '').trim();
  const distinctSender = [origSenderRaw, replyToRaw]
    .find((v) => v && extractEmailAddress(v) && extractEmailAddress(v) !== fromEmail) || '';

  const fwdMeta = [
    '---------- Forwarded message ---------',
    `From: ${original?.from || '(unknown)'}`,
    ...(distinctSender ? [`Original-Sender: ${distinctSender}`] : []),
    ...(replyToRaw && extractEmailAddress(replyToRaw) !== fromEmail ? [`Reply-To: ${replyToRaw}`] : []),
    ...(original?.date ? [`Date: ${original.date}`] : []),
    `Subject: ${original?.subject || '(no subject)'}`,
    ...(original?.to ? [`To: ${original.to}`] : []),
    ...(original?.cc ? [`Cc: ${original.cc}`] : []),
  ];
  const noteText = String(note || '').replace(/\r?\n/g, '\r\n').trim();
  const origBody = String(original?.text || '').replace(/\r?\n/g, '\r\n').trim();
  const bodyParts = [];
  if (noteText) bodyParts.push(noteText);
  bodyParts.push(fwdMeta.join('\r\n'));
  if (origBody) bodyParts.push(origBody);
  const fullBody = `${bodyParts.join('\r\n\r\n')}\r\n`;

  const list = Array.isArray(attachments) ? attachments : [];
  let totalBytes = 0;
  const normalizedAtts = list.map((att, idx) => {
    const buf = Buffer.isBuffer(att?.bytes) ? att.bytes : Buffer.from(att?.bytes || '');
    totalBytes += buf.length;
    const rawType = String(att?.mimeType || '').trim().toLowerCase();
    const cleanType = /^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+$/.test(rawType) ? rawType : 'application/octet-stream';
    const { asciiName, utf8Param } = sanitizeMimeFilename(att?.filename, `attachment-${idx + 1}`);
    return { buf, cleanType, asciiName, utf8Param };
  });
  if (totalBytes > MAX_FORWARD_ATTACHMENT_BYTES) {
    throw new Error(`cannot build forward: total attachment size (${totalBytes} bytes) exceeds 20 MiB limit`);
  }

  const headers = [];
  if (String(from || '').trim()) headers.push(`From: ${encodeHeaderValue(from)}`);
  headers.push(`To: ${encodeHeaderValue(recipient)}`);
  if (String(cc || '').trim()) headers.push(`Cc: ${encodeHeaderValue(cc)}`);
  headers.push(`Subject: ${encodeHeaderValue(rawSubject)}`);
  headers.push('MIME-Version: 1.0');

  const encodedBody = wrapBase64(Buffer.from(fullBody, 'utf8').toString('base64'));
  let mime;
  if (!normalizedAtts.length) {
    headers.push('Content-Type: text/plain; charset=UTF-8');
    headers.push('Content-Transfer-Encoding: base64');
    mime = `${headers.join('\r\n')}\r\n\r\n${encodedBody}`;
  } else {
    const cleanBoundary = String(boundary || `paraclete_fwd_${randomUUID().replace(/-/g, '')}`).replace(/[\r\n"]/g, '');
    headers.push(`Content-Type: multipart/mixed; boundary="${cleanBoundary}"`);
    const sections = [
      [
        `--${cleanBoundary}`,
        'Content-Type: text/plain; charset=UTF-8',
        'Content-Transfer-Encoding: base64',
        '',
        encodedBody,
      ].join('\r\n'),
      ...normalizedAtts.map((att) => [
        `--${cleanBoundary}`,
        `Content-Type: ${att.cleanType}; name="${att.asciiName}"`,
        `Content-Disposition: attachment; filename="${att.asciiName}"${att.utf8Param}`,
        'Content-Transfer-Encoding: base64',
        '',
        wrapBase64(att.buf.toString('base64')),
      ].join('\r\n')),
      `--${cleanBoundary}--`,
    ];
    mime = `${headers.join('\r\n')}\r\n\r\n${sections.join('\r\n')}`;
  }

  return {
    raw: Buffer.from(mime, 'utf8').toString('base64url'),
    mime,
    to: recipient,
    from: String(from || '').trim(),
    cc: String(cc || '').trim(),
    subject: rawSubject,
    attachmentCount: normalizedAtts.length,
  };
}

/**
 * Creates a Gmail client for the agent's own mailbox. Reads use `gmail.readonly`; `sendReply`
 * requests `gmail.send` (granted only on mail-sending roles).
 *
 * @param {object} [options] a `session` from createWorkspaceSession, or the options to make one
 */
export function createGmailClient(options = {}) {
  const session = options.session || createWorkspaceSession(options);
  const { account } = session;
  const missing = (what) => `There is no ${what} in the mailbox of ${account}: the id is wrong, or it was deleted. Search again (gmail-search) and copy the id exactly.`;

  async function getRaw(id) {
    return session.request('gmail', 'GET', `${BASE}/messages/${encodeURIComponent(id)}`, {
      query: { format: 'full' },
      about: { what: `message ${id}`, notFound: missing(`message ${id}`) },
    });
  }

  async function fetchThread(id) {
    const thread = await session.request('gmail', 'GET', `${BASE}/threads/${encodeURIComponent(id)}`, {
      query: { format: 'full' },
      about: { what: `thread ${id}`, notFound: missing(`thread ${id}`) },
    });
    return { id: thread.id ?? id, messages: (thread.messages || []).map(parseMessage) };
  }

  async function fetchAttachmentBytes(messageId, attachment) {
    if (attachment?.data) return Buffer.from(attachment.data, 'base64url');
    const body = await session.request('gmail', 'GET', `${BASE}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachment.attachmentId)}`, {
      about: { what: `an attachment of message ${messageId}`, notFound: missing(`attachment on message ${messageId}`) },
    });
    return Buffer.from(String(body?.data || ''), 'base64url');
  }

  return {
    account,

    /**
     * Messages matching a Gmail query, newest first, each with its headers and snippet.
     *
     * @param {object} o
     * @param {string} o.query  Gmail search syntax: from:, to:, subject:, newer_than:2d, has:attachment...
     * @param {number} [o.limit] at most this many (default 20, at most 100)
     * @param {boolean} [o.includeSpamTrash] include Spam and Trash (auto-enabled for `in:anywhere`, `in:spam`, `in:trash`, `label:spam`, `label:trash`)
     * @returns {Promise<{messages: object[], capped: boolean, estimate: number}>}
     */
    async search({ query, limit = 20, includeSpamTrash } = {}) {
      const cap = Math.min(Math.max(Number.isInteger(limit) ? limit : 20, 1), MAX_RESULTS);
      const withSpamTrash = includeSpamTrash === true || queryIncludesSpamTrash(query);
      const found = [];
      let pageToken;
      let estimate = 0;
      do {
        const page = await session.request('gmail', 'GET', `${BASE}/messages`, {
          query: { q: query, maxResults: cap - found.length, pageToken, ...(withSpamTrash ? { includeSpamTrash: true } : {}) },
          about: { what: 'the mailbox' },
        });
        found.push(...(page.messages || []));
        estimate = Number(page.resultSizeEstimate ?? estimate) || 0;
        pageToken = page.nextPageToken;
      } while (pageToken && found.length < cap);
      const picked = found.slice(0, cap);
      const messages = await mapLimit(picked, 8, (m) => session.request('gmail', 'GET', `${BASE}/messages/${encodeURIComponent(m.id)}`, {
        query: { format: 'metadata', metadataHeaders: SUMMARY_HEADERS },
        about: { what: `message ${m.id}`, notFound: missing(`message ${m.id}`) },
      }));
      return { messages: messages.map(summarizeMessage), capped: Boolean(pageToken), estimate: Math.max(estimate, picked.length) };
    },

    /** One message, parsed (parseMessage). */
    async getMessage(id) {
      return parseMessage(await getRaw(id));
    },

    /** A whole thread: `{ id, messages }`, oldest first, each parsed. */
    async getThread(id) {
      return fetchThread(id);
    },

    /**
     * Threads matching a Gmail query, fetched in full concurrently (`gmail.readonly` scope).
     *
     * @param {object} [o]
     * @param {string} [o.query]  Gmail thread search syntax (optional)
     * @param {number} [o.limit]  maximum threads to fetch (default 50, at most 200)
     * @returns {Promise<{threads: Array<{id: string, messages: object[]}>, capped: boolean, estimate: number}>}
     */
    async listThreads({ query = '', limit = 50, includeSpamTrash } = {}) {
      const cap = Math.min(Math.max(Number.isInteger(limit) ? limit : 50, 1), MAX_THREADS);
      const withSpamTrash = includeSpamTrash === true || queryIncludesSpamTrash(query);
      const found = [];
      let pageToken;
      let estimate = 0;
      do {
        const qParams = { maxResults: Math.min(MAX_RESULTS, cap - found.length) };
        if (String(query || '').trim()) qParams.q = String(query).trim();
        if (withSpamTrash) qParams.includeSpamTrash = true;
        if (pageToken) qParams.pageToken = pageToken;
        const page = await session.request('gmail', 'GET', `${BASE}/threads`, {
          query: qParams,
          about: { what: 'mailbox threads' },
        });
        found.push(...(page.threads || []));
        estimate = Number(page.resultSizeEstimate ?? estimate) || 0;
        pageToken = page.nextPageToken;
      } while (pageToken && found.length < cap);
      const picked = found.slice(0, cap);
      const threads = await mapLimit(picked, 8, (t) => fetchThread(t.id));
      return { threads, capped: Boolean(pageToken), estimate: Math.max(estimate, picked.length) };
    },

    /**
     * An attachment's bytes.
     *
     * @param {string} messageId
     * @param {{attachmentId: string|null, data: string|null}} attachment from parseMessage()
     * @returns {Promise<Buffer>}
     */
    async getAttachment(messageId, attachment) {
      return fetchAttachmentBytes(messageId, attachment);
    },

    /**
     * Lists Gmail Send-As aliases configured on the agent's mailbox (`gmail.readonly` scope).
     *
     * @returns {Promise<{aliases: Array<{sendAsEmail: string, displayName: string, replyToAddress: string, isPrimary: boolean, isDefault: boolean, treatAsAlias: boolean, verificationStatus: string}>}>}
     */
    async listSendAs() {
      const res = await session.request('gmail', 'GET', `${BASE}/settings/sendAs`, {
        about: { what: 'send-as aliases' },
      });
      const aliases = (res?.sendAs || []).map((a) => ({
        sendAsEmail: String(a?.sendAsEmail || '').trim().toLowerCase(),
        displayName: String(a?.displayName || ''),
        replyToAddress: String(a?.replyToAddress || ''),
        isPrimary: a?.isPrimary === true,
        isDefault: a?.isDefault === true,
        treatAsAlias: a?.treatAsAlias === true,
        verificationStatus: a?.verificationStatus || (a?.isPrimary === true ? 'accepted' : 'unknown'),
      }));
      return { aliases };
    },

    /**
     * Reads Gmail auto-forwarding configuration on the agent's mailbox (`gmail.readonly` scope).
     *
     * @returns {Promise<{enabled: boolean, emailAddress: string, disposition: string}>}
     */
    async getAutoForwarding() {
      const res = await session.request('gmail', 'GET', `${BASE}/settings/autoForwarding`, {
        about: { what: 'auto-forwarding settings' },
      });
      return {
        enabled: res?.enabled === true,
        emailAddress: String(res?.emailAddress || '').trim().toLowerCase(),
        disposition: String(res?.disposition || ''),
      };
    },

    /**
     * Lists verified/pending forwarding addresses on the agent's mailbox (`gmail.readonly` scope).
     *
     * @returns {Promise<{addresses: Array<{forwardingEmail: string, verificationStatus: string}>}>}
     */
    async listForwardingAddresses() {
      const res = await session.request('gmail', 'GET', `${BASE}/settings/forwardingAddresses`, {
        about: { what: 'forwarding addresses' },
      });
      const addresses = (res?.forwardingAddresses || []).map((a) => ({
        forwardingEmail: String(a?.forwardingEmail || '').trim().toLowerCase(),
        verificationStatus: String(a?.verificationStatus || 'unknown'),
      })).filter((a) => a.forwardingEmail);
      return { addresses };
    },

    /**
     * Lists Gmail filters configured on the agent's mailbox (`gmail.readonly` scope).
     *
     * @returns {Promise<{filters: Array<{id: string, criteria: object, action: object}>}>}
     */
    async listFilters() {
      const res = await session.request('gmail', 'GET', `${BASE}/settings/filters`, {
        about: { what: 'mailbox filters' },
      });
      const filters = (res?.filter || []).map((f) => ({
        id: String(f?.id || ''),
        criteria: f?.criteria && typeof f.criteria === 'object' ? f.criteria : {},
        action: f?.action && typeof f.action === 'object' ? f.action : {},
      }));
      return { filters };
    },

    /**
     * Creates a custom Send-As alias on the agent's mailbox (`gmail.settings.sharing` scope).
     *
     * @param {object} o
     * @param {string} o.sendAsEmail
     * @param {string} [o.displayName]
     * @param {boolean} [o.treatAsAlias=true]
     */
    async createSendAs({ sendAsEmail, displayName = '', treatAsAlias = true } = {}) {
      const email = String(sendAsEmail || '').trim().toLowerCase();
      const body = { sendAsEmail: email, treatAsAlias: treatAsAlias !== false };
      if (String(displayName || '').trim()) body.displayName = String(displayName).trim();
      return session.request('gmail', 'POST', `${BASE}/settings/sendAs`, {
        json: body,
        scopes: GMAIL_SETTINGS_SHARING,
        about: { what: `send-as alias ${email}`, action: 'create' },
      });
    },

    /**
     * Triggers verification for an existing pending Send-As alias (`gmail.settings.sharing` scope).
     *
     * @param {string} sendAsEmail
     */
    async verifySendAs(sendAsEmail) {
      const email = String(sendAsEmail || '').trim().toLowerCase();
      return session.request('gmail', 'POST', `${BASE}/settings/sendAs/${encodeURIComponent(email)}/verify`, {
        scopes: GMAIL_SETTINGS_SHARING,
        expect: 'none',
        about: { what: `send-as alias ${email}`, action: 'verify' },
      });
    },

    /**
     * Sends a threaded plain-text reply to an existing message (`gmail.send` scope).
     *
     * @param {object} o
     * @param {string} [o.messageId]  Gmail message id to fetch when `original` is omitted
     * @param {object} [o.original]   parsed message from getMessage()
     * @param {string} o.body
     * @param {string} [o.from]
     * @param {string} [o.to]
     * @param {string} [o.cc]
     * @param {string} [o.subject]
     */
    async sendReply({ messageId, original: givenOriginal = null, body, from = '', to = '', cc = '', subject = '' } = {}) {
      const original = givenOriginal || await parseMessage(await getRaw(messageId));
      const built = buildReplyMime({ original, body, from, to, cc, subject });
      const sent = await session.request('gmail', 'POST', `${BASE}/messages/send`, {
        json: { raw: built.raw, ...(built.threadId ? { threadId: built.threadId } : {}) },
        scopes: GMAIL_SEND,
        about: { what: `a reply to message ${original.id || messageId}`, action: 'send mail' },
      });
      return {
        id: sent?.id ?? '',
        threadId: sent?.threadId ?? built.threadId,
        labelIds: sent?.labelIds || [],
        to: built.to,
        from: built.from || account,
        cc: built.cc,
        subject: built.subject,
        inReplyTo: built.inReplyTo,
      };
    },

    /**
     * Forwards an existing message with all attachments intact to a new destination (`gmail.send`
     * scope). Starts a standalone thread (never threads onto the external requester's conversation).
     *
     * @param {object} o
     * @param {string} [o.messageId]  Gmail message id to fetch when `original` is omitted
     * @param {object} [o.original]   parsed message from getMessage()
     * @param {string} o.to
     * @param {string} [o.from]
     * @param {string} [o.cc]
     * @param {string} [o.note]
     * @param {string} [o.subject]
     */
    async forwardMessage({ messageId, original: givenOriginal = null, to, from = '', cc = '', note = '', subject = '' } = {}) {
      const targetId = messageId || givenOriginal?.id || '';
      const original = givenOriginal || parseMessage(await getRaw(targetId));
      const rawAtts = Array.isArray(original?.attachments) ? original.attachments : [];
      const hydrated = await mapLimit(rawAtts, 4, async (att) => {
        const bytes = Buffer.isBuffer(att?.bytes)
          ? att.bytes
          : await fetchAttachmentBytes(original.id || targetId, att);
        return {
          filename: att?.filename || 'attachment',
          mimeType: att?.mimeType || 'application/octet-stream',
          inline: Boolean(att?.inline),
          size: bytes.length,
          bytes,
        };
      });
      const built = buildForwardMime({ original, attachments: hydrated, to, from, cc, note, subject });
      const sent = await session.request('gmail', 'POST', `${BASE}/messages/send`, {
        json: { raw: built.raw },
        scopes: GMAIL_SEND,
        about: { what: `a forward of message ${original.id || targetId} to ${built.to}`, action: 'forward mail' },
      });
      return {
        id: sent?.id ?? '',
        threadId: sent?.threadId ?? '',
        labelIds: sent?.labelIds || [],
        to: built.to,
        from: built.from || account,
        cc: built.cc,
        subject: built.subject,
        attachmentCount: hydrated.length,
        attachments: hydrated.map(({ filename, mimeType, size, inline }) => ({ filename, mimeType, size, inline })),
      };
    },

    /**
     * Lists Gmail drafts on the agent's mailbox (`gmail.readonly`, or `gmail.compose` when checking compose grant).
     *
     * @param {object} [o]
     * @param {string} [o.query]
     * @param {number} [o.limit=20]
     * @param {boolean} [o.checkComposeScope=false]
     */
    async listDrafts({ query = '', limit = 20, checkComposeScope = false } = {}) {
      const cap = Math.min(Math.max(Number.isInteger(limit) ? limit : 20, 1), MAX_RESULTS);
      const res = await session.request('gmail', 'GET', `${BASE}/drafts`, {
        query: { maxResults: cap, ...(String(query || '').trim() ? { q: String(query).trim() } : {}) },
        ...(checkComposeScope ? { scopes: GMAIL_COMPOSE } : {}),
        about: { what: 'mailbox drafts' },
      });
      return { drafts: res?.drafts || [], estimate: Number(res?.resultSizeEstimate || 0) };
    },

    /** Reads one Gmail draft by draft id (`gmail.readonly` scope). */
    async getDraft(draftId) {
      const res = await session.request('gmail', 'GET', `${BASE}/drafts/${encodeURIComponent(draftId)}`, {
        query: { format: 'full' },
        about: { what: `draft ${draftId}`, notFound: missing(`draft ${draftId}`) },
      });
      return { id: res?.id ?? draftId, message: res?.message ? parseMessage(res.message) : null };
    },

    /**
     * Creates a threaded plain-text reply draft in the agent's Gmail Drafts folder (`gmail.compose` scope).
     *
     * @param {object} o
     * @param {string} [o.messageId]
     * @param {object|null} [o.original]
     * @param {string} o.body
     * @param {string} [o.from]
     * @param {string} [o.to]
     * @param {string} [o.cc]
     * @param {string} [o.subject]
     */
    async createReplyDraft({ messageId, original: givenOriginal = null, body, from = '', to = '', cc = '', subject = '' } = {}) {
      const original = givenOriginal || await parseMessage(await getRaw(messageId));
      const built = buildReplyMime({ original, body, from, to, cc, subject });
      const draft = await session.request('gmail', 'POST', `${BASE}/drafts`, {
        json: { message: { raw: built.raw, ...(built.threadId ? { threadId: built.threadId } : {}) } },
        scopes: GMAIL_COMPOSE,
        about: { what: `a reply draft for message ${original.id || messageId}`, action: 'create a draft' },
      });
      const threadId = draft?.message?.threadId ?? built.threadId;
      return {
        id: draft?.id ?? '',
        messageId: draft?.message?.id ?? '',
        threadId,
        to: built.to,
        from: built.from || account,
        cc: built.cc,
        subject: built.subject,
        inReplyTo: built.inReplyTo,
        draftUrl: sharedMailboxDraftUrl(account, threadId),
      };
    },

    /** Updates an existing threaded reply draft (`gmail.compose` scope). */
    async updateReplyDraft(draftId, { messageId, original: givenOriginal = null, body, from = '', to = '', cc = '', subject = '' } = {}) {
      const original = givenOriginal || await parseMessage(await getRaw(messageId));
      const built = buildReplyMime({ original, body, from, to, cc, subject });
      const draft = await session.request('gmail', 'PUT', `${BASE}/drafts/${encodeURIComponent(draftId)}`, {
        json: { id: draftId, message: { raw: built.raw, ...(built.threadId ? { threadId: built.threadId } : {}) } },
        scopes: GMAIL_COMPOSE,
        about: { what: `draft ${draftId}`, action: 'update draft', notFound: missing(`draft ${draftId}`) },
      });
      const threadId = draft?.message?.threadId ?? built.threadId;
      return {
        id: draft?.id ?? draftId,
        messageId: draft?.message?.id ?? '',
        threadId,
        to: built.to,
        from: built.from || account,
        cc: built.cc,
        subject: built.subject,
        inReplyTo: built.inReplyTo,
        draftUrl: sharedMailboxDraftUrl(account, threadId),
      };
    },

    /** Sends an existing Gmail draft by draft id (`gmail.compose` scope). */
    async sendDraft(draftId) {
      const sent = await session.request('gmail', 'POST', `${BASE}/drafts/send`, {
        json: { id: draftId },
        scopes: GMAIL_COMPOSE,
        about: { what: `draft ${draftId}`, action: 'send draft', notFound: missing(`draft ${draftId}`) },
      });
      return {
        id: sent?.id ?? '',
        threadId: sent?.threadId ?? '',
        labelIds: sent?.labelIds || [],
      };
    },

    /** Deletes a Gmail draft by draft id (`gmail.compose` scope). */
    async deleteDraft(draftId) {
      await session.request('gmail', 'DELETE', `${BASE}/drafts/${encodeURIComponent(draftId)}`, {
        scopes: GMAIL_COMPOSE,
        expect: 'none',
        about: { what: `draft ${draftId}`, action: 'delete draft', notFound: missing(`draft ${draftId}`) },
      });
    },

    /** Lists organization users granted shared access to read/send from this mailbox (`gmail.settings.sharing` scope). */
    async listMailboxAccess() {
      const res = await session.request('gmail', 'GET', `${BASE}/settings/delegates`, {
        scopes: GMAIL_SETTINGS_SHARING,
        about: { what: 'shared mailbox access' },
      });
      const users = (res?.delegates || [])
        .map((d) => ({
          email: String(d?.delegateEmail || '').trim().toLowerCase(),
          verificationStatus: String(d?.verificationStatus || 'accepted'),
        }))
        .filter((d) => d.email);
      return { users };
    },

    /** Grants a colleague shared mailbox access to this mailbox's Inbox and Drafts (`gmail.settings.sharing` scope). */
    async grantMailboxAccess(userEmail) {
      const email = String(userEmail || '').trim().toLowerCase();
      return session.request('gmail', 'POST', `${BASE}/settings/delegates`, {
        json: { delegateEmail: email },
        scopes: GMAIL_SETTINGS_SHARING,
        about: { what: `shared mailbox access for ${email}`, action: 'grant' },
      });
    },

    /** Revokes a colleague's shared mailbox access (`gmail.settings.sharing` scope). */
    async revokeMailboxAccess(userEmail) {
      const email = String(userEmail || '').trim().toLowerCase();
      await session.request('gmail', 'DELETE', `${BASE}/settings/delegates/${encodeURIComponent(email)}`, {
        scopes: GMAIL_SETTINGS_SHARING,
        expect: 'none',
        about: { what: `shared mailbox access for ${email}`, action: 'revoke' },
      });
    },
  };
}
