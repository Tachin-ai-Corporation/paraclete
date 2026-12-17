#!/usr/bin/env node
// roles/support-specialist/skills/support-triage/support-inbox.mjs: audits mailbox threads read-only,
// classifies unanswered vs replied vs automated vs internal conversations, saves a local inbox snapshot,
// and posts structured status briefings into a Google Chat review space through the mouth service.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { makeAddress } from '../../../../agent/providers/channel.mjs';
import { createGmailClient, extractEmailAddress, isGroupDelivery } from '../../../../agent/providers/workspace-gmail.mjs';
import { WORK_SCHEMA } from '../../../../agent/work/work-schema.mjs';
import { validate } from '../../../../agent/work/validate-schema.mjs';
import { ledgerPath, loadLedger } from './support-ledger.mjs';

export const USAGE = [
  'Usage: support-inbox scan [--query "<q>"] [--intake <address>] [--our-domain <domain>] [--our-addresses "<a,b>"] [--days <n>] [--limit <n>] [--include-automated] [--json]',
  '       support-inbox status [--state <unanswered|replied|automated|internal|skipped|all>] [--limit <n>] [--json]',
  '       support-inbox thread <thread-or-message-id> [--intake <address>] [--our-domain <domain>] [--our-addresses "<a,b>"] [--max-chars <n>] [--json]',
  '       support-inbox post --space <spaces/id> [--thread <spaces/id/threads/id>] [--title "<title>"] (--body "<text>" | --stdin) [--json]',
].join('\n');

const VALID_ID = /^[A-Za-z0-9_-]+$/;
const VALID_STATES = new Set(['unanswered', 'replied', 'automated', 'internal', 'skipped', 'all']);
const AUTOMATED_LOCAL = /^(mailer-daemon|postmaster|noreply|no-reply|donotreply|do-not-reply|auto-confirm|calendar-notification|bounces?)@/i;
const VOICEMAIL_NOTIFICATION_RE = /^(?:new\s+)?(?:voicemail|voice\s+message|text\s+message)\s+from\b/i;

/**
 * True when an inbound notification carries an actionable voicemail or SMS relay (rather than a
 * silent missed-call hang-up). Pure.
 *
 * @param {object} msg
 * @returns {boolean}
 */
export function isVoicemailNotification(msg) {
  const subj = String(msg?.subject || '').trim();
  return VOICEMAIL_NOTIFICATION_RE.test(subj) && !/\bmissed\s+call\b/i.test(subj);
}
const CONSUMER_DOMAINS = new Set(['gmail.com', 'googlemail.com']);
const DEFAULT_SCAN_LIMIT = 50;
const MAX_SCAN_LIMIT = 200;
const DEFAULT_STATUS_LIMIT = 25;
const DEFAULT_MAX_CHARS = 20_000;
const MAX_CHARS = 200_000;
const STATE_ORDER = Object.freeze({ unanswered: 0, replied: 1, internal: 2, skipped: 3, automated: 4 });

/** Path to the saved read-only inbox audit snapshot under the instance data root. */
export const snapshotPath = (runtime) => join(runtime.paths.data.root, 'support-triage', 'inbox-snapshot.json');

function emailDomain(email) {
  const idx = String(email || '').indexOf('@');
  return idx >= 0 ? email.slice(idx + 1).toLowerCase() : '';
}

