#!/usr/bin/env node
// roles/support-specialist/skills/support-desk/desk-audit.mjs: agent-first CLI for querying the
// tamper-evident audit ledger, causal interaction traces, compliance statistics, integrity checks,
// and signed compliance exports from Support Desk (`/api/v1/audit/*`).

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createSupportDeskClient } from '../../../../agent/providers/support-desk.mjs';
import { ledgerPath, loadLedger } from '../support-triage/support-ledger.mjs';

export const USAGE = [
  'Usage: desk-audit events [--ticket <id>] [--trace <id>] [--actor-type <human|agent|system>] [--action <prefix>] [--compliance-tag <tag>] [--policy <id>] [--sensitivity <level>] [--from <iso>] [--to <iso>] [--limit <n>] [--detail <compact|full>] [--format <json|ndjson|csv>] [--url <https://...>]',
  '       desk-audit trace <trace-or-ticket-id> [--url <https://...>] [--json]',
  '       desk-audit stats [--days <n>] [--url <https://...>] [--json]',
  '       desk-audit edits [--days <n>] [--limit <n>] [--url <https://...>] [--json]',
  '       desk-audit verify [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>] [--url <https://...>] [--json]',
  '       desk-audit export [--from <iso>] [--to <iso>] [--compliance-tag <tag>] [--url <https://...>] [--json]',
].join('\n');

const VALID_DETAILS = new Set(['compact', 'full']);
const VALID_FORMATS = new Set(['json', 'ndjson', 'csv']);

/**
 * Parses CLI arguments for `desk-audit`.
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
        ticket: { type: 'string' },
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
  if (!sub || !['events', 'trace', 'stats', 'edits', 'verify', 'export'].includes(sub)) {
    return { error: sub ? `unknown subcommand '${sub}'` : 'subcommand required (events, trace, stats, edits, verify, or export)' };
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
      ticketId: values.ticket || '',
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
    if (rest.length !== 1) return { error: 'trace requires <trace-or-ticket-id>' };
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

  if (sub === 'edits') {
    if (rest.length) return { error: 'edits takes flags only' };
    let days = 7;
    if (values.days !== undefined) {
      days = Number(values.days);
      if (!Number.isInteger(days) || days < 1 || days > 365) return { error: '--days must be 1..365' };
    }
    let limit = 10;
    if (values.limit !== undefined) {
      limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return { error: '--limit must be 1..100' };
    }
    return { ...common, days, limit };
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
 * Entry point for `desk-audit`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (msg, code = 1) => { stderr.write(`desk-audit: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createSupportDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });

    if (args.sub === 'events') {
      const data = await client.queryAuditEvents({
        ticketId: args.ticketId,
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
      const data = args.id.startsWith('tkt_') || /^TKT-\d+$/i.test(args.id)
        ? await client.getTicketInteractions(args.id)
        : await client.getAuditTrace(args.id);
      stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      return 0;
    }

    if (args.sub === 'stats') {
      const data = await client.getAuditStats({ days: args.days });
      stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      return 0;
    }

    if (args.sub === 'edits') {
      const nowMs = (deps.now || Date.now)();
      const fromIso = new Date(nowMs - args.days * 86_400_000).toISOString();
      const [statsData, eventsData] = await Promise.all([
        client.getAuditStats({ days: args.days }),
        client.queryAuditEvents({
          actionPrefix: 'human.draft_edited',
          from: fromIso,
          limit: args.limit,
          detail: 'full',
          format: 'json',
        }),
      ]);
      const lFile = deps.ledgerFile || (runtime ? ledgerPath(runtime) : null);
      let ledgerEntries = {};
      if (lFile) {
        try { ledgerEntries = loadLedger(lFile).entries || {}; } catch { ledgerEntries = {}; }
      }
      const events = Array.isArray(eventsData?.events) ? eventsData.events : [];
      const traces = await Promise.all(
        events.map((ev) => (ev?.ticketId && typeof client.getTicketInteractions === 'function'
          ? client.getTicketInteractions(ev.ticketId).catch(() => null)
          : Promise.resolve(null))),
      );
      const edits = events.map((ev, idx) => {
        const trace = traces[idx];
        const msgs = Array.isArray(trace?.messages) ? trace.messages : [];
        const outbound = (ev.gmailMessageId && msgs.find((m) => m.gmailMessageId === ev.gmailMessageId && m.kind === 'outbound_email'))
          || [...msgs].reverse().find((m) => m.kind === 'outbound_email')
          || null;
        const inbound = msgs.find((m) => m.kind === 'inbound_email') || null;
        const keyCandidates = [
          inbound?.gmailMessageId,
          String(ev.ticketId || '').replace(/^tkt_/, ''),
          ev.ticketId,
        ].filter(Boolean);
        const ledgerMatch = keyCandidates.map((k) => ledgerEntries[k]).find((e) => e?.proposedBody) || null;
        const initialLen = ev.diff?.initialDraftLength ?? (ledgerMatch?.proposedBody ? ledgerMatch.proposedBody.length : null);
        const sentBody = outbound?.textBody ? String(outbound.textBody) : null;
        const sentLen = ev.diff?.sentLength ?? (sentBody ? sentBody.length : null);
        const lengthDeltaPct = Number.isFinite(initialLen) && initialLen > 0 && Number.isFinite(sentLen)
          ? Math.round(((sentLen - initialLen) / initialLen) * 100)
          : null;
        return {
          ticketId: ev.ticketId || null,
          ticketNumber: ev.ticketNumber || null,
          editedAt: ev.timestamp || null,
          editor: ev.actor?.email || null,
          initialDraftLength: initialLen,
          sentLength: sentLen,
          lengthDeltaPct,
          ...(ledgerMatch?.proposedBody ? { proposedBody: ledgerMatch.proposedBody } : {}),
          ...(sentBody ? { sentBody } : {}),
        };
      });
      const deltas = edits.map((e) => e.lengthDeltaPct).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
      const medianLengthDeltaPct = deltas.length ? deltas[Math.floor(deltas.length / 2)] : null;
      const out = {
        windowDays: args.days,
        hitl: statsData?.hitl || null,
        editedCount: edits.length,
        medianLengthDeltaPct,
        edits,
      };
      stdout.write(`${JSON.stringify(out, null, 2)}\n`);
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
