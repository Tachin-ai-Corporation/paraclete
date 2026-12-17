#!/usr/bin/env node
// roles/legal-advisor/skills/legal-desk/legal-matters.mjs: lists, inspects, creates, assigns, and
// updates unified @legal intake matters in paraclete-legal-desk via OIDC service authentication.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createLegalDeskClient } from '../../../../agent/providers/legal-desk.mjs';

export const USAGE = [
  'Usage: legal-matters list [--status <s1,s2>] [--queue <q>] [--matter-type <t>] [--q "<search>"] [--assignee <email>] [--policy <id>] [--limit <n>] [--full] [--url <https://...>] [--json]',
  '       legal-matters get <matter-id> [--url <https://...>] [--json]',
  '       legal-matters create --title "<title>" --matter-type <type> [--requester <email>] [--priority <low|medium|high|urgent>] [--summary "<text>" | --summary-file <path>] [--body "<text>" | --body-file <path>] [--tags "<a,b>"] [--drive-docs "<id1,id2>"] [--channel <email|internal|proactive|chat>] [--url <https://...>] [--json]',
  '       legal-matters status <matter-id> --to <new|agent_preparing|needs_counsel|counterparty_waiting|reopened|executed_vault|closed|quarantine> [--reason "<text>"] [--url <https://...>] [--json]',
  '       legal-matters assign <matter-id> (--to <email> | --unassign) [--url <https://...>] [--json]',
].join('\n');

const VALID_STATUSES = new Set([
  'new', 'agent_preparing', 'needs_counsel', 'counterparty_waiting', 'reopened', 'executed_vault', 'closed', 'quarantine',
]);
const VALID_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);

/**
 * Strips bulky draft prose and internal Firestore metadata from a matter list row while keeping
 * operational fields intact.
 *
 * @param {object} m
 * @returns {object}
 */
export function compactMatterRow(m) {
  if (!m || typeof m !== 'object') return m;
  const out = {};
  for (const [k, v] of Object.entries(m)) {
    if (k === 'activeDraft' || k === 'prepBundle' || k === '_name' || k === '_updateTime') continue;
    out[k] = v;
  }
  const hasDraft = Boolean(m.activeDraft || m.hasDraft);
  out.hasDraft = hasDraft;
  if (hasDraft) {
    out.draftRevision = m.activeDraft?.revision ?? m.draftRevision ?? 1;
    out.draftUpdatedAt = m.activeDraft?.updatedAt ?? m.draftUpdatedAt ?? null;
  }
  return out;
}

