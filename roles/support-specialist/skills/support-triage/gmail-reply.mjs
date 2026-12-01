#!/usr/bin/env node
// roles/support-specialist/skills/support-triage/gmail-reply.mjs: sends a threaded plain-text
// Gmail reply to an inbound message for the support-specialist role, enforcing self-loop,
// automated-sender, and idempotent-ledger guards unless explicitly overridden.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import {
  createGmailClient, extractEmailAddress, isGroupDelivery, resolveReplyRecipient,
} from '../../../../agent/providers/workspace-gmail.mjs';
import { getEntry, ledgerPath, upsertEntry } from './support-ledger.mjs';

export const USAGE = 'Usage: gmail-reply <message-id> [--from "<address>"] [--to "<address>"] [--cc "<addresses>"] (--body "<text>" | --stdin | --use-draft) [--auto] [--soc2] [--allow-followup] [--force] [--json]';

const VALID_ID = /^[A-Za-z0-9_-]+$/;
const NOREPLY_LOCAL = /^(no-?reply|donotreply|do-not-reply|mailer-daemon|postmaster|bounces?)@/;
const CONSUMER_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

function emailDomain(addr) {
  const s = String(addr || '').trim().toLowerCase();
  const idx = s.lastIndexOf('@');
  const dom = idx >= 0 ? s.slice(idx + 1) : '';
  return dom && !CONSUMER_DOMAINS.has(dom) ? dom : '';
}

/**
 * Checks whether replying to `original` is unsafe (self-loop, bulk/auto-responder, or noreply).
 * Returns a human-readable refusal reason or null when safe.
 *
 * @param {object} o
 * @returns {string|null}
 */
export function safetyProblem({ original, recipientEmail, agentEmail, fromEmail }) {
  if (!recipientEmail) return 'recipient email address could not be determined';
  if (agentEmail && recipientEmail === agentEmail) {
    return `refusing to reply to the agent's own mailbox (${recipientEmail})`;
  }
  if (fromEmail && recipientEmail === fromEmail) {
    return `refusing to reply back to the outbound alias (${recipientEmail})`;
  }
  const autoSubmitted = String(original?.autoSubmitted || '').trim().toLowerCase();
  if (autoSubmitted && autoSubmitted !== 'no') {
    return `message carries Auto-Submitted: ${original.autoSubmitted} (automated message; mark skipped instead)`;
  }
  const precedence = String(original?.precedence || '').trim().toLowerCase();
  if (/^(bulk|junk|auto_reply)$/.test(precedence)) {
    return `message carries Precedence: ${original.precedence} (bulk/automated message; mark skipped instead)`;
  }
  if (precedence === 'list') {
    const agentDomain = emailDomain(agentEmail);
    const ownGroup = isGroupDelivery(original, [fromEmail].filter(Boolean), agentDomain ? [agentDomain] : []);
    if (!ownGroup) {
      return `message carries Precedence: ${original.precedence} (bulk/automated message; mark skipped instead)`;
    }
  }
  if (NOREPLY_LOCAL.test(recipientEmail)) {
    return `recipient '${recipientEmail}' looks like an automated no-reply address`;
  }
  return null;
}

