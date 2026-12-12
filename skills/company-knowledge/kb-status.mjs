#!/usr/bin/env node
// skills/company-knowledge/kb-status.mjs: checks whether the Knowledge Desk Hub module is installed
// or linked for this Paraclete instance and prints the organized Core vs Pulse category matrix.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../agent/cli/cli-runtime.mjs';
import { createKnowledgeDeskClient, resolveKnowledgeDeskConfig } from '../../agent/providers/knowledge-desk.mjs';
import {
  KNOWLEDGE_CATEGORIES,
  listCompanyPrecedents,
  listCompanySources,
} from '../../agent/work/company-knowledge.mjs';
import { resolveKnowledgeHub } from '../../agent/work/company-knowledge-hub.mjs';

export const USAGE = 'Usage: kb-status [--url <https://...>] [--json]';

export function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseOptions({
      args: argv,
      allowPositionals: false,
      options: {
        url: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    return { error: err.message };
  }
  if (parsed.values.help) return { help: true };
  return { url: parsed.values.url || '', json: parsed.values.json === true };
}

export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) { stderr.write(`kb-status: ${args.error}\n${USAGE}\n`); return 2; }

  try {
    const runtime = deps.runtime || createCliRuntime({ stderr });
    let hubConfig = null;
    try {
      hubConfig = await resolveKnowledgeDeskConfig({ runtime, urlOverride: args.url });
    } catch {
      hubConfig = null;
    }

    if (hubConfig) {
      const client = deps.client || createKnowledgeDeskClient({ runtime, url: hubConfig.apiUrl, fetch: deps.fetch, getIdToken: deps.getIdToken });
      const [overview, catRes] = await Promise.all([
        client.getOverview().catch(() => null),
        client.getCategories().catch(() => null),
      ]);
      const payload = {
        mode: 'knowledge-desk-hub',
        installed: true,
        apiUrl: hubConfig.apiUrl,
        webUrl: hubConfig.webUrl,
        projectId: overview?.org?.projectId || runtime.instance?.project || '',
        counts: overview?.counts || null,
        categories: (catRes?.categories || []).map((c) => ({
          id: c.id,
          label: c.label,
          ...c.counts,
        })),
      };
      if (args.json) {
        stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        return 0;
      }
      const lines = [
        `Knowledge Desk Module: INSTALLED (mode=${payload.mode})`,
        `Portal: ${payload.webUrl || payload.apiUrl}`,
        `Project: ${payload.projectId}`,
      ];
      if (payload.counts) {
        lines.push(`Totals: Core=${payload.counts.coreSources ?? 0} docs, Precedents=${payload.counts.activePrecedents ?? 0}, Pulse=${payload.counts.pulseUpdates ?? 0} updates, PendingReviews=${payload.counts.pendingReviews ?? 0}`);
      }
      if (payload.categories.length) {
        lines.push('Categories:');
        for (const c of payload.categories) {
          lines.push(`- ${c.id.padEnd(11)} core=${c.coreSources || 0} precedents=${c.precedents || 0} pulse=${c.pulseUpdates || 0}${c.stale ? ` stale=${c.stale}` : ''}`);
        }
      }
      stdout.write(`${lines.join('\n')}\n`);
      return 0;
    }

    const [settingsDoc, addonsDoc] = await Promise.all([
      runtime.db.read(`${runtime.collections.config}/settings`).catch(() => null),
      runtime.db.read(`${runtime.collections.config}/addons`).catch(() => null),
    ]);
    const { projectId: kbProject } = await resolveKnowledgeHub({
      db: runtime.db,
      settingsDoc,
      addonsDoc,
      localProject: runtime.instance.project,
      getAccessToken: runtime.getAccessToken,
      fetch: runtime.fetch,
    });
    const kbDb = deps.kbDb || (typeof runtime.db.forProject === 'function' ? runtime.db.forProject(kbProject) : runtime.db);
    const [sources, precedents] = await Promise.all([
      listCompanySources(kbDb),
      listCompanyPrecedents(kbDb),
    ]);
    const cats = KNOWLEDGE_CATEGORIES.map((id) => ({
      id,
      coreSources: sources.filter((s) => s.category === id && s.knowledgeLayer !== 'pulse' && s.kind !== 'drive_folder').length,
      pulseUpdates: sources.filter((s) => s.category === id && s.knowledgeLayer === 'pulse').length,
      precedents: precedents.filter((p) => p.category === id).length,
      stale: sources.filter((s) => s.category === id && s.isStale).length,
    }));
    const payload = { mode: 'firestore-local', installed: false, projectId: kbProject, categories: cats };
    if (args.json) {
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return 0;
    }
    const lines = [
      `Knowledge Desk Module: not installed (fallback mode=firestore-local, project=${kbProject})`,
      ...cats.map((c) => `- ${c.id.padEnd(11)} core=${c.coreSources} precedents=${c.precedents} pulse=${c.pulseUpdates}${c.stale ? ` stale=${c.stale}` : ''}`),
    ];
    stdout.write(`${lines.join('\n')}\n`);
    return 0;
  } catch (err) {
    stderr.write(`kb-status: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
