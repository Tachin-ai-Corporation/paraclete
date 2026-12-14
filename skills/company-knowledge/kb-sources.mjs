#!/usr/bin/env node
// skills/company-knowledge/kb-sources.mjs: lists, inspects, registers, and archives company
// knowledge source documents and Drive folders in root `company_sources`.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../agent/cli/cli-runtime.mjs';
import { createDriveClient, parseDriveLink } from '../../agent/providers/drive.mjs';
import { createKnowledgeDeskClient, resolveKnowledgeDeskConfig } from '../../agent/providers/knowledge-desk.mjs';
import {
  archiveCompanySource,
  getCompanySource,
  listCompanySources,
  upsertCompanySource,
} from '../../agent/work/company-knowledge.mjs';
import { resolveKnowledgeHub } from '../../agent/work/company-knowledge-hub.mjs';
import { syncDriveTarget } from '../../agent/work/company-knowledge-sync.mjs';

export const USAGE = [
  'Usage: kb-sources list [--category <category>] [--layer <all|core|pulse>] [--include-archived] [--json]',
  '       kb-sources get <id> [--json]',
  '       kb-sources add --title <title> [--category <category>] [--layer <core|pulse>] [--drive <linkOrId>] [--content <text>] [--file <path>] [--qa-sheet] [--freshness-days <n>] [--json]',
  '       kb-sources archive <id> [--json]',
].join('\n');

