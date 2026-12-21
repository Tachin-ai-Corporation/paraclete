#!/usr/bin/env node
// skills/company-knowledge/kb-feed-inbox.mjs: reads this instance's Workspace Gmail inbox +
// attachments read-only, deduplicates processed message ids, and feeds new knowledge into the
// Knowledge Desk Hub (or root Firestore) with agent attribution.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../agent/cli/cli-runtime.mjs';
import { readDocument } from '../../agent/files/readers.mjs';
import { createRunner } from '../../agent/files/runner.mjs';
import { createKnowledgeDeskClient, resolveKnowledgeDeskConfig } from '../../agent/providers/knowledge-desk.mjs';
import { createGmailClient, extractEmailAddress } from '../../agent/providers/workspace-gmail.mjs';
import {
  normalizeCategory,
  normalizeLayer,
  resolveKnowledgeProjectId,
  upsertCompanySource,
} from '../../agent/work/company-knowledge.mjs';

export const USAGE = 'Usage: kb-feed-inbox [--days <n>] [--query "<q>"] [--category <category>] [--layer <pulse|core>] [--limit <n>] [--include-attachments] [--dry-run] [--url <https://...>] [--json]';

const AUTOMATED_SENDER = /^(mailer-daemon|postmaster|noreply|no-reply|donotreply|do-not-reply|auto-confirm|calendar-notification|bounces?)@/i;

export function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseOptions({
      args: argv,
      allowPositionals: false,
      options: {
        days: { type: 'string' },
        query: { type: 'string' },
        category: { type: 'string' },
        layer: { type: 'string' },
        limit: { type: 'string' },
        'include-attachments': { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        url: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    return { error: err.message };
  }
  const v = parsed.values;
  if (v.help) return { help: true };
  const days = v.days !== undefined ? Number(v.days) : 7;
  if (!Number.isInteger(days) || days < 1 || days > 365) return { error: '--days must be 1..365' };
  const limit = v.limit !== undefined ? Number(v.limit) : 15;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return { error: '--limit must be 1..100' };
  const layer = normalizeLayer(v.layer || 'pulse', 'pulse');
  return {
    days,
    query: v.query || '-in:drafts -in:sent',
    category: normalizeCategory(v.category || 'general', 'general'),
    layer,
    limit,
    includeAttachments: v['include-attachments'] !== false,
    dryRun: v['dry-run'] === true,
    url: v.url || '',
    json: v.json === true,
  };
}

function loadLedger(path) {
  try {
    if (!existsSync(path)) return { seen: {} };
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed.seen === 'object' ? parsed : { seen: {} };
  } catch {
    return { seen: {} };
  }
}

function saveLedger(path, ledger) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(ledger, null, 2));
  renameSync(`${path}.tmp`, path);
}

const HOLDING_ACK_RE = /^(?:on it|got it|checking|diving into|working on|looking into|acknowledged|starting|will update|jumping right)\b/i;

/**
 * True when a message is a short conversational holding/ack reply (e.g. "On it! Checking eng_...")
 * with no links or attachments, which must never pollute the Knowledge Hub intake queue.
 *
 * @param {object} msg
 * @returns {boolean}
 */
