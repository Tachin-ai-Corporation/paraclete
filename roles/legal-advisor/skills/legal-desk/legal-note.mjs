#!/usr/bin/env node
// roles/legal-advisor/skills/legal-desk/legal-note.mjs: posts a private internal note on a
// matter in paraclete-legal-desk (never sent externally to counterparties or outside requesters).

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createLegalDeskClient } from '../../../../agent/providers/legal-desk.mjs';

export const USAGE = 'Usage: legal-note <matter-id> (--body "<text>" | --stdin | --file <path>) [--url <https://...>] [--json]';

/**
 * Parses CLI arguments for `legal-note`.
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
        body: { type: 'string' },
        stdin: { type: 'boolean' },
        file: { type: 'string' },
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
  const sources = [values.body !== undefined, values.stdin === true, values.file !== undefined].filter(Boolean).length;
  if (sources > 1) return { error: 'use only one of --body, --stdin, or --file' };
  if (sources === 0) return { error: 'note body required: pass --body "<text>", --stdin, or --file <path>' };

  return {
    id,
    body: values.body,
    stdin: values.stdin === true,
    file: values.file ? String(values.file).trim() : '',
    url: values.url || '',
    json: values.json === true,
  };
}

/**
 * Entry point for `legal-note`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const read = deps.readFile || ((p) => readFileSync(p, 'utf8'));
  const fail = (msg, code = 1) => { stderr.write(`legal-note: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const raw = args.stdin ? (deps.stdinText ?? readFileSync(0, 'utf8')) : (args.file ? read(args.file) : args.body);
    const body = String(raw).trim();
    if (!body) return fail('note body cannot be empty', 2);

    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createLegalDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });
    const data = await client.addNote(args.id, { body });
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    stdout.write(`Posted internal note on ${args.id}.\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
