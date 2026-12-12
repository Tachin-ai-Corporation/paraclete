#!/usr/bin/env node
// skills/company-knowledge/kb-precedent.mjs: lists, records, and retires sanitized human-approved
// Q&A precedents and fallback positions in root `company_precedents`.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../agent/cli/cli-runtime.mjs';
import { createKnowledgeDeskClient, resolveKnowledgeDeskConfig } from '../../agent/providers/knowledge-desk.mjs';
import {
  listCompanyPrecedents,
  retireCompanyPrecedent,
  upsertCompanyPrecedent,
} from '../../agent/work/company-knowledge.mjs';
import { resolveKnowledgeHub } from '../../agent/work/company-knowledge-hub.mjs';

export const USAGE = [
  'Usage: kb-precedent list [--category <category>] [--include-retired] [--json]',
  '       kb-precedent add --question <text> --answer <text> [--category <category>] [--topic <text>] [--fallback <text>] [--source-doc <id>] [--source-ref <ref>] [--json]',
  '       kb-precedent retire <id> [--reason <text>] [--json]',
].join('\n');

export function parseArgs(argv) {
  const [sub = 'list', ...rest] = argv;
  if (sub === '--help' || sub === '-h') return { help: true };
  if (!['list', 'add', 'retire'].includes(sub)) {
    return { error: `Unknown subcommand '${sub}' (expected list|add|retire)` };
  }
  let parsed;
  try {
    parsed = parseOptions({
      args: rest,
      allowPositionals: true,
      options: {
        question: { type: 'string' },
        answer: { type: 'string' },
        category: { type: 'string' },
        topic: { type: 'string' },
        fallback: { type: 'string' },
        'source-doc': { type: 'string' },
        'source-ref': { type: 'string' },
        reason: { type: 'string' },
        'include-retired': { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    return { error: err.message };
  }
  const { values, positionals } = parsed;
  if (values.help) return { help: true };
  if (sub === 'retire' && !positionals[0]) return { error: 'retire requires <id>' };
  if (sub === 'add' && (!values.question || !values.answer)) {
    return { error: 'add requires --question and --answer' };
  }
  return {
    sub,
    id: positionals[0] || '',
    question: values.question || '',
    answer: values.answer || '',
    category: values.category || 'general',
    topic: values.topic || '',
    fallback: values.fallback || '',
    sourceDoc: values['source-doc'] || '',
    sourceRef: values['source-ref'] || '',
    reason: values.reason || '',
    includeRetired: values['include-retired'] === true,
    json: values.json === true,
  };
}

export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) { stderr.write(`kb-precedent: ${args.error}\n${USAGE}\n`); return 2; }

  try {
    const runtime = deps.runtime || createCliRuntime({ stderr });

    if (args.sub === 'list') {
      let precedents = null;
      if (!deps.kbDb) {
        try {
          const hubConfig = await resolveKnowledgeDeskConfig({ runtime });
          const client = deps.client || createKnowledgeDeskClient({ runtime, url: hubConfig.apiUrl, fetch: deps.fetch, getIdToken: deps.getIdToken });
          const res = await client.listPrecedents({
            ...(args.category ? { category: args.category } : {}),
            ...(args.includeRetired ? { includeRetired: '1' } : {}),
          });
          precedents = res?.precedents || [];
        } catch {
          precedents = null;
        }
      }
      if (!precedents) {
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
        precedents = await listCompanyPrecedents(kbDb, { category: args.category, includeRetired: args.includeRetired });
      }
      if (args.json) {
        stdout.write(`${JSON.stringify({ count: precedents.length, precedents }, null, 2)}\n`);
        return 0;
      }
      if (precedents.length === 0) {
        stdout.write('No company precedents recorded.\n');
        return 0;
      }
      stdout.write(`${precedents.map((p) => `- ${p.id} [${p.category}] ${p.question} => ${p.approvedAnswer} (approvedBy=${p.approvedBy || 'system'})`).join('\n')}\n`);
      return 0;
    }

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

    if (args.sub === 'retire') {
      const retired = await retireCompanyPrecedent(kbDb, args.id, { reason: args.reason });
      if (!retired) { stderr.write(`kb-precedent: precedent '${args.id}' not found\n`); return 1; }
      stdout.write(`${args.json ? JSON.stringify({ ok: true, precedent: retired }, null, 2) : `Retired precedent ${args.id}`}\n`);
      return 0;
    }

    const saved = await upsertCompanyPrecedent(kbDb, {
      question: args.question,
      approvedAnswer: args.answer,
      category: args.category,
      topic: args.topic,
      fallbackPosition: args.fallback,
      sourceDocIds: args.sourceDoc ? [args.sourceDoc] : [],
      sourceRef: args.sourceRef,
      sourceOrigin: 'agent_recorded',
      approvedBy: runtime.identity?.email || 'agent',
    });
    stdout.write(`${args.json ? JSON.stringify({ ok: true, precedent: saved }, null, 2) : `Saved precedent ${saved.id}: ${saved.question}`}\n`);
    return 0;
  } catch (err) {
    stderr.write(`kb-precedent: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
