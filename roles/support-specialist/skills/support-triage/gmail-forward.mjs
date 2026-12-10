#!/usr/bin/env node
// roles/support-specialist/skills/support-triage/gmail-forward.mjs: forwards an inbound Gmail
// message (including original attachments) to an allowlisted internal destination for the
// support-specialist role, enforcing internal-domain, forwarding_routes allowlist, self-loop, and
// duplicate-forward ledger guards.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createGmailClient, extractEmailAddress } from '../../../../agent/providers/workspace-gmail.mjs';
import { getEntry, ledgerPath, upsertEntry } from './support-ledger.mjs';

export const USAGE = 'Usage: gmail-forward <message-id> --to "<address>" [--from "<address>"] [--cc "<addresses>"] [--note "<text>" | --stdin] [--project <id>] [--auto] [--soc2] [--allow-repeat] [--force] [--json]';

const VALID_ID = /^[A-Za-z0-9_-]+$/;
const VALID_PROJECT_ID = /^[a-z0-9][a-z0-9_-]*$/i;
const CONSUMER_DOMAINS = new Set(['gmail.com', 'googlemail.com']);
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const DOMAIN_RE = /\b([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)\b/gi;

function emailDomain(addr) {
  const s = extractEmailAddress(addr);
  const idx = s.lastIndexOf('@');
  const dom = idx >= 0 ? s.slice(idx + 1).toLowerCase() : '';
  return dom && !CONSUMER_DOMAINS.has(dom) ? dom : '';
}

function splitAddresses(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Extracts normalized allowlisted forwarding routes from `project.context.forwarding_routes`. Pure.
 *
 * @param {object|null} projectDoc
 * @returns {Array<{id: string, address: string, department: string, whatGoesHere: string,
 *   noReplyCloseWhen: string, replyOrKeepOpenWhen: string}>}
 */
export function extractForwardingRoutes(projectDoc) {
  const pkt = projectDoc?.context?.forwarding_routes;
  if (!pkt || typeof pkt !== 'object') return [];

  const byAddr = new Map();
  const addRoute = (item) => {
    const rawAddr = typeof item === 'string' ? item : (item?.address || item?.email || item?.to || '');
    const address = extractEmailAddress(rawAddr);
    if (!address) return;
    if (byAddr.has(address)) return;
    byAddr.set(address, {
      id: typeof item === 'object' && item?.id ? String(item.id).trim() : address.split('@')[0],
      address,
      department: typeof item === 'object' && item?.department ? String(item.department).trim() : '',
      whatGoesHere: typeof item === 'object' && item?.what_goes_here ? String(item.what_goes_here).trim() : '',
      noReplyCloseWhen: typeof item === 'object' && item?.no_reply_close_when ? String(item.no_reply_close_when).trim() : '',
      replyOrKeepOpenWhen: typeof item === 'object' && item?.reply_or_keep_open_when ? String(item.reply_or_keep_open_when).trim() : '',
    });
  };

  if (Array.isArray(pkt.routes)) {
    for (const r of pkt.routes) addRoute(r);
  }
  if (Array.isArray(pkt.addresses)) {
    for (const a of pkt.addresses) addRoute(a);
  }
  if (typeof pkt.ref === 'string' && pkt.ref.includes('@')) {
    for (const m of pkt.ref.matchAll(EMAIL_RE)) addRoute(m[0]);
  }
  return [...byAddr.values()];
}

/**
 * Computes the set of internal organization email domains from the agent's mailbox, alias,
 * intake address, and `project.context.our_domains`. Excludes public consumer mail domains. Pure.
 *
 * @param {object} [o]
 * @returns {Set<string>}
 */
export function extractAllowedInternalDomains({
  agentEmail = '', fromEmail = '', intakeEmail = '', projectDoc = null,
} = {}) {
  const domains = new Set();
  const addDom = (d) => {
    const clean = String(d || '').trim().toLowerCase().replace(/^@/, '');
    if (clean && clean.includes('.') && !CONSUMER_DOMAINS.has(clean)) domains.add(clean);
  };
  for (const addr of [
    agentEmail,
    fromEmail,
    intakeEmail,
    projectDoc?.context?.intake_address?.ref,
    projectDoc?.context?.outbound_send_as?.ref,
  ]) {
    const dom = emailDomain(addr);
    if (dom) addDom(dom);
  }
  const ourDomains = projectDoc?.context?.our_domains;
  if (ourDomains && typeof ourDomains === 'object') {
    if (Array.isArray(ourDomains.domains)) {
      for (const d of ourDomains.domains) addDom(d);
    }
    for (const field of [ourDomains.ref, ourDomains.summary]) {
      if (typeof field !== 'string') continue;
      for (const m of field.matchAll(DOMAIN_RE)) addDom(m[1]);
    }
  }
  return domains;
}

/**
 * Deterministic safety fence preventing external exfiltration, self-loops, or unallowlisted
 * auto-forwards. Returns a clear refusal reason or null when safe. Pure.
 *
 * @param {object} o
 * @returns {string|null}
 */
export function forwardSafetyProblem({
  toEmail, ccEmails = [], agentEmail = '', fromEmail = '', intakeEmail = '',
  allowedDomains = new Set(), routes = [], auto = false, force = false,
} = {}) {
  const dest = extractEmailAddress(toEmail);
  if (!dest) return 'destination --to email address is missing or invalid';
  if (auto && force) return 'cannot combine --auto and --force on mail forwarding';

  const selfAddrs = new Set(
    [agentEmail, fromEmail, intakeEmail].map(extractEmailAddress).filter(Boolean),
  );
  if (selfAddrs.has(dest)) {
    return `refusing self-loop forward back to support address (${dest})`;
  }

  if (force && !auto) return null;

  const domainSet = allowedDomains instanceof Set ? allowedDomains : new Set(allowedDomains || []);
  const targets = [dest, ...ccEmails.map(extractEmailAddress).filter(Boolean)];
  for (const addr of targets) {
    if (selfAddrs.has(addr)) return `refusing self-loop Cc to support address (${addr})`;
    const at = addr.lastIndexOf('@');
    const dom = at >= 0 ? addr.slice(at + 1).toLowerCase() : '';
    if (!dom || !domainSet.has(dom)) {
      const allowedList = [...domainSet].sort().join(', ') || '(none)';
      return `refusing external forward to '${addr}': domain '${dom || 'unknown'}' is outside organization internal domains (${allowedList})`;
    }
  }

  const allowlist = new Set((routes || []).map((r) => extractEmailAddress(r?.address || r)).filter(Boolean));
  if (allowlist.size === 0) {
    return 'no internal forwarding_routes configured in support project context; add forwarding_routes via project-manage add-context support forwarding_routes ...';
  }
  if (!allowlist.has(dest)) {
    return `destination '${dest}' is not in the configured forwarding_routes allowlist (${[...allowlist].join(', ')})`;
  }
  return null;
}

/**
 * Parses CLI arguments for `gmail-forward`.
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
        cc: { type: 'string' },
        note: { type: 'string' },
        stdin: { type: 'boolean' },
        project: { type: 'string' },
        auto: { type: 'boolean' },
        soc2: { type: 'boolean' },
        'allow-repeat': { type: 'boolean' },
        force: { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    return { error: err.message };
  }
  const { values, positionals } = parsed;
  if (values.help) return { help: true };
  if (positionals.length !== 1) return { error: 'exactly one Gmail message id is required' };
  const id = positionals[0];
  if (!VALID_ID.test(id)) return { error: `'${id}' is not a valid Gmail message id` };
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
    cc: values.cc ? values.cc.trim() : '',
    note: values.note,
    stdin: values.stdin === true,
    project,
    auto: values.auto === true,
    soc2: values.soc2 === true,
    allowRepeat: values['allow-repeat'] === true,
    force: values.force === true,
    json: values.json === true,
  };
}

/**
 * Entry point for `gmail-forward`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const now = deps.now || Date.now;
  const fail = (msg, code = 1) => { stderr.write(`gmail-forward: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const toEmail = extractEmailAddress(args.to);
    const ccEmails = splitAddresses(args.cc).map(extractEmailAddress).filter(Boolean);
    const noteText = args.stdin
      ? String(deps.stdinText ?? readFileSync(0, 'utf8')).trim()
      : String(args.note ?? '').trim();

    const needsRuntime = !deps.gmail || !deps.ledgerFile || deps.projectDoc === undefined;
    const runtime = deps.runtime || (needsRuntime ? createCliRuntime({ stderr }) : null);
    const gmail = deps.gmail || createGmailClient({ instance: runtime.instance, getAccessToken: runtime.getAccessToken, fetch: runtime.fetch });
    const file = deps.ledgerFile || ledgerPath(runtime);

    const existing = getEntry(file, args.id);
    if (existing?.status === 'forwarded' && existing?.forwardedTo === toEmail && !args.allowRepeat) {
      return fail(
        `message ${args.id} was already forwarded to ${toEmail} (sentMessageId=${existing.sentMessageId || 'unknown'} at ${existing.sentAt || 'unknown'}). Pass --allow-repeat only when forwarding again is intentional.`,
        1,
      );
    }

    const projectDoc = deps.projectDoc !== undefined
      ? deps.projectDoc
      : (runtime?.db ? await runtime.db.read(`${runtime.collections.projects}/${args.project}`).catch(() => null) : null);

    const effectiveFrom = args.from || projectDoc?.context?.outbound_send_as?.ref || '';
    const intakeEmail = projectDoc?.context?.intake_address?.ref || '';
    const routes = extractForwardingRoutes(projectDoc);
    const allowedDomains = extractAllowedInternalDomains({
      agentEmail: gmail.account,
      fromEmail: effectiveFrom,
      intakeEmail,
      projectDoc,
    });

    const problem = forwardSafetyProblem({
      toEmail,
      ccEmails,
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
    const headerNote = noteText || (matchedRoute?.department
      ? `Forwarded from Support (${matchedRoute.department} routing).`
      : 'Forwarded from Support.');

    const original = typeof gmail.getMessage === 'function' ? await gmail.getMessage(args.id) : null;
    const sent = await gmail.forwardMessage({
      messageId: args.id,
      to: toEmail,
      from: effectiveFrom,
      cc: args.cc,
      note: headerNote,
    });

    if (existing?.gmailDraftId && typeof gmail.deleteDraft === 'function') {
      try {
        await gmail.deleteDraft(existing.gmailDraftId);
      } catch {
        // Best-effort draft cleanup only; never block forward completion.
      }
    }

    const at = new Date(now()).toISOString();
    upsertEntry(file, args.id, {
      threadId: original?.threadId || existing?.threadId || '',
      from: original?.from || existing?.from || '',
      replyTo: original?.replyTo || existing?.replyTo || '',
      subject: original?.subject || sent.subject || existing?.subject || '',
      date: original?.date || existing?.date || '',
      status: 'forwarded',
      resolution: 'forwarded',
      forwardedTo: toEmail,
      forwardedDepartment: matchedRoute?.department || '',
      forwardedNote: headerNote,
      forwardedAttachmentCount: sent.attachmentCount ?? 0,
      firstSeenAt: existing?.firstSeenAt || at,
      soc2: Boolean(args.soc2 || existing?.soc2),
      gmailDraftId: null,
      sentMessageId: sent.id,
      sentThreadId: sent.threadId,
      sentFrom: sent.from,
      sentTo: sent.to,
      sentAt: at,
      updatedAt: at,
    });

    const out = {
      messageId: args.id,
      sentMessageId: sent.id,
      threadId: sent.threadId,
      from: sent.from,
      to: sent.to,
      cc: sent.cc || '',
      subject: sent.subject,
      department: matchedRoute?.department || '',
      attachmentCount: sent.attachmentCount ?? 0,
      attachments: sent.attachments || [],
      status: 'forwarded',
    };
    if (args.json) {
      stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return 0;
    }
    stdout.write(`Forwarded Gmail message ${args.id} -> ${sent.to} (${out.attachmentCount} attachment(s), sentMessageId=${sent.id}).\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