export function isHoldingAckReply(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (Array.isArray(msg.attachments) && msg.attachments.length > 0) return false;
  const body = String(msg.text || msg.snippet || '').trim();
  if (!body || body.length >= 240) return false;
  if (/https?:\/\//i.test(body)) return false;
  if (HOLDING_ACK_RE.test(body)) return true;
  if (/\beng_[0-9a-f-]{6,}\b/i.test(body) && /\b(?:check(?:ing)?|ack|on it|working|diving|looking|update you)\b/i.test(body)) {
    return true;
  }
  return false;
}

function isAutomated(msg, selfAccount) {
  const auto = String(msg?.autoSubmitted || '').toLowerCase();
  const prec = String(msg?.precedence || '').toLowerCase();
  if (auto && auto !== 'no') return true;
  if (/^(bulk|junk|auto_reply)$/.test(prec)) return true;
  const sender = extractEmailAddress(msg?.replyTo || msg?.from || '');
  if (!sender || AUTOMATED_SENDER.test(sender) || /[._-]noreply@/i.test(sender)) return true;
  if (selfAccount && sender === selfAccount.toLowerCase()) return true;
  return false;
}

export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) { stderr.write(`kb-feed-inbox: ${args.error}\n${USAGE}\n`); return 2; }

  try {
    const runtime = deps.runtime || createCliRuntime({ stderr });
    const gmail = deps.gmail || createGmailClient({ instance: runtime.instance, getAccessToken: runtime.getAccessToken, fetch: runtime.fetch });
    const dataRoot = runtime.paths?.data?.root || tmpdir();
    const stateFile = deps.stateFile || join(dataRoot, 'company-knowledge', 'fed-messages.json');
    const ledger = loadLedger(stateFile);

    let hubConfig = null;
    if (!deps.kbDb) {
      try {
        hubConfig = await resolveKnowledgeDeskConfig({ runtime, urlOverride: args.url });
      } catch {
        hubConfig = null;
      }
    }
    const client = hubConfig
      ? (deps.client || createKnowledgeDeskClient({ runtime, url: hubConfig.apiUrl, fetch: deps.fetch, getIdToken: deps.getIdToken }))
      : null;

    let kbDb = deps.kbDb || null;
    if (!client && !kbDb) {
      const [settingsDoc, addonsDoc] = await Promise.all([
        runtime.db.read(`${runtime.collections.config}/settings`).catch(() => null),
        runtime.db.read(`${runtime.collections.config}/addons`).catch(() => null),
      ]);
      const kbProject = resolveKnowledgeProjectId(settingsDoc, runtime.instance.project, addonsDoc);
      kbDb = typeof runtime.db.forProject === 'function' ? runtime.db.forProject(kbProject) : runtime.db;
    }

    const q = `${args.query} newer_than:${args.days}d`.trim();
    const searchRes = await gmail.search({ query: q, limit: args.limit });
    const stubs = searchRes?.messages || [];
    const runner = deps.runner || createRunner();
    const originAgent = runtime.instance?.agent_name || runtime.instance?.role || gmail.account || 'paraclete-agent';

    const fed = [];
    let skipped = 0;

    for (const stub of stubs) {
      if (ledger.seen[stub.id]) { skipped += 1; continue; }
      const msg = await gmail.getMessage(stub.id);
      if (isAutomated(msg, gmail.account) || isHoldingAckReply(msg)) {
        skipped += 1;
        if (!args.dryRun) ledger.seen[stub.id] = { skipped: true, at: new Date().toISOString() };
        continue;
      }

      const sender = extractEmailAddress(msg.replyTo || msg.from || '');
      const parts = [
        `Subject: ${msg.subject || '(no subject)'}`,
        `From: ${msg.from || sender}`,
        `Mailbox: ${gmail.account || originAgent}`,
        msg.date ? `Date: ${msg.date}` : '',
        '',
        msg.text || msg.snippet || '',
      ];
      const attachmentMeta = [];

      if (args.includeAttachments && Array.isArray(msg.attachments) && msg.attachments.length > 0 && typeof gmail.getAttachment === 'function') {
        const scratch = mkdtempSync(join(tmpdir(), 'kb-att-'));
        try {
          for (const att of msg.attachments) {
            try {
              const bytes = await gmail.getAttachment(msg.id, att);
              if (!bytes || bytes.length === 0) continue;
              const safeName = String(att.filename || `attachment-${att.index || 1}.bin`).replace(/[^A-Za-z0-9._-]/g, '_');
              const attPath = join(scratch, safeName);
              writeFileSync(attPath, bytes);
              let text = '';
              try {
                const parsed = await readDocument(attPath, { runner, format: 'md', max: 40_000 });
                text = parsed.text || '';
              } catch {
                text = '';
              }
              attachmentMeta.push({ filename: att.filename, mimeType: att.mimeType, size: att.size });
              if (text) parts.push(`## Attachment: ${att.filename}\n${text}`);
            } catch {
              // skip unreadable attachment
            }
          }
        } finally {
          rmSync(scratch, { recursive: true, force: true });
        }
      }

      const content = parts.filter(Boolean).join('\n').trim();
      const category = normalizeCategory(`${msg.subject} ${args.category}`, args.category);

      if (!args.dryRun) {
        if (client) {
          await client.ingestFeederItem({
            title: msg.subject || 'Inbound Mailbox Signal',
            content,
            category,
            knowledgeLayer: args.layer,
            originApp: 'agent_feeder',
            originAgent,
            submittedBy: sender || originAgent,
            sourceRef: `gmail:${msg.id}`,
            attachments: attachmentMeta,
          });
        } else {
          await upsertCompanySource(kbDb, {
            id: `src_gmail_${msg.id}`,
            kind: 'email_thread',
            knowledgeLayer: args.layer,
            title: msg.subject || 'Inbound Mailbox Signal',
            category,
            originType: 'agent_feeder',
            originAgent,
            content,
            syncedBy: originAgent,
          });
        }
        ledger.seen[msg.id] = { fedAt: new Date().toISOString(), subject: msg.subject || '', category, layer: args.layer };
      }

      fed.push({ id: msg.id, subject: msg.subject, sender, category, layer: args.layer, attachments: attachmentMeta.length });
    }

    if (!args.dryRun) saveLedger(stateFile, ledger);

    const out = {
      ok: true,
      dryRun: args.dryRun,
      mode: client ? 'knowledge-desk-hub' : 'firestore-local',
      scanned: stubs.length,
      fedCount: fed.length,
      skipped,
      fed,
    };
    if (args.json) {
      stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    } else {
      stdout.write(`Inbox feed ${args.dryRun ? '(dry run) ' : ''}complete (${out.mode}): scanned=${out.scanned}, fed=${out.fedCount}, skipped=${out.skipped}.\n`);
    }
    return 0;
  } catch (err) {
    stderr.write(`kb-feed-inbox: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
