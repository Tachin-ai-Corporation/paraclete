#!/usr/bin/env node
// roles/support-specialist/skills/support-desk/desk-tickets.mjs: lists, inspects, assigns, and
// updates tickets in the optional paraclete-support-desk portal via OIDC service authentication.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createSupportDeskClient } from '../../../../agent/providers/support-desk.mjs';
import { createGmailClient, extractEmailAddress } from '../../../../agent/providers/workspace-gmail.mjs';
import {
  buildScanQuery, classifyThread, resolveTeamIdentity, stripMessages,
} from '../support-triage/support-inbox.mjs';
import { ledgerPath, loadLedger } from '../support-triage/support-ledger.mjs';

export const USAGE = [
  'Usage: desk-tickets list [--status <s1,s2>] [--inbox <id>] [--q "<search>"] [--assignee <email>] [--policy <id>] [--limit <n>] [--full] [--url <https://...>] [--json]',
  '       desk-tickets get <ticket-id> [--url <https://...>] [--json]',
  '       desk-tickets status <ticket-id> --to <status> [--resolution <completed|no_action_needed|duplicate>] [--reason "<text>"] [--url <https://...>] [--json]',
  '       desk-tickets assign <ticket-id> (--to <email> | --unassign) [--url <https://...>] [--json]',
  '       desk-tickets snapshot [--intake <address>] [--our-domain "<d1,d2>"] [--our-addresses "<a,b>"] [--days <n>] [--waiting-hours <n>] [--limit <n>] [--url <https://...>] [--json]',
].join('\n');

const VALID_STATUSES = new Set([
  'new', 'needs_review', 'open', 'waiting_on_customer', 'reopened', 'escalated', 'resolved', 'spam_quarantine',
]);
const VALID_RESOLUTIONS = new Set(['completed', 'no_action_needed', 'duplicate']);
const UNTRIAGED_CHECK_STATUSES = new Set(['new', 'reopened', 'open', 'needs_review', 'escalated']);
const AUTOMATED_QUARANTINE_SENDER = /^(mailer-daemon|postmaster|bounces?|noreply|no-reply|donotreply|do-not-reply|voice-noreply)@/i;

/**
 * Strips bulky draft prose and internal Firestore metadata from a ticket list row while keeping
 * every operational field intact. Use `desk-tickets get <id>` (or `list --full`) for full drafts.
 *
 * @param {object} t
 * @returns {object}
 */
export function compactTicketRow(t) {
  if (!t || typeof t !== 'object') return t;
  const out = {};
  for (const [k, v] of Object.entries(t)) {
    if (k === 'activeDraft' || k === '_name' || k === '_updateTime') continue;
    out[k] = v;
  }
  const hasDraft = Boolean(t.activeDraft || t.hasDraft);
  out.hasDraft = hasDraft;
  if (hasDraft) {
    out.draftRevision = t.activeDraft?.revision ?? t.draftRevision ?? 1;
    out.draftUpdatedAt = t.activeDraft?.updatedAt ?? t.draftUpdatedAt ?? null;
  }
  return out;
}

