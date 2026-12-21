#!/usr/bin/env node
// roles/legal-advisor/skills/legal-desk/legal-obligations.mjs: manages contractual obligations,
// renewal notice windows, statutory DSAR deadlines, and active litigation holds in Legal Desk,
// optionally mirroring new rows to an agent-owned Google Sheet and checking hold conflicts.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { parseDriveLink } from '../../../../agent/providers/drive.mjs';
import { createSheetsClient, tabRange } from '../../../../agent/providers/workspace-sheets.mjs';
import { createLegalDeskClient } from '../../../../agent/providers/legal-desk.mjs';

export const USAGE = [
  'Usage: legal-obligations list [--matter <id>] [--kind <obligation|renewal|dsar_deadline|litigation_hold|filing>] [--status <active|upcoming|satisfied|waived|hold_active|hold_released>] [--days <n>] [--exclude-closed-matters | --include-closed-matters] [--q "<search>"] [--url <https://...>] [--json]',
  '       legal-obligations add --title "<title>" --kind <obligation|renewal|dsar_deadline|litigation_hold|filing> [--matter <id>] [--party "<party>"] [--section "<sec>"] [--due-date <YYYY-MM-DD>] [--notice-date <YYYY-MM-DD>] [--trigger-rule "<rule>"] [--custodians "<a,b>"] [--quote "<exact-quote>"] [--sheet-id <id>] [--url <https://...>] [--json]',
  '       legal-obligations update <obligation-id> [--status <active|upcoming|satisfied|waived|hold_active|hold_released>] [--notes "<text>"] [--url <https://...>] [--json]',
  '       legal-obligations conflicts --query "<custodian-or-entity-or-email>" [--url <https://...>] [--json]',
].join('\n');

const KINDS = new Set(['obligation', 'renewal', 'dsar_deadline', 'litigation_hold', 'filing']);
const STATUSES = new Set(['active', 'upcoming', 'satisfied', 'waived', 'hold_active', 'hold_released']);
const BARE_ID = /^[A-Za-z0-9_-]{10,}$/;

function resolveSheetId(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  return parseDriveLink(s) || (BARE_ID.test(s) ? s : '');
}

