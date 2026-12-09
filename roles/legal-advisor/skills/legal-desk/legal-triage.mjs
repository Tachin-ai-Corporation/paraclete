#!/usr/bin/env node
// roles/legal-advisor/skills/legal-desk/legal-triage.mjs: records structured legal intake triage,
// risk severity, playbook alignment, missing exhibits, and questions for counsel on a matter in
// paraclete-legal-desk.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { createLegalDeskClient } from '../../../../agent/providers/legal-desk.mjs';

export const USAGE = 'Usage: legal-triage <matter-id> --matter-type <msa|nda|dpa|vendor|dsar|subpoena|litigation_hold|corporate|employment|ip|advisory> --priority <low|medium|high|urgent> --risk <low|medium|high|critical> --summary "<text>" [--playbook-status <aligned|deviations_found|escalate_counsel|incomplete_exhibits>] [--missing-exhibits "<list>"] [--compliance-tags "<a,b>"] [--sensitivity <internal|confidential|privileged_confidential|restricted_pii>] [--questions-json \'<json>\' | --questions-file <path>] [--extracted \'<json>\'] [--suggest-auto-receipt] [--url <https://...>] [--json]';

const MATTER_TYPES = new Set([
  'msa', 'nda', 'dpa', 'vendor', 'dsar', 'subpoena', 'litigation_hold', 'corporate', 'employment', 'ip', 'advisory',
]);
const PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);
const RISKS = new Set(['low', 'medium', 'high', 'critical']);
const PLAYBOOK_STATUSES = new Set(['aligned', 'deviations_found', 'escalate_counsel', 'incomplete_exhibits']);
const SENSITIVITIES = new Set(['internal', 'confidential', 'privileged_confidential', 'restricted_pii']);

/**
 * Parses CLI arguments for `legal-triage`.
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
        'matter-type': { type: 'string' },
        priority: { type: 'string' },
        risk: { type: 'string' },
        summary: { type: 'string' },
        'playbook-status': { type: 'string' },
        'missing-exhibits': { type: 'string' },
        'compliance-tags': { type: 'string' },
        sensitivity: { type: 'string' },
        'questions-json': { type: 'string' },
        'questions-file': { type: 'string' },
        extracted: { type: 'string' },
        'suggest-auto-receipt': { type: 'boolean' },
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
  if (positionals.length !== 1) return { error: 'exactly one <matter-id> is required' };
  const id = String(positionals[0] || '').trim();
  if (!id || id.includes('/')) return { error: `invalid matter id '${positionals[0]}'` };

  const matterType = String(values['matter-type'] || '').trim().toLowerCase();
  if (!MATTER_TYPES.has(matterType)) return { error: `--matter-type must be one of ${[...MATTER_TYPES].join(', ')}` };
  const priority = String(values.priority || 'medium').trim().toLowerCase();
  if (!PRIORITIES.has(priority)) return { error: '--priority must be low, medium, high, or urgent' };
  const risk = String(values.risk || 'medium').trim().toLowerCase();
  if (!RISKS.has(risk)) return { error: '--risk must be low, medium, high, or critical' };
  const summary = String(values.summary || '').trim();
  if (!summary) return { error: '--summary "<text>" is required' };

  const playbookStatus = values['playbook-status'] ? String(values['playbook-status']).trim().toLowerCase() : null;
  if (playbookStatus && !PLAYBOOK_STATUSES.has(playbookStatus)) {
    return { error: `--playbook-status must be one of ${[...PLAYBOOK_STATUSES].join(', ')}` };
  }
  const sensitivity = values.sensitivity ? String(values.sensitivity).trim().toLowerCase() : null;
  if (sensitivity && !SENSITIVITIES.has(sensitivity)) {
    return { error: `--sensitivity must be one of ${[...SENSITIVITIES].join(', ')}` };
  }
  if (values['questions-json'] !== undefined && values['questions-file'] !== undefined) {
    return { error: 'use either --questions-json or --questions-file, not both' };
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
    matterType,
    priority,
    risk,
    summary,
    playbookStatus,
    missingExhibits: values['missing-exhibits']
      ? values['missing-exhibits'].split(',').map((s) => s.trim()).filter(Boolean)
      : [],
    complianceTags: values['compliance-tags']
      ? values['compliance-tags'].split(',').map((s) => s.trim()).filter(Boolean)
      : [],
    sensitivity,
    questionsJson: values['questions-json'],
    questionsFile: values['questions-file'],
    extractedFields,
    suggestAutoReceipt: values['suggest-auto-receipt'] === true,
    url: values.url || '',
    json: values.json === true,
  };
}

/**
 * Entry point for `legal-triage`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const read = deps.readFile || ((p) => readFileSync(p, 'utf8'));
  const fail = (msg, code = 1) => { stderr.write(`legal-triage: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    let questionsForCounsel = null;
    if (args.questionsJson !== undefined || args.questionsFile !== undefined) {
      const raw = args.questionsFile ? read(args.questionsFile) : args.questionsJson;
      questionsForCounsel = JSON.parse(raw);
      if (!Array.isArray(questionsForCounsel)) return fail('questions must be a JSON array', 2);
    }

    const runtime = deps.runtime || (!deps.client && !args.url ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createLegalDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });
    const data = await client.recordTriage(args.id, {
      matterType: args.matterType,
      priority: args.priority,
      riskLevel: args.risk,
      summary: args.summary,
      ...(args.playbookStatus ? { playbookStatus: args.playbookStatus } : {}),
      ...(args.missingExhibits.length ? { missingExhibits: args.missingExhibits } : {}),
      ...(args.complianceTags.length ? { complianceTags: args.complianceTags } : {}),
      ...(args.sensitivity ? { sensitivity: args.sensitivity } : {}),
      ...(questionsForCounsel ? { questionsForCounsel } : {}),
      ...(args.extractedFields ? { extractedFields: args.extractedFields } : {}),
      suggestAutoReceipt: args.suggestAutoReceipt,
    });
    if (args.json) { stdout.write(`${JSON.stringify(data, null, 2)}\n`); return 0; }
    stdout.write(`Recorded legal triage on ${args.id}: type=${args.matterType}, priority=${args.priority}, risk=${args.risk}.\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