/**
 * Parses CLI arguments for `desk-tickets`.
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
        status: { type: 'string' },
        inbox: { type: 'string' },
        q: { type: 'string' },
        assignee: { type: 'string' },
        policy: { type: 'string' },
        limit: { type: 'string' },
        full: { type: 'boolean' },
        to: { type: 'string' },
        resolution: { type: 'string' },
        reason: { type: 'string' },
        unassign: { type: 'boolean' },
        'our-domain': { type: 'string' },
        'our-addresses': { type: 'string' },
        intake: { type: 'string' },
        days: { type: 'string' },
        'waiting-hours': { type: 'string' },
        url: { type: 'string' },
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
  if (!sub || !['list', 'get', 'status', 'assign', 'snapshot'].includes(sub)) {
    return { error: sub ? `unknown subcommand '${sub}'` : 'subcommand required (list, get, status, assign, or snapshot)' };
  }
  const common = { sub, url: values.url || '', json: values.json === true };

  if (sub === 'snapshot') {
    if (rest.length) return { error: 'snapshot takes flags only, no positional arguments' };
    let days = 2;
    if (values.days !== undefined) {
      days = Number(values.days);
      if (!Number.isInteger(days) || days < 1 || days > 90) return { error: '--days must be 1..90' };
    }
    let waitingHours = 24;
    if (values['waiting-hours'] !== undefined) {
      waitingHours = Number(values['waiting-hours']);
      if (!Number.isFinite(waitingHours) || waitingHours < 0) return { error: '--waiting-hours must be >= 0' };
    }
    let limit = 50;
    if (values.limit !== undefined) {
      limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { error: '--limit must be 1..200' };
    }
    const intake = values.intake ? extractEmailAddress(values.intake) : '';
    if (values.intake && !intake) return { error: '--intake must be a valid email address' };
    const splitList = (v) => String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    return {
      ...common,
      intake,
      ourDomains: splitList(values['our-domain']).map((d) => d.replace(/^@/, '')),
      ourAddresses: splitList(values['our-addresses']).map(extractEmailAddress).filter(Boolean),
      days,
      waitingHours,
      limit,
    };
  }

  if (sub === 'list') {
    if (rest.length) return { error: 'list takes flags only, no positional arguments' };
    let limit = 25;
    if (values.limit !== undefined) {
      limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { error: '--limit must be 1..200' };
    }
    return {
      ...common,
      status: values.status ? values.status.trim() : '',
      inbox: values.inbox ? values.inbox.trim() : '',
      q: values.q ? values.q.trim() : '',
      assignee: values.assignee ? values.assignee.trim().toLowerCase() : '',
      policy: values.policy ? values.policy.trim() : '',
      limit,
      full: values.full === true,
    };
  }

  if (rest.length !== 1) return { error: `${sub} requires exactly one <ticket-id>` };
  const id = String(rest[0] || '').trim();
  if (!id || id.includes('/')) return { error: `invalid ticket id '${rest[0]}'` };

  if (sub === 'get') return { ...common, id };

  if (sub === 'status') {
    const to = String(values.to || '').trim().toLowerCase();
    if (!VALID_STATUSES.has(to)) return { error: `--to must be one of ${[...VALID_STATUSES].join(', ')}` };
    const resolution = values.resolution ? String(values.resolution).trim().toLowerCase() : '';
    if (resolution && !VALID_RESOLUTIONS.has(resolution)) {
      return { error: `--resolution must be one of ${[...VALID_RESOLUTIONS].join(', ')}` };
    }
    return { ...common, id, to, resolution, reason: values.reason ? values.reason.trim() : '' };
  }

  if (values.unassign && values.to) return { error: 'use either --to or --unassign, not both' };
  if (!values.unassign && !values.to) return { error: 'assign requires --to <email> or --unassign' };
  return { ...common, id, to: values.unassign ? null : values.to.trim().toLowerCase() };
}

/**
 * Entry point for `desk-tickets`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (msg, code = 1) => { stderr.write(`desk-tickets: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createSupportDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });

    if (args.sub === 'snapshot') {
      const nowMs = (deps.now || Date.now)();
      const checkGmail = Boolean(args.intake || deps.gmail);
      const [policiesRes, allRes, activeRes, waitingRes, quarantineRes, gmailScan] = await Promise.all([
        typeof client.listPolicies === 'function' ? client.listPolicies({}) : Promise.resolve({ policies: [] }),
        client.listTickets({ limit: 200, detail: 'compact' }),
        client.listTickets({ status: 'new,open,needs_review,reopened,escalated', limit: 100, detail: 'compact' }),
        client.listTickets({ status: 'waiting_on_customer', limit: 100, detail: 'compact' }),
        client.listTickets({ status: 'spam_quarantine', limit: 50, detail: 'compact' }),
        (async () => {
          if (!checkGmail) return null;
          const gmail = deps.gmail || (runtime
            ? createGmailClient({ instance: runtime.instance, getAccessToken: runtime.getAccessToken, fetch: runtime.fetch })
            : null);
          if (!gmail) return null;
          const lFile = deps.ledgerFile || (runtime ? ledgerPath(runtime) : null);
          const ledger = lFile ? loadLedger(lFile) : { entries: {} };
          const identity = await resolveTeamIdentity(gmail, args);
          const query = buildScanQuery({ intake: args.intake, days: args.days });
          const listed = await gmail.listThreads({ query, limit: args.limit });
          const classified = (listed.threads || []).map((t) => stripMessages(classifyThread(t, {
            ourAddresses: identity.ourAddresses,
            ourDomains: identity.ourDomains,
            groupAddresses: identity.groupAddresses,
            intake: args.intake,
            ledgerEntries: ledger.entries,
            nowMs,
          })));
          return { query, capped: Boolean(listed.capped), threads: classified };
        })(),
      ]);

      const policies = (policiesRes?.policies || policiesRes?.items || []).map((p) => ({
        id: p.id, name: p.name, enabled: p.enabled !== false, category: p.category || null,
      }));
      const enabledPolicies = policies.filter((p) => p.enabled);
      const activeTickets = (activeRes?.tickets || []).map(compactTicketRow);
      const waitingTickets = (waitingRes?.tickets || []).map(compactTicketRow);
      const quarantineTickets = (quarantineRes?.tickets || []).map(compactTicketRow);
      const untriagedTickets = activeTickets.filter((t) => (
        UNTRIAGED_CHECK_STATUSES.has(t.status) && (!t.aiTriage || t.status === 'new' || t.status === 'reopened')
      ));
      const waitingThresholdMs = args.waitingHours * 3_600_000;
      const agingWaitingTickets = waitingTickets.filter((t) => {
        const refMs = Date.parse(t.lastActionAt || t.lastMessageAt || t.createdAt || '');
        return Number.isFinite(refMs) ? (nowMs - refMs) >= waitingThresholdMs : (Number(t.ageMs) || 0) >= waitingThresholdMs;
      });
      const quarantineWindowMs = args.days * 24 * 3_600_000;
      const recentQuarantinedTickets = quarantineTickets.filter((t) => {
        const subj = String(t.subject || '').trim();
        const isActionableVoicemail = /\b(?:voicemail|voice\s+message|text\s+message)\b/i.test(subj) && !/\bmissed\s+call\b/i.test(subj);
        const sender = String(t.requester?.email || '').trim().toLowerCase();
        if (!isActionableVoicemail && (/\bmissed\s+call\b/i.test(subj) || (sender && AUTOMATED_QUARANTINE_SENDER.test(sender)))) {
          return false;
        }
        const createdMs = Date.parse(t.createdAt || t.lastMessageAt || '');
        return Number.isFinite(createdMs) ? (nowMs - createdMs) <= quarantineWindowMs : true;
      });
      const suspectedRelayQuarantine = recentQuarantinedTickets.filter(
        (t) => t.quarantineReason === 'relayed_group_dmarc_fail_unconfigured',
      );

      const knownThreadIds = new Set(
        [...(allRes?.tickets || []), ...quarantineTickets].map((t) => t.gmailThreadId).filter(Boolean),
      );
      const inboxCheck = gmailScan ? {
        query: gmailScan.query,
        capped: gmailScan.capped,
        scannedThreads: gmailScan.threads.length,
        unsyncedExternalThreads: gmailScan.threads.filter((t) => t.state === 'unanswered' && !knownThreadIds.has(t.threadId)),
        unskippedAutomatedThreads: gmailScan.threads.filter((t) => t.state === 'automated' && t.ledgerStatus !== 'skipped'),
      } : null;

      const quietQueue = activeTickets.length === 0
        && untriagedTickets.length === 0
        && suspectedRelayQuarantine.length === 0
        && (!inboxCheck || inboxCheck.unsyncedExternalThreads.length === 0);

      const snapshot = {
        checkedAt: new Date(nowMs).toISOString(),
        quietQueue,
        policiesCount: enabledPolicies.length,
        policies: enabledPolicies,
        counts: activeRes?.counts || allRes?.counts || {},
        activeTickets,
        untriagedTickets,
        agingWaitingTickets,
        recentQuarantinedTickets,
        inboxCheck,
      };
      if (args.json) { stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`); return 0; }
      stdout.write(
        `Support Desk snapshot: quiet=${snapshot.quietQueue} | active=${activeTickets.length} (untriaged=${untriagedTickets.length}) | agingWaiting(>=${args.waitingHours}h)=${agingWaitingTickets.length}`
        + `${recentQuarantinedTickets.length > 0 ? ` | quarantined(${args.days}d)=${recentQuarantinedTickets.length}` : ''}`
        + `${inboxCheck ? ` | unsyncedExternal=${inboxCheck.unsyncedExternalThreads.length}` : ''}\n`,
      );
      return 0;
    }

    if (args.sub === 'list') {
      const data = await client.listTickets({
        status: args.status,
        inboxId: args.inbox,
        q: args.q,
        assignee: args.assignee,
        policy: args.policy,
        limit: args.limit,
        ...(args.full ? { detail: 'full' } : { detail: 'compact' }),
      });
      if (args.json) {
        const out = args.full
          ? data
          : { ...data, tickets: (data.tickets || []).map(compactTicketRow) };
        stdout.write(`${JSON.stringify(out, null, 2)}\n`);
        return 0;
      }
      const rows = data.tickets || [];
      if (!rows.length) { stdout.write('No matching tickets.\n'); return 0; }
      stdout.write(`Tickets (${rows.length}):\n`);
      for (const t of rows) {
        stdout.write(`- ${t.ticketNumber || t.id} [${t.status}/${t.priority}] ${t.requester?.email || '(unknown)'} — "${t.subject}" (${t.inboxAddress || t.inboxId})\n`);
      }
      return 0;
    }

    if (args.sub === 'get') {
      const data = await client.getTicket(args.id);
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      const t = data.ticket || data;
      stdout.write(`${t.ticketNumber || t.id}: "${t.subject}" [${t.status}/${t.priority}] requester=${t.requester?.email || '(none)'} inbox=${t.inboxAddress || t.inboxId}\n`);
      for (const m of data.messages || []) {
        stdout.write(`\n[${m.kind}] ${m.fromEmail || m.authorEmail || ''} (${m.createdAt || ''}):\n${m.textBody || m.body || ''}\n`);
      }
      return 0;
    }

    if (args.sub === 'status') {
      const data = await client.updateTicket(args.id, {
        status: args.to,
        ...(args.resolution ? { resolution: args.resolution } : {}),
        ...(args.reason ? { reason: args.reason } : {}),
      });
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      stdout.write(`Updated ticket ${args.id} status -> ${args.to}${args.resolution ? ` (${args.resolution})` : ''}.\n`);
      return 0;
    }

    const data = await client.updateTicket(args.id, { assigneeEmail: args.to });
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    stdout.write(args.to ? `Assigned ticket ${args.id} -> ${args.to}.\n` : `Unassigned ticket ${args.id}.\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
