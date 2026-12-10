#!/usr/bin/env node
// roles/knowledge-curator/skills/knowledge-desk/kb-desk-audit.mjs: verifies the SHA-256
// hash-chained audit ledger (`kb_audit_events` / `kb_audit_days`) in paraclete-knowledge-desk.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createKnowledgeDeskClient } from '../../../../agent/providers/knowledge-desk.mjs';

export const USAGE = 'Usage: kb-desk-audit verify [--day <YYYY-MM-DD>] [--url <https://...>] [--json]';

/**
 * Parses CLI arguments for `kb-desk-audit`.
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
        day: { type: 'string' },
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
  if (sub !== 'verify' || rest.length) {
    return { error: 'subcommand `verify` is required' };
  }
  if (values.day && !/^\d{4}-\d{2}-\d{2}$/.test(values.day)) {
    return { error: '--day must be YYYY-MM-DD' };
  }
  return { sub, day: values.day || '', url: values.url || '', json: values.json === true };
}

/**
 * Entry point for `kb-desk-audit`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (msg, code = 1) => { stderr.write(`kb-desk-audit: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createKnowledgeDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });
    const data = await client.verifyAudit(args.day ? { day: args.day } : {});
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); }
    else { stdout.write(`Knowledge Desk audit chain verified=${Boolean(data.verified)} (events=${data.checkedEvents ?? data.totalEvents ?? 0}).\n`); }
    return data.verified ? 0 : 1;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
