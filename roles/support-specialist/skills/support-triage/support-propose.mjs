#!/usr/bin/env node
// roles/support-specialist/skills/support-triage/support-propose.mjs: records a proposed email reply
// in the support triage ledger and queues a notification envelope to a Google Chat space via the
// mouth service, starting one review thread per inbound Gmail message so humans can reply naturally.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { makeAddress } from '../../../../agent/providers/channel.mjs';
import { createGmailClient, extractEmailAddress, sharedMailboxDraftUrl } from '../../../../agent/providers/workspace-gmail.mjs';
import { WORK_SCHEMA } from '../../../../agent/work/work-schema.mjs';
import { validate } from '../../../../agent/work/validate-schema.mjs';
import { getEntry, ledgerPath, upsertEntry } from './support-ledger.mjs';

export const USAGE = 'Usage: support-propose <message-id> [--space <spaces/id>] [--thread <spaces/id/threads/id>] [--from <address>] [--soc2] [--summary "<text>"] [--dry-run] [--would-auto-reply] [--no-gmail-draft] [--no-chat] (--body "<draft>" | --stdin) [--mission <mission-id>] [--json]';

const VALID_ID = /^[A-Za-z0-9_-]+$/;

/** Formats the Chat notification body with the Gmail message id, metadata, optional Gmail Draft link, and full draft reply. */
export function formatProposalMessage(message, { summary = '', soc2 = false, draft, revision = 1, dryRun = false, wouldAutoReply = false, gmailDraftUrl = '', draftFrom = '', gmailDraftWarning = '' }) {
  const modeTag = dryRun ? '[DRY RUN — NO EMAIL SENT] ' : '';
  const autoTag = dryRun && wouldAutoReply ? ' [would auto-reply when live]' : '';
  const lines = [
    `${modeTag}Support intake${revision > 1 ? ` (updated draft v${revision})` : ''} — Gmail message \`${message.id}\`${soc2 ? ' [SOC 2]' : ''}${autoTag}`,
    `From: ${message.replyTo || message.from || '(unknown sender)'}`,
    `Subject: ${message.subject || '(no subject)'}`,
  ];
  if (summary.trim()) lines.push(`Summary: ${summary.trim()}`);
  if (gmailDraftUrl) {
    lines.push(`Gmail Draft (open via profile switcher in shared mailbox): ${gmailDraftUrl}${draftFrom ? ` [From: ${draftFrom}]` : ''}`);
  } else if (gmailDraftWarning) {
    lines.push(`Note: ${gmailDraftWarning}`);
  }
  lines.push('', dryRun ? 'Preview reply (not sent):' : 'Proposed reply:', '```', draft.trim(), '```');
  lines.push(
    '',
    dryRun
      ? 'Dry-run preview only: this message was not marked pending review and no email was sent.'
      : 'Reply in this thread to approve as-is, tell me how to reword it, or tell me to skip it (or edit and send directly from Gmail Drafts).',
  );
  return lines.join('\n');
}

