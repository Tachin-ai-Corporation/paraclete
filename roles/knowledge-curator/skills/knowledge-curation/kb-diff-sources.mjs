#!/usr/bin/env node
// roles/knowledge-curator/skills/knowledge-curation/kb-diff-sources.mjs: deterministic diff
// comparator between an earlier and updated company source document, surfacing changed numeric
// SLAs, retention windows, percentages, and affected published company_precedents.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';

export const USAGE = [
  'Usage: kb-diff-sources --old <path> --new <path> [--precedents-json <path>] [--json]',
].join('\n');

const QUANTITY_RE = /\b\d+(?:\.\d+)?\s*(?:hours?|hrs?|days?|weeks?|months?|years?|minutes?|mins?|%)\b/gi;

function extractLines(raw) {
  return String(raw || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

function extractQuantities(text) {
  return [...new Set((String(text || '').match(QUANTITY_RE) || []).map((m) => m.replace(/\s+/g, ' ').trim()))];
}

/**
 * Compares `oldText` and `newText` line-by-line and identifies numeric SLA/retention/percentage
 * changes as well as any published precedents referencing the prior values.
 *
 * @param {object} o
 * @param {string} o.oldText
 * @param {string} o.newText
 * @param {Array<object>} [o.precedents]
 * @returns {object}
 */
export function diffSourceVersions({ oldText, newText, precedents = [] }) {
  const oldLines = extractLines(oldText);
  const newLines = extractLines(newText);
  const oldSet = new Set(oldLines);
  const newSet = new Set(newLines);

  const removedLines = oldLines.filter((l) => !newSet.has(l));
  const addedLines = newLines.filter((l) => !oldSet.has(l));

  const oldQuantities = extractQuantities(removedLines.join('\n'));
  const newQuantities = extractQuantities(addedLines.join('\n'));
  const quantityChanges = [];

  for (const prev of oldQuantities) {
    const unitMatch = /\b(hours?|hrs?|days?|weeks?|months?|years?|minutes?|mins?|%)\b/i.exec(prev);
    const unit = unitMatch ? unitMatch[1].toLowerCase().replace(/s$/, '') : '';
    const candidate = newQuantities.find((n) => n.toLowerCase().includes(unit) && n.toLowerCase() !== prev.toLowerCase());
    if (candidate) quantityChanges.push({ previous: prev, current: candidate, unit: unit || 'value' });
  }

  const affectedPrecedents = [];
  for (const p of precedents) {
    if (!p || p.status === 'retired') continue;
    const body = `${p.question || ''}\n${p.approvedAnswer || ''}\n${p.fallbackPosition || ''}`.toLowerCase();
    const matchedTerms = oldQuantities.filter((q) => body.includes(q.toLowerCase()));
    if (matchedTerms.length > 0) {
      affectedPrecedents.push({
        precedentId: p.id,
        question: p.question,
        matchedPriorTerms: matchedTerms,
        quantityChanges,
      });
    }
  }

  return {
    changed: removedLines.length > 0 || addedLines.length > 0,
    removedCount: removedLines.length,
    addedCount: addedLines.length,
    removedLines,
    addedLines,
    quantityChanges,
    affectedPrecedents,
  };
}

/**
 * Parses CLI arguments for `kb-diff-sources`.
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
        old: { type: 'string' },
        new: { type: 'string' },
        'precedents-json': { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    return { error: err.message };
  }
  const { values } = parsed;
  if (values.help) return { help: true };
  if (!values.old || !values.new) return { error: '--old <path> and --new <path> are required' };
  return {
    oldPath: values.old,
    newPath: values.new,
    precedentsJson: values['precedents-json'] || '',
    json: values.json === true,
  };
}

/**
 * Entry point for `kb-diff-sources`.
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
  if (args.error) { stderr.write(`kb-diff-sources: ${args.error}\n${USAGE}\n`); return 2; }

  try {
    const oldText = read(args.oldPath);
    const newText = read(args.newPath);
    let precedents = [];
    if (args.precedentsJson) {
      const parsed = JSON.parse(read(args.precedentsJson));
      precedents = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.precedents) ? parsed.precedents : []);
    }
    const result = diffSourceVersions({ oldText, newText, precedents });
    if (args.json) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      stdout.write(
        `kb-diff-sources: changed=${result.changed}, removed=${result.removedCount}, added=${result.addedCount}, `
        + `quantityChanges=${result.quantityChanges.length}, affectedPrecedents=${result.affectedPrecedents.length}\n`,
      );
    }
    return 0;
  } catch (err) {
    stderr.write(`kb-diff-sources: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