/**
 * Parses CLI arguments for `legal-obligations`.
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
        kind: { type: 'string' },
        status: { type: 'string' },
        days: { type: 'string' },
        'exclude-closed-matters': { type: 'boolean' },
        'include-closed-matters': { type: 'boolean' },
        q: { type: 'string' },
        title: { type: 'string' },
        party: { type: 'string' },
        section: { type: 'string' },
        'due-date': { type: 'string' },
        'notice-date': { type: 'string' },
        'trigger-rule': { type: 'string' },
        custodians: { type: 'string' },
        quote: { type: 'string' },
        'sheet-id': { type: 'string' },
        notes: { type: 'string' },
        query: { type: 'string' },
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
  if (!sub || !['list', 'add', 'update', 'conflicts'].includes(sub)) {
    return { error: sub ? `unknown subcommand '${sub}'` : 'subcommand required (list, add, update, or conflicts)' };
  }
  const common = { sub, url: values.url || '', json: values.json === true };

  if (sub === 'list') {
    if (rest.length) return { error: 'list takes flags only' };
    if (values.kind && !KINDS.has(values.kind.toLowerCase())) return { error: `--kind must be one of ${[...KINDS].join(', ')}` };
    if (values.status && !STATUSES.has(values.status.toLowerCase())) return { error: `--status must be one of ${[...STATUSES].join(', ')}` };
    let days = null;
    if (values.days !== undefined) {
      days = Number(values.days);
      if (!Number.isInteger(days) || days < 1 || days > 3650) return { error: '--days must be 1..3650' };
    }
    if (values['exclude-closed-matters'] && values['include-closed-matters']) {
      return { error: 'use either --exclude-closed-matters or --include-closed-matters, not both' };
    }
    return {
      ...common,
      matterId: values.matter ? values.matter.trim() : '',
      kind: values.kind ? values.kind.toLowerCase() : '',
      status: values.status ? values.status.toLowerCase() : '',
      days,
      excludeClosedMatters: values['exclude-closed-matters'] === true,
      includeClosedMatters: values['include-closed-matters'] === true,
      q: values.q ? values.q.trim() : '',
    };
  }

  if (sub === 'add') {
    if (rest.length) return { error: 'add takes flags only' };
    const title = String(values.title || '').trim();
    if (!title) return { error: '--title "<title>" is required' };
    const kind = String(values.kind || '').trim().toLowerCase();
    if (!KINDS.has(kind)) return { error: `--kind must be one of ${[...KINDS].join(', ')}` };
    const sheetId = values['sheet-id'] ? resolveSheetId(values['sheet-id']) : '';
    if (values['sheet-id'] && !sheetId) return { error: 'invalid --sheet-id Google Sheet URL or id' };
    return {
      ...common,
      title,
      kind,
      matterId: values.matter ? values.matter.trim() : '',
      party: values.party ? values.party.trim() : '',
      section: values.section ? values.section.trim() : '',
      dueDate: values['due-date'] ? values['due-date'].trim() : '',
      noticeDate: values['notice-date'] ? values['notice-date'].trim() : '',
      triggerRule: values['trigger-rule'] ? values['trigger-rule'].trim() : '',
      custodians: values.custodians ? values.custodians.split(',').map((s) => s.trim()).filter(Boolean) : [],
      quote: values.quote ? values.quote.trim() : '',
      sheetId,
    };
  }

  if (sub === 'update') {
    if (rest.length !== 1) return { error: 'update requires <obligation-id>' };
    const id = String(rest[0] || '').trim();
    if (!id || id.includes('/')) return { error: `invalid obligation id '${rest[0]}'` };
    const status = values.status ? values.status.trim().toLowerCase() : '';
    if (status && !STATUSES.has(status)) return { error: `--status must be one of ${[...STATUSES].join(', ')}` };
    const notes = values.notes ? values.notes.trim() : '';
    if (!status && !notes) return { error: 'provide --status or --notes to update' };
    return { ...common, id, status, notes };
  }

  if (rest.length) return { error: 'conflicts takes flags only' };
  const query = String(values.query || '').trim();
  if (!query) return { error: '--query "<custodian-or-entity-or-email>" is required' };
  return { ...common, query };
}

/**
 * Entry point for `legal-obligations`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (msg, code = 1) => { stderr.write(`legal-obligations: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    let runtime = deps.runtime || null;
    if (!runtime && ((!deps.client) || (args.sub === 'add' && args.sheetId && !deps.sheets))) {
      if (!args.url || (args.sub === 'add' && args.sheetId && !deps.sheets)) {
        runtime = createCliRuntime({ stderr });
      } else {
        try { runtime = createCliRuntime({ stderr }); } catch { runtime = null; }
      }
    }
    const client = deps.client || createLegalDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });

    if (args.sub === 'list') {
      const data = await client.listObligations({
        matterId: args.matterId,
        kind: args.kind,
        status: args.status,
        days: args.days,
        ...(args.excludeClosedMatters ? { excludeClosedMatters: true } : {}),
        ...(args.includeClosedMatters ? { includeClosedMatters: true } : {}),
        q: args.q,
      });
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      const rows = data.obligations || [];
      if (!rows.length) { stdout.write('No matching obligations or holds.\n'); return 0; }
      stdout.write(`Obligations & Holds (${rows.length}):\n`);
      for (const o of rows) {
        const parentTag = o.matterNumber || o.matterStatus
          ? ` [${o.matterNumber || 'matter'}:${o.matterStatus || 'unknown'}${o.matterResolution ? `/${o.matterResolution}` : ''}]`
          : '';
        stdout.write(`- ${o.id} [${o.kind}/${o.status}]${parentTag} ${o.title} (due=${o.noticeDate || o.dueDate || 'event-based'})\n`);
      }
      return 0;
    }

    if (args.sub === 'add') {
      const data = await client.upsertObligation({
        title: args.title,
        kind: args.kind,
        ...(args.matterId ? { matterId: args.matterId } : {}),
        ...(args.party ? { party: args.party } : {}),
        ...(args.section ? { section: args.section } : {}),
        ...(args.dueDate ? { dueDate: args.dueDate } : {}),
        ...(args.noticeDate ? { noticeDate: args.noticeDate } : {}),
        ...(args.triggerRule ? { triggerRule: args.triggerRule } : {}),
        ...(args.custodians.length ? { custodians: args.custodians } : {}),
        ...(args.quote ? { quote: args.quote } : {}),
      });

      let sheetSynced = false;
      if (args.sheetId) {
        const sheets = deps.sheets || createSheetsClient({
          instance: runtime.instance,
          getAccessToken: runtime.getAccessToken,
          fetch: runtime.fetch,
        });
        const info = await sheets.info(args.sheetId);
        const tab = info?.sheets?.[0]?.properties?.title || 'Sheet1';
        await sheets.append(args.sheetId, tabRange(tab, 'A:H'), [[
          args.matterId || data?.obligation?.id || '',
          args.party || '',
          args.title,
          args.section || '',
          args.noticeDate || args.dueDate || args.triggerRule || '',
          args.kind,
          args.quote || '',
          data?.obligation?.status || (args.kind === 'litigation_hold' ? 'hold_active' : 'active'),
        ]]);
        sheetSynced = true;
      }

      if (args.json) { stdout.write(`${JSON.stringify({ ...data, sheetSynced }, null, 2)}\n`); return 0; }
      stdout.write(`Recorded ${args.kind} "${args.title}" (${data?.obligation?.id || 'ok'})${sheetSynced ? ' and synced to Sheet' : ''}.\n`);
      return 0;
    }

    if (args.sub === 'update') {
      const data = await client.updateObligation(args.id, {
        ...(args.status ? { status: args.status } : {}),
        ...(args.notes ? { notes: args.notes } : {}),
      });
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      stdout.write(`Updated obligation ${args.id}.\n`);
      return 0;
    }

    const data = await client.checkConflicts({ query: args.query });
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    const hits = data.conflicts || [];
    if (!hits.length) { stdout.write(`No active litigation-hold conflicts found for "${args.query}".\n`); return 0; }
    stdout.write(`CONFLICT ALERT (${hits.length} active hold(s) matching "${args.query}"):\n`);
    for (const h of hits) {
      stdout.write(`- ${h.id}: ${h.title} (matter=${h.matterId || 'none'}, custodians=${(h.custodians || []).join(', ')})\n`);
    }
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