/**
 * Parses CLI arguments for `support-propose`.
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
        space: { type: 'string' },
        thread: { type: 'string' },
        from: { type: 'string' },
        soc2: { type: 'boolean' },
        summary: { type: 'string' },
        'dry-run': { type: 'boolean' },
        'would-auto-reply': { type: 'boolean' },
        'no-gmail-draft': { type: 'boolean' },
        'no-chat': { type: 'boolean' },
        body: { type: 'string' },
        stdin: { type: 'boolean' },
        mission: { type: 'string' },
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
  const noChat = values['no-chat'] === true;
  if (!noChat && (!values.space || !values.space.trim())) return { error: '--space <spaces/id> is required unless --no-chat is set' };
  const from = values.from ? extractEmailAddress(values.from) : '';
  if (values.from && !from) return { error: '--from <address> must be a valid email address' };
  if (values.body !== undefined && values.stdin) return { error: 'use either --body or --stdin, not both' };
  if (values.body === undefined && !values.stdin) return { error: 'the proposed reply is required: pass --body or --stdin' };
  return {
    id,
    space: values.space ? values.space.trim() : '',
    thread: values.thread ? values.thread.trim() : null,
    from,
    soc2: values.soc2 === true,
    summary: values.summary || '',
    dryRun: values['dry-run'] === true,
    wouldAutoReply: values['would-auto-reply'] === true,
    noGmailDraft: values['no-gmail-draft'] === true,
    noChat,
    body: values.body,
    stdin: values.stdin === true,
    mission: values.mission ? values.mission.trim() : null,
    json: values.json === true,
  };
}

/**
 * Entry point for `support-propose`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const now = deps.now || Date.now;
  const fail = (msg, code = 1) => { stderr.write(`support-propose: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const draft = String(args.stdin ? (deps.stdinText ?? readFileSync(0, 'utf8')) : args.body).trim();
    if (!draft) return fail('the proposed reply text cannot be empty', 2);

    const needsRuntime = !deps.gmail || (!args.noChat && !deps.db) || !deps.ledgerFile;
    const runtime = deps.runtime || (needsRuntime ? createCliRuntime({ stderr }) : null);
    const gmail = deps.gmail || createGmailClient({ instance: runtime.instance, getAccessToken: runtime.getAccessToken, fetch: runtime.fetch });
    const db = args.noChat ? null : (deps.db || runtime.db);
    const workCollection = args.noChat ? null : (deps.workCollection || runtime.collections.work);
    const file = deps.ledgerFile || ledgerPath(runtime);

    const address = args.noChat ? null : makeAddress('gchat', { space: args.space, thread: args.thread });
    if (!args.noChat && !address?.space) return fail(`'${args.space}' is not a valid Google Chat space name`, 2);

    const existing = getEntry(file, args.id);
    if (!args.dryRun && (existing?.status === 'sent' || existing?.status === 'auto_replied')) {
      return fail(`message ${args.id} was already replied to (${existing.status}); use gmail-reply --allow-followup if another reply is needed`, 1);
    }
    if (
      !args.dryRun
      && existing?.status === 'pending_review'
      && existing.proposedBody === draft
      && (args.noChat || (existing.space === address.space && (existing.chatThread || null) === address.thread))
      && (args.noGmailDraft || typeof gmail.createReplyDraft !== 'function' || existing.gmailDraftId)
    ) {
      const result = {
        messageId: args.id,
        space: args.noChat ? (existing.space || null) : address.space,
        thread: args.noChat ? (existing.chatThread || null) : address.thread,
        workId: existing.proposalWorkId || `w-proposal-${args.id}`,
        gmailDraftId: existing.gmailDraftId || null,
        gmailDraftUrl: existing.gmailDraftUrl || null,
        draftFrom: existing.draftFrom || null,
        duplicate: true,
        chatPosted: false,
        status: existing.status,
      };
      if (args.json) stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else stdout.write(`Proposal for ${args.id} is already queued (${result.workId}).\n`);
      return 0;
    }

    const message = await gmail.getMessage(args.id);
    const revision = args.dryRun ? 1 : ((existing?.revision || 0) + 1);
    const at = new Date(now()).toISOString();

    let draftFrom = args.from || existing?.draftFrom || '';
    if (!draftFrom && typeof gmail.listSendAs === 'function') {
      try {
        const { aliases } = await gmail.listSendAs();
        const verified = (aliases || []).filter((a) => !a.isPrimary && a.verificationStatus === 'accepted');
        const toLower = String(message.to || '').toLowerCase();
        const hit = verified.find((a) => a.sendAsEmail && toLower.includes(a.sendAsEmail)) || (verified.length === 1 ? verified[0] : null);
        if (hit?.sendAsEmail) draftFrom = hit.sendAsEmail;
      } catch {
        // Best-effort Send-As detection for draft From header.
      }
    }

    let gmailDraftId = existing?.gmailDraftId || null;
    let gmailDraftUrl = existing?.gmailDraftUrl || '';
    let gmailDraftWarning = '';
    if (!args.dryRun && !args.noGmailDraft && typeof gmail.createReplyDraft === 'function') {
      try {
        let savedDraft = null;
        if (gmailDraftId && typeof gmail.updateReplyDraft === 'function') {
          try {
            savedDraft = await gmail.updateReplyDraft(gmailDraftId, { original: message, body: draft, from: draftFrom });
          } catch (err) {
            if (err.kind !== 'not_found') throw err;
          }
        }
        if (!savedDraft) {
          savedDraft = await gmail.createReplyDraft({ original: message, body: draft, from: draftFrom });
        }
        gmailDraftId = savedDraft?.id || null;
        gmailDraftUrl = savedDraft?.draftUrl || (gmailDraftId ? sharedMailboxDraftUrl(gmail.account, message.threadId) : '');
      } catch (err) {
        if (err.kind === 'scope') {
          gmailDraftWarning = 'Gmail Draft not saved yet: ask an admin to add https://www.googleapis.com/auth/gmail.compose in Settings -> Workspace (Domain-wide delegation).';
        } else {
          gmailDraftWarning = `Gmail Draft could not be saved: ${err.message}`;
        }
      }
    }

    const workId = args.noChat
      ? null
      : (args.dryRun
        ? `w-dryrun-${args.id}`
        : (revision === 1 ? `w-proposal-${args.id}` : `w-proposal-${args.id}-r${revision}`));

    if (!args.noChat) {
      const text = formatProposalMessage(message, {
        summary: args.summary || existing?.summary || '',
        soc2: Boolean(args.soc2 || existing?.soc2),
        draft,
        revision,
        dryRun: args.dryRun,
        wouldAutoReply: args.wouldAutoReply,
        gmailDraftUrl,
        draftFrom,
        gmailDraftWarning,
      });

      const envelope = {
        id: workId,
        type: 'R',
        parent_id: null,
        status: 'complete',
        intent: 'notification',
        title: `${args.dryRun ? '[Dry run] ' : ''}Support reply proposal for Gmail ${args.id}`,
        instruction: `Post support reply proposal for Gmail ${args.id} to ${address.space}`,
        accept_criteria: null,
        context_summary: args.mission ? `Proposed during mission ${args.mission}` : null,
        output: text,
        error: null,
        children: [],
        depends_on: [],
        source_channel: 'gchat',
        source_meta: { notification_type: args.dryRun ? 'dry_run_proposal' : 'proposal', address },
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
    }

    if (args.dryRun) {
      const nextStatus = existing?.status && existing.status !== 'dry_run' ? existing.status : 'dry_run';
      upsertEntry(file, args.id, {
        threadId: message.threadId,
        from: message.from,
        replyTo: message.replyTo,
        subject: message.subject,
        date: message.date,
        soc2: Boolean(args.soc2 || existing?.soc2),
        firstSeenAt: existing?.firstSeenAt || at,
        status: nextStatus,
        lastDryRun: {
          at,
          space: address?.space || null,
          workId,
          wouldAutoReply: args.wouldAutoReply,
          previewBody: draft,
        },
        updatedAt: at,
      });
      const out = { messageId: args.id, space: address?.space || null, thread: address?.thread || null, workId, dryRun: true, wouldAutoReply: args.wouldAutoReply, status: nextStatus };
      if (args.json) stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      else stdout.write(`Queued dry-run preview ${workId} for Gmail ${args.id} -> ${address.space}.\n`);
      return 0;
    }

    upsertEntry(file, args.id, {
      threadId: message.threadId,
      from: message.from,
      replyTo: message.replyTo,
      subject: message.subject,
      date: message.date,
      soc2: Boolean(args.soc2 || existing?.soc2),
      summary: (args.summary || existing?.summary || '').trim(),
      firstSeenAt: existing?.firstSeenAt || at,
      proposedAt: existing?.proposedAt || at,
      initialProposedBody: existing?.initialProposedBody || draft,
      proposedBody: draft,
      draftFrom: draftFrom || existing?.draftFrom || null,
      gmailDraftId,
      gmailDraftUrl: gmailDraftUrl || null,
      space: args.noChat ? (existing?.space || null) : address.space,
      chatThread: args.noChat ? (existing?.chatThread || null) : address.thread,
      proposalWorkId: workId || existing?.proposalWorkId || null,
      revision,
      status: 'pending_review',
      updatedAt: at,
    });

    const out = {
      messageId: args.id,
      space: args.noChat ? (existing?.space || null) : address.space,
      thread: args.noChat ? (existing?.chatThread || null) : address.thread,
      workId,
      chatPosted: !args.noChat,
      draftFrom: draftFrom || null,
      gmailDraftId,
      gmailDraftUrl: gmailDraftUrl || null,
      ...(gmailDraftWarning ? { gmailDraftWarning } : {}),
      revision,
      status: 'pending_review',
    };
    if (args.json) {
      stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return 0;
    }
    const draftNote = gmailDraftId ? ` Gmail Draft ${gmailDraftId} (${gmailDraftUrl}).` : (gmailDraftWarning ? ` (${gmailDraftWarning})` : '');
    if (args.noChat) {
      stdout.write(`Saved draft proposal for Gmail ${args.id} [rev ${revision}] (Chat post skipped).${draftNote}\n`);
    } else {
      stdout.write(`Queued review proposal ${workId} for Gmail ${args.id} -> ${address.space}${address.thread ? ` (${address.thread})` : ''} [rev ${revision}].${draftNote}\n`);
    }
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
