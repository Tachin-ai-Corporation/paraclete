#!/usr/bin/env node
// roles/knowledge-curator/skills/knowledge-desk/kb-desk-engage.mjs: Lists due peer agents,
// dispatches knowledge check-ins, and collects thread replies between the Knowledge Curator
// and connected Paraclete agents.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createKnowledgeDeskClient } from '../../../../agent/providers/knowledge-desk.mjs';

export const USAGE = [
  'Usage: kb-desk-engage list [--status <open|responded|nothing_new|closed>] [--feeder-id <id>] [--limit <n>] [--url <https://...>] [--json]',
  '       kb-desk-engage due [--url <https://...>] [--json]',
  '       kb-desk-engage send [--feeder-id <id>] [--project-id <id>] [--engage-all] [--due-only] [--topic "<title>"] [--prompt "<text>"] [--url <https://...>] [--json]',
  '       kb-desk-engage collect [--url <https://...>] [--json]',
].join('\n');

const VALID_STATUSES = new Set(['open', 'responded', 'nothing_new', 'closed', 'all']);

/**
 * Parses CLI arguments for `kb-desk-engage`.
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
        'feeder-id': { type: 'string' },
        'project-id': { type: 'string' },
        'engage-all': { type: 'boolean' },
        'due-only': { type: 'boolean' },
        topic: { type: 'string' },
        prompt: { type: 'string' },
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
  if (!sub || !['list', 'due', 'send', 'collect'].includes(sub)) {
    return { error: sub ? `unknown subcommand '${sub}'` : 'subcommand required (list, due, send, or collect)' };
  }
  if (rest.length) return { error: `${sub} takes flags only` };

  const common = { sub, url: values.url || '', json: values.json === true };

  if (sub === 'list') {
    const status = values.status ? values.status.trim() : '';
    if (status && !VALID_STATUSES.has(status)) {
      return { error: `--status must be one of ${[...VALID_STATUSES].join(', ')}` };
    }
    const limit = values.limit !== undefined ? Number(values.limit) : 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return { error: '--limit must be 1..200' };
    }
    return {
      ...common,
      status,
      feederId: values['feeder-id'] || '',
      limit,
    };
  }

  if (sub === 'due' || sub === 'collect') return common;

  const feederId = String(values['feeder-id'] || '').trim();
  const projectId = String(values['project-id'] || '').trim();
  const engageAll = values['engage-all'] === true;
  const dueOnly = values['due-only'] === true;
  if (!feederId && !projectId && !engageAll && !dueOnly) {
    return { error: 'send requires --feeder-id, --project-id, --engage-all, or --due-only' };
  }
  return {
    ...common,
    feederId,
    projectId,
    engageAll,
    dueOnly,
    topic: values.topic || '',
    prompt: values.prompt || '',
  };
}

/**
 * Entry point for `kb-desk-engage`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (msg, code = 1) => { stderr.write(`kb-desk-engage: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createKnowledgeDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });

    if (args.sub === 'list') {
      const data = await client.listEngagements({
        ...(args.status ? { status: args.status } : {}),
        ...(args.feederId ? { feederId: args.feederId } : {}),
        limit: args.limit,
      });
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      const rows = data.engagements || [];
      if (rows.length === 0) { stdout.write('No matching engagements.\n'); return 0; }
      stdout.write(`${rows.map((e) => `${e.id} [${e.status}/${e.deliveryChannel}] ${e.targetAgentName || e.feederId} (served=${e.servedSubmissions?.length || 0})`).join('\n')}\n`);
      return 0;
    }

    if (args.sub === 'due') {
      const data = await client.listEngagements({ dueOnly: 'true' });
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      const rows = data.dueFeeders || [];
      if (rows.length === 0) { stdout.write('No connected agents are currently due for check-in.\n'); return 0; }
      stdout.write(`${rows.map((f) => `${f.id} (${f.agentName || f.name}) · interval=${f.engageIntervalHours || 24}h`).join('\n')}\n`);
      return 0;
    }

    if (args.sub === 'collect') {
      const data = await client.collectEngagements({});
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      stdout.write(`Checked ${data.checked ?? 0} spoke thread(s), collected ${data.collected ?? 0} response(s).\n`);
      return 0;
    }

    const body = {
      ...(args.feederId ? { feederId: args.feederId } : {}),
      ...(args.projectId ? { projectId: args.projectId } : {}),
      ...(args.engageAll ? { engageAll: true } : {}),
      ...(args.dueOnly ? { dueOnly: true, engageAll: true } : {}),
      ...(args.topic ? { topic: args.topic } : {}),
      ...(args.prompt ? { prompt: args.prompt } : {}),
      mode: args.dueOnly ? 'auto' : 'manual',
    };
    const data = await client.createEngagement(body);
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    stdout.write(`Dispatched ${data.count ?? 0} knowledge check-in(s).\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
