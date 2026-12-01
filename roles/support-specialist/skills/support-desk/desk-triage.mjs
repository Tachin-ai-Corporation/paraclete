#!/usr/bin/env node
// roles/support-specialist/skills/support-desk/desk-triage.mjs: records AI triage metadata and
// triggers deterministic security policy evaluation for a ticket in paraclete-support-desk.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createSupportDeskClient } from '../../../../agent/providers/support-desk.mjs';

export const USAGE = 'Usage: desk-triage <ticket-id> --priority <low|medium|high|urgent> --category <cat> --summary "<text>" [--confidence <0..1>] [--policy-match "<ref>"] [--compliance-tags "<a,b>"] [--sensitivity <public|internal|confidential|restricted_pii_phi>] [--extracted \'<json>\'] [--suggest-auto-reply] [--url <https://...>] [--json]';

const PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);
const SENSITIVITIES = new Set(['public', 'internal', 'confidential', 'restricted_pii_phi']);

/**
 * Parses CLI arguments for `desk-triage`.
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
        priority: { type: 'string' },
        category: { type: 'string' },
        summary: { type: 'string' },
        confidence: { type: 'string' },
        'policy-match': { type: 'string' },
        'compliance-tags': { type: 'string' },
        sensitivity: { type: 'string' },
        extracted: { type: 'string' },
        'suggest-auto-reply': { type: 'boolean' },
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
  if (positionals.length !== 1) return { error: 'exactly one <ticket-id> is required' };
  const id = String(positionals[0] || '').trim();
  if (!id || id.includes('/')) return { error: `invalid ticket id '${positionals[0]}'` };

  const priority = String(values.priority || 'medium').trim().toLowerCase();
  if (!PRIORITIES.has(priority)) return { error: '--priority must be low, medium, high, or urgent' };
  const category = String(values.category || '').trim();
  if (!category) return { error: '--category <name> is required' };
  const summary = String(values.summary || '').trim();
  if (!summary) return { error: '--summary "<text>" is required' };

  let confidence = null;
  if (values.confidence !== undefined) {
    confidence = Number(values.confidence);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      return { error: '--confidence must be between 0 and 1' };
    }
  }
  const sensitivity = values.sensitivity ? String(values.sensitivity).trim().toLowerCase() : null;
  if (sensitivity && !SENSITIVITIES.has(sensitivity)) {
    return { error: '--sensitivity must be public, internal, confidential, or restricted_pii_phi' };
  }
  let extractedFields = null;
  if (values.extracted !== undefined) {
    try {
      extractedFields = JSON.parse(values.extracted);
      if (!extractedFields || typeof extractedFields !== 'object' || Array.isArray(extractedFields)) {
        return { error: '--extracted must be a JSON object' };
      }
    } catch {
      return { error: '--extracted must be valid JSON' };
    }
  }

  return {
    id,
    priority,
    category,
    summary,
    confidence,
    policyMatch: values['policy-match'] ? values['policy-match'].trim() : '',
    complianceTags: values['compliance-tags']
      ? values['compliance-tags'].split(',').map((s) => s.trim()).filter(Boolean)
      : [],
    sensitivity,
    extractedFields,
    suggestAutoReply: values['suggest-auto-reply'] === true,
    url: values.url || '',
    json: values.json === true,
  };
}

/**
 * Entry point for `desk-triage`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (msg, code = 1) => { stderr.write(`desk-triage: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createSupportDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });
    const data = await client.recordTriage(args.id, {
      priority: args.priority,
      category: args.category,
      summary: args.summary,
      ...(args.confidence !== null ? { confidence: args.confidence } : {}),
      ...(args.policyMatch ? { policyMatch: args.policyMatch } : {}),
      ...(args.complianceTags.length ? { complianceTags: args.complianceTags } : {}),
      ...(args.sensitivity ? { sensitivity: args.sensitivity } : {}),
      ...(args.extractedFields ? { extractedFields: args.extractedFields } : {}),
      suggestAutoReply: args.suggestAutoReply,
    });
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    stdout.write(`Recorded triage on ${args.id}: priority=${args.priority}, category=${args.category}.\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
