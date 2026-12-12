#!/usr/bin/env node
// skills/company-knowledge/kb-browse.mjs: browses Company Knowledge by layer (`core` vs `pulse`)
// and category without requiring keyword queries, preferring Knowledge Desk Hub when installed.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../agent/cli/cli-runtime.mjs';
import { createKnowledgeDeskClient, resolveKnowledgeDeskConfig } from '../../agent/providers/knowledge-desk.mjs';
import {
  listCompanyPrecedents,
  listCompanySources,
} from '../../agent/work/company-knowledge.mjs';
import { resolveKnowledgeHub } from '../../agent/work/company-knowledge-hub.mjs';

export const USAGE = 'Usage: kb-browse [--layer <all|core|pulse>] [--category <category>] [--kind <all|sources|precedents>] [--days <n>] [--limit <n>] [--url <https://...>] [--json]';

export function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseOptions({
      args: argv,
      allowPositionals: false,
      options: {
        layer: { type: 'string' },
        category: { type: 'string' },
        kind: { type: 'string' },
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
  const v = parsed.values;
  if (v.help) return { help: true };
  const layer = (v.layer || 'all').toLowerCase();
  if (!['all', 'core', 'pulse'].includes(layer)) return { error: '--layer must be all, core, or pulse' };
  const kind = (v.kind || 'all').toLowerCase();
  if (!['all', 'sources', 'precedents'].includes(kind)) return { error: '--kind must be all, sources, or precedents' };
  const days = v.days !== undefined ? Number(v.days) : 0;
  const limit = v.limit !== undefined ? Number(v.limit) : 15;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return { error: '--limit must be 1..100' };
  return { layer, category: v.category || '', kind, days, limit, url: v.url || '', json: v.json === true };
}

export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) { stderr.write(`kb-browse: ${args.error}\n${USAGE}\n`); return 2; }

  try {
    const runtime = deps.runtime || createCliRuntime({ stderr });
    let hubConfig = null;
    try {
      hubConfig = await resolveKnowledgeDeskConfig({ runtime, urlOverride: args.url });
    } catch {
      hubConfig = null;
    }

    let items = [];
    if (hubConfig && (args.layer === 'pulse' || args.kind === 'all' || args.kind === 'sources')) {
      const client = deps.client || createKnowledgeDeskClient({ runtime, url: hubConfig.apiUrl, fetch: deps.fetch, getIdToken: deps.getIdToken });
      const res = await client.searchKnowledge({
        query: '',
        layer: args.layer,
        category: args.category,
        kind: args.kind,
        ...(args.days > 0 ? { days: args.days } : {}),
        limit: args.limit,
      });
      items = res.hits || [];
    } else {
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
      const kbDb = deps.kbDb || (typeof runtime.db.forProject === 'function' ? runtime.db.forProject(project) : runtime.db);
      const [sources, precedents] = await Promise.all([
        args.kind === 'precedents' ? [] : listCompanySources(kbDb, { category: args.category, layer: args.layer, sinceDays: args.days }),
        args.kind === 'sources' || args.layer === 'pulse' ? [] : listCompanyPrecedents(kbDb, { category: args.category }),
      ]);
      items = [
        ...sources.filter((s) => s.kind !== 'drive_folder').map((s) => ({
          hitType: 'source',
          knowledgeLayer: s.knowledgeLayer || 'core',
          id: s.id,
          category: s.category,
          title: s.title,
          abstract: s.abstract || s.summary || '',
          isStale: Boolean(s.isStale),
          ageDays: s.ageDays ?? null,
          updatedAt: s.updatedAt || '',
        })),
        ...precedents.map((p) => ({
          hitType: 'precedent',
          knowledgeLayer: 'core',
          id: p.id,
          category: p.category,
          title: p.question,
          abstract: p.approvedAnswer,
          isStale: false,
          updatedAt: p.updatedAt || '',
        })),
      ].slice(0, args.limit);
    }

    if (args.json) {
      stdout.write(`${JSON.stringify({ layer: args.layer, category: args.category || 'all', count: items.length, items }, null, 2)}\n`);
      return 0;
    }
    if (items.length === 0) {
      stdout.write(`No Company Knowledge entries matched layer=${args.layer}${args.category ? ` category=${args.category}` : ''}.\n`);
      return 0;
    }
    const lines = items.map((it, i) => {
      const layer = String(it.knowledgeLayer || 'core').toUpperCase();
      const stale = it.isStale ? ` STALE(${it.ageDays}d)` : '';
      return `${i + 1}. [${layer} · ${it.category} · ${it.hitType}${stale}] ${it.title} (id=${it.id})\n   ${String(it.abstract || it.snippet || '').slice(0, 260)}`;
    });
    stdout.write(`${lines.join('\n')}\n`);
    return 0;
  } catch (err) {
    stderr.write(`kb-browse: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
