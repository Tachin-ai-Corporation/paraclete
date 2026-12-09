#!/usr/bin/env node
// roles/support-specialist/skills/support-desk/desk-forward.mjs: forwards an inbound Support Desk
// ticket email (preserving all attachments) to an allowlisted internal destination, posts an
// internal audit note, records the forward in support-ledger, and optionally closes the ticket.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createSupportDeskClient } from '../../../../agent/providers/support-desk.mjs';
import { createGmailClient, extractEmailAddress } from '../../../../agent/providers/workspace-gmail.mjs';
import {
  extractAllowedInternalDomains, extractForwardingRoutes, forwardSafetyProblem,
} from '../support-triage/gmail-forward.mjs';
import { getEntry, ledgerPath, upsertEntry } from '../support-triage/support-ledger.mjs';

export const USAGE = 'Usage: desk-forward <ticket-id> --to "<address>" [--from "<address>"] [--note "<text>" | --stdin] [--close] [--reason "<text>"] [--project <id>] [--auto] [--allow-repeat] [--force] [--url <https://...>] [--json]';

const VALID_PROJECT_ID = /^[a-z0-9][a-z0-9_-]*$/i;

/**
 * Resolves the underlying Gmail message id for a Support Desk ticket's inbound email. Pure.
 *
 * @param {object} data result from getTicket(id)
 * @returns {string}
 */
export function resolveTicketGmailMessageId(data) {
  const ticket = data?.ticket || data || {};
  const messages = Array.isArray(data?.messages) ? data.messages : [];
  const inbound = [...messages].reverse().find((m) => m?.kind === 'inbound_email' && (m?.gmailMessageId || m?.id));
  const anyWithGmail = inbound || [...messages].reverse().find((m) => m?.gmailMessageId);
  if (anyWithGmail?.gmailMessageId) return String(anyWithGmail.gmailMessageId).trim();
  if (anyWithGmail?.id) return String(anyWithGmail.id).replace(/^msg_/, '').trim();
  return String(ticket?.gmailThreadId || '').trim();
}

