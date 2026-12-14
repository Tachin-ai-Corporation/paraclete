#!/usr/bin/env node
// roles/knowledge-curator/skills/knowledge-desk/kb-desk-inbox.mjs: lists, inspects, and updates
// curation intake submissions in paraclete-knowledge-desk (`kb_submissions`) via OIDC.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createKnowledgeDeskClient } from '../../../../agent/providers/knowledge-desk.mjs';

export const USAGE = [
  'Usage: kb-desk-inbox list [--status <pending_agent|agent_triaging|needs_curator_review|approved|merged|rejected|quarantine>] [--kind <source_doc|qa_sheet|precedent_candidate|owner_reply>] [--limit <n>] [--url <https://...>] [--json]',
  '       kb-desk-inbox get <submission-id> [--url <https://...>] [--json]',
  '       kb-desk-inbox status <submission-id> --to <status> [--mission-id <id>] [--prompt-injection] [--reason "<text>"] [--url <https://...>] [--json]',
].join('\n');

const VALID_STATUSES = new Set([
  'pending_agent',
  'agent_triaging',
  'needs_curator_review',
  'approved',
  'merged',
  'rejected',
  'quarantine',
]);

/**
 * Parses CLI arguments for `kb-desk-inbox`.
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
        kind: { type: 'string' },
        limit: { type: 'string' },
        to: { type: 'string' },
        'mission-id': { type: 'string' },
        'prompt-injection': { type: 'boolean' },
        reason: { type: 'string' },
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
  if (!sub || !['list', 'get', 'status'].includes(sub)) {
    return { error: sub ? `unknown subcommand '${sub}'` : 'subcommand required (list, get, or status)' };
  }
  const common = { sub, url: values.url || '', json: values.json === true };

  if (sub === 'list') {
    if (rest.length) return { error: 'list takes flags only' };
    let limit = 25;
    if (values.limit !== undefined) {
      limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { error: '--limit must be 1..200' };
    }
    return {
      ...common,
      status: values.status ? values.status.trim() : '',
      kind: values.kind ? values.kind.trim() : '',
      limit,
    };
  }

  if (rest.length !== 1) return { error: `${sub} requires <submission-id>` };
  const id = String(rest[0] || '').trim();
  if (!id || id.includes('/')) return { error: `invalid submission id '${rest[0]}'` };

  if (sub === 'get') return { ...common, id };

  const to = String(values.to || '').trim();
  if (!VALID_STATUSES.has(to)) {
    return { error: `--to must be one of ${[...VALID_STATUSES].join(', ')}` };
  }
  return {
    ...common,
    id,
    to,
    missionId: values['mission-id'] || '',
    promptInjection: values['prompt-injection'] === true,
    reason: values.reason || '',
  };
}

/**
 * Entry point for `kb-desk-inbox`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (msg, code = 1) => { stderr.write(`kb-desk-inbox: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createKnowledgeDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });

    if (args.sub === 'list') {
      const data = await client.listSubmissions({
        ...(args.status ? { status: args.status } : {}),
        ...(args.kind ? { kind: args.kind } : {}),
        limit: args.limit,
      });
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      const rows = data.submissions || [];
      const anomalies = Array.isArray(data.ingestionAnomalies) ? data.ingestionAnomalies : [];
      const lines = [];
      if (anomalies.length > 0) {
        lines.push('## Ingestion Anomalies Detected');
        for (const a of anomalies) {
          lines.push(`- [${String(a.severity || 'medium').toUpperCase()} ${a.kind}] "${a.title}" (count=${a.count}, suppressed=${a.suppressedCount || 0}${a.driveId ? `, driveId=${a.driveId}` : ''}) origins=[${(a.origins || []).join(', ')}] feeders=[${(a.feeders || []).join(', ')}] — ${a.probableCause}`);
        }
        lines.push('');
      }
      if (rows.length === 0) {
        lines.push('No matching Knowledge Desk submissions.');
      } else {
        for (const r of rows) {
          const badges = [];
          if (Number(r.suppressedRepeatCount) > 0) badges.push(`REPEAT x${Number(r.suppressedRepeatCount) + 1}`);
          if (r.duplicateOfSubmissionId) badges.push(`DUP of ${r.duplicateOfSubmissionId}`);
          const badgeStr = badges.length ? ` [${badges.join(' | ')}]` : '';
          lines.push(`${r.submissionNumber || r.id} [${r.status}] (${r.kind}/${r.originApp})${badgeStr} ${r.rawPayload?.title || r.sourceMatterRef || ''}`);
        }
      }
      stdout.write(`${lines.join('\n')}\n`);
      return 0;
    }

    if (args.sub === 'get') {
      const data = await client.getSubmission(args.id);
      stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      return 0;
    }

    const data = await client.updateSubmission(args.id, {
      status: args.to,
      ...(args.missionId ? { missionId: args.missionId } : {}),
      ...(args.promptInjection ? { promptInjectionHit: true } : {}),
      ...(args.reason ? { reason: args.reason } : {}),
    });
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    stdout.write(`Updated submission ${args.id} -> ${args.to}.\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
