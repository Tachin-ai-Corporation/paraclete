#!/usr/bin/env node
// roles/legal-advisor/skills/legal-review/legal-check.mjs: deterministic local verification CLI
// for verbatim clause quoting, review-aid compliance, contract structure/cross-references,
// word-level version diffs, and notice-window date arithmetic.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';

export const USAGE = [
  'Usage: legal-check quotes --source <path> (--memo <path> | --quotes-json <path>) [--json]',
  '       legal-check structure --source <path> [--json]',
  '       legal-check diff --old <path> --new <path> [--json]',
  '       legal-check dates --anchor <YYYY-MM-DD> [--offset-days <int>] [--notice-days <int>] [--term-months <int>] [--as-of <YYYY-MM-DD>] [--json]',
].join('\n');

const ADVICE_PATTERNS = [
  /\bthis clause is (?:un)?enforceable\b/i,
  /\byou (?:must|should) sign\b/i,
  /\bis legally binding and acceptable\b/i,
  /\bwe advise you to (?:accept|reject|sign)\b/i,
  /\byou are legally (?:required|entitled) to\b/i,
];

function normalizeText(s) {
  return String(s || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function unquote(s) {
  const t = String(s || '').trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith('“') && t.endsWith('”'))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

/**
 * Extracts quoted passages from a review memo markdown document or JSON quote array.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function extractQuotesFromMemo(text) {
  const quotes = new Set();
  const lines = String(text || '').split(/\r?\n/);

  // 1. Markdown table cells under a column named "Quote"
  let quoteCol = -1;
  for (const line of lines) {
    if (!line.trim().startsWith('|')) {
      quoteCol = -1;
      continue;
    }
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.some((c) => /^quote$/i.test(c))) {
      quoteCol = cells.findIndex((c) => /^quote$/i.test(c));
      continue;
    }
    if (quoteCol >= 0 && cells.length > quoteCol) {
      const cell = cells[quoteCol];
      if (!cell || /^-+$/.test(cell) || /^(none|n\/a|-)$/i.test(cell)) continue;
      const cleaned = unquote(cell);
      if (cleaned.length >= 10) quotes.add(cleaned);
    }
  }

  // 2. Explicit double-quoted snippets >= 18 chars (ignoring short label tokens)
  for (const m of String(text || '').matchAll(/["“]([^"”\n]{18,})["”]/g)) {
    const candidate = m[1].trim();
    if (!/^(for counsel|review aid|not legal advice)/i.test(candidate)) quotes.add(candidate);
  }
  return [...quotes];
}

/**
 * Verifies verbatim quotes against source text and checks memo disclaimers/non-advice rules.
 *
 * @param {object} o
 * @param {string} o.sourceText
 * @param {string[]} o.quotes
 * @param {string|null} [o.memoText]
 * @returns {object}
 */
export function verifyQuotes({ sourceText, quotes, memoText = null }) {
  const normSource = normalizeText(sourceText);
  const results = quotes.map((quote) => {
    const exact = sourceText.includes(quote);
    let hint = null;
    if (!exact) {
      const nq = normalizeText(quote);
      const idx = nq ? normSource.indexOf(nq) : -1;
      hint = idx >= 0
        ? `Quote matches only after whitespace/punctuation normalization near: "${normSource.slice(Math.max(0, idx - 20), idx + nq.length + 20)}"`
        : 'Quote does not appear in source text';
    }
    return { quote, exact, ...(hint ? { hint } : {}) };
  });

  const missingQuotes = results.filter((r) => !r.exact);
  let hasDisclaimer = true;
  const adviceViolations = [];

  if (memoText !== null) {
    const lower = memoText.toLowerCase();
    hasDisclaimer = lower.includes('review aid') && lower.includes('not legal advice');
    for (const line of memoText.split(/\r?\n/)) {
      for (const re of ADVICE_PATTERNS) {
        const m = re.exec(line);
        if (m) adviceViolations.push({ match: m[0], line: line.trim().slice(0, 160) });
      }
    }
  }

  const ok = missingQuotes.length === 0 && hasDisclaimer && adviceViolations.length === 0;
  return {
    ok,
    checkedCount: results.length,
    missingQuotes,
    hasDisclaimer,
    adviceViolations,
    results,
  };
}

/**
 * Inspects contract structure for defined sections, defined terms, dangling cross-references,
 * and referenced schedules/exhibits whose body text is absent.
 *
 * @param {string} sourceText
 * @returns {object}
 */
export function analyzeStructure(sourceText) {
  const text = String(sourceText || '');
  const lines = text.split(/\r?\n/);
  const definedSections = new Set();
  const definedExhibits = new Set();
  const definedTerms = new Map();

  for (const line of lines) {
    const secHead = /^\s*(?:#{1,4}\s*)?(?:Section\s+)?(\d+(?:\.\d+)*)\b[.):\s]/i.exec(line);
    if (secHead) definedSections.add(secHead[1]);

    const exHead = /^\s*(?:#{1,4}\s*)?(Exhibit|Schedule|Annex|Appendix)\s+([A-Z0-9]+)\b(?:\s*[-:–—]|\s*$)/i.exec(line);
    if (exHead) definedExhibits.add(`${exHead[1].toLowerCase()} ${exHead[2].toUpperCase()}`);

    const termDef = /["“]([A-Z][A-Za-z0-9\s-]{1,40})["”]\s+(?:means|shall mean|refers to)/g;
    for (const m of line.matchAll(termDef)) {
      const term = m[1].trim();
      definedTerms.set(term, (definedTerms.get(term) || 0) + 1);
    }
  }

  const referencedSections = new Set();
  for (const m of text.matchAll(/(?:\bSections?\s+|§\s*)(\d+(?:\.\d+)+)\b/gi)) {
    referencedSections.add(m[1]);
  }
  const danglingSections = [...referencedSections].filter((s) => !definedSections.has(s));

  const referencedExhibits = new Set();
  for (const m of text.matchAll(/\b(Exhibit|Schedule|Annex|Appendix)\s+([A-Z0-9]+)\b/gi)) {
    referencedExhibits.add(`${m[1].toLowerCase()} ${m[2].toUpperCase()}`);
  }
  const missingExhibits = [...referencedExhibits].filter((ex) => !definedExhibits.has(ex));
  const duplicateDefinedTerms = [...definedTerms.entries()].filter(([, n]) => n > 1).map(([t]) => t);

  return {
    ok: danglingSections.length === 0 && missingExhibits.length === 0,
    definedSections: [...definedSections],
    referencedSections: [...referencedSections],
    danglingSections,
    definedExhibits: [...definedExhibits],
    referencedExhibits: [...referencedExhibits],
    missingExhibits,
    definedTerms: [...definedTerms.keys()],
    duplicateDefinedTerms,
  };
}

function lcsDiffTokens(aTokens, bTokens) {
  const m = aTokens.length;
  const n = bTokens.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = aTokens[i] === bTokens[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aTokens[i] === bTokens[j]) {
      ops.push({ op: '=', tok: aTokens[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ op: '-', tok: aTokens[i] });
      i += 1;
    } else {
      ops.push({ op: '+', tok: bTokens[j] });
      j += 1;
    }
  }
  while (i < m) { ops.push({ op: '-', tok: aTokens[i] }); i += 1; }
  while (j < n) { ops.push({ op: '+', tok: bTokens[j] }); j += 1; }
  return ops;
}

const HIGH_SIGNAL_RE = /\b(\d+|net\s+\d+|days?|months?|years?|delaware|california|new york|england|wales|uncapped|consequential|indemnif\w+|auto-?renew\w*|terminat\w+)\b|\$[\d,]+|\d+%/i;

/**
 * Computes a line-aligned word-level diff between two contract versions and highlights numeric,
 * financial, notice-period, and governing-law shifts.
 *
 * @param {string} oldText
 * @param {string} newText
 * @returns {object}
 */
export function diffVersions(oldText, newText) {
  const oldLines = String(oldText || '').split(/\r?\n/);
  const newLines = String(newText || '').split(/\r?\n/);
  const lineOps = lcsDiffTokens(oldLines.map((l) => l.trimEnd()), newLines.map((l) => l.trimEnd()));

  const changes = [];
  let idx = 0;
  while (idx < lineOps.length) {
    if (lineOps[idx].op === '=') { idx += 1; continue; }
    const removed = [];
    const added = [];
    while (idx < lineOps.length && lineOps[idx].op !== '=') {
      if (lineOps[idx].op === '-') removed.push(lineOps[idx].tok);
      else added.push(lineOps[idx].tok);
      idx += 1;
    }
    const before = removed.join('\n').trim();
    const after = added.join('\n').trim();
    if (!before && !after) continue;

    const wordOps = lcsDiffTokens(before.split(/\s+/).filter(Boolean), after.split(/\s+/).filter(Boolean));
    const wordDiff = wordOps.map((w) => (w.op === '=' ? w.tok : (w.op === '-' ? `[-${w.tok}-]` : `{+${w.tok}+}`))).join(' ');
    const highSignal = HIGH_SIGNAL_RE.test(before) || HIGH_SIGNAL_RE.test(after);
    changes.push({ before, after, wordDiff, highSignal });
  }

  return {
    identical: changes.length === 0,
    changeCount: changes.length,
    highSignalCount: changes.filter((c) => c.highSignal).length,
    changes,
  };
}

/**
 * Computes exact UTC dates for contract term end, offset dates, and notice deadlines.
 *
 * @param {object} o
 * @param {string} o.anchor
 * @param {number} [o.offsetDays]
 * @param {number} [o.noticeDays]
 * @param {number} [o.termMonths]
 * @param {string} [o.asOf]
 * @returns {object}
 */
export function computeDates({ anchor, offsetDays = 0, noticeDays = 0, termMonths = 0, asOf = '' } = {}) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(anchor || '').trim());
  if (!m) throw new Error(`invalid --anchor date '${anchor}' (expected YYYY-MM-DD)`);
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  const base = new Date(Date.UTC(year, month, day));
  if (base.getUTCFullYear() !== year || base.getUTCMonth() !== month || base.getUTCDate() !== day) {
    throw new Error(`invalid calendar date '${anchor}'`);
  }

  let endDate = new Date(base.getTime());
  if (termMonths) {
    const targetMonth = endDate.getUTCMonth() + termMonths;
    const probe = new Date(Date.UTC(endDate.getUTCFullYear(), targetMonth, 1));
    const lastDay = new Date(Date.UTC(probe.getUTCFullYear(), probe.getUTCMonth() + 1, 0)).getUTCDate();
    endDate = new Date(Date.UTC(probe.getUTCFullYear(), probe.getUTCMonth(), Math.min(day, lastDay)));
  }
  if (offsetDays) {
    endDate = new Date(endDate.getTime() + offsetDays * 86_400_000);
  }
  const endIso = endDate.toISOString().slice(0, 10);
  const noticeDate = new Date(endDate.getTime() - noticeDays * 86_400_000);
  const noticeIso = noticeDate.toISOString().slice(0, 10);

  let daysUntilNotice = null;
  if (asOf) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new Error(`invalid --as-of date '${asOf}' (expected YYYY-MM-DD)`);
    const asOfMs = Date.parse(`${asOf}T00:00:00Z`);
    daysUntilNotice = Math.round((noticeDate.getTime() - asOfMs) / 86_400_000);
  }

  const parts = [anchor];
  if (termMonths) parts.push(`+ ${termMonths} month(s)`);
  if (offsetDays) parts.push(`${offsetDays >= 0 ? '+' : '-'} ${Math.abs(offsetDays)} day(s)`);
  let formula = `${parts.join(' ')} = ${endIso}`;
  if (noticeDays) formula += `; notice deadline = ${endIso} - ${noticeDays} days = ${noticeIso}`;

  return {
    anchor,
    termMonths,
    offsetDays,
    noticeDays,
    targetDate: endIso,
    noticeDeadline: noticeIso,
    daysUntilNotice,
    formula,
  };
}

/**
 * Parses CLI arguments for `legal-check`.
 *
 * @param {string[]} argv
 * @returns {object}
 */
export function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseOptions({
      args: argv,
      allowPositionals: true,
      options: {
        source: { type: 'string' },
        memo: { type: 'string' },
        'quotes-json': { type: 'string' },
        old: { type: 'string' },
        new: { type: 'string' },
        anchor: { type: 'string' },
        'offset-days': { type: 'string' },
        'notice-days': { type: 'string' },
        'term-months': { type: 'string' },
        'as-of': { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    return { error: err.message };
  }
  const { values, positionals } = parsed;
  if (values.help) return { help: true };
  const [sub, ...rest] = positionals;
  if (!sub || !['quotes', 'structure', 'diff', 'dates'].includes(sub)) {
    return { error: sub ? `unknown subcommand '${sub}'` : 'subcommand required (quotes, structure, diff, or dates)' };
  }
  if (rest.length) return { error: `${sub} takes flags only` };
  const json = values.json === true;

  if (sub === 'quotes') {
    if (!values.source) return { error: '--source <path> is required' };
    if (Boolean(values.memo) === Boolean(values['quotes-json'])) {
      return { error: 'provide exactly one of --memo <path> or --quotes-json <path>' };
    }
    return { sub, source: values.source, memo: values.memo || '', quotesJson: values['quotes-json'] || '', json };
  }
  if (sub === 'structure') {
    if (!values.source) return { error: '--source <path> is required' };
    return { sub, source: values.source, json };
  }
  if (sub === 'diff') {
    if (!values.old || !values.new) return { error: '--old <path> and --new <path> are required' };
    return { sub, oldPath: values.old, newPath: values.new, json };
  }
  if (!values.anchor) return { error: '--anchor <YYYY-MM-DD> is required' };
  const intArg = (name, def = 0) => {
    if (values[name] === undefined) return def;
    const n = Number(values[name]);
    if (!Number.isInteger(n)) throw new Error(`--${name} must be an integer`);
    return n;
  };
  try {
    return {
      sub,
      anchor: values.anchor,
      offsetDays: intArg('offset-days', 0),
      noticeDays: intArg('notice-days', 0),
      termMonths: intArg('term-months', 0),
      asOf: values['as-of'] || '',
      json,
    };
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * Entry point for `legal-check`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const read = deps.readFile || ((p) => readFileSync(p, 'utf8'));
  const fail = (msg, code = 1) => { stderr.write(`legal-check: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    if (args.sub === 'quotes') {
      const sourceText = read(args.source);
      let memoText = null;
      let quotes = [];
      if (args.memo) {
        memoText = read(args.memo);
        quotes = extractQuotesFromMemo(memoText);
      } else {
        const parsed = JSON.parse(read(args.quotesJson));
        if (!Array.isArray(parsed)) return fail('--quotes-json must contain a JSON array', 2);
        quotes = parsed.map((item) => (typeof item === 'string' ? item : String(item?.quote || ''))).filter(Boolean);
      }
      const res = verifyQuotes({ sourceText, quotes, memoText });
      if (args.json) stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      else {
        stdout.write(`Quote & compliance check: ${res.ok ? 'PASS' : 'FAIL'} (${res.checkedCount} quote(s), disclaimer=${res.hasDisclaimer}, adviceViolations=${res.adviceViolations.length})\n`);
        for (const m of res.missingQuotes) stdout.write(`- MISMATCH: "${m.quote}" — ${m.hint}\n`);
        for (const v of res.adviceViolations) stdout.write(`- ADVICE VIOLATION: "${v.match}" in "${v.line}"\n`);
      }
      return res.ok ? 0 : 1;
    }

    if (args.sub === 'structure') {
      const res = analyzeStructure(read(args.source));
      if (args.json) stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      else {
        stdout.write(`Structure check: ${res.ok ? 'PASS' : 'ISSUES FOUND'} (sections=${res.definedSections.length}, dangling=${res.danglingSections.length}, missingExhibits=${res.missingExhibits.length})\n`);
        if (res.danglingSections.length) stdout.write(`- Dangling section refs: ${res.danglingSections.join(', ')}\n`);
        if (res.missingExhibits.length) stdout.write(`- Missing exhibits/schedules: ${res.missingExhibits.join(', ')}\n`);
        if (res.duplicateDefinedTerms.length) stdout.write(`- Duplicate defined terms: ${res.duplicateDefinedTerms.join(', ')}\n`);
      }
      return 0;
    }

    if (args.sub === 'diff') {
      const res = diffVersions(read(args.oldPath), read(args.newPath));
      if (args.json) stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      else {
        stdout.write(`Version diff: ${res.changeCount} change(s), ${res.highSignalCount} high-signal.\n`);
        for (const c of res.changes) {
          stdout.write(`- ${c.highSignal ? '[HIGH-SIGNAL] ' : ''}${c.wordDiff}\n`);
        }
      }
      return 0;
    }

    const res = computeDates(args);
    if (args.json) stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    else stdout.write(`${res.formula}${res.daysUntilNotice !== null ? ` (${res.daysUntilNotice} days from ${res.asOf})` : ''}\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
