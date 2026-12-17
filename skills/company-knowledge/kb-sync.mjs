#!/usr/bin/env node
// skills/company-knowledge/kb-sync.mjs: syncs Google Drive folders, Docs, Sheets, Slides, and Q&A
// spreadsheets into `company_sources` and `company_precedents` using the agent's Drive identity.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../agent/cli/cli-runtime.mjs';
import { createDriveClient } from '../../agent/providers/drive.mjs';
import { createVertexDecisions } from '../../agent/providers/vertex-decisions.mjs';
import { getCompanySource, resolveKnowledgeProjectId } from '../../agent/work/company-knowledge.mjs';
import { syncAllRegisteredDriveSources, syncDriveTarget } from '../../agent/work/company-knowledge-sync.mjs';

export const USAGE = 'Usage: kb-sync [--source <id>] [--drive <linkOrId>] [--category <category>] [--qa-sheet] [--all] [--force] [--json]';

export function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseOptions({
      args: argv,
      allowPositionals: false,
      options: {
        source: { type: 'string' },
        drive: { type: 'string' },
        category: { type: 'string' },
        'qa-sheet': { type: 'boolean' },
        all: { type: 'boolean' },
        force: { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    return { error: err.message };
  }
  const { values } = parsed;
  if (values.help) return { help: true };
  if (!values.source && !values.drive && !values.all) {
    return { error: 'specify --drive <linkOrId>, --source <id>, or --all' };
  }
  return {
    sourceId: values.source || '',
    drive: values.drive || '',
    category: values.category || '',
    qaSheet: values['qa-sheet'] === true,
    all: values.all === true,
    force: values.force === true,
    json: values.json === true,
  };
}

export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) { stderr.write(`kb-sync: ${args.error}\n${USAGE}\n`); return 2; }

  try {
    const runtime = deps.runtime || createCliRuntime({ stderr });
    const [settingsDoc, addonsDoc] = await Promise.all([
      runtime.db.read(`${runtime.collections.config}/settings`).catch(() => null),
      runtime.db.read(`${runtime.collections.config}/addons`).catch(() => null),
    ]);
    const project = resolveKnowledgeProjectId(settingsDoc, runtime.instance.project, addonsDoc);
    const kbDb = deps.kbDb || (typeof runtime.db.forProject === 'function' ? runtime.db.forProject(project) : runtime.db);
    const drive = deps.drive || createDriveClient({ instance: runtime.instance, getAccessToken: runtime.getAccessToken, fetch: runtime.fetch });
    const decisions = deps.decisions !== undefined
      ? deps.decisions
      : (runtime.instance?.project
        ? createVertexDecisions({
          projectId: runtime.instance.project,
          getAccessToken: runtime.getAccessToken,
          fetch: runtime.fetch,
          logger: (level, msg) => { if (level === 'WARN') stderr.write(`${msg}\n`); },
        })
        : null);
    const actor = runtime.identity?.email || 'agent';

    let result;
    if (args.all) {
      result = await syncAllRegisteredDriveSources({ drive, kbDb, actor, force: args.force, decisions });
    } else if (args.sourceId) {
      const src = await getCompanySource(kbDb, args.sourceId);
      if (!src || !src.driveId) {
        stderr.write(`kb-sync: source '${args.sourceId}' not found or has no Drive id\n`);
        return 1;
      }
      result = await syncDriveTarget({
        drive,
        kbDb,
        target: src.driveId,
        category: args.category || src.category,
        freshnessDays: src.freshnessDays,
        importQa: args.qaSheet || src.syncMode === 'qa_sheet',
        actor,
        force: args.force,
        decisions,
      });
    } else {
      result = await syncDriveTarget({
        drive,
        kbDb,
        target: args.drive,
        category: args.category,
        importQa: args.qaSheet,
        actor,
        force: args.force,
        decisions,
      });
    }

    if (args.json) {
      stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
    } else {
      stdout.write(`Company knowledge sync complete: ${result.syncedSources.length} synced, ${result.skipped.length} skipped, ${result.importedPrecedents} Q&A precedent(s) imported, ${result.errors.length} error(s).\n`);
    }
    return 0;
  } catch (err) {
    stderr.write(`kb-sync: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
