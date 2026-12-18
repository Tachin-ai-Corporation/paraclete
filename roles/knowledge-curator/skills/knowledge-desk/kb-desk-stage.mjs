#!/usr/bin/env node
// roles/knowledge-curator/skills/knowledge-desk/kb-desk-stage.mjs: stages and updates 1-click
// human curation cards (`kb_reviews`) in paraclete-knowledge-desk via OIDC.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createKnowledgeDeskClient } from '../../../../agent/providers/knowledge-desk.mjs';

export const USAGE = [
  'Usage: kb-desk-stage list [--status <pending|revision_requested|decided>] [--limit <n>] [--url <https://...>] [--json]',
  '       kb-desk-stage get <review-id> [--url <https://...>] [--json]',
  '       kb-desk-stage create [--submission-id <id>] --action-type <publish_new_source|publish_pulse_update|publish_new_precedent|publish_concept|merge_precedent|resolve_contradiction|retire_stale|reject_submission> --title "<title>" --summary "<text>" [--category <cat>] [--layer <core|pulse>] [--proposal-json \'<json>\' | --proposal-file <path>] [--pii-diff-json \'<json>\'] [--duplicates-json \'<json>\'] [--quotes-json \'<json>\'] [--options-json \'<json>\'] [--recommended-option <id>] [--mission-id <id>] [--url <https://...>] [--json]',
  '       kb-desk-stage update <review-id> [--title "<title>"] [--summary "<text>"] [--category <cat>] [--layer <core|pulse>] [--proposal-json \'<json>\' | --proposal-file <path>] [--pii-diff-json \'<json>\'] [--quotes-json \'<json>\'] [--options-json \'<json>\'] [--recommended-option <id>] [--status <pending|revision_requested>] [--note "<text>"] [--url <https://...>] [--json]',
].join('\n');

const ACTION_TYPES = new Set([
  'publish_new_source',
  'publish_pulse_update',
  'publish_new_precedent',
  'publish_concept',
  'merge_precedent',
  'resolve_contradiction',
  'retire_stale',
  'reject_submission',
]);

