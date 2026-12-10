#!/usr/bin/env node
// roles/legal-advisor/skills/legal-desk/legal-reply.mjs: dispatches an outbound matter reply
// through paraclete-legal-desk (enforcing counsel-gate policies, no autonomous commitments,
// and hash-chained audit logging).

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createLegalDeskClient } from '../../../../agent/providers/legal-desk.mjs';

export const USAGE = 'Usage: legal-reply <matter-id> (--use-draft | --body "<text>" | --stdin) [--from <addr>] [--auto] [--next-status <counterparty_waiting|executed_vault|closed>] [--url <https://...>] [--json]';

const NEXT_STATUSES = new Set(['counterparty_waiting', 'executed_vault', 'closed']);

/**
 * Parses CLI arguments for `legal-reply`.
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
        body: { type: 'string' },
        stdin: { type: 'boolean' },
        'use-draft': { type: 'boolean' },
        auto: { type: 'boolean' },
        'next-status': { type: 'string' },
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
  if (positionals.length !== 1) return { error: 'exactly one <matter-id> is required' };
  const id = String(positionals[0] || '').trim();
  if (!id || id.includes('/')) return { error: `invalid matter id '${positionals[0]}'` };
  const sources = [values.body !== undefined, values.stdin === true, values['use-draft'] === true].filter(Boolean).length;
  if (sources !== 1) return { error: 'provide exactly one of --use-draft, --body "<text>", or --stdin' };

  const nextStatus = values['next-status'] ? String(values['next-status']).trim().toLowerCase() : '';
  if (nextStatus && !NEXT_STATUSES.has(nextStatus)) {
    return { error: `--next-status must be one of ${[...NEXT_STATUSES].join(', ')}` };
  }

  return {
    id,
    from: values.from ? values.from.trim() : '',
    body: values.body,
    stdin: values.stdin === true,
    useDraft: values['use-draft'] === true,
    auto: values.auto === true,
    nextStatus,
    url: values.url || '',
    json: values.json === true,
  };
}

/**
 * Entry point for `legal-reply`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (msg, code = 1) => { stderr.write(`legal-reply: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    let body = null;
    if (!args.useDraft) {
      body = String(args.stdin ? (deps.stdinText ?? readFileSync(0, 'utf8')) : args.body).trim();
      if (!body) return fail('reply body cannot be empty', 2);
    }

    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createLegalDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });
    const data = await client.sendReply(args.id, {
      useDraft: args.useDraft,
      ...(body !== null ? { body } : {}),
      ...(args.from ? { from: args.from } : {}),
      auto: args.auto,
      ...(args.nextStatus ? { nextStatus: args.nextStatus } : {}),
    });
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    stdout.write(`Dispatched reply on ${args.id} (${data?.sentMessageId || data?.deliveryTransport || 'ok'}).\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
