#!/usr/bin/env node
// roles/support-specialist/skills/support-desk/desk-reply.mjs: sends a threaded email reply through
// Support Desk (enforcing matched security policy guardrails, Send-As, SLA clocks, and audit log).

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createSupportDeskClient } from '../../../../agent/providers/support-desk.mjs';

export const USAGE = 'Usage: desk-reply <ticket-id> (--use-draft | --body "<text>" | --stdin) [--from <addr>] [--auto] [--close] [--url <https://...>] [--json]';

/**
 * Parses CLI arguments for `desk-reply`.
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
        close: { type: 'boolean' },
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
  const sources = [values.body !== undefined, values.stdin === true, values['use-draft'] === true].filter(Boolean).length;
  if (sources !== 1) return { error: 'provide exactly one of --use-draft, --body "<text>", or --stdin' };

  return {
    id,
    from: values.from ? values.from.trim() : '',
    body: values.body,
    stdin: values.stdin === true,
    useDraft: values['use-draft'] === true,
    auto: values.auto === true,
    close: values.close === true,
    url: values.url || '',
    json: values.json === true,
  };
}

/**
 * Entry point for `desk-reply`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (msg, code = 1) => { stderr.write(`desk-reply: ${msg}\n`); return code; };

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
    const client = deps.client || createSupportDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });
    const data = await client.sendReply(args.id, {
      useDraft: args.useDraft,
      ...(body !== null ? { body } : {}),
      ...(args.from ? { from: args.from } : {}),
      auto: args.auto,
      ...(args.close ? { nextStatus: 'resolved' } : {}),
    });
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    stdout.write(`Sent reply on ${args.id} (message ${data?.sentMessageId || data?.messageId || 'ok'}).\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
