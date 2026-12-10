#!/usr/bin/env node
// roles/knowledge-curator/skills/knowledge-desk/kb-desk-conflict.mjs: lists, reports, and
// resolves source-to-precedent contradictions (`kb_contradictions`) in paraclete-knowledge-desk.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createKnowledgeDeskClient } from '../../../../agent/providers/knowledge-desk.mjs';

export const USAGE = [
  'Usage: kb-desk-conflict list [--status <open|resolved|dismissed>] [--limit <n>] [--url <https://...>] [--json]',
  '       kb-desk-conflict report --source-id <id> --source-title "<title>" --precedent-id <id> --precedent-question "<q>" --severity <high|medium|low> --source-claim "<text>" --precedent-claim "<text>" --explanation "<text>" [--resolution <update_precedent|retire_precedent|keep_precedent>] [--mission-id <id>] [--stage-review] [--url <https://...>] [--json]',
  '       kb-desk-conflict resolve <conflict-id> --resolution <update_precedent|retire_precedent|keep_precedent|dismissed> [--note "<text>"] [--url <https://...>] [--json]',
].join('\n');

const SEVERITIES = new Set(['high', 'medium', 'low']);
const RESOLUTIONS = new Set(['update_precedent', 'retire_precedent', 'keep_precedent', 'dismissed']);

/**
 * Parses CLI arguments for `kb-desk-conflict`.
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
        limit: { type: 'string' },
        'source-id': { type: 'string' },
        'source-title': { type: 'string' },
        'precedent-id': { type: 'string' },
        'precedent-question': { type: 'string' },
        severity: { type: 'string' },
        'source-claim': { type: 'string' },
        'precedent-claim': { type: 'string' },
        explanation: { type: 'string' },
        resolution: { type: 'string' },
        'mission-id': { type: 'string' },
        'stage-review': { type: 'boolean' },
        note: { type: 'string' },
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
  if (!sub || !['list', 'report', 'resolve'].includes(sub)) {
    return { error: sub ? `unknown subcommand '${sub}'` : 'subcommand required (list, report, or resolve)' };
  }
  const common = { sub, url: values.url || '', json: values.json === true };

  if (sub === 'list') {
    if (rest.length) return { error: 'list takes flags only' };
    const limit = values.limit !== undefined ? Number(values.limit) : 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { error: '--limit must be 1..200' };
    return { ...common, status: values.status || '', limit };
  }

  if (sub === 'report') {
    if (rest.length) return { error: 'report takes flags only' };
    const severity = String(values.severity || 'medium').trim().toLowerCase();
    if (!SEVERITIES.has(severity)) return { error: '--severity must be high, medium, or low' };
    const required = [
      ['source-id', values['source-id']],
      ['source-title', values['source-title']],
      ['precedent-id', values['precedent-id']],
      ['precedent-question', values['precedent-question']],
      ['source-claim', values['source-claim']],
      ['precedent-claim', values['precedent-claim']],
      ['explanation', values.explanation],
    ];
    for (const [k, v] of required) {
      if (!String(v || '').trim()) return { error: `--${k} is required` };
    }
    const resolution = String(values.resolution || 'update_precedent').trim();
    if (!['update_precedent', 'retire_precedent', 'keep_precedent'].includes(resolution)) {
      return { error: '--resolution must be update_precedent, retire_precedent, or keep_precedent' };
    }
    return {
      ...common,
      sourceId: values['source-id'].trim(),
      sourceTitle: values['source-title'].trim(),
      precedentId: values['precedent-id'].trim(),
      precedentQuestion: values['precedent-question'].trim(),
      severity,
      sourceClaim: values['source-claim'].trim(),
      precedentClaim: values['precedent-claim'].trim(),
      explanation: values.explanation.trim(),
      recommendedResolution: resolution,
      missionId: values['mission-id'] || '',
      stageReview: values['stage-review'] === true,
    };
  }

  if (rest.length !== 1) return { error: 'resolve requires <conflict-id>' };
  const id = String(rest[0] || '').trim();
  if (!id || id.includes('/')) return { error: `invalid conflict id '${rest[0]}'` };
  const resolution = String(values.resolution || '').trim();
  if (!RESOLUTIONS.has(resolution)) return { error: `--resolution must be one of ${[...RESOLUTIONS].join(', ')}` };
  return { ...common, id, resolution, note: values.note || '' };
}

/**
 * Entry point for `kb-desk-conflict`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (msg, code = 1) => { stderr.write(`kb-desk-conflict: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createKnowledgeDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });

    if (args.sub === 'list') {
      const data = await client.listConflicts({ ...(args.status ? { status: args.status } : {}), limit: args.limit });
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      const rows = data.conflicts || [];
      if (rows.length === 0) { stdout.write('No matching Knowledge Desk contradictions.\n'); return 0; }
      stdout.write(`${rows.map((c) => `${c.id} [${c.status}/${c.severity}] ${c.sourceTitle} vs ${c.precedentQuestion}`).join('\n')}\n`);
      return 0;
    }

    if (args.sub === 'report') {
      const data = await client.reportConflict({
        sourceId: args.sourceId,
        sourceTitle: args.sourceTitle,
        precedentId: args.precedentId,
        precedentQuestion: args.precedentQuestion,
        severity: args.severity,
        sourceClaim: args.sourceClaim,
        precedentClaim: args.precedentClaim,
        explanation: args.explanation,
        recommendedResolution: args.recommendedResolution,
        ...(args.missionId ? { detectedByMissionId: args.missionId } : {}),
        stageReview: args.stageReview,
      });
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      stdout.write(`Reported contradiction ${data.conflict?.id || 'ok'} (${args.severity}).\n`);
      return 0;
    }

    const data = await client.resolveConflict(args.id, {
      resolution: args.resolution,
      ...(args.note ? { note: args.note } : {}),
    });
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    stdout.write(`Resolved contradiction ${args.id} (${args.resolution}).\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
