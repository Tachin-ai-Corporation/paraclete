#!/usr/bin/env node
// skills/company-knowledge/kb-search.mjs: searches Core Canon (`core`) and Live Pulse (`pulse`)
// via Knowledge Desk Hub (when installed) or root Firestore (`company_sources` + `company_precedents`).

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../agent/cli/cli-runtime.mjs';
import { createKnowledgeDeskClient, resolveKnowledgeDeskConfig } from '../../agent/providers/knowledge-desk.mjs';
import { searchCompanyKnowledge } from '../../agent/work/company-knowledge.mjs';
import { resolveKnowledgeHub } from '../../agent/work/company-knowledge-hub.mjs';

export const USAGE = 'Usage: kb-search <query> [--layer <all|core|pulse>] [--category <category>] [--kind <all|sources|precedents>] [--fresh-only] [--days <n>] [--limit <n>] [--url <https://...>] [--json]';

export function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseOptions({
      args: argv,
      allowPositionals: true,
      options: {
        layer: { type: 'string' },
        category: { type: 'string' },
        kind: { type: 'string' },
        'fresh-only': { type: 'boolean' },
        days: { type: 'string' },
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
  const query = positionals.join(' ').trim();
  if (!query) return { error: 'query is required' };
  const layer = values.layer ? String(values.layer).toLowerCase() : 'all';
  if (!['all', 'core', 'pulse'].includes(layer)) {
    return { error: '--layer must be one of all, core, pulse' };
  }
  const kind = values.kind ? String(values.kind).toLowerCase() : 'all';
  if (!['all', 'sources', 'precedents', 'source', 'precedent'].includes(kind)) {
    return { error: '--kind must be one of all, sources, precedents' };
  }
  const limit = values.limit !== undefined ? Number(values.limit) : 8;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    return { error: '--limit must be a whole number from 1 to 50' };
  }
  return {
    query,
    layer,
    category: values.category || '',
    kind,
    freshOnly: values['fresh-only'] === true,
    days: values.days !== undefined ? Number(values.days) : 0,
    limit,
    url: values.url || '',
    json: values.json === true,
  };
}

export async function openKbDb(runtime) {
  const [settingsDoc, addonsDoc] = await Promise.all([
    runtime.db.read(`${runtime.collections.config}/settings`).catch(() => null),
    runtime.db.read(`${runtime.collections.config}/addons`).catch(() => null),
  ]);
  const { projectId: project } = await resolveKnowledgeHub({
    db: runtime.db,
    settingsDoc,
    addonsDoc,
    localProject: runtime.instance.project,
    getAccessToken: runtime.getAccessToken,
    fetch: runtime.fetch,
  });
  return typeof runtime.db.forProject === 'function' ? runtime.db.forProject(project) : runtime.db;
}

export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) { stderr.write(`kb-search: ${args.error}\n${USAGE}\n`); return 2; }

  try {
    const runtime = deps.runtime || createCliRuntime({ stderr });
    let hits = null;

    if (!deps.kbDb) {
      let hubConfig = null;
      try {
        hubConfig = await resolveKnowledgeDeskConfig({ runtime, urlOverride: args.url });
      } catch {
        hubConfig = null;
      }
      if (hubConfig) {
        try {
          const client = deps.client || createKnowledgeDeskClient({ runtime, url: hubConfig.apiUrl, fetch: deps.fetch, getIdToken: deps.getIdToken });
          const res = await client.searchKnowledge({
            query: args.query,
            layer: args.layer,
            category: args.category,
            kind: args.kind,
            ...(args.freshOnly ? { freshOnly: '1' } : {}),
            ...(args.days > 0 ? { days: args.days } : {}),
            limit: args.limit,
          });
          hits = res.hits || [];
        } catch {
          hits = null;
        }
      }
    }

    if (!hits) {
      const kbDb = deps.kbDb || await openKbDb(runtime);
      hits = await searchCompanyKnowledge(kbDb, {
        query: args.query,
        layer: args.layer,
        category: args.category,
        kind: args.kind,
        freshOnly: args.freshOnly,
        sinceDays: args.days,
        limit: args.limit,
      });
    }

    if (args.json) {
      stdout.write(`${JSON.stringify({ query: args.query, layer: args.layer, count: hits.length, hits }, null, 2)}\n`);
      return 0;
    }
    if (hits.length === 0) {
      stdout.write(`No company knowledge matches found for "${args.query}". Escalate uncovered claims rather than guessing.\n`);
      return 0;
    }
    const lines = [`Found ${hits.length} company knowledge match(es) for "${args.query}":`];
    for (const [i, h] of hits.entries()) {
      const layerTag = String(h.knowledgeLayer || 'core').toUpperCase();
      const meta = h.hitType === 'precedent'
        ? `${layerTag}·PRECEDENT [${h.category}] approvedBy=${h.approvedBy || 'curator'} ref=${h.sourceRef || h.id}`
        : `${layerTag}·SOURCE [${h.category}] id=${h.id}${h.driveId ? ` drive=${h.driveId}` : ''}${h.isStale ? ` STALE(${h.ageDays}d)` : ''}`;
      const noteHint = Array.isArray(h.notes) && h.notes.length ? `\n   Notes (${h.notes.length}): ${h.notes.map((n) => n.text).join(' | ')}` : '';
      lines.push(`${i + 1}. ${meta} (score=${h.score})\n   ${h.title}${h.section ? ` — ${h.section}` : ''}\n   ${h.abstract || h.snippet}${noteHint}`);
    }
    stdout.write(`${lines.join('\n')}\n`);
    return 0;
  } catch (err) {
    stderr.write(`kb-search: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