export function parseArgs(argv) {
  const [sub = 'list', ...rest] = argv;
  if (sub === '--help' || sub === '-h') return { help: true };
  if (!['list', 'get', 'add', 'archive'].includes(sub)) {
    return { error: `Unknown subcommand '${sub}' (expected list|get|add|archive)` };
  }
  let parsed;
  try {
    parsed = parseOptions({
      args: rest,
      allowPositionals: true,
      options: {
        title: { type: 'string' },
        category: { type: 'string' },
        layer: { type: 'string' },
        drive: { type: 'string' },
        content: { type: 'string' },
        file: { type: 'string' },
        'qa-sheet': { type: 'boolean' },
        'freshness-days': { type: 'string' },
        'include-archived': { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    return { error: err.message };
  }
  const { values, positionals } = parsed;
  if (values.help) return { help: true };
  if ((sub === 'get' || sub === 'archive') && !positionals[0]) {
    return { error: `${sub} requires <id>` };
  }
  const freshnessDays = values['freshness-days'] !== undefined ? Number(values['freshness-days']) : 180;
  if (!Number.isInteger(freshnessDays) || freshnessDays < 1 || freshnessDays > 3650) {
    return { error: '--freshness-days must be a whole number from 1 to 3650' };
  }
  return {
    sub,
    id: positionals[0] || '',
    title: values.title || '',
    category: values.category || '',
    layer: values.layer || '',
    drive: values.drive || '',
    content: values.content || '',
    file: values.file || '',
    qaSheet: values['qa-sheet'] === true,
    freshnessDays,
    includeArchived: values['include-archived'] === true,
    json: values.json === true,
  };
}

async function openKbDb(runtime) {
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

async function resolveOptionalHubClient(runtime, deps = {}) {
  if (deps.kbDb && !deps.client) return null;
  if (deps.client) return deps.client;
  try {
    const hubConfig = await resolveKnowledgeDeskConfig({ runtime });
    return createKnowledgeDeskClient({ runtime, url: hubConfig.apiUrl, fetch: deps.fetch, getIdToken: deps.getIdToken });
  } catch {
    return null;
  }
}

export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) { stderr.write(`kb-sources: ${args.error}\n${USAGE}\n`); return 2; }

  try {
    const runtime = deps.runtime || createCliRuntime({ stderr });
    const hubClient = await resolveOptionalHubClient(runtime, deps);

    if (args.sub === 'list') {
      let sources = null;
      if (hubClient) {
        try {
          const res = await hubClient.listSources({
            ...(args.category ? { category: args.category } : {}),
            ...(args.layer ? { layer: args.layer } : {}),
            ...(args.includeArchived ? { includeArchived: '1' } : {}),
          });
          sources = res?.sources || [];
        } catch {
          sources = null;
        }
      }
      if (!sources) {
        const kbDb = deps.kbDb || await openKbDb(runtime);
        sources = await listCompanySources(kbDb, { category: args.category, layer: args.layer, includeArchived: args.includeArchived });
      }
      if (args.json) {
        stdout.write(`${JSON.stringify({ count: sources.length, sources: sources.map(({ chunks: _c, ...meta }) => meta) }, null, 2)}\n`);
        return 0;
      }
      if (sources.length === 0) {
        stdout.write('No company sources registered.\n');
        return 0;
      }
      stdout.write(`${sources.map((s) => `- ${s.id} [${s.category}] (${s.kind}${s.isStale ? ', STALE' : ''}): ${s.title}${s.driveId ? ` | drive=${s.driveId}` : ''}`).join('\n')}\n`);
      return 0;
    }

    if (args.sub === 'get') {
      let src = null;
      if (hubClient) {
        try {
          const res = await hubClient.getSource(args.id);
          src = res?.source || null;
        } catch {
          src = null;
        }
      }
      if (!src) {
        const kbDb = deps.kbDb || await openKbDb(runtime);
        src = await getCompanySource(kbDb, args.id);
      }
      if (!src) { stderr.write(`kb-sources: source '${args.id}' not found\n`); return 1; }
      const gcsBlock = Array.isArray(src.gcsObjects) && src.gcsObjects.length
        ? `\nOriginals: ${src.gcsObjects.join(', ')}`
        : '';
      const webBlock = src.webViewLink ? `\nLink: ${src.webViewLink}` : '';
      const factsBlock = Array.isArray(src.keyFacts) && src.keyFacts.length
        ? `\n\n## Key Facts\n${src.keyFacts.map((f) => `- ${f}`).join('\n')}`
        : '';
      const notesBlock = Array.isArray(src.notes) && src.notes.length
        ? `\n\n## Reviewer Notes (${src.notes.length})\n${src.notes.map((n) => `- [${n.authorName || n.authorEmail || 'reviewer'}]: ${n.text}`).join('\n')}`
        : '';
      const sectionText = (src.chunks || []).map((c) => {
        const body = String(c.text || '');
        if (!c.section || body.trimStart().startsWith('#')) return body;
        return `## ${c.section}\n${body}`;
      }).join('\n\n');
      stdout.write(`${args.json ? JSON.stringify(src, null, 2) : `# ${src.title} [${src.category}]\nID: ${src.id} | Layer: ${src.knowledgeLayer || 'core'} | Drive: ${src.driveId || 'none'} | Stale: ${src.isStale}${webBlock}${gcsBlock}${src.abstract ? `\nAbstract: ${src.abstract}` : ''}${factsBlock}\n\n${sectionText}${notesBlock}`}\n`);
      return 0;
    }

    const kbDb = deps.kbDb || await openKbDb(runtime);

    if (args.sub === 'archive') {
      const archived = await archiveCompanySource(kbDb, args.id);
      if (!archived) { stderr.write(`kb-sources: source '${args.id}' not found\n`); return 1; }
      stdout.write(`${args.json ? JSON.stringify({ ok: true, source: archived }, null, 2) : `Archived source ${args.id}`}\n`);
      return 0;
    }

    if (args.drive) {
      const driveId = parseDriveLink(args.drive);
      if (!driveId) { stderr.write(`kb-sources: invalid Drive link or id '${args.drive}'\n`); return 2; }
      const drive = deps.drive || createDriveClient({ instance: runtime.instance, getAccessToken: runtime.getAccessToken, fetch: runtime.fetch });
      const res = await syncDriveTarget({
        drive,
        kbDb,
        target: driveId,
        category: args.category,
        freshnessDays: args.freshnessDays,
        importQa: args.qaSheet,
        actor: runtime.identity?.email || 'agent',
      });
      stdout.write(`${args.json ? JSON.stringify(res, null, 2) : `Synced Drive target ${driveId}: ${res.syncedSources.length} source(s), ${res.importedPrecedents} precedent(s)`}\n`);
      return 0;
    }

    const content = args.file ? readFileSync(resolve(args.file), 'utf8') : args.content;
    if (!args.title) { stderr.write('kb-sources: --title is required when adding a manual source\n'); return 2; }
    if (!content) { stderr.write('kb-sources: provide --drive, --content, or --file\n'); return 2; }
    const saved = await upsertCompanySource(kbDb, {
      kind: 'manual_doc',
      knowledgeLayer: args.layer || 'core',
      title: args.title,
      category: args.category || 'general',
      freshnessDays: args.freshnessDays,
      content,
      syncedBy: runtime.identity?.email || 'agent',
    });
    stdout.write(`${args.json ? JSON.stringify({ ok: true, source: saved }, null, 2) : `Saved company source ${saved.id}: ${saved.title}`}\n`);
    return 0;
  } catch (err) {
    stderr.write(`kb-sources: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
