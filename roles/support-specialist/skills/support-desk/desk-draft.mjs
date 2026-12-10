#!/usr/bin/env node
// roles/support-specialist/skills/support-desk/desk-draft.mjs: saves or revises a live proposed
// reply draft on a Support Desk ticket so staff can inspect, edit, or approve it in the portal.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createSupportDeskClient } from '../../../../agent/providers/support-desk.mjs';
import { ledgerPath, upsertEntry } from '../support-triage/support-ledger.mjs';

export const USAGE = 'Usage: desk-draft <ticket-id> [--from <addr>] [--to <addr>] [--cc <addr>] (--body "<text>" | --stdin) [--rationale "<why>"] [--url <https://...>] [--json]';

/**
 * Parses CLI arguments for `desk-draft`.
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
        rationale: { type: 'string' },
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
  if (values.body !== undefined && values.stdin) return { error: 'use either --body or --stdin, not both' };
  if (values.body === undefined && !values.stdin) return { error: 'draft body required: pass --body "<text>" or --stdin' };

  return {
    id,
    from: values.from ? values.from.trim() : '',
    to: values.to ? values.to.trim() : '',
    cc: values.cc ? values.cc.trim() : '',
    body: values.body,
    stdin: values.stdin === true,
    rationale: values.rationale ? values.rationale.trim() : '',
    url: values.url || '',
    json: values.json === true,
  };
}

/**
 * Entry point for `desk-draft`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (msg, code = 1) => { stderr.write(`desk-draft: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const body = String(args.stdin ? (deps.stdinText ?? readFileSync(0, 'utf8')) : args.body).trim();
    if (!body) return fail('draft body cannot be empty', 2);

    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createSupportDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });
    const data = await client.saveDraft(args.id, {
      body,
      ...(args.from ? { from: args.from } : {}),
      ...(args.to ? { to: args.to } : {}),
      ...(args.cc ? { cc: args.cc } : {}),
      ...(args.rationale ? { rationale: args.rationale } : {}),
    });
    const lFile = deps.ledgerFile || (runtime ? ledgerPath(runtime) : null);
    if (lFile) {
      const ledgerKey = String(data?.gmailMessageId || data?.ticket?.gmailThreadId || args.id).replace(/^tkt_/, '').trim();
      if (/^[A-Za-z0-9_-]+$/.test(ledgerKey)) {
        try {
          upsertEntry(lFile, ledgerKey, {
            ticketId: args.id,
            proposedBody: body,
            ...(args.from ? { proposedFrom: args.from } : {}),
            proposedAt: new Date((deps.now || Date.now)()).toISOString(),
          });
        } catch {
          // Best-effort only: draft already saved in Support Desk.
        }
      }
    }
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    stdout.write(`Saved draft on ${args.id} (revision ${data?.draft?.revision || 1}).\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
