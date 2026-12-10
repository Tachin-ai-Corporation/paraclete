#!/usr/bin/env node
// roles/legal-advisor/skills/legal-desk/legal-draft.mjs: saves or updates a proposed outbound
// reply draft and counsel decision options on a Legal Desk matter for human counsel approval.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createLegalDeskClient } from '../../../../agent/providers/legal-desk.mjs';

export const USAGE = 'Usage: legal-draft <matter-id> [--from <addr>] [--to <addr>] [--cc <addr>] [--subject "<subj>"] (--body "<text>" | --stdin | --file <path>) [--rationale "<why>"] [--counsel-options \'<json>\'] [--url <https://...>] [--json]';

/**
 * Parses CLI arguments for `legal-draft`.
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
        subject: { type: 'string' },
        body: { type: 'string' },
        stdin: { type: 'boolean' },
        file: { type: 'string' },
        rationale: { type: 'string' },
        'counsel-options': { type: 'string' },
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
  if (sources !== 1) return { error: 'provide exactly one of --body "<text>", --stdin, or --file <path>' };

  let counselOptions = null;
  if (values['counsel-options'] !== undefined) {
    try {
      counselOptions = JSON.parse(values['counsel-options']);
      if (!Array.isArray(counselOptions)) return { error: '--counsel-options must be a JSON array' };
    } catch {
      return { error: '--counsel-options must be valid JSON' };
    }
  }

  return {
    id,
    from: values.from ? values.from.trim() : '',
    to: values.to ? values.to.trim() : '',
    cc: values.cc ? values.cc.trim() : '',
    subject: values.subject ? values.subject.trim() : '',
    body: values.body,
    stdin: values.stdin === true,
    file: values.file || '',
    rationale: values.rationale ? values.rationale.trim() : '',
    counselOptions,
    url: values.url || '',
    json: values.json === true,
  };
}

/**
 * Entry point for `legal-draft`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const read = deps.readFile || ((p) => readFileSync(p, 'utf8'));
  const fail = (msg, code = 1) => { stderr.write(`legal-draft: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const body = String(
      args.stdin ? (deps.stdinText ?? readFileSync(0, 'utf8')) : (args.file ? read(args.file) : args.body),
    ).trim();
    if (!body) return fail('draft body cannot be empty', 2);

    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createLegalDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });
    const data = await client.saveDraft(args.id, {
      body,
      ...(args.from ? { from: args.from } : {}),
      ...(args.to ? { to: args.to } : {}),
      ...(args.cc ? { cc: args.cc } : {}),
      ...(args.subject ? { subject: args.subject } : {}),
      ...(args.rationale ? { rationale: args.rationale } : {}),
      ...(args.counselOptions ? { counselOptions: args.counselOptions } : {}),
    });
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    stdout.write(`Saved draft on ${args.id} (revision ${data?.draft?.revision || 1}).\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