function parseJsonArg(raw, flagName, read) {
  if (raw === undefined) return undefined;
  const text = raw.trim().startsWith('{') || raw.trim().startsWith('[') ? raw : read(raw);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${flagName} must be valid JSON: ${err.message}`);
  }
}

/**
 * Parses CLI arguments for `kb-desk-stage`.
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
        'submission-id': { type: 'string' },
        'action-type': { type: 'string' },
        title: { type: 'string' },
        summary: { type: 'string' },
        category: { type: 'string' },
        layer: { type: 'string' },
        'proposal-json': { type: 'string' },
        'proposal-file': { type: 'string' },
        'pii-diff-json': { type: 'string' },
        'duplicates-json': { type: 'string' },
        'quotes-json': { type: 'string' },
        'options-json': { type: 'string' },
        'recommended-option': { type: 'string' },
        'mission-id': { type: 'string' },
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
  if (!sub || !['list', 'get', 'create', 'update'].includes(sub)) {
    return { error: sub ? `unknown subcommand '${sub}'` : 'subcommand required (list, get, create, or update)' };
  }
  const common = { sub, url: values.url || '', json: values.json === true };

  if (sub === 'list') {
    if (rest.length) return { error: 'list takes flags only' };
    const limit = values.limit !== undefined ? Number(values.limit) : 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { error: '--limit must be 1..200' };
    return { ...common, status: values.status || '', limit };
  }

  if (sub === 'get') {
    if (rest.length !== 1) return { error: 'get requires <review-id>' };
    const id = String(rest[0] || '').trim();
    if (!id || id.includes('/')) return { error: `invalid review id '${rest[0]}'` };
    return { ...common, id };
  }

  if (values['proposal-json'] !== undefined && values['proposal-file'] !== undefined) {
    return { error: 'use either --proposal-json or --proposal-file, not both' };
  }

  if (sub === 'create') {
    if (rest.length) return { error: 'create takes flags only' };
    const actionType = String(values['action-type'] || '').trim();
    if (!ACTION_TYPES.has(actionType)) {
      return { error: `--action-type must be one of ${[...ACTION_TYPES].join(', ')}` };
    }
    const submissionId = String(values['submission-id'] || '').trim();
    if (!submissionId && actionType !== 'publish_concept') {
      return { error: '--submission-id <id> is required' };
    }
    const title = String(values.title || '').trim();
    const summary = String(values.summary || '').trim();
    if (!title || !summary) return { error: '--title and --summary are required' };
    return {
      ...common,
      submissionId,
      actionType,
      title,
      summary,
      category: values.category || '',
      layer: values.layer || '',
      proposalRaw: values['proposal-file'] || values['proposal-json'],
      piiDiffRaw: values['pii-diff-json'],
      duplicatesRaw: values['duplicates-json'],
      quotesRaw: values['quotes-json'],
      optionsRaw: values['options-json'],
      recommendedOptionId: values['recommended-option'] || '',
      missionId: values['mission-id'] || '',
    };
  }

  if (rest.length !== 1) return { error: 'update requires <review-id>' };
  const id = String(rest[0] || '').trim();
  if (!id || id.includes('/')) return { error: `invalid review id '${rest[0]}'` };
  return {
    ...common,
    id,
    title: values.title,
    summary: values.summary,
    category: values.category,
    layer: values.layer,
    proposalRaw: values['proposal-file'] || values['proposal-json'],
    piiDiffRaw: values['pii-diff-json'],
    quotesRaw: values['quotes-json'],
    optionsRaw: values['options-json'],
    recommendedOptionId: values['recommended-option'],
    status: values.status,
    note: values.note,
  };
}

function normalizeStagedProposal(proposal, category = '', layer = '') {
  const clean = proposal && typeof proposal === 'object' ? { ...proposal } : {};
  if (category && !clean.category) clean.category = category;
  if (layer && !clean.knowledgeLayer) clean.knowledgeLayer = layer;
  if (String(clean.ownerEmail || '').trim().toLowerCase() === '[redacted-email]') {
    clean.ownerEmail = '';
  }
  return clean;
}

/**
 * Entry point for `kb-desk-stage`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const read = deps.readFile || ((p) => readFileSync(p, 'utf8'));
  const fail = (msg, code = 1) => { stderr.write(`kb-desk-stage: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createKnowledgeDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });

    if (args.sub === 'list') {
      const data = await client.listReviews({
        ...(args.status ? { status: args.status } : {}),
        limit: args.limit,
      });
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      const rows = data.reviews || [];
      if (rows.length === 0) { stdout.write('No matching Knowledge Desk reviews.\n'); return 0; }
      stdout.write(`${rows.map((r) => `${r.id} [${r.status}] (${r.actionType}) ${r.title}`).join('\n')}\n`);
      return 0;
    }

    if (args.sub === 'get') {
      const data = await client.getReview(args.id);
      stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      return 0;
    }

    const proposal = parseJsonArg(args.proposalRaw, '--proposal', read);
    const piiDiff = parseJsonArg(args.piiDiffRaw, '--pii-diff-json', read);
    const duplicateCandidates = parseJsonArg(args.duplicatesRaw, '--duplicates-json', read);
    const quoteVerification = parseJsonArg(args.quotesRaw, '--quotes-json', read);
    const options = parseJsonArg(args.optionsRaw, '--options-json', read);

    if (args.sub === 'create') {
      const sanitizedProposal = normalizeStagedProposal(proposal, args.category, args.layer);
      const recommendedOptionId = args.recommendedOptionId || (args.actionType === 'reject_submission' ? 'opt_reject' : '');
      const body = {
        ...(args.submissionId ? { submissionId: args.submissionId } : {}),
        actionType: args.actionType,
        title: args.title,
        executiveSummary: args.summary,
        sanitizedProposal,
        ...(piiDiff ? { piiDiff } : {}),
        ...(duplicateCandidates ? { duplicateCandidates } : {}),
        ...(quoteVerification ? { quoteVerification } : {}),
        ...(options ? { options } : {}),
        ...(recommendedOptionId ? { recommendedOptionId } : {}),
        ...(args.missionId ? { missionId: args.missionId } : {}),
      };
      const data = await client.stageReview(body);
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      stdout.write(`Staged review ${data.review?.id || 'ok'} (${args.actionType})${args.submissionId ? ` for submission ${args.submissionId}` : ''}.\n`);
      return 0;
    }

    const patch = {};
    if (args.title) patch.title = args.title;
    if (args.summary) patch.executiveSummary = args.summary;
    if (args.category) patch.category = args.category;
    if (args.layer || proposal) {
      patch.sanitizedProposal = normalizeStagedProposal(proposal, '', args.layer || '');
    }
    if (piiDiff) patch.piiDiff = piiDiff;
    if (quoteVerification) patch.quoteVerification = quoteVerification;
    if (options) patch.options = options;
    if (args.recommendedOptionId) patch.recommendedOptionId = args.recommendedOptionId;
    if (args.status) patch.status = args.status;
    if (args.note) patch.note = args.note;

    const data = await client.updateReview(args.id, patch);
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    stdout.write(`Updated review ${args.id}.\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