/**
 * Parses CLI arguments for `gmail-reply`.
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
        from: { type: 'string' },
        to: { type: 'string' },
        cc: { type: 'string' },
        body: { type: 'string' },
        stdin: { type: 'boolean' },
        'use-draft': { type: 'boolean' },
        auto: { type: 'boolean' },
        soc2: { type: 'boolean' },
        'allow-followup': { type: 'boolean' },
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
  const bodySources = [values.body !== undefined, values.stdin === true, values['use-draft'] === true].filter(Boolean).length;
  if (bodySources !== 1) {
    return { error: 'provide exactly one of --body "<text>", --stdin, or --use-draft' };
  }
  return {
    id,
    from: values.from ? values.from.trim() : '',
    to: values.to ? values.to.trim() : '',
    cc: values.cc ? values.cc.trim() : '',
    body: values.body,
    stdin: values.stdin === true,
    useDraft: values['use-draft'] === true,
    auto: values.auto === true,
    soc2: values.soc2 === true,
    allowFollowup: values['allow-followup'] === true,
    force: values.force === true,
    json: values.json === true,
  };
}

/**
 * Entry point for `gmail-reply`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const now = deps.now || Date.now;
  const fail = (msg, code = 1) => { stderr.write(`gmail-reply: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const needsRuntime = !deps.gmail || !deps.ledgerFile;
    const runtime = deps.runtime || (needsRuntime ? createCliRuntime({ stderr }) : null);
    const gmail = deps.gmail || createGmailClient({ instance: runtime.instance, getAccessToken: runtime.getAccessToken, fetch: runtime.fetch });
    const file = deps.ledgerFile || ledgerPath(runtime);

    const existing = getEntry(file, args.id);
    if ((existing?.status === 'sent' || existing?.status === 'auto_replied') && !args.allowFollowup) {
      return fail(
        `message ${args.id} was already replied to (${existing.status}, sentMessageId=${existing.sentMessageId || 'unknown'} at ${existing.sentAt || 'unknown'}). Pass --allow-followup only when a second reply is intentional.`,
        1,
      );
    }

    let bodyText;
    const storedDraft = existing?.proposedBody || existing?.lastDryRun?.previewBody || '';
    if (args.useDraft) {
      if (!storedDraft) {
        return fail(`no stored proposed reply found for message ${args.id}; run support-propose first or pass --body/--stdin`, 1);
      }
      bodyText = storedDraft;
    } else if (args.stdin) {
      bodyText = String(deps.stdinText ?? readFileSync(0, 'utf8')).trim();
    } else {
      bodyText = String(args.body || '').trim();
    }
    if (!bodyText) return fail('reply body cannot be empty', 2);

    const original = await gmail.getMessage(args.id);
    const effectiveFrom = args.from || existing?.draftFrom || '';
    const recipient = resolveReplyRecipient(original, { to: args.to, from: effectiveFrom });
    const problem = safetyProblem({
      original,
      recipientEmail: extractEmailAddress(recipient),
      agentEmail: extractEmailAddress(gmail.account),
      fromEmail: extractEmailAddress(effectiveFrom),
    });
    if (problem && !args.force) return fail(problem, 1);

    let sent = null;
    let resolutionOverride = null;
    if (args.useDraft && existing?.gmailDraftId && typeof gmail.sendDraft === 'function') {
      try {
        if (typeof gmail.getDraft === 'function') {
          const liveDraft = await gmail.getDraft(existing.gmailDraftId);
          const liveText = String(liveDraft?.message?.text || '').trim();
          if (liveText) bodyText = liveText;
        }
        const s = await gmail.sendDraft(existing.gmailDraftId);
        sent = {
          id: s?.id || '',
          threadId: s?.threadId || original.threadId,
          from: effectiveFrom || gmail.account,
          to: recipient,
          subject: /^re:\s/i.test(original.subject || '') ? original.subject : `Re: ${original.subject || 'Support request'}`,
          inReplyTo: original.messageIdHeader || '',
        };
      } catch (err) {
        if (err.kind !== 'not_found') throw err;
        // Draft may already have been sent directly by a colleague in the shared Gmail Drafts view.
        if (typeof gmail.getThread === 'function') {
          const thr = await gmail.getThread(original.threadId).catch(() => null);
          const msgs = thr?.messages || [];
          const idx = msgs.findIndex((m) => m.id === args.id);
          const teamAddrs = new Set([extractEmailAddress(gmail.account), extractEmailAddress(effectiveFrom)].filter(Boolean));
          const sentLater = idx >= 0 ? msgs.slice(idx + 1).find((m) => teamAddrs.has(extractEmailAddress(m.from))) : null;
          if (sentLater) {
            sent = {
              id: sentLater.id,
              threadId: sentLater.threadId || original.threadId,
              from: sentLater.from || effectiveFrom || gmail.account,
              to: sentLater.to || recipient,
              subject: sentLater.subject || original.subject,
              inReplyTo: sentLater.inReplyTo || original.messageIdHeader || '',
            };
            bodyText = sentLater.text || bodyText;
            resolutionOverride = 'sent_in_gmail';
          }
        }
      }
    }

    if (!sent) {
      sent = await gmail.sendReply({
        messageId: args.id,
        original,
        body: bodyText,
        from: effectiveFrom,
        to: args.to || recipient,
        cc: args.cc,
      });
      if (existing?.gmailDraftId && typeof gmail.deleteDraft === 'function') {
        try {
          await gmail.deleteDraft(existing.gmailDraftId);
        } catch {
          // Ignore missing draft or missing gmail.compose scope during direct send.
        }
      }
    }

    const at = new Date(now()).toISOString();
    const status = args.auto ? 'auto_replied' : 'sent';
    let resolution;
    const referenceDraft = existing?.initialProposedBody || existing?.proposedBody || existing?.lastDryRun?.previewBody || '';
    if (resolutionOverride) {
      resolution = resolutionOverride;
    } else if (args.auto) {
      resolution = 'auto_replied';
    } else if (referenceDraft) {
      const initial = String(referenceDraft).trim();
      const unchanged = bodyText.trim() === initial && (existing?.revision || 1) === 1;
      resolution = unchanged ? 'approved_as_is' : 'edited_before_send';
    } else {
      resolution = 'manual_reply';
    }
    const reviewLatencySeconds = existing?.proposedAt
      ? Math.max(0, Math.round((Date.parse(at) - Date.parse(existing.proposedAt)) / 1000))
      : null;

    upsertEntry(file, args.id, {
      threadId: original.threadId,
      from: original.from,
      replyTo: original.replyTo,
      subject: original.subject,
      date: original.date,
      status,
      resolution,
      ...(reviewLatencySeconds !== null ? { reviewLatencySeconds } : {}),
      firstSeenAt: existing?.firstSeenAt || at,
      soc2: Boolean(args.soc2 || existing?.soc2),
      gmailDraftId: null,
      sentMessageId: sent.id,
      sentThreadId: sent.threadId,
      sentFrom: sent.from,
      sentTo: sent.to,
      sentBody: bodyText,
      sentAt: at,
      updatedAt: at,
    });

    const out = {
      messageId: args.id,
      sentMessageId: sent.id,
      threadId: sent.threadId,
      from: sent.from,
      to: sent.to,
      subject: sent.subject,
      inReplyTo: sent.inReplyTo,
      status,
      resolution,
    };
    if (args.json) {
      stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return 0;
    }
    stdout.write(`Sent ${status} Gmail reply ${sent.id} (thread ${sent.threadId}) from ${sent.from} to ${sent.to}: "${sent.subject}".\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
