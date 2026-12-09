// Tests for roles/legal-advisor/skills/legal-review/legal-check.mjs: verbatim quote checking,
// review-aid compliance, contract structure/cross-reference checks, word-level silent edit diffs,
// and deterministic UTC notice-window date arithmetic.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as legalCheck from '../../../../../roles/legal-advisor/skills/legal-review/legal-check.mjs';

function sink() {
  const chunks = [];
  return {
    write(c) { chunks.push(String(c)); return true; },
    text() { return chunks.join(''); },
  };
}

async function run(argv, files = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await legalCheck.main(argv, {
    stdout,
    stderr,
    readFile: (p) => {
      if (!(p in files)) throw new Error(`ENOENT: ${p}`);
      return files[p];
    },
  });
  return { code, out: stdout.text(), err: stderr.text() };
}

const SAMPLE_CONTRACT = [
  '# Master Services Agreement',
  'Effective Date: 2026-04-01.',
  '1. Services and Exhibits.',
  'Provider shall deliver services described in Exhibit A and Exhibit B.',
  '2. Payment Terms.',
  'Customer shall pay undisputed invoices within Net 30 days of receipt.',
  '3. Liability.',
  'Provider total liability shall not exceed fees paid in the prior twelve months.',
  '4. Cross References.',
  'Subject to Section 9.9, either party may terminate for cause.',
  'Exhibit A - Statement of Work',
  'Services scope.',
].join('\n');

describe('legal-check CLI', () => {
  test('answers --help with usage covering all subcommands', async () => {
    const r = await run(['--help']);
    assert.equal(r.code, 0);
    assert.match(r.out, /legal-check quotes/);
    assert.match(r.out, /legal-check structure/);
    assert.match(r.out, /legal-check diff/);
    assert.match(r.out, /legal-check dates/);
  });

  test('quotes passes when all quotes are verbatim, disclaimer present, and no advice rulings exist', async () => {
    const memo = [
      '# Review: MSA',
      'A review aid, not legal advice. Items marked "for counsel" need a lawyer decision.',
      '| # | Section | Quote | Concern |',
      '|---|---|---|---|',
      '| 1 | 3 | "Provider total liability shall not exceed fees paid in the prior twelve months." | Cap is 12 months. |',
    ].join('\n');
    const r = await run(['quotes', '--source', 'contract.md', '--memo', 'memo.md', '--json'], {
      'contract.md': SAMPLE_CONTRACT,
      'memo.md': memo,
    });
    assert.equal(r.code, 0);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checkedCount, 1);
    assert.equal(parsed.hasDisclaimer, true);
  });

  test('quotes fails on misquote, missing disclaimer, or legal advice ruling', async () => {
    const badMemo = [
      '# Review: MSA',
      'This clause is unenforceable and you should sign today.',
      '| # | Section | Quote | Concern |',
      '|---|---|---|---|',
      '| 1 | 3 | "Provider liability shall never exceed twelve months of fees." | Misquoted. |',
    ].join('\n');
    const r = await run(['quotes', '--source', 'contract.md', '--memo', 'memo.md', '--json'], {
      'contract.md': SAMPLE_CONTRACT,
      'memo.md': badMemo,
    });
    assert.equal(r.code, 1);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.missingQuotes.length, 1);
    assert.equal(parsed.hasDisclaimer, false);
    assert.ok(parsed.adviceViolations.length >= 1);
  });

  test('structure detects dangling section cross-references and missing exhibits', async () => {
    const r = await run(['structure', '--source', 'contract.md', '--json'], {
      'contract.md': SAMPLE_CONTRACT,
    });
    assert.equal(r.code, 0);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.ok, false);
    assert.deepEqual(parsed.danglingSections, ['9.9']);
    assert.deepEqual(parsed.missingExhibits, ['exhibit B']);
  });

  test('diff surfaces silent high-signal numeric edits between versions', async () => {
    const v2 = SAMPLE_CONTRACT.replace('Net 30 days', 'Net 60 days');
    const r = await run(['diff', '--old', 'v1.md', '--new', 'v2.md', '--json'], {
      'v1.md': SAMPLE_CONTRACT,
      'v2.md': v2,
    });
    assert.equal(r.code, 0);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.identical, false);
    assert.equal(parsed.highSignalCount, 1);
    assert.match(parsed.changes[0].wordDiff, /\[-30-\] \{\+60\+\}/);
  });

  test('dates computes exact UTC expiration and opt-out notice deadlines', async () => {
    const r = await run([
      'dates', '--anchor', '2026-03-31', '--term-months', '12', '--notice-days', '60', '--as-of', '2027-01-16', '--json',
    ]);
    assert.equal(r.code, 0);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.targetDate, '2027-03-31');
    assert.equal(parsed.noticeDeadline, '2027-01-30');
    assert.equal(parsed.daysUntilNotice, 14);
    assert.match(parsed.formula, /2027-03-31 - 60 days = 2027-01-30/);
  });
});
