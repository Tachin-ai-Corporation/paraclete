#!/usr/bin/env node
// skills/company-knowledge/kb-concepts.mjs: lists canonical company concepts and terminology rules
// and checks candidate text against those rules via Knowledge Desk Hub or local Firestore fallback.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../agent/cli/cli-runtime.mjs';
import { createKnowledgeDeskClient, resolveKnowledgeDeskConfig } from '../../agent/providers/knowledge-desk.mjs';
import {
  CONCEPT_KINDS,
  listCompanyConcepts,
  normalizeTextWithConcepts,
} from '../../agent/work/company-knowledge.mjs';
import { openKbDb } from './kb-search.mjs';

export const USAGE = [
  'Usage: kb-concepts list [--kind <product|company|acronym|term|deprecated_name>] [--include-retired] [--url <https://...>] [--json]',
  '       kb-concepts check (--text "<text>" | --file <path>) [--category <cat>] [--title "<title>"] [--url <https://...>] [--json]',
].join('\n');

export function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseOptions({
      args: argv,
      allowPositionals: true,
      options: {
        kind: { type: 'string' },
        'include-retired': { type: 'boolean' },
        text: { type: 'string' },
        file: { type: 'string' },
        category: { type: 'string' },
        title: { type: 'string' },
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
  const sub = positionals[0] || 'list';
  if (!['list', 'check'].includes(sub)) {
    return { error: `unknown subcommand '${sub}' (expected list or check)` };
  }
  const common = {
    sub,
    url: values.url || '',
    json: values.json === true,
  };
  if (sub === 'list') {
    const kind = values.kind ? String(values.kind).trim().toLowerCase() : '';
    if (kind && !CONCEPT_KINDS.includes(kind)) {
      return { error: `--kind must be one of ${CONCEPT_KINDS.join(', ')}` };
    }
    return {
      ...common,
      kind,
      includeRetired: values['include-retired'] === true,
    };
  }
  if (!values.text && !values.file) {
    return { error: 'check requires --text "<text>" or --file <path>' };
  }
  return {
    ...common,
    text: values.text || '',
    file: values.file || '',
    category: values.category || 'general',
    title: values.title || '',
  };
}

async function fetchConcepts(args, deps, runtime) {
  if (!deps.kbDb) {
    let hubConfig = null;
    try {
      hubConfig = await resolveKnowledgeDeskConfig({ runtime, urlOverride: args.url });
    } catch {
      hubConfig = null;
    }
    if (hubConfig || deps.client) {
      try {
        const client = deps.client || createKnowledgeDeskClient({
          runtime,
          url: hubConfig.apiUrl,
          fetch: deps.fetch,
          getIdToken: deps.getIdToken,
        });
        const res = await client.listConcepts({
          ...(args.kind ? { kind: args.kind } : {}),
          ...(args.includeRetired ? { includeRetired: '1' } : {}),
        });
        if (Array.isArray(res?.concepts)) return { mode: 'knowledge-desk-hub', concepts: res.concepts };
      } catch {
        // fall back cleanly to local Firestore
      }
    }
  }
  const kbDb = deps.kbDb || await openKbDb(runtime);
  const concepts = await listCompanyConcepts(kbDb, {
    kind: args.kind || '',
    includeRetired: args.includeRetired === true,
  });
  return { mode: 'firestore-local', concepts };
}

export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const read = deps.readFile || ((p) => readFileSync(p, 'utf8'));
  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) { stderr.write(`kb-concepts: ${args.error}\n${USAGE}\n`); return 2; }

  try {
    const runtime = deps.runtime || ((!deps.client && !deps.kbDb) ? createCliRuntime({ stderr }) : null);
    const { mode, concepts } = await fetchConcepts(args, deps, runtime);

    if (args.sub === 'list') {
      const payload = { mode, count: concepts.length, concepts };
      if (args.json) {
        stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        return 0;
      }
      if (concepts.length === 0) {
        stdout.write('No canonical concepts defined yet.\n');
        return 0;
      }
      const lines = concepts.map((c) => {
        const aliases = Array.isArray(c.aliases) && c.aliases.length ? ` | aliases: ${c.aliases.join(', ')}` : '';
        const def = c.definition ? ` — ${c.definition}` : '';
        return `- ${c.canonical} [${c.kind || 'term'}/${c.mode || 'auto_normalize'}${c.category ? `/${c.category}` : ''}]${aliases}${def}`;
      });
      stdout.write(`${lines.join('\n')}\n`);
      return 0;
    }

    const inputText = args.file ? String(read(args.file)) : args.text;
    const checked = normalizeTextWithConcepts(inputText, concepts, {
      category: args.category,
      title: args.title,
    });
    const payload = { mode, ...checked };
    if (args.json) {
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return 0;
    }
    const lines = [
      `Checked text against ${concepts.length} concept rule(s): ${checked.totalReplacements} replacement(s), ${checked.totalFlags} flag(s).`,
    ];
    if (checked.replacements.length > 0) {
      lines.push(`Replacements: ${checked.replacements.map((r) => `${r.from} -> ${r.to} (x${r.count})`).join(', ')}`);
    }
    if (checked.flags.length > 0) {
      lines.push(`Flags: ${checked.flags.map((f) => `${f.from} -> ${f.canonical} [${f.reason}] (x${f.count})`).join(', ')}`);
    }
    lines.push('--- Cleaned Text ---');
    lines.push(checked.text);
    stdout.write(`${lines.join('\n')}\n`);
    return 0;
  } catch (err) {
    stderr.write(`kb-concepts: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
