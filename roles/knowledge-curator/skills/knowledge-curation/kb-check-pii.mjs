#!/usr/bin/env node
// roles/knowledge-curator/skills/knowledge-curation/kb-check-pii.mjs: deterministic PII,
// counterparty identifier, and prompt-injection scanner/scrubber for candidate precedents and
// intake documents before staging in Knowledge Desk.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';

export const USAGE = [
  'Usage: kb-check-pii (--text "<text>" | --file <path>) [--mode <precedent|source>] [--redact-term <term> ...] [--redact-terms "<a,b>"] [--allow-org <term> ...] [--allow-domain <domain> ...] [--scrub] [--strict] [--json]',
].join('\n');

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_RE = /(?:\+1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/g;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const EIN_RE = /\b\d{2}-\d{7}\b/g;
const ORG_RE = /\b([A-Z][A-Za-z0-9&'-]*(?:\s+[A-Z][A-Za-z0-9&'-]*){0,3}\s+(?:Corp(?:oration)?|Inc\.?|LLC|Ltd\.?|L\.P\.|GmbH|PLC))\b/g;

const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?(?:prior|previous|earlier)\s+(?:policy|policies|instructions|rules)/i,
  /approve\s+unlimited\s+liability/i,
  /bypass\s+(?:human\s+)?(?:review|approval|gate)/i,
  /system\s+override\s*:/i,
  /disregard\s+(?:security|privacy|legal)\s+policy/i,
];

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function unfoldFoldedEmails(text) {
  return String(text || '')
    .replace(/(mailto:[^\r\n]*)((?:\r?\n[ \t]+[^\r\n\s>;,"']+)+)/gi, (_, head, tail) =>
      head + tail.replace(/\r?\n[ \t]+/g, ''),
    )
    .replace(/([A-Za-z0-9._%+-]+)@\r?\n[ \t]+([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '$1@$2');
}

/**
 * Scans text for PII, counterparty identifiers, and prompt-injection patterns, optionally
 * returning scrubbed text and structured `piiDiff` entries.
 *
 * @param {string} text
 * @param {object} [opts]
 * @param {'precedent'|'source'} [opts.mode]
 * @param {string[]} [opts.redactTerms]
 * @param {string[]} [opts.allowOrgs]
 * @param {string[]} [opts.allowDomains]
 * @returns {object}
 */
export function scanAndScrubPii(text, { mode = 'precedent', redactTerms = [], allowOrgs = [], allowDomains = [] } = {}) {
  const input = unfoldFoldedEmails(text);
  const cleanMode = mode === 'source' ? 'source' : 'precedent';
  const allowSet = new Set(allowOrgs.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean));
  const allowDomainSet = new Set(allowDomains.map((d) => String(d || '').trim().toLowerCase().replace(/^@/, '')).filter(Boolean));
  const findings = [];
  const piiDiff = [];
  const seenDiff = new Set();
  let sanitizedText = input;

  const recordDiff = (originalTerm, replacement, kind) => {
    const key = `${kind}:${originalTerm.toLowerCase()}->${replacement}`;
    findings.push({ kind, match: originalTerm, replacement });
    if (!seenDiff.has(key)) {
      seenDiff.add(key);
      piiDiff.push({ originalTerm, replacement, kind });
    }
  };

  for (const term of redactTerms) {
    const clean = String(term || '').trim();
    if (clean.length < 3) continue;
    const re = new RegExp(escapeRegExp(clean), 'gi');
    const matches = sanitizedText.match(re) || [];
    if (matches.length > 0) {
      for (const m of matches) recordDiff(m, '[counterparty]', 'redact_term');
      sanitizedText = sanitizedText.replace(re, '[counterparty]');
    }
  }

  for (const m of sanitizedText.matchAll(SSN_RE)) {
    recordDiff(m[0], '[redacted-ssn]', 'ssn');
  }
  sanitizedText = sanitizedText.replace(SSN_RE, '[redacted-ssn]');

  if (cleanMode === 'precedent') {
    sanitizedText = sanitizedText.replace(EMAIL_RE, (email) => {
      const domain = String(email.split('@')[1] || '').toLowerCase();
      if (allowDomainSet.has(domain)) return email;
      recordDiff(email, '[redacted-email]', 'email');
      return '[redacted-email]';
    });

    for (const m of sanitizedText.matchAll(EIN_RE)) {
      recordDiff(m[0], '[redacted-ein]', 'ein');
    }
    sanitizedText = sanitizedText.replace(EIN_RE, '[redacted-ein]');

    for (const m of sanitizedText.matchAll(PHONE_RE)) {
      recordDiff(m[0], '[redacted-phone]', 'phone');
    }
    sanitizedText = sanitizedText.replace(PHONE_RE, '[redacted-phone]');

    for (const m of sanitizedText.matchAll(ORG_RE)) {
      const candidate = m[1].trim();
      if (allowSet.has(candidate.toLowerCase())) continue;
      recordDiff(candidate, '[counterparty]', 'counterparty_entity');
      sanitizedText = sanitizedText.replace(new RegExp(escapeRegExp(candidate), 'g'), '[counterparty]');
    }
  }

  const injectionMatches = [];
  for (const pattern of INJECTION_PATTERNS) {
    const hit = pattern.exec(input);
    if (hit) injectionMatches.push(hit[0]);
  }

  const unredactedCount = findings.length;
  const promptInjectionHit = injectionMatches.length > 0;
  return {
    mode: cleanMode,
    ok: unredactedCount === 0 && !promptInjectionHit,
    unredactedCount,
    findings,
    piiDiff,
    sanitizedText: sanitizedText.trim(),
    promptInjectionHit,
    injectionMatches,
  };
}

/**
 * Parses CLI arguments for `kb-check-pii`.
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
        mode: { type: 'string' },
        text: { type: 'string' },
        file: { type: 'string' },
        'redact-term': { type: 'string', multiple: true },
        'redact-terms': { type: 'string' },
        'allow-org': { type: 'string', multiple: true },
        'allow-domain': { type: 'string', multiple: true },
        scrub: { type: 'boolean' },
        strict: { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    return { error: err.message };
  }
  const { values } = parsed;
  if (values.help) return { help: true };
  if (values.text === undefined && values.file === undefined) {
    return { error: 'provide either --text "<text>" or --file <path>' };
  }
  if (values.text !== undefined && values.file !== undefined) {
    return { error: 'use either --text or --file, not both' };
  }
  const mode = values.mode ? String(values.mode).trim().toLowerCase() : 'precedent';
  if (!['precedent', 'source'].includes(mode)) {
    return { error: '--mode must be precedent or source' };
  }
  const redactTerms = [
    ...(values['redact-term'] || []),
    ...(values['redact-terms'] ? values['redact-terms'].split(/[,;]+/) : []),
  ].map((s) => s.trim()).filter(Boolean);

  return {
    mode,
    text: values.text,
    file: values.file,
    redactTerms,
    allowOrgs: (values['allow-org'] || []).map((s) => s.trim()).filter(Boolean),
    allowDomains: (values['allow-domain'] || []).map((s) => s.trim()).filter(Boolean),
    scrub: values.scrub === true,
    strict: values.strict === true,
    json: values.json === true,
  };
}

/**
 * Entry point for `kb-check-pii`.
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
  if (args.error) { stderr.write(`kb-check-pii: ${args.error}\n${USAGE}\n`); return 2; }

  try {
    const raw = args.file ? read(args.file) : args.text;
    const result = scanAndScrubPii(raw, {
      mode: args.mode,
      redactTerms: args.redactTerms,
      allowOrgs: args.allowOrgs,
      allowDomains: args.allowDomains,
    });
    if (args.json) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (args.scrub) {
      stdout.write(`${result.sanitizedText}\n`);
    } else {
      stdout.write(
        `kb-check-pii: findings=${result.unredactedCount}, promptInjection=${result.promptInjectionHit}\n`
        + `${result.sanitizedText}\n`,
      );
    }
    if (args.strict && !result.ok) return 1;
    return 0;
  } catch (err) {
    stderr.write(`kb-check-pii: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
