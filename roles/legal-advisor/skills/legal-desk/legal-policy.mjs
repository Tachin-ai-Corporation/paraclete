#!/usr/bin/env node
// roles/legal-advisor/skills/legal-desk/legal-policy.mjs: inspects Legal Desk governance policies
// and syncs a Google Doc Legal Playbook into the Legal Desk knowledge base.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { parseDriveLink } from '../../../../agent/providers/drive.mjs';
import { createDocsClient, renderDocument } from '../../../../agent/providers/workspace-docs.mjs';
import { createLegalDeskClient } from '../../../../agent/providers/legal-desk.mjs';

export const USAGE = [
  'Usage: legal-policy list [--url <https://...>] [--json]',
  '       legal-policy sync-doc <doc-id-or-url> [--title "<name>"] [--url <https://...>] [--json]',
].join('\n');

const BARE_ID = /^[A-Za-z0-9_-]{10,}$/;

function resolveDocId(val) {
  const s = String(val || '').trim();
  if (!s) return null;
  return parseDriveLink(s) || (BARE_ID.test(s) ? s : null);
}

/**
 * Parses CLI arguments for `legal-policy`.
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
        title: { type: 'string' },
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
  if (!sub || !['list', 'sync-doc'].includes(sub)) {
    return { error: sub ? `unknown subcommand '${sub}'` : 'subcommand required (list or sync-doc)' };
  }
  const common = { sub, url: values.url || '', json: values.json === true };

  if (sub === 'list') {
    if (rest.length) return { error: 'list takes no positional arguments' };
    return common;
  }

  if (rest.length !== 1) return { error: 'sync-doc requires <doc-id-or-url>' };
  const docId = resolveDocId(rest[0]);
  if (!docId) return { error: `invalid Google Doc id or URL '${rest[0]}'` };
  return { ...common, docId, title: values.title ? values.title.trim() : '' };
}

/**
 * Entry point for `legal-policy`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (msg, code = 1) => { stderr.write(`legal-policy: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const needsRuntime = (!deps.client && !args.url) || (args.sub === 'sync-doc' && !deps.docs);
    const runtime = deps.runtime || (needsRuntime ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createLegalDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });

    if (args.sub === 'list') {
      const data = await client.listPolicies();
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      const policies = data.policies || [];
      if (!policies.length) { stdout.write('No legal governance policies configured.\n'); return 0; }
      stdout.write(`Legal Policies (${policies.length}):\n`);
      for (const p of policies) {
        stdout.write(`- ${p.id}: ${p.name} [${p.framework || 'legal'}] enabled=${p.enabled !== false} blockAutoReply=${Boolean(p.guardrails?.blockAutoReply)}\n`);
      }
      return 0;
    }

    const docs = deps.docs || createDocsClient({ instance: runtime.instance, getAccessToken: runtime.getAccessToken, fetch: runtime.fetch });
    const doc = await docs.get(args.docId);
    const content = renderDocument(doc, { format: 'md' }).trim();
    if (!content) return fail(`Google Doc ${args.docId} has no readable content`, 1);
    const title = args.title || doc?.title || args.docId;
    const data = await client.syncPlaybookDoc({ docId: args.docId, title, markdown: content });
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    stdout.write(`Synced Legal Playbook "${title}" (${args.docId}, ${content.length} chars) into Legal Desk.\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
