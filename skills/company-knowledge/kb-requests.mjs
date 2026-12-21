#!/usr/bin/env node
// skills/company-knowledge/kb-requests.mjs: Allows any connected Paraclete agent to check open
// Knowledge Desk engagement requests from the Knowledge Curator and serve back relevant updates,
// Q&As, local files, or Google Drive documents (or report no new updates).

import { readFileSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../agent/cli/cli-runtime.mjs';
import { createDriveClient, parseDriveLink } from '../../agent/providers/drive.mjs';
import { createKnowledgeDeskClient, resolveKnowledgeDeskConfig } from '../../agent/providers/knowledge-desk.mjs';
import { normalizeCategory, normalizeLayer } from '../../agent/work/company-knowledge.mjs';

export const USAGE = [
  'Usage: kb-requests list [--status <open|responded|nothing_new|all>] [--project-id <id>] [--limit <n>] [--url <https://...>] [--json]',
  '       kb-requests respond <engagement-id> [--nothing-new] [--summary "<text>"] [--title "<title>"] [--text "<text>"] [--file <path>] [--drive <url-or-id>] [--question "<q>"] [--answer "<a>"] [--fallback "<text>"] [--category <category>] [--layer <core|pulse>] [--rationale "<text>"] [--url <https://...>] [--json]',
].join('\n');

const VALID_STATUSES = new Set(['open', 'responded', 'nothing_new', 'closed', 'all']);

/**
 * Parses CLI arguments for `kb-requests`.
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
        'project-id': { type: 'string' },
        limit: { type: 'string' },
        'nothing-new': { type: 'boolean' },
        summary: { type: 'string' },
        title: { type: 'string' },
        text: { type: 'string' },
        file: { type: 'string' },
        drive: { type: 'string' },
        question: { type: 'string' },
        answer: { type: 'string' },
        fallback: { type: 'string' },
        category: { type: 'string' },
        layer: { type: 'string' },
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
  const [sub, ...rest] = positionals;
  if (!sub || !['list', 'respond'].includes(sub)) {
    return { error: sub ? `unknown subcommand '${sub}'` : 'subcommand required (list or respond)' };
  }
  const common = { sub, url: values.url || '', json: values.json === true };

  if (sub === 'list') {
    if (rest.length) return { error: 'list takes flags only' };
    const status = values.status ? values.status.trim() : 'open';
    if (!VALID_STATUSES.has(status)) return { error: `--status must be one of ${[...VALID_STATUSES].join(', ')}` };
    const limit = values.limit !== undefined ? Number(values.limit) : 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { error: '--limit must be 1..200' };
    return {
      ...common,
      status,
      projectId: values['project-id'] || '',
      limit,
    };
  }

  if (rest.length !== 1) return { error: 'respond requires <engagement-id>' };
  const engagementId = String(rest[0] || '').trim();
  if (!engagementId || engagementId.includes('/')) return { error: `invalid engagement id '${rest[0]}'` };

  const nothingNew = values['nothing-new'] === true;
  const isQa = Boolean(values.question && values.answer);
  if (!nothingNew && !values.text && !values.file && !values.drive && !isQa) {
    return { error: 'respond requires --nothing-new or (--text | --file | --drive | --question & --answer)' };
  }
  const layer = values.layer ? normalizeLayer(values.layer, '') : '';
  if (values.layer && !layer) return { error: '--layer must be core or pulse' };

  return {
    ...common,
    engagementId,
    nothingNew,
    summary: values.summary || '',
    title: (values.title || values.question || (values.file ? basename(values.file) : '')).trim(),
    text: values.text || '',
    file: values.file || '',
    drive: values.drive || '',
    question: values.question || '',
    answer: values.answer || '',
    fallback: values.fallback || '',
    category: values.category ? normalizeCategory(values.category, 'general') : '',
    layer: layer || (isQa || values.drive ? 'core' : 'pulse'),
    rationale: values.rationale || '',
  };
}

function readLocalAttachment(filePath, deps = {}) {
  const fullPath = resolve(filePath);
  const filename = basename(fullPath);
  if (typeof deps.readFile === 'function') {
    const raw = deps.readFile(fullPath);
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
    return { filename, contentBase64: buf.toString('base64'), text: ['.md', '.txt', '.csv', '.json'].includes(extname(filename).toLowerCase()) ? buf.toString('utf8') : '' };
  }
  const buf = readFileSync(fullPath);
  const ext = extname(filename).toLowerCase();
  const text = ['.md', '.txt', '.csv', '.tsv', '.json', '.log'].includes(ext) ? buf.toString('utf8') : '';
  return { filename, contentBase64: buf.toString('base64'), text };
}

async function resolveDriveTitle(driveRef, { runtime = null, drive = null } = {}) {
  const fileId = parseDriveLink(driveRef);
  if (!fileId) return '';
  try {
    const client = drive || (runtime?.instance && runtime?.getAccessToken
      ? createDriveClient({ instance: runtime.instance, getAccessToken: runtime.getAccessToken, fetch: runtime.fetch })
      : null);
    if (!client || typeof client.getMeta !== 'function') return '';
    const meta = await client.getMeta(fileId);
    return String(meta?.name || '').trim();
  } catch {
    return '';
  }
}

/**
 * Entry point for `kb-requests`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (msg, code = 1) => { stderr.write(`kb-requests: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    let client = deps.client;
    if (!client) {
      await resolveKnowledgeDeskConfig({ runtime, urlOverride: args.url });
      client = createKnowledgeDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });
    }

    const myProject = runtime?.instance?.project || '';
    const originAgent = runtime?.instance?.agent_name || runtime?.instance?.role || 'paraclete-agent';

    if (args.sub === 'list') {
      const data = await client.listEngagements({
        status: args.status,
        ...(args.projectId || myProject ? { projectId: args.projectId || myProject } : {}),
        limit: args.limit,
      });
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      const rows = data.engagements || [];
      if (rows.length === 0) { stdout.write('No matching knowledge check-in requests.\n'); return 0; }
      stdout.write(`${rows.map((e) => `${e.id} [${e.status}] topic="${e.topic || 'general'}" (${e.createdAt})`).join('\n')}\n`);
      return 0;
    }

    if (args.nothingNew) {
      const data = await client.respondEngagement(args.engagementId, {
        nothingNew: true,
        summary: args.summary || 'No new updates or documents since the last knowledge check-in.',
        originAgent,
      });
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      stdout.write(`Confirmed no new updates for ${args.engagementId}.\n`);
      return 0;
    }

    const attached = args.file ? readLocalAttachment(args.file, deps) : null;
    let resolvedTitle = args.title;
    if (args.drive && !resolvedTitle) {
      resolvedTitle = await resolveDriveTitle(args.drive, { runtime, drive: deps.drive });
    }
    const item = {
      title: resolvedTitle || attached?.filename || args.drive || 'Agent Update',
      content: args.text || attached?.text || args.answer || '',
      ...(attached ? { filename: attached.filename, contentBase64: attached.contentBase64 } : {}),
      ...(args.drive ? { driveUrl: args.drive } : {}),
      ...(args.question && args.answer ? {
        question: args.question,
        approvedAnswer: args.answer,
        fallbackPosition: args.fallback,
      } : {}),
      ...(args.category ? { category: args.category } : {}),
      knowledgeLayer: args.layer,
      rationale: args.rationale,
    };

    const data = await client.respondEngagement(args.engagementId, {
      originAgent,
      summary: args.summary || '',
      items: [item],
    });
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    const sub = data.submissions?.[0] || {};
    stdout.write(`Served knowledge update to Bob (${args.engagementId}): ${sub.submissionNumber || sub.id || 'ok'} [${args.layer}]\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
