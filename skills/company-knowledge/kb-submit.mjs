#!/usr/bin/env node
// skills/company-knowledge/kb-submit.mjs: submits a document, extracted local file, operational
// update, or Q&A candidate to the Knowledge Desk Hub (via OIDC) or configured Firestore store.

import { readFileSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../agent/cli/cli-runtime.mjs';
import { createDriveClient, parseDriveLink } from '../../agent/providers/drive.mjs';
import { readDocument } from '../../agent/files/readers.mjs';
import { createRunner } from '../../agent/files/runner.mjs';
import { createKnowledgeDeskClient, resolveKnowledgeDeskConfig } from '../../agent/providers/knowledge-desk.mjs';
import {
  normalizeCategory,
  normalizeLayer,
  resolveKnowledgeProjectId,
  upsertCompanyPrecedent,
  upsertCompanySource,
} from '../../agent/work/company-knowledge.mjs';

export const USAGE = 'Usage: kb-submit --title "<title>" (--text "<text>" | --file <path> | --drive <url-or-id> | --question "<q>" --answer "<a>") [--category <category>] [--layer <core|pulse>] [--fallback "<text>"] [--rationale "<text>"] [--engagement-id <id>] [--url <https://...>] [--json]';

export function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseOptions({
      args: argv,
      allowPositionals: false,
      options: {
        title: { type: 'string' },
        text: { type: 'string' },
        file: { type: 'string' },
        drive: { type: 'string' },
        question: { type: 'string' },
        answer: { type: 'string' },
        fallback: { type: 'string' },
        rationale: { type: 'string' },
        'engagement-id': { type: 'string' },
        category: { type: 'string' },
        layer: { type: 'string' },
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
  const isQa = Boolean(v.question && v.answer);
  if (!isQa && !v.text && !v.file && !v.drive) {
    return { error: 'provide --text, --file, --drive, or (--question and --answer)' };
  }
  const explicitTitle = Boolean(v.title && v.title.trim());
  const title = (v.title || v.question || (v.file ? basename(v.file) : (v.drive || ''))).trim();
  if (!title) return { error: '--title is required' };
  const layer = v.layer ? normalizeLayer(v.layer, '') : '';
  if (v.layer && !layer) return { error: '--layer must be core or pulse' };
  return {
    title,
    explicitTitle,
    text: v.text || '',
    file: v.file || '',
    drive: v.drive || '',
    question: v.question || '',
    answer: v.answer || '',
    fallback: v.fallback || '',
    rationale: v.rationale || '',
    engagementId: v['engagement-id'] || '',
    category: v.category ? normalizeCategory(v.category, 'general') : '',
    layer: layer || (isQa || v.drive ? 'core' : 'pulse'),
    url: v.url || '',
    json: v.json === true,
  };
}

async function readLocalFileText(filePath, deps = {}) {
  const fullPath = resolve(filePath);
  if (typeof deps.readFile === 'function') return deps.readFile(fullPath, 'utf8');
  const ext = extname(fullPath).toLowerCase();
  if (['.md', '.txt', '.csv', '.tsv', '.json', '.log'].includes(ext)) {
    return readFileSync(fullPath, 'utf8');
  }
  const runner = deps.runner || createRunner();
  const doc = await readDocument(fullPath, { runner, format: 'md', max: 80_000 });
  return doc.text || '';
}

async function resolveDriveTitle(driveRef, { runtime = null, drive = null } = {}) {
  const fileId = parseDriveLink(driveRef);
  if (!fileId) return '';
  try {
    const client = drive || (runtime?.instance && runtime?.getAccessToken
      ? createDriveClient({ instance: runtime.instance, getAccessToken: runtime.getAccessToken, fetch: runtime.fetch })
      : null);
    if (!client || typeof client.getMeta !== 'function') return '';
    const meta = await client.getMeta(fileId);
    return String(meta?.name || '').trim();
  } catch {
    return '';
  }
}

export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) { stderr.write(`kb-submit: ${args.error}\n${USAGE}\n`); return 2; }

  try {
    const runtime = deps.runtime || createCliRuntime({ stderr });
    const content = args.file ? await readLocalFileText(args.file, deps) : args.text;
    let resolvedTitle = args.title;
    if (args.drive && !args.explicitTitle) {
      const driveTitle = await resolveDriveTitle(args.drive, { runtime, drive: deps.drive });
      if (driveTitle) resolvedTitle = driveTitle;
    }
    const category = normalizeCategory(args.category || resolvedTitle, 'general');
    const originAgent = runtime.instance?.agent_name || runtime.instance?.role || 'paraclete-agent';

    let hubConfig = null;
    if (!deps.kbDb) {
      try {
        hubConfig = await resolveKnowledgeDeskConfig({ runtime, urlOverride: args.url });
      } catch {
        hubConfig = null;
      }
    }

    if (hubConfig) {
      const client = deps.client || createKnowledgeDeskClient({ runtime, url: hubConfig.apiUrl, fetch: deps.fetch, getIdToken: deps.getIdToken });
      let filePayload = {};
      if (args.file && typeof deps.readFile !== 'function') {
        try {
          const rawBuf = readFileSync(resolve(args.file));
          filePayload = { filename: basename(args.file), contentBase64: rawBuf.toString('base64') };
        } catch {
          filePayload = {};
        }
      }
      const res = await client.ingestFeederItem({
        title: resolvedTitle,
        content: content || args.answer,
        category,
        knowledgeLayer: args.layer,
        originAgent,
        ...(args.drive ? { driveUrl: args.drive } : {}),
        ...(args.rationale ? { rationale: args.rationale } : {}),
        ...(args.engagementId ? { engagementId: args.engagementId } : {}),
        ...filePayload,
        ...(args.question && args.answer ? {
          kind: 'precedent_candidate',
          question: args.question,
          approvedAnswer: args.answer,
          fallbackPosition: args.fallback,
        } : { kind: 'source_doc' }),
      });
      if (args.json) {
        stdout.write(`${JSON.stringify({ ok: true, mode: 'knowledge-desk-hub', ...res }, null, 2)}\n`);
      } else {
        const sub = res.submission || {};
        stdout.write(`Submitted to Knowledge Desk Hub: ${sub.submissionNumber || sub.id || 'ok'} [${args.layer}/${category}] (${sub.status || 'queued'})\n`);
      }
      return 0;
    }

    const [settingsDoc, addonsDoc] = await Promise.all([
      runtime.db.read(`${runtime.collections.config}/settings`).catch(() => null),
      runtime.db.read(`${runtime.collections.config}/addons`).catch(() => null),
    ]);
    const kbProject = resolveKnowledgeProjectId(settingsDoc, runtime.instance.project, addonsDoc);
    const kbDb = deps.kbDb || (typeof runtime.db.forProject === 'function' ? runtime.db.forProject(kbProject) : runtime.db);
    const actor = runtime.identity?.email || originAgent;

    if (args.question && args.answer) {
      const prec = await upsertCompanyPrecedent(kbDb, {
        question: args.question,
        approvedAnswer: args.answer,
        fallbackPosition: args.fallback,
        category,
        sourceOrigin: 'agent_submit',
        approvedBy: actor,
      });
      stdout.write(`${args.json ? JSON.stringify({ ok: true, mode: 'firestore-local', precedent: prec }, null, 2) : `Saved Q&A precedent ${prec.id} [${category}]`}\n`);
      return 0;
    }

    const src = await upsertCompanySource(kbDb, {
      kind: 'agent_signal',
      knowledgeLayer: args.layer,
      title: resolvedTitle,
      category,
      originType: 'agent_feeder',
      originAgent,
      content,
      syncedBy: actor,
    });
    stdout.write(`${args.json ? JSON.stringify({ ok: true, mode: 'firestore-local', source: src }, null, 2) : `Saved knowledge item ${src.id} [${args.layer}/${category}]`}\n`);
    return 0;
  } catch (err) {
    stderr.write(`kb-submit: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
