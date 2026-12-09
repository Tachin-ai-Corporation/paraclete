#!/usr/bin/env node
// roles/legal-advisor/skills/legal-desk/legal-redline.mjs: attaches redline artifacts (source doc,
// agent-owned proposed doc, review memo link, anchored comments count, quote-verification flag,
// version diff summary, and structured clause flags) onto a matter in paraclete-legal-desk.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createLegalDeskClient } from '../../../../agent/providers/legal-desk.mjs';

export const USAGE = 'Usage: legal-redline <matter-id> [--source-doc <url-or-id>] [--proposed-doc <url-or-id>] [--memo-doc <url-or-id>] [--comments-count <n>] [--quotes-verified] (--diff-summary "<text>" | --stdin | --from <path>) [--flags-json \'<json>\' | --flags-file <path>] [--url <https://...>] [--json]';

/**
 * Parses CLI arguments for `legal-redline`.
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
        'source-doc': { type: 'string' },
        'proposed-doc': { type: 'string' },
        'memo-doc': { type: 'string' },
        'comments-count': { type: 'string' },
        'quotes-verified': { type: 'boolean' },
        'diff-summary': { type: 'string' },
        stdin: { type: 'boolean' },
        from: { type: 'string' },
        'flags-json': { type: 'string' },
        'flags-file': { type: 'string' },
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

  const summarySources = [values['diff-summary'] !== undefined, values.stdin === true, values.from !== undefined].filter(Boolean).length;
  if (summarySources !== 1) return { error: 'provide exactly one of --diff-summary "<text>", --stdin, or --from <path>' };
  if (values['flags-json'] !== undefined && values['flags-file'] !== undefined) {
    return { error: 'use either --flags-json or --flags-file, not both' };
  }

  let commentsCount = 0;
  if (values['comments-count'] !== undefined) {
    commentsCount = Number(values['comments-count']);
    if (!Number.isInteger(commentsCount) || commentsCount < 0) {
      return { error: '--comments-count must be a non-negative integer' };
    }
  }

  return {
    id,
    sourceDoc: values['source-doc'] ? values['source-doc'].trim() : '',
    proposedDoc: values['proposed-doc'] ? values['proposed-doc'].trim() : '',
    memoDoc: values['memo-doc'] ? values['memo-doc'].trim() : '',
    commentsCount,
    quotesVerified: values['quotes-verified'] === true,
    diffSummary: values['diff-summary'],
    stdin: values.stdin === true,
    from: values.from || '',
    flagsJson: values['flags-json'],
    flagsFile: values['flags-file'],
    url: values.url || '',
    json: values.json === true,
  };
}

/**
 * Entry point for `legal-redline`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const read = deps.readFile || ((p) => readFileSync(p, 'utf8'));
  const fail = (msg, code = 1) => { stderr.write(`legal-redline: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const diffSummary = String(
      args.stdin ? (deps.stdinText ?? readFileSync(0, 'utf8')) : (args.from ? read(args.from) : args.diffSummary),
    ).trim();
    if (!diffSummary) return fail('diff summary cannot be empty', 2);

    let flags = null;
    if (args.flagsJson !== undefined || args.flagsFile !== undefined) {
      const raw = args.flagsFile ? read(args.flagsFile) : args.flagsJson;
      flags = JSON.parse(raw);
      if (!Array.isArray(flags)) return fail('flags must be a JSON array', 2);
    }

    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createLegalDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });
    const data = await client.attachRedline(args.id, {
      ...(args.sourceDoc ? { sourceDoc: args.sourceDoc } : {}),
      ...(args.proposedDoc ? { proposedDoc: args.proposedDoc } : {}),
      ...(args.memoDoc ? { memoDoc: args.memoDoc } : {}),
      commentsCount: args.commentsCount,
      quotesVerified: args.quotesVerified,
      diffSummary,
      ...(flags ? { flags } : {}),
    });
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    stdout.write(`Attached redline prep package on ${args.id} (quotesVerified=${args.quotesVerified}).\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