function displayNameFrom(from) {
  const s = String(from || '').trim();
  const angled = /^(.*?)<[^<>\s]+@[^<>\s]+>$/.exec(s);
  if (!angled) return '';
  return angled[1].trim().replace(/^["']|["']$/g, '').trim();
}

function messageTimeMs(msg) {
  if (Number.isFinite(msg?.internalDate) && msg.internalDate > 0) return msg.internalDate;
  const parsed = Date.parse(msg?.date || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function toIso(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

/** Normalizes a subject line into a topic stem by stripping leading reply/forward/bracket prefixes. */
export function normalizeTopic(subject) {
  const stem = String(subject || '')
    .replace(/^(\s*(\[[^\]]+\]|(re|fwd?|aw)\s*:)\s*)+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return stem || String(subject || '').trim() || '(no subject)';
}

/**
 * Resolves the effective sender identity of a message:
 * 1. When an inbound ticket arrives through an internal web-form relay with a non-automated `Reply-To`
 *    (that is not a support Google Group list address), uses `Reply-To` and keeps `From` in `relayedBy`.
 * 2. When a Google Group DMARC rewrite sets `From: "'Alice' via Support" <support@...>` with
 *    `X-Original-Sender: alice@...`, unwraps `X-Original-Sender` and strips `"via ..."`.
 * Pure.
 *
 * @param {object} msg
 * @param {object} [o]
 * @param {Set<string>} [o.groupAddresses]
 * @returns {{email: string, name: string, relayedBy: string|null}}
 */
export function effectiveSender(msg, { groupAddresses = new Set() } = {}) {
  const fromEmail = extractEmailAddress(msg?.from || '');
  const fromName = displayNameFrom(msg?.from || '');
  const replyToEmail = extractEmailAddress(msg?.replyTo || '');
  const replyToName = displayNameFrom(msg?.replyTo || '');
  const isOwnGroupAddr = (addr) => Boolean(addr) && (groupAddresses.has(addr) || isGroupDelivery(msg, [addr]));
  if (
    replyToEmail
    && replyToEmail !== fromEmail
    && !isOwnGroupAddr(replyToEmail)
    && !AUTOMATED_LOCAL.test(replyToEmail)
    && !/[._-]noreply@/i.test(replyToEmail)
  ) {
    return { email: replyToEmail, name: replyToName || fromName, relayedBy: fromEmail || null };
  }
  if (isOwnGroupAddr(fromEmail)) {
    const xOrigEmail = extractEmailAddress(msg?.xOriginalSender || '');
    const voicemailRelay = isVoicemailNotification(msg);
    if (
      xOrigEmail
      && !isOwnGroupAddr(xOrigEmail)
      && (voicemailRelay || (!AUTOMATED_LOCAL.test(xOrigEmail) && !/[._-]noreply@/i.test(xOrigEmail)))
    ) {
      const cleanedName = fromName.replace(/\s*'?\s*via\s+.+$/i, '').replace(/^['"]+|['"]+$/g, '').trim();
      return { email: xOrigEmail, name: cleanedName, relayedBy: fromEmail || null };
    }
  }
  return { email: fromEmail, name: fromName, relayedBy: null };
}

/**
 * Classifies one parsed Gmail message sender as `automated`, `our_team`, or `external`. Pure.
 *
 * @param {object} msg
 * @param {object} [o]
 * @param {Set<string>} [o.ourAddresses]
 * @param {Set<string>} [o.ourDomains]
 * @param {Set<string>} [o.groupAddresses]
 * @returns {'automated'|'our_team'|'external'}
 */
export function classifyMessageSender(msg, { ourAddresses = new Set(), ourDomains = new Set(), groupAddresses = new Set() } = {}) {
  const autoSubmitted = String(msg?.autoSubmitted || '').trim().toLowerCase();
  const precedence = String(msg?.precedence || '').trim().toLowerCase();
  const returnPath = String(msg?.returnPath || '').trim();
  const ownGroup = isGroupDelivery(msg, [...ourAddresses, ...groupAddresses], [...ourDomains]);

  if (
    (autoSubmitted && autoSubmitted !== 'no')
    || /^(bulk|junk|auto_reply)$/.test(precedence)
    || (!ownGroup && (
      precedence === 'list'
      || Boolean(String(msg?.listId || '').trim())
      || Boolean(String(msg?.listUnsubscribe || '').trim())
    ))
    || returnPath === '<>'
  ) {
    return 'automated';
  }

  if (isVoicemailNotification(msg)) {
    return 'external';
  }

  const { email } = effectiveSender(msg, { groupAddresses });
  const xOrigEmail = extractEmailAddress(msg?.xOriginalSender || '');
  if (
    AUTOMATED_LOCAL.test(email)
    || /[._-]noreply@/i.test(email)
    || (ownGroup && xOrigEmail && (AUTOMATED_LOCAL.test(xOrigEmail) || /[._-]noreply@/i.test(xOrigEmail)))
  ) {
    return 'automated';
  }

  const domain = emailDomain(email);
  if ((email && ourAddresses.has(email)) || (domain && ourDomains.has(domain))) {
    return 'our_team';
  }
  return 'external';
}

/**
 * Classifies an entire Gmail thread read-only by inspecting all messages chronologically and
 * reconciling against the support triage ledger. Pure.
 *
 * @param {{id: string, messages: object[]}} thread
 * @param {object} [o]
 * @param {Set<string>} [o.ourAddresses]
 * @param {Set<string>} [o.ourDomains]
 * @param {Set<string>} [o.groupAddresses]
 * @param {string} [o.intake]
 * @param {object} [o.ledgerEntries]
 * @param {number} [o.nowMs]
 * @returns {object}
 */
export function classifyThread(thread, { ourAddresses = new Set(), ourDomains = new Set(), groupAddresses = new Set(), intake = '', ledgerEntries = {}, nowMs = Date.now() } = {}) {
  const rawMsgs = Array.isArray(thread?.messages) ? thread.messages : [];
  const ordered = rawMsgs
    .map((m, idx) => ({ m, idx, ms: messageTimeMs(m) }))
    .sort((a, b) => (a.ms - b.ms) || (a.idx - b.idx))
    .map(({ m, ms }) => {
      const eff = effectiveSender(m, { groupAddresses });
      return {
        ...m,
        timeMs: ms,
        senderEmail: eff.email,
        senderName: eff.name,
        relayedBy: eff.relayedBy,
        senderRole: classifyMessageSender(m, { ourAddresses, ourDomains, groupAddresses }),
      };
    });

  const externalMessages = ordered.filter((m) => m.senderRole === 'external');
  const teamMessages = ordered.filter((m) => m.senderRole === 'our_team');
  const automatedMessages = ordered.filter((m) => m.senderRole === 'automated');

  const firstMsg = ordered[0] || null;
  const latestMsg = ordered[ordered.length - 1] || null;
  const firstExternal = externalMessages[0] || null;
  const latestExternal = externalMessages[externalMessages.length - 1] || null;

  const requesterMsg = firstExternal || firstMsg;
  const requesterEmail = requesterMsg?.senderEmail || '';
  const requesterName = requesterMsg?.senderName || '';
  const requesterDomain = emailDomain(requesterEmail);
  const relayedBy = requesterMsg?.relayedBy || null;

  const subject = String(latestMsg?.subject || firstMsg?.subject || '').trim() || '(no subject)';
  const topic = normalizeTopic(subject);
  const unread = ordered.some((m) => Array.isArray(m.labelIds) && m.labelIds.includes('UNREAD'));
  const hasAttachments = ordered.some((m) => Array.isArray(m.attachments) && m.attachments.length > 0);

  let state = 'automated';
  let reopened = false;
  let pendingReview = false;
  let waitingHours = null;
  let ledgerStatus = null;

  if (externalMessages.length === 0) {
    state = teamMessages.length > 0 ? 'internal' : 'automated';
  } else {
    const nonAutomated = ordered.filter((m) => m.senderRole !== 'automated');
    const lastMeaningful = nonAutomated[nonAutomated.length - 1] || latestExternal;
    const rawLedger = ledgerEntries?.[latestExternal.id] || null;
    const ledgerEntry = rawLedger && rawLedger.status !== 'dry_run' ? rawLedger : null;
    ledgerStatus = ledgerEntry?.status || null;

    if (
      lastMeaningful?.senderRole === 'our_team'
      || ledgerEntry?.status === 'sent'
      || ledgerEntry?.status === 'auto_replied'
    ) {
      state = 'replied';
    } else if (ledgerEntry?.status === 'skipped') {
      state = 'skipped';
    } else {
      state = 'unanswered';
      reopened = teamMessages.length > 0;
      pendingReview = ledgerEntry?.status === 'pending_review';
      waitingHours = latestExternal?.timeMs
        ? Number(Math.max(0, (nowMs - latestExternal.timeMs) / 3_600_000).toFixed(1))
        : 0;
    }
  }

  const participants = [...new Set(ordered.map((m) => m.senderEmail).filter(Boolean))];
  const snippetSource = (latestExternal || latestMsg)?.snippet || (latestExternal || latestMsg)?.text || '';
  const snippet = String(snippetSource).replace(/\s+/g, ' ').trim().slice(0, 180);
  const isSentOnlyMsg = (m) => Array.isArray(m?.labelIds)
    && m.labelIds.includes('SENT')
    && !m.labelIds.includes('INBOX')
    && !isGroupDelivery(m, [...ourAddresses, ...groupAddresses], [...ourDomains]);
  const sentOnly = ordered.length > 0 && ordered.every(isSentOnlyMsg);
  const groupDelivered = ordered.some((m) => isGroupDelivery(m, intake ? [intake] : [...groupAddresses, ...ourAddresses]));

  return {
    threadId: thread?.id || firstMsg?.threadId || '',
    latestMessageId: latestMsg?.id || '',
    latestExternalMessageId: latestExternal?.id || null,
    subject,
    topic,
    state,
    reopened,
    pendingReview,
    sentOnly,
    groupDelivered,
    ledgerStatus,
    requesterEmail,
    requesterName,
    requesterDomain,
    relayedBy,
    participants,
    messageCount: ordered.length,
    externalCount: externalMessages.length,
    teamReplyCount: teamMessages.length,
    automatedCount: automatedMessages.length,
    unread,
    hasAttachments,
    firstMessageAt: toIso(firstMsg?.timeMs),
    lastMessageAt: toIso(latestMsg?.timeMs),
    lastMessageMs: latestMsg?.timeMs || 0,
    lastSenderRole: latestMsg?.senderRole || null,
    lastSenderEmail: latestMsg?.senderEmail || null,
    waitingHours,
    snippet,
    messages: ordered,
  };
}

/** Summarizes classified threads into counts, waiting-time buckets, top domains/senders, and topic clusters. Pure. */
export function summarizeSnapshot(threads, meta = {}) {
  const counts = {
    total: threads.length,
    unanswered: 0,
    reopened: 0,
    pendingReview: 0,
    replied: 0,
    skipped: 0,
    automated: 0,
    internal: 0,
  };
  const aging = { under4h: 0, h4to24: 0, d1to3: 0, over3d: 0, oldestWaitingHours: null };
  const domainMap = new Map();
  const requesterMap = new Map();
  const topicMap = new Map();

  for (const t of threads) {
    if (t.state in counts) counts[t.state] += 1;
    if (t.reopened) counts.reopened += 1;
    if (t.pendingReview) counts.pendingReview += 1;

    if (t.state === 'unanswered' && Number.isFinite(t.waitingHours)) {
      if (t.waitingHours < 4) aging.under4h += 1;
      else if (t.waitingHours < 24) aging.h4to24 += 1;
      else if (t.waitingHours < 72) aging.d1to3 += 1;
      else aging.over3d += 1;
      aging.oldestWaitingHours = aging.oldestWaitingHours === null
        ? t.waitingHours
        : Math.max(aging.oldestWaitingHours, t.waitingHours);
    }

    if (t.externalCount > 0 && t.requesterEmail) {
      const dom = t.requesterDomain || '(unknown)';
      const dEntry = domainMap.get(dom) || { domain: dom, threads: 0, unanswered: 0 };
      dEntry.threads += 1;
      if (t.state === 'unanswered') dEntry.unanswered += 1;
      domainMap.set(dom, dEntry);

      const rEntry = requesterMap.get(t.requesterEmail) || { email: t.requesterEmail, name: t.requesterName || '', threads: 0, unanswered: 0 };
      rEntry.threads += 1;
      if (t.state === 'unanswered') rEntry.unanswered += 1;
      if (!rEntry.name && t.requesterName) rEntry.name = t.requesterName;
      requesterMap.set(t.requesterEmail, rEntry);

      const topEntry = topicMap.get(t.topic) || { topic: t.topic, threads: 0, unanswered: 0 };
      topEntry.threads += 1;
      if (t.state === 'unanswered') topEntry.unanswered += 1;
      topicMap.set(t.topic, topEntry);
    }
  }

  const sentOnlyThreads = threads.filter((t) => t.sentOnly).length;
  const inboundThreads = threads.length - sentOnlyThreads;
  const warnings = [];
  if (meta.intake && threads.length > 0 && inboundThreads === 0) {
    warnings.push(
      `All ${threads.length} matching thread(s) for ${meta.intake} exist only in ${meta.mailbox}'s SENT folder (0 inbound deliveries). Confirm ${meta.mailbox} is a member of Google Group ${meta.intake} with Subscription set to "Each email".`,
    );
  }

  const byActivity = (a, b) => (b.unanswered - a.unanswered) || (b.threads - a.threads);
  return {
    ...meta,
    warnings,
    counts,
    aging,
    topDomains: [...domainMap.values()].sort(byActivity).slice(0, 10),
    topRequesters: [...requesterMap.values()].sort(byActivity).slice(0, 10),
    topicClusters: [...topicMap.values()].sort(byActivity).slice(0, 15),
  };
}

function loadSnapshot(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`could not read inbox snapshot at ${file}: ${err.message}`);
  }
  return JSON.parse(raw);
}

function saveSnapshot(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmp, file);
}

function splitList(raw) {
  return String(raw || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

/**
 * Parses CLI arguments for `support-inbox`.
 *
 * @param {string[]} argv
 * @returns {object}
 */
export function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseOptions({
      args: argv,
      allowPositionals: true,
      options: {
        query: { type: 'string' },
        intake: { type: 'string' },
        'our-domain': { type: 'string' },
        'our-addresses': { type: 'string' },
        days: { type: 'string' },
        limit: { type: 'string' },
        state: { type: 'string' },
        'max-chars': { type: 'string' },
        'include-automated': { type: 'boolean' },
        space: { type: 'string' },
        thread: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
        stdin: { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    return { error: err.message };
  }
  const { values, positionals } = parsed;
  if (values.help) return { help: true };
  const [sub, ...rest] = positionals;
  if (!sub || !['scan', 'status', 'thread', 'post'].includes(sub)) {
    return { error: sub ? `unknown subcommand '${sub}'` : 'a subcommand is required (scan, status, thread, or post)' };
  }
  const json = values.json === true;

  if (sub === 'post') {
    if (rest.length) return { error: 'post takes flags only, no positional arguments' };
    const space = values.space ? values.space.trim() : '';
    if (!space) return { error: '--space <spaces/id> is required' };
    if (values.body !== undefined && values.stdin) return { error: 'use either --body or --stdin, not both' };
    if (values.body === undefined && !values.stdin) return { error: 'post body is required: pass --body "<text>" or --stdin' };
    return {
      sub,
      space,
      thread: values.thread ? values.thread.trim() : null,
      title: values.title ? values.title.trim() : '',
      body: values.body,
      stdin: values.stdin === true,
      json,
    };
  }

  if (sub === 'scan') {
    if (rest.length) return { error: 'scan takes flags only, no positional arguments' };
    let days = null;
    if (values.days !== undefined) {
      days = Number(values.days);
      if (!Number.isInteger(days) || days < 1 || days > 3650) return { error: '--days must be a whole number from 1 to 3650' };
    }
    let limit = DEFAULT_SCAN_LIMIT;
    if (values.limit !== undefined) {
      limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SCAN_LIMIT) {
        return { error: `--limit must be a whole number from 1 to ${MAX_SCAN_LIMIT}` };
      }
    }
    const intake = values.intake ? extractEmailAddress(values.intake) : '';
    if (values.intake && !intake) return { error: '--intake must be a valid email address' };
    return {
      sub,
      query: values.query ? values.query.trim() : '',
      intake,
      ourDomains: splitList(values['our-domain']).map((d) => d.replace(/^@/, '')),
      ourAddresses: splitList(values['our-addresses']).map(extractEmailAddress).filter(Boolean),
      days,
      limit,
      includeAutomated: values['include-automated'] === true,
      json,
    };
  }

  if (sub === 'status') {
    if (rest.length) return { error: 'status takes flags only, no positional arguments' };
    const state = (values.state || 'all').toLowerCase();
    if (!VALID_STATES.has(state)) return { error: `--state must be one of ${[...VALID_STATES].join(', ')}` };
    let limit = DEFAULT_STATUS_LIMIT;
    if (values.limit !== undefined) {
      limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SCAN_LIMIT) {
        return { error: `--limit must be a whole number from 1 to ${MAX_SCAN_LIMIT}` };
      }
    }
    return { sub, state, limit, json };
  }

  if (rest.length !== 1) return { error: 'thread needs exactly one Gmail thread or message id' };
  if (!VALID_ID.test(rest[0])) return { error: `'${rest[0]}' is not a valid Gmail thread or message id` };
  let maxChars = DEFAULT_MAX_CHARS;
  if (values['max-chars'] !== undefined) {
    maxChars = Number(values['max-chars']);
    if (!Number.isInteger(maxChars) || maxChars < 100 || maxChars > MAX_CHARS) {
      return { error: `--max-chars must be a whole number from 100 to ${MAX_CHARS}` };
    }
  }
  const intake = values.intake ? extractEmailAddress(values.intake) : '';
  if (values.intake && !intake) return { error: '--intake must be a valid email address' };
  return {
    sub,
    id: rest[0],
    intake,
    ourDomains: splitList(values['our-domain']).map((d) => d.replace(/^@/, '')),
    ourAddresses: splitList(values['our-addresses']).map(extractEmailAddress).filter(Boolean),
    maxChars,
    json,
  };
}

export async function resolveTeamIdentity(gmail, opts = {}) {
  const ourAddresses = new Set(opts.ourAddresses || []);
  const ourDomains = new Set(opts.ourDomains || []);
  const groupAddresses = new Set();
  const primaryAccount = extractEmailAddress(gmail.account);
  const addAddress = (addr) => {
    const email = extractEmailAddress(addr);
    if (!email) return;
    ourAddresses.add(email);
    const dom = emailDomain(email);
    if (dom && !CONSUMER_DOMAINS.has(dom)) ourDomains.add(dom);
  };
  addAddress(gmail.account);
  if (opts.intake) {
    const intakeEmail = extractEmailAddress(opts.intake);
    if (intakeEmail) {
      addAddress(intakeEmail);
      if (intakeEmail !== primaryAccount) groupAddresses.add(intakeEmail);
    }
  }
  if (typeof gmail.listSendAs === 'function') {
    try {
      const { aliases } = await gmail.listSendAs();
      for (const a of aliases || []) {
        addAddress(a.sendAsEmail);
        const aliasEmail = extractEmailAddress(a.sendAsEmail);
        if (!a.isPrimary && aliasEmail && aliasEmail !== primaryAccount) groupAddresses.add(aliasEmail);
      }
    } catch {
      // Best-effort only: Send-As discovery may be omitted in restricted mocks or read-only checks.
    }
  }
  return { ourAddresses, ourDomains, groupAddresses };
}

export function buildScanQuery({ query, intake, days }) {
  let q = query || (intake ? `(to:${intake} OR cc:${intake} OR list:${intake})` : 'in:inbox');
  if (days && !/\b(newer_than|after):/i.test(q)) q = `${q} newer_than:${days}d`;
  return q.trim();
}

function sortClassifiedThreads(threads) {
  return [...threads].sort((a, b) => {
    const rankDiff = (STATE_ORDER[a.state] ?? 9) - (STATE_ORDER[b.state] ?? 9);
    if (rankDiff !== 0) return rankDiff;
    if (a.state === 'unanswered') return (b.waitingHours || 0) - (a.waitingHours || 0);
    return (b.lastMessageMs || 0) - (a.lastMessageMs || 0);
  });
}

export function stripMessages(t) {
  const { messages, ...summary } = t;
  return summary;
}

function formatScanReport(snapshot, rowsLimit = 25) {
  const { counts, aging } = snapshot;
  const lines = [
    `Read-only inbox audit (${snapshot.mailbox} | query: ${JSON.stringify(snapshot.query)} | scanned ${snapshot.scannedAt}):`,
    `- Threads: ${counts.total}${snapshot.capped ? ` (capped; est. ~${snapshot.estimate})` : ''} — unanswered=${counts.unanswered} (reopened=${counts.reopened}, pending_review=${counts.pendingReview}), replied=${counts.replied}, skipped=${counts.skipped}, automated=${counts.automated}, internal=${counts.internal}`,
  ];
  for (const w of snapshot.warnings || []) lines.push(`- WARNING: ${w}`);
  if (counts.unanswered > 0) {
    lines.push(`- Unanswered aging: <4h=${aging.under4h}, 4-24h=${aging.h4to24}, 1-3d=${aging.d1to3}, >3d=${aging.over3d} (oldest: ${aging.oldestWaitingHours}h)`);
  }
  const unanswered = snapshot.threads.filter((t) => t.state === 'unanswered');
  if (unanswered.length) {
    lines.push('', `Unanswered external threads (${unanswered.length}, oldest waiting first):`);
    unanswered.slice(0, rowsLimit).forEach((t, i) => {
      const tags = [t.reopened ? 'REOPENED' : null, t.pendingReview ? 'PENDING REVIEW' : null, t.unread ? 'unread' : null].filter(Boolean);
      const tagStr = tags.length ? ` [${tags.join(', ')}]` : '';
      const who = t.requesterName ? `${t.requesterName} <${t.requesterEmail}>` : (t.requesterEmail || '(unknown)');
      lines.push(`${i + 1}. [${t.waitingHours}h waiting]${tagStr} ${who} | "${t.subject}" | thread ${t.threadId} | latest external ${t.latestExternalMessageId} (${t.messageCount} msgs)`);
      if (t.snippet) lines.push(`   ${t.snippet}`);
    });
  } else {
    lines.push('', 'No unanswered external inquiries in this scan window.');
  }
  if (snapshot.topDomains.length) {
    lines.push('', `Top external domains: ${snapshot.topDomains.slice(0, 6).map((d) => `${d.domain} (${d.threads}, ${d.unanswered} open)`).join(', ')}`);
  }
  if (snapshot.topicClusters.length) {
    lines.push(`Topics: ${snapshot.topicClusters.slice(0, 8).map((c) => `"${c.topic}" (${c.threads})`).join(', ')}`);
  }
  return lines.join('\n');
}

function formatStatusReport(snapshot, { state, limit }) {
  const rows = (state === 'all' ? snapshot.threads : snapshot.threads.filter((t) => t.state === state)).slice(0, limit);
  const { counts } = snapshot;
  const lines = [
    `Inbox snapshot (${snapshot.mailbox} | ${snapshot.scannedAt} | query: ${JSON.stringify(snapshot.query)}):`,
    `- Counts: total=${counts.total}, unanswered=${counts.unanswered}, replied=${counts.replied}, skipped=${counts.skipped}, automated=${counts.automated}, internal=${counts.internal}`,
  ];
  if (!rows.length) {
    lines.push(`No threads with state '${state}'.`);
    return lines.join('\n');
  }
  lines.push('', `Threads (${state}, showing ${rows.length}):`);
  rows.forEach((t, i) => {
    const age = t.state === 'unanswered' ? `${t.waitingHours}h wait` : (t.lastMessageAt || 'unknown');
    lines.push(`${i + 1}. [${t.state.toUpperCase()}${t.reopened ? '/REOPENED' : ''}] ${age} | ${t.requesterEmail || t.lastSenderEmail || '(unknown)'} | "${t.subject}" | thread ${t.threadId} (${t.messageCount} msgs)`);
  });
  return lines.join('\n');
}

function formatThreadReport(classified, maxChars) {
  const lines = [
    `Thread ${classified.threadId}: "${classified.subject}" | state=${classified.state}${classified.reopened ? ' (reopened)' : ''} | requester=${classified.requesterEmail || '(none)'} | ${classified.messageCount} message(s), oldest first`,
  ];
  if (classified.waitingHours !== null) lines.push(`Waiting: ${classified.waitingHours}h`);
  const perMsgMax = Math.max(100, Math.ceil(maxChars / Math.max(1, classified.messages.length)));
  classified.messages.forEach((m, i) => {
    const roleTag = m.senderRole === 'our_team' ? 'OUR TEAM' : (m.senderRole === 'automated' ? 'AUTOMATED' : 'EXTERNAL');
    const body = m.text || m.snippet || '(no text)';
    const trimmed = body.length > perMsgMax ? `${body.slice(0, perMsgMax)}\n[cut: ${body.length - perMsgMax} more chars]` : body;
    lines.push(
      '',
      `=== Message ${i + 1}/${classified.messages.length} [${roleTag}] ===`,
      `From: ${m.from || '(none)'}${m.replyTo ? ` | Reply-To: ${m.replyTo}` : ''} | Date: ${m.date || '(none)'}`,
      `Id: ${m.id}${m.labelIds?.length ? ` | Labels: ${m.labelIds.join(', ')}` : ''}`,
      '',
      trimmed,
    );
  });
  return lines.join('\n');
}

/**
 * Entry point for `support-inbox`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const now = deps.now || Date.now;
  const fail = (msg, code = 1) => { stderr.write(`support-inbox: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    if (args.sub === 'post') {
      const text = String(args.stdin ? (deps.stdinText ?? readFileSync(0, 'utf8')) : args.body).trim();
      if (!text) return fail('post body cannot be empty', 2);
      const address = makeAddress('gchat', { space: args.space, thread: args.thread });
      if (!address.space || !/^spaces\/[A-Za-z0-9_-]+$/.test(address.space)) {
        return fail(`'${args.space}' is not a valid Google Chat space name`, 2);
      }
      const runtime = deps.runtime || (!deps.db ? createCliRuntime({ stderr }) : null);
      const db = deps.db || runtime.db;
      const workCollection = deps.workCollection || runtime.collections.work;
      const at = new Date(now()).toISOString();
      const workId = `w-inbox-post-${now()}`;
      const envelope = {
        id: workId,
        type: 'R',
        parent_id: null,
        status: 'complete',
        intent: 'notification',
        title: args.title || 'Support inbox status update',
        instruction: `Post support inbox update to ${address.space}`,
        accept_criteria: null,
        context_summary: null,
        output: text,
        error: null,
        children: [],
        depends_on: [],
        source_channel: 'gchat',
        source_meta: { notification_type: 'inbox_update', preformatted: true, address },
        source_text: null,
        created_at: at,
        started_at: at,
        completed_at: at,
        updated_at: at,
        iteration: 0,
        project_id: null,
        memory_written: true,
        delivery_status: 'pending',
        delivery_address: address,
        platform_version: null,
      };
      const checked = validate(WORK_SCHEMA, envelope);
      if (!checked.valid) {
        throw new Error(`internal envelope validation failed: ${checked.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`);
      }
      await db.write(`${workCollection}/${workId}`, envelope);
      const out = { workId, space: address.space, thread: address.thread, status: 'queued' };
      if (args.json) stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      else stdout.write(`Queued support inbox briefing ${workId} -> ${address.space}${address.thread ? ` (${address.thread})` : ''}.\n`);
      return 0;
    }

    const needsRuntime = (args.sub !== 'thread' && !deps.snapshotFile)
      || (args.sub !== 'status' && (!deps.ledgerFile || !deps.gmail));
    const runtime = deps.runtime || (needsRuntime ? createCliRuntime({ stderr }) : null);
    const snapFile = args.sub !== 'thread' ? (deps.snapshotFile || snapshotPath(runtime)) : null;

    if (args.sub === 'status') {
      const snap = loadSnapshot(snapFile);
      if (!snap) return fail('no inbox snapshot saved yet; run `support-inbox scan` first');
      if (args.json) {
        const filtered = (args.state === 'all' ? snap.threads : snap.threads.filter((t) => t.state === args.state)).slice(0, args.limit);
        stdout.write(`${JSON.stringify({ ...snap, threads: filtered }, null, 2)}\n`);
        return 0;
      }
      stdout.write(`${formatStatusReport(snap, args)}\n`);
      return 0;
    }

    const gmail = deps.gmail || createGmailClient({ instance: runtime.instance, getAccessToken: runtime.getAccessToken, fetch: runtime.fetch });
    const lFile = deps.ledgerFile || ledgerPath(runtime);
    const ledger = loadLedger(lFile);
    const identity = await resolveTeamIdentity(gmail, args);

    if (args.sub === 'thread') {
      let thread;
      try {
        thread = await gmail.getThread(args.id);
      } catch (err) {
        if (err.kind === 'not_found' && typeof gmail.getMessage === 'function') {
          const msg = await gmail.getMessage(args.id);
          thread = await gmail.getThread(msg.threadId);
        } else {
          throw err;
        }
      }
      const classified = classifyThread(thread, {
        ourAddresses: identity.ourAddresses,
        ourDomains: identity.ourDomains,
        groupAddresses: identity.groupAddresses,
        intake: args.intake,
        ledgerEntries: ledger.entries,
        nowMs: now(),
      });
      if (args.json) {
        stdout.write(`${JSON.stringify(classified, null, 2)}\n`);
        return 0;
      }
      stdout.write(`${formatThreadReport(classified, args.maxChars)}\n`);
      return 0;
    }

    const query = buildScanQuery(args);
    const nowMs = now();
    const listed = await gmail.listThreads({ query, limit: args.limit });
    const classified = sortClassifiedThreads((listed.threads || []).map((t) => stripMessages(classifyThread(t, {
      ourAddresses: identity.ourAddresses,
      ourDomains: identity.ourDomains,
      groupAddresses: identity.groupAddresses,
      intake: args.intake,
      ledgerEntries: ledger.entries,
      nowMs,
    }))));
    const snapshot = summarizeSnapshot(classified, {
      version: 1,
      mailbox: gmail.account,
      ...(args.intake ? { intake: args.intake } : {}),
      query,
      ourAddresses: [...identity.ourAddresses],
      ourDomains: [...identity.ourDomains],
      scannedAt: new Date(nowMs).toISOString(),
      capped: Boolean(listed.capped),
      estimate: Number(listed.estimate) || classified.length,
      threads: classified,
    });
    saveSnapshot(snapFile, snapshot);

    if (args.json) {
      const visibleThreads = args.includeAutomated
        ? snapshot.threads
        : snapshot.threads.filter((t) => t.state !== 'automated');
      const omittedAutomated = snapshot.threads.length - visibleThreads.length;
      const output = args.includeAutomated
        ? snapshot
        : { ...snapshot, omittedAutomated, threads: visibleThreads };
      stdout.write(`${JSON.stringify(output, null, 2)}\n`);
      return 0;
    }
    stdout.write(`${formatScanReport(snapshot)}\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
