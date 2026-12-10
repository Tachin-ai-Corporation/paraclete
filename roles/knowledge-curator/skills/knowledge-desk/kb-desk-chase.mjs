#!/usr/bin/env node
// roles/knowledge-curator/skills/knowledge-desk/kb-desk-chase.mjs: lists, creates, and updates
// stale-source owner confirmation chases (`kb_owner_chases`) in paraclete-knowledge-desk.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createKnowledgeDeskClient } from '../../../../agent/providers/knowledge-desk.mjs';

export const USAGE = [
  'Usage: kb-desk-chase list [--status <pending_reply|confirmed_current|updated_doc|archived>] [--source-id <id>] [--limit <n>] [--url <https://...>] [--json]',
  '       kb-desk-chase upsert --source-id <id> --owner-email <email> [--source-title "<title>"] [--channel <gmail|gchat|copilot>] [--thread-id <id>] [--status <pending_reply|confirmed_current|updated_doc|archived>] [--note "<text>"] [--chase-id <id>] [--url <https://...>] [--json]',
].join('\n');

const CHANNELS = new Set(['gmail', 'gchat', 'copilot']);
const STATUSES = new Set(['pending_reply', 'confirmed_current', 'updated_doc', 'archived']);

/**
 * Parses CLI arguments for `kb-desk-chase`.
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
        'source-id': { type: 'string' },
        'owner-email': { type: 'string' },
        'source-title': { type: 'string' },
        channel: { type: 'string' },
        'thread-id': { type: 'string' },
        note: { type: 'string' },
        'chase-id': { type: 'string' },
        limit: { type: 'string' },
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
  if (!sub || !['list', 'upsert'].includes(sub)) {
    return { error: sub ? `unknown subcommand '${sub}'` : 'subcommand required (list or upsert)' };
  }
  if (rest.length) return { error: `${sub} takes flags only` };
  const common = { sub, url: values.url || '', json: values.json === true };

  if (sub === 'list') {
    const limit = values.limit !== undefined ? Number(values.limit) : 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { error: '--limit must be 1..200' };
    return {
      ...common,
      status: values.status || '',
      sourceId: values['source-id'] || '',
      limit,
    };
  }

  const sourceId = String(values['source-id'] || '').trim();
  const ownerEmail = String(values['owner-email'] || '').trim();
  if (!sourceId || !ownerEmail) return { error: '--source-id and --owner-email are required' };
  const channel = String(values.channel || 'gchat').trim().toLowerCase();
  if (!CHANNELS.has(channel)) return { error: `--channel must be one of ${[...CHANNELS].join(', ')}` };
  const status = String(values.status || 'pending_reply').trim().toLowerCase();
  if (!STATUSES.has(status)) return { error: `--status must be one of ${[...STATUSES].join(', ')}` };

  return {
    ...common,
    id: values['chase-id'] || '',
    sourceId,
    sourceTitle: values['source-title'] || '',
    ownerEmail,
    channel,
    threadId: values['thread-id'] || '',
    status,
    note: values.note || '',
  };
}

/**
 * Entry point for `kb-desk-chase`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (msg, code = 1) => { stderr.write(`kb-desk-chase: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createKnowledgeDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });

    if (args.sub === 'list') {
      const data = await client.listChases({
        ...(args.status ? { status: args.status } : {}),
        ...(args.sourceId ? { sourceId: args.sourceId } : {}),
        limit: args.limit,
      });
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      const rows = data.chases || [];
      if (rows.length === 0) { stdout.write('No matching owner chases.\n'); return 0; }
      stdout.write(`${rows.map((c) => `${c.id} [${c.status}/${c.channel}] ${c.sourceId} -> ${c.ownerEmail}`).join('\n')}\n`);
      return 0;
    }

    const data = await client.upsertChase({
      ...(args.id ? { id: args.id } : {}),
      sourceId: args.sourceId,
      ...(args.sourceTitle ? { sourceTitle: args.sourceTitle } : {}),
      ownerEmail: args.ownerEmail,
      channel: args.channel,
      ...(args.threadId ? { threadId: args.threadId } : {}),
      status: args.status,
      ...(args.note ? { note: args.note } : {}),
    });
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    stdout.write(`Recorded chase ${data.chase?.id || 'ok'} (${args.status}) for ${args.sourceId}.\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
