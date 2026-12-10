#!/usr/bin/env node
// roles/knowledge-curator/skills/knowledge-curation/kb-verify-quotes.mjs: deterministic verifier
// proving every source-backed citation or quote matches verbatim against the authoritative source
// text (plain text/Markdown or exported company_sources JSON with chunks[]).

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';

export const USAGE = [
  'Usage: kb-verify-quotes --source <path> (--quote "<text>" ... | --quotes-json <path|json>) [--doc-id <id>] [--json]',
].join('\n');

function normalizeSpace(text) {
  return String(text || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts searchable text segments `{ section, text, docId }` from plain text or a JSON
 * `company_sources` record.
 *
 * @param {string} rawSource
 * @param {string} [docIdOverride]
 * @returns {{ fullText: string, docId: string, segments: Array<{ section: string, text: string }> }}
 */
export function parseSourceDocument(rawSource, docIdOverride = '') {
  const raw = String(rawSource || '');
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const docId = docIdOverride || parsed.id || parsed.driveId || '';
      if (Array.isArray(parsed.chunks) && parsed.chunks.length > 0) {
        const segments = parsed.chunks.map((c) => ({
          section: String(c.section || c.heading || 'Overview'),
          text: String(c.text || ''),
        }));
        const fullText = [parsed.content, ...segments.map((s) => s.text)].filter(Boolean).join('\n');
        return { fullText, docId, segments };
      }
      if (typeof parsed.content === 'string') {
        return { fullText: parsed.content, docId, segments: [{ section: 'Overview', text: parsed.content }] };
      }
    }
  } catch {
    // Plain text or Markdown source file.
  }
  return {
    fullText: raw,
    docId: docIdOverride || '',
    segments: [{ section: 'Overview', text: raw }],
  };
}

/**
 * Verifies every quote verbatim against the authoritative source segments.
 *
 * @param {object} o
 * @param {string} o.sourceRaw
 * @param {Array<string|{ quote: string, section?: string, docId?: string }>} o.quotes
 * @param {string} [o.docId]
 * @returns {object}
 */
export function verifyVerbatimQuotes({ sourceRaw, quotes, docId = '' }) {
  const parsed = parseSourceDocument(sourceRaw, docId);
  const normFull = normalizeSpace(parsed.fullText);

  const matches = quotes.map((entry) => {
    const quote = typeof entry === 'string' ? entry : String(entry?.quote || '');
    const exactSeg = parsed.segments.find((s) => s.text.includes(quote));
    const exact = Boolean(exactSeg) || parsed.fullText.includes(quote);
    let hint = null;
    if (!exact) {
      const nq = normalizeSpace(quote);
      const idx = nq ? normFull.indexOf(nq) : -1;
      hint = idx >= 0
        ? `Matches only after whitespace/punctuation normalization near: "${normFull.slice(Math.max(0, idx - 20), idx + nq.length + 20)}"`
        : 'Quote does not appear verbatim in source document';
    }
    return {
      docId: (typeof entry === 'object' && entry?.docId) || parsed.docId || '',
      section: exactSeg?.section || (typeof entry === 'object' && entry?.section) || 'Overview',
      quote,
      exact,
      ...(hint ? { hint } : {}),
    };
  });

  const missing = matches.filter((m) => !m.exact);
  const verified = matches.length > 0 && missing.length === 0;
  return {
    ok: verified,
    verified,
    totalQuotes: matches.length,
    missingCount: missing.length,
    matches,
  };
}

/**
 * Parses CLI arguments for `kb-verify-quotes`.
 *
 * @param {string[]} argv
 * @returns {object}
 */
export function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseOptions({
      args: argv,
      allowPositionals: false,
      options: {
        source: { type: 'string' },
        quote: { type: 'string', multiple: true },
        'quotes-json': { type: 'string' },
        'doc-id': { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    return { error: err.message };
  }
  const { values } = parsed;
  if (values.help) return { help: true };
  if (!values.source) return { error: '--source <path> is required' };
  const inlineQuotes = (values.quote || []).map((q) => q.trim()).filter(Boolean);
  if (inlineQuotes.length === 0 && !values['quotes-json']) {
    return { error: 'provide --quote "<text>" or --quotes-json <path|json>' };
  }
  return {
    source: values.source,
    inlineQuotes,
    quotesJson: values['quotes-json'] || '',
    docId: values['doc-id'] || '',
    json: values.json === true,
  };
}

/**
 * Entry point for `kb-verify-quotes`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const read = deps.readFile || ((p) => readFileSync(p, 'utf8'));
  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) { stderr.write(`kb-verify-quotes: ${args.error}\n${USAGE}\n`); return 2; }

  try {
    const sourceRaw = read(args.source);
    let quotes = [...args.inlineQuotes];
    if (args.quotesJson) {
      const rawJson = args.quotesJson.trim().startsWith('[') ? args.quotesJson : read(args.quotesJson);
      const parsedQuotes = JSON.parse(rawJson);
      if (!Array.isArray(parsedQuotes)) throw new Error('--quotes-json must resolve to a JSON array');
      quotes = [...quotes, ...parsedQuotes];
    }
    const result = verifyVerbatimQuotes({ sourceRaw, quotes, docId: args.docId });
    if (args.json) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      stdout.write(`kb-verify-quotes: verified=${result.verified} (${result.totalQuotes - result.missingCount}/${result.totalQuotes} verbatim)\n`);
    }
    return result.verified ? 0 : 1;
  } catch (err) {
    stderr.write(`kb-verify-quotes: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
