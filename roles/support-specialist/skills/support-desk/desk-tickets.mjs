#!/usr/bin/env node
// roles/support-specialist/skills/support-desk/desk-tickets.mjs: lists, inspects, assigns, and
// updates tickets in the optional paraclete-support-desk portal via OIDC service authentication.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createSupportDeskClient } from '../../../../agent/providers/support-desk.mjs';

export const USAGE = [
  'Usage: desk-tickets list [--status <s1,s2>] [--inbox <id>] [--q "<search>"] [--assignee <email>] [--policy <id>] [--limit <n>] [--full] [--url <https://...>] [--json]',
  '       desk-tickets get <ticket-id> [--url <https://...>] [--json]',
  '       desk-tickets status <ticket-id> --to <status> [--reason "<text>"] [--url <https://...>] [--json]',
  '       desk-tickets assign <ticket-id> (--to <email> | --unassign) [--url <https://...>] [--json]',
].join('\n');

const VALID_STATUSES = new Set([
  'new', 'needs_review', 'open', 'waiting_on_customer', 'reopened', 'escalated', 'resolved', 'spam_quarantine',
]);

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
        reason: { type: 'string' },
        unassign: { type: 'boolean' },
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
  if (!sub || !['list', 'get', 'status', 'assign'].includes(sub)) {
    return { error: sub ? `unknown subcommand '${sub}'` : 'subcommand required (list, get, status, or assign)' };
  }
  const common = { sub, url: values.url || '', json: values.json === true };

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
    return { ...common, id, to, reason: values.reason ? values.reason.trim() : '' };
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
      const data = await client.updateTicket(args.id, { status: args.to, ...(args.reason ? { reason: args.reason } : {}) });
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      stdout.write(`Updated ticket ${args.id} status -> ${args.to}.\n`);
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