/**
 * Parses CLI arguments for `desk-forward`.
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
        to: { type: 'string' },
        from: { type: 'string' },
        note: { type: 'string' },
        stdin: { type: 'boolean' },
        close: { type: 'boolean' },
        reason: { type: 'string' },
        project: { type: 'string' },
        auto: { type: 'boolean' },
        'allow-repeat': { type: 'boolean' },
        force: { type: 'boolean' },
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
  if (positionals.length !== 1) return { error: 'exactly one <ticket-id> is required' };
  const id = String(positionals[0] || '').trim();
  if (!id || id.includes('/')) return { error: `invalid ticket id '${positionals[0]}'` };
  if (!String(values.to || '').trim()) return { error: '--to "<address>" is required' };
  if (values.note !== undefined && values.stdin === true) {
    return { error: 'use either --note or --stdin, not both' };
  }
  const project = values.project ? values.project.trim() : 'support';
  if (!VALID_PROJECT_ID.test(project)) return { error: `invalid --project '${project}'` };

  return {
    id,
    to: values.to.trim(),
    from: values.from ? values.from.trim() : '',
    note: values.note,
    stdin: values.stdin === true,
    close: values.close === true,
    reason: values.reason ? values.reason.trim() : '',
    project,
    auto: values.auto === true,
    allowRepeat: values['allow-repeat'] === true,
    force: values.force === true,
    url: values.url || '',
    json: values.json === true,
  };
}

/**
 * Entry point for `desk-forward`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const now = deps.now || Date.now;
  const fail = (msg, code = 1) => { stderr.write(`desk-forward: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const toEmail = extractEmailAddress(args.to);
    const noteText = args.stdin
      ? String(deps.stdinText ?? readFileSync(0, 'utf8')).trim()
      : String(args.note ?? '').trim();

    const needsRuntime = !deps.client || !deps.gmail || !deps.ledgerFile || deps.projectDoc === undefined;
    const runtime = deps.runtime || (needsRuntime ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createSupportDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });
    const gmail = deps.gmail || createGmailClient({ instance: runtime.instance, getAccessToken: runtime.getAccessToken, fetch: deps.fetch });
    const file = deps.ledgerFile || ledgerPath(runtime);

    const data = await client.getTicket(args.id);
    const ticket = data?.ticket || data;
    const messages = Array.isArray(data?.messages) ? data.messages : [];
    const ticketRef = ticket?.ticketNumber || ticket?.id || args.id;
    const ticketDocId = ticket?.id || args.id;

    const gmailMessageId = resolveTicketGmailMessageId(data);
    if (!gmailMessageId) {
      return fail(`ticket ${ticketRef} has no inbound Gmail message id to forward`, 1);
    }

    const existingLedger = file ? getEntry(file, gmailMessageId) : null;
    const markerA = `[forwarded -> ${toEmail}]`;
    const markerB = `[auto-forwarded -> ${toEmail}]`;
    const duplicateInNotes = messages.some((m) => {
      if (m?.kind !== 'internal_note') return false;
      const bodyLower = String(m?.textBody || m?.body || '').toLowerCase();
      return bodyLower.includes(markerA) || bodyLower.includes(markerB);
    });
    const duplicateInLedger = existingLedger?.status === 'forwarded' && existingLedger?.forwardedTo === toEmail;
    if ((duplicateInNotes || duplicateInLedger) && !args.allowRepeat) {
      return fail(
        `ticket ${ticketRef} (message ${gmailMessageId}) was already forwarded to ${toEmail}. Pass --allow-repeat only when sending another forward intentionally.`,
        1,
      );
    }

    const projectDoc = deps.projectDoc !== undefined
      ? deps.projectDoc
      : (runtime?.db ? await runtime.db.read(`${runtime.collections.projects}/${args.project}`).catch(() => null) : null);

    const effectiveFrom = args.from || ticket?.inboxAddress || projectDoc?.context?.outbound_send_as?.ref || '';
    const intakeEmail = ticket?.inboxAddress || projectDoc?.context?.intake_address?.ref || '';
    const routes = extractForwardingRoutes(projectDoc);
    const allowedDomains = extractAllowedInternalDomains({
      agentEmail: gmail.account,
      fromEmail: effectiveFrom,
      intakeEmail,
      projectDoc,
    });

    const problem = forwardSafetyProblem({
      toEmail,
      agentEmail: gmail.account,
      fromEmail: effectiveFrom,
      intakeEmail,
      allowedDomains,
      routes,
      auto: args.auto,
      force: args.force,
    });
    if (problem) return fail(problem, 1);

    const matchedRoute = routes.find((r) => r.address === toEmail) || null;
    const headerNote = `Routed from Support Desk ${ticketRef}${matchedRoute?.department ? ` -> ${matchedRoute.department}` : ''}${noteText ? `: ${noteText}` : '.'}`;

    const sent = await gmail.forwardMessage({
      messageId: gmailMessageId,
      to: toEmail,
      from: effectiveFrom,
      note: headerNote,
    });

    const at = new Date(now()).toISOString();
    if (file) {
      upsertEntry(file, gmailMessageId, {
        ticketId: ticketRef,
        threadId: ticket?.gmailThreadId || '',
        from: ticket?.requester?.email || existingLedger?.from || '',
        subject: ticket?.subject || sent.subject || '',
        status: 'forwarded',
        resolution: 'forwarded',
        forwardedTo: toEmail,
        forwardedDepartment: matchedRoute?.department || '',
        forwardedNote: headerNote,
        forwardedAttachmentCount: sent.attachmentCount ?? 0,
        firstSeenAt: existingLedger?.firstSeenAt || at,
        gmailDraftId: null,
        sentMessageId: sent.id,
        sentThreadId: sent.threadId,
        sentFrom: sent.from,
        sentTo: sent.to,
        sentAt: at,
        updatedAt: at,
      });
    }

    const attList = Array.isArray(sent.attachments) && sent.attachments.length
      ? sent.attachments.map((a) => `${a.filename} (${a.size ?? 0} B)`).join(', ')
      : 'none';
    const closeReason = args.reason
      || `Forwarded to ${toEmail}${matchedRoute?.department ? ` (${matchedRoute.department})` : ''}; no support response needed`;
    const tag = args.auto ? 'Auto-Forwarded' : 'Forwarded';
    const noteLines = [
      `[${tag} -> ${toEmail}]${matchedRoute?.department ? ` (${matchedRoute.department})` : ''}`,
      `- Ticket: ${ticketRef} | Inbound Gmail id: ${gmailMessageId}`,
      `- Forwarded Gmail id: ${sent.id} | From: ${sent.from}`,
      `- Attachments preserved (${sent.attachmentCount ?? 0}): ${attList}`,
      ...(noteText ? [`- Routing note: ${noteText}`] : []),
      args.close
        ? `- Disposition: ticket resolved (${closeReason}); no reply sent to external requester.`
        : '- Disposition: forwarded internally; ticket left open for follow-up.',
    ];
    await client.addNote(ticketDocId, { body: noteLines.join('\n') });

    let nextStatus = ticket?.status || null;
    if (args.close) {
      await client.updateTicket(ticketDocId, { status: 'resolved', reason: closeReason });
      nextStatus = 'resolved';
    }

    const out = {
      ticketId: ticketRef,
      ticketDocId,
      messageId: gmailMessageId,
      sentMessageId: sent.id,
      threadId: sent.threadId,
      from: sent.from,
      to: sent.to,
      department: matchedRoute?.department || '',
      subject: sent.subject,
      attachmentCount: sent.attachmentCount ?? 0,
      attachments: sent.attachments || [],
      closed: args.close,
      status: nextStatus,
      ...(args.close ? { reason: closeReason } : {}),
    };
    if (args.json) {
      stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return 0;
    }
    stdout.write(
      `Forwarded ${ticketRef} -> ${sent.to} (${out.attachmentCount} attachment(s), sentMessageId=${sent.id})${args.close ? '; ticket resolved' : ''}.\n`,
    );
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