/**
 * Parses CLI arguments for `legal-matters`.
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
        queue: { type: 'string' },
        'matter-type': { type: 'string' },
        q: { type: 'string' },
        assignee: { type: 'string' },
        policy: { type: 'string' },
        limit: { type: 'string' },
        full: { type: 'boolean' },
        title: { type: 'string' },
        requester: { type: 'string' },
        priority: { type: 'string' },
        summary: { type: 'string' },
        'summary-file': { type: 'string' },
        body: { type: 'string' },
        'body-file': { type: 'string' },
        tags: { type: 'string' },
        'drive-docs': { type: 'string' },
        channel: { type: 'string' },
        to: { type: 'string' },
        reason: { type: 'string' },
        unassign: { type: 'boolean' },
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
  if (!sub || !['list', 'get', 'create', 'status', 'assign'].includes(sub)) {
    return { error: sub ? `unknown subcommand '${sub}'` : 'subcommand required (list, get, create, status, or assign)' };
  }
  const common = { sub, url: values.url || '', json: values.json === true };

  if (sub === 'list') {
    if (rest.length) return { error: 'list takes flags only, no positional arguments' };
    let limit = 25;
    if (values.limit !== undefined) {
      limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { error: '--limit must be 1..200' };
    }
    return {
      ...common,
      status: values.status ? values.status.trim() : '',
      queue: values.queue ? values.queue.trim() : '',
      matterType: values['matter-type'] ? values['matter-type'].trim().toLowerCase() : '',
      q: values.q ? values.q.trim() : '',
      assignee: values.assignee ? values.assignee.trim().toLowerCase() : '',
      policy: values.policy ? values.policy.trim() : '',
      limit,
      full: values.full === true,
    };
  }

  if (sub === 'create') {
    if (rest.length) return { error: 'create takes flags only' };
    const title = String(values.title || '').trim();
    if (!title) return { error: '--title "<title>" is required' };
    const matterType = String(values['matter-type'] || '').trim().toLowerCase();
    if (!matterType) return { error: '--matter-type <type> is required' };
    const priority = String(values.priority || 'medium').trim().toLowerCase();
    if (!VALID_PRIORITIES.has(priority)) return { error: '--priority must be low, medium, high, or urgent' };
    if (values.summary !== undefined && values['summary-file'] !== undefined) {
      return { error: 'use either --summary or --summary-file, not both' };
    }
    if (values.body !== undefined && values['body-file'] !== undefined) {
      return { error: 'use either --body or --body-file, not both' };
    }
    return {
      ...common,
      title,
      matterType,
      requester: values.requester ? values.requester.trim().toLowerCase() : '',
      priority,
      summary: values.summary ? values.summary.trim() : '',
      summaryFile: values['summary-file'] ? String(values['summary-file']).trim() : '',
      body: values.body ? values.body.trim() : '',
      bodyFile: values['body-file'] ? String(values['body-file']).trim() : '',
      tags: values.tags ? values.tags.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : [],
      driveDocs: values['drive-docs'] ? values['drive-docs'].split(',').map((s) => s.trim()).filter(Boolean) : [],
      channel: values.channel ? String(values.channel).trim().toLowerCase() : '',
    };
  }

  if (rest.length !== 1) return { error: `${sub} requires exactly one <matter-id>` };
  const id = String(rest[0] || '').trim();
  if (!id || id.includes('/')) return { error: `invalid matter id '${rest[0]}'` };

  if (sub === 'get') return { ...common, id };

  if (sub === 'status') {
    const to = String(values.to || '').trim().toLowerCase();
    if (!VALID_STATUSES.has(to)) return { error: `--to must be one of ${[...VALID_STATUSES].join(', ')}` };
    return { ...common, id, to, reason: values.reason ? values.reason.trim() : '' };
  }

  if (values.unassign && values.to) return { error: 'use either --to or --unassign, not both' };
  if (!values.unassign && !values.to) return { error: 'assign requires --to <email> or --unassign' };
  return { ...common, id, to: values.unassign ? null : values.to.trim().toLowerCase() };
}

/**
 * Entry point for `legal-matters`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const read = deps.readFile || ((p) => readFileSync(p, 'utf8'));
  const fail = (msg, code = 1) => { stderr.write(`legal-matters: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createLegalDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });

    if (args.sub === 'list') {
      const data = await client.listMatters({
        status: args.status,
        queue: args.queue,
        matterType: args.matterType,
        q: args.q,
        assignee: args.assignee,
        policy: args.policy,
        limit: args.limit,
        detail: args.full ? 'full' : 'compact',
      });
      if (args.json) {
        const out = args.full ? data : { ...data, matters: (data.matters || []).map(compactMatterRow) };
        stdout.write(`${JSON.stringify(out, null, 2)}\n`);
        return 0;
      }
      const rows = data.matters || [];
      if (!rows.length) { stdout.write('No matching matters.\n'); return 0; }
      stdout.write(`Matters (${rows.length}):\n`);
      for (const m of rows) {
        stdout.write(`- ${m.matterNumber || m.id} [${m.status}/${m.priority}/${m.matterType || 'general'}] ${m.requester?.email || '(internal)'} — "${m.subject || m.title}"\n`);
      }
      return 0;
    }

    if (args.sub === 'get') {
      const data = await client.getMatter(args.id);
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      const m = data.matter || data;
      stdout.write(`${m.matterNumber || m.id}: "${m.subject || m.title}" [${m.status}/${m.priority}/${m.matterType || 'general'}] requester=${m.requester?.email || '(none)'}\n`);
      for (const msg of data.messages || []) {
        stdout.write(`\n[${msg.kind}] ${msg.fromEmail || msg.authorEmail || ''} (${msg.createdAt || ''}):\n${msg.textBody || msg.body || ''}\n`);
      }
      return 0;
    }

    if (args.sub === 'create') {
      const summary = args.summaryFile ? String(read(args.summaryFile)).trim() : args.summary;
      const body = args.bodyFile ? String(read(args.bodyFile)).trim() : args.body;
      const data = await client.createMatter({
        title: args.title,
        matterType: args.matterType,
        ...(args.requester ? { requesterEmail: args.requester } : {}),
        priority: args.priority,
        ...(summary ? { summary } : {}),
        ...(body ? { body } : {}),
        ...(args.tags.length ? { tags: args.tags } : {}),
        ...(args.driveDocs.length ? { driveDocIds: args.driveDocs } : {}),
        ...(args.channel ? { intakeChannel: args.channel } : {}),
      });
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      const m = data.matter || data;
      stdout.write(`Created matter ${m.matterNumber || m.id} (${m.id}).\n`);
      return 0;
    }

    if (args.sub === 'status') {
      const data = await client.updateMatter(args.id, { status: args.to, ...(args.reason ? { reason: args.reason } : {}) });
      if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
      stdout.write(`Updated matter ${args.id} status -> ${args.to}.\n`);
      return 0;
    }

    const data = await client.updateMatter(args.id, { assigneeEmail: args.to });
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    stdout.write(args.to ? `Assigned matter ${args.id} -> ${args.to}.\n` : `Unassigned matter ${args.id}.\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
