#!/usr/bin/env node
// roles/legal-advisor/skills/legal-desk/legal-audit.mjs: queries Legal Desk's tamper-evident
// SHA-256 hash-chained audit ledger, causal matter traces, governance stats, and chain verifier.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createLegalDeskClient } from '../../../../agent/providers/legal-desk.mjs';

export const USAGE = [
  'Usage: legal-audit events [--matter <id>] [--trace <id>] [--actor-type <human|agent|system>] [--action <prefix>] [--compliance-tag <tag>] [--policy <id>] [--sensitivity <level>] [--from <iso>] [--to <iso>] [--limit <n>] [--detail <compact|full>] [--format <json|ndjson|csv>] [--url <https://...>]',
  '       legal-audit trace <trace-or-matter-id> [--url <https://...>] [--json]',
  '       legal-audit stats [--days <n>] [--url <https://...>] [--json]',
  '       legal-audit verify [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>] [--url <https://...>] [--json]',
  '       legal-audit export [--from <iso>] [--to <iso>] [--compliance-tag <tag>] [--url <https://...>] [--json]',
].join('\n');

const VALID_DETAILS = new Set(['compact', 'full']);
const VALID_FORMATS = new Set(['json', 'ndjson', 'csv']);

/**
 * Parses CLI arguments for `legal-audit`.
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
        matter: { type: 'string' },
        trace: { type: 'string' },
        'actor-type': { type: 'string' },
        action: { type: 'string' },
        'compliance-tag': { type: 'string' },
        policy: { type: 'string' },
        sensitivity: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        limit: { type: 'string' },
        detail: { type: 'string' },
        format: { type: 'string' },
        days: { type: 'string' },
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
  if (!sub || !['events', 'trace', 'stats', 'verify', 'export'].includes(sub)) {
    return { error: sub ? `unknown subcommand '${sub}'` : 'subcommand required (events, trace, stats, verify, or export)' };
  }
  const common = { sub, url: values.url || '', json: values.json === true };

  if (sub === 'events') {
    if (rest.length) return { error: 'events takes flags only' };
    const detail = (values.detail || 'compact').toLowerCase();
    if (!VALID_DETAILS.has(detail)) return { error: '--detail must be compact or full' };
    const format = (values.format || 'json').toLowerCase();
    if (!VALID_FORMATS.has(format)) return { error: '--format must be json, ndjson, or csv' };
    let limit = 50;
    if (values.limit !== undefined) {
      limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) return { error: '--limit must be 1..500' };
    }
    return {
      ...common,
      matterId: values.matter || '',
      traceId: values.trace || '',
      actorType: values['actor-type'] || '',
      actionPrefix: values.action || '',
      complianceTag: values['compliance-tag'] || '',
      policyId: values.policy || '',
      sensitivity: values.sensitivity || '',
      from: values.from || '',
      to: values.to || '',
      limit,
      detail,
      format,
    };
  }

  if (sub === 'trace') {
    if (rest.length !== 1) return { error: 'trace requires <trace-or-matter-id>' };
    return { ...common, id: String(rest[0]).trim() };
  }

  if (sub === 'stats') {
    if (rest.length) return { error: 'stats takes flags only' };
    let days = 30;
    if (values.days !== undefined) {
      days = Number(values.days);
      if (!Number.isInteger(days) || days < 1 || days > 365) return { error: '--days must be 1..365' };
    }
    return { ...common, days };
  }

  if (sub === 'verify') {
    if (rest.length) return { error: 'verify takes flags only' };
    return { ...common, from: values.from || '', to: values.to || '' };
  }

  if (rest.length) return { error: 'export takes flags only' };
  return {
    ...common,
    from: values.from || '',
    to: values.to || '',
    complianceTag: values['compliance-tag'] || '',
  };
}

/**
 * Entry point for `legal-audit`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (msg, code = 1) => { stderr.write(`legal-audit: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createLegalDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });

    if (args.sub === 'events') {
      const data = await client.queryAuditEvents({
        matterId: args.matterId,
        traceId: args.traceId,
        actorType: args.actorType,
        actionPrefix: args.actionPrefix,
        complianceTag: args.complianceTag,
        policyId: args.policyId,
        sensitivity: args.sensitivity,
        from: args.from,
        to: args.to,
        limit: args.limit,
        detail: args.detail,
        format: args.format,
      });
      stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      return 0;
    }

    if (args.sub === 'trace') {
      const data = args.id.startsWith('mat_') || /^MAT-\d+$/i.test(args.id)
        ? await client.getMatterInteractions(args.id)
        : await client.getAuditTrace(args.id);
      stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      return 0;
    }

    if (args.sub === 'stats') {
      const data = await client.getAuditStats({ days: args.days });
      stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      return 0;
    }

    if (args.sub === 'verify') {
      const data = await client.verifyAuditChain({ from: args.from, to: args.to });
      stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      return data?.verified === false ? 1 : 0;
    }

    const data = await client.exportAuditBundle({
      ...(args.from ? { from: args.from } : {}),
      ...(args.to ? { to: args.to } : {}),
      ...(args.complianceTag ? { complianceTag: args.complianceTag } : {}),
    });
    stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
