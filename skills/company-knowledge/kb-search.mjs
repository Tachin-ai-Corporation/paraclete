#!/usr/bin/env node
// skills/company-knowledge/kb-search.mjs: searches synced company source documents and approved
// Q&A precedents in the configured knowledge store (`config/settings.company_knowledge_project` or
// local project) and prints ranked matches with provenance and freshness status.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../agent/cli/cli-runtime.mjs';
import { resolveKnowledgeProjectId, searchCompanyKnowledge } from '../../agent/work/company-knowledge.mjs';

export const USAGE = 'Usage: kb-search <query> [--category <product|security|privacy|legal|finance|operations|general>] [--kind <all|sources|precedents>] [--limit <n>] [--json]';

export function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseOptions({
      args: argv,
      allowPositionals: true,
      options: {
        category: { type: 'string' },
        kind: { type: 'string' },
        limit: { type: 'string' },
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
    category: values.category || '',
    kind,
    limit,
    json: values.json === true,
  };
}

export async function openKbDb(runtime) {
  const settingsDoc = await runtime.db.read(`${runtime.collections.config}/settings`).catch(() => null);
  const project = resolveKnowledgeProjectId(settingsDoc, runtime.instance.project);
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
    const kbDb = deps.kbDb || await openKbDb(runtime);
    const hits = await searchCompanyKnowledge(kbDb, {
      query: args.query,
      category: args.category,
      kind: args.kind,
      limit: args.limit,
    });
    if (args.json) {
      stdout.write(`${JSON.stringify({ query: args.query, count: hits.length, hits }, null, 2)}\n`);
      return 0;
    }
    if (hits.length === 0) {
      stdout.write(`No company knowledge matches found for "${args.query}". Escalate uncovered claims rather than guessing.\n`);
      return 0;
    }
    const lines = [`Found ${hits.length} company knowledge match(es) for "${args.query}":`];
    for (const [i, h] of hits.entries()) {
      const meta = h.hitType === 'precedent'
        ? `PRECEDENT [${h.category}] approvedBy=${h.approvedBy || 'counsel'} ref=${h.sourceRef || h.id}`
        : `SOURCE [${h.category}] id=${h.id}${h.driveId ? ` drive=${h.driveId}` : ''}${h.isStale ? ` STALE(${h.ageDays}d)` : ''}`;
      lines.push(`${i + 1}. ${meta} (score=${h.score})\n   ${h.title}${h.section ? ` — ${h.section}` : ''}\n   ${h.snippet}`);
    }
    stdout.write(`${lines.join('\n')}\n`);
    return 0;
  } catch (err) {
    stderr.write(`kb-search: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
