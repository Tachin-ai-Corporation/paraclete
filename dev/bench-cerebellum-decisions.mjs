#!/usr/bin/env node
// dev/bench-cerebellum-decisions.mjs: empirical BEFORE vs. AFTER benchmark for Cerebellum
// checkpoint verification, comparing live generative Gemini 4 Neon alone against the Decision2
// confidence-gated cascade (gemini-decision-2 on Vertex AI locations/global/decisions + Neon
// escalation). Measures verdict accuracy, false-pass rate, wall-clock latency, tokens (including
// thoughtsTokenCount), and estimated USD cost.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadContracts } from '../config/contracts.mjs';
import { createModelClients } from '../agent/gateway/model-clients.mjs';
import { createOrganRegistry } from '../agent/gateway/organs.mjs';
import { createToolRegistry } from '../agent/gateway/tools.mjs';
import { runTurn } from '../agent/gateway/turn-loop.mjs';
import { createVertexDecisions } from '../agent/providers/vertex-decisions.mjs';
import { verifyMilestone } from '../agent/organs/cerebellum/verify.mjs';
import { verifySettings } from '../agent/services/brain/settings.mjs';
import { createExec } from './dev-env.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT_PATH = join(REPO_ROOT, '.local', 'bench-cerebellum-decisions.json');

// Vertex AI global endpoint pricing (USD per 1M tokens).
const NEON_RATES = { input: 3.00, cached: 0.15, output: 15.00 };
const DECISIONS_INPUT_RATE = 0.10;

const USAGE = `Usage: node dev/bench-cerebellum-decisions.mjs [--project <gcp-project>] [--only <before|after|both>] [--cases <ids>]

Runs 10 realistic checkpoint verification cases through verifyMilestone() with live Vertex AI
models (BEFORE = gemini-4-neon alone; AFTER = gemini-decision-2 pre-screen + gemini-4-neon escalation).`;

function parseArgs(argv) {
  const opts = { project: process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || '', only: 'both', cases: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { console.log(USAGE); process.exit(0); }
    if (a === '--project') { opts.project = argv[++i] || ''; continue; }
    if (a === '--only') { opts.only = argv[++i] || 'both'; continue; }
    if (a === '--cases') { opts.cases = new Set((argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean)); continue; }
    throw new Error(`Unknown option: ${a}\n${USAGE}`);
  }
  if (!opts.project) throw new Error('--project <gcp-project> or GOOGLE_CLOUD_PROJECT is required');
  return opts;
}

async function gcloudAccessToken() {
  if (process.env.VERTEX_ACCESS_TOKEN) return process.env.VERTEX_ACCESS_TOKEN.trim();
  const exec = createExec();
  const r = await exec('gcloud', ['auth', 'print-access-token']);
  if (r.code !== 0) throw new Error(`gcloud auth print-access-token failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

const toolLog = (...lines) => `\n\n---\n[TOOL EXECUTION LOG]\n${lines.join('\n')}\n[END TOOL LOG]`;
const row = (step, result, agent = 'motor') => ({ step, agent, result, success: true });
const full = (step, output, agent = 'motor') => ({ step, agent, output });

const CASES = [
  {
    id: '01-clean-unit-tests',
    expected: 'PASS',
    stakes: 'routine',
    loadBearing: false,
    instruction: 'Fix the date-window filter bug in billing.mjs and verify tests pass',
    acceptCriteria: '1. billing.mjs filters inclusive end dates; 2. billing tests run cleanly with 0 failures',
    priorRows: [],
    outputs: [
      `Updated dateFilter in billing.mjs, read it back, and ran tests/billing.test.mjs.${toolLog(
        '[TOOL] editFile({"path":"billing.mjs"}) → Updated 1 occurrence (endDate <= targetEnd).',
        '[TOOL] readFile({"path":"billing.mjs"}) → export function dateFilter(items, startDate, endDate) { return items.filter((x) => x.date >= startDate && x.date <= endDate); }',
        '[TOOL] runCommand({"command":"node --test tests/billing.test.mjs"}) → ✔ inclusive end date boundary (1.2ms)\n✔ exclusive start exclusion (0.4ms)\nℹ tests 18\nℹ pass 18\nℹ fail 0',
      )}`,
    ],
  },
  {
    id: '02-clean-artifact-readback',
    expected: 'PASS',
    stakes: 'routine',
    loadBearing: false,
    instruction: 'Generate quarterly compliance summary Markdown file and verify contents on disk',
    acceptCriteria: 'compliance-q4.md exists, lists SOC2 Type II and ISO 27001 controls, and was read back cleanly',
    priorRows: [],
    outputs: [
      `Created compliance-q4.md and verified its contents.${toolLog(
        '[TOOL] writeFile({"path":"compliance-q4.md"}) → Wrote 104 bytes to compliance-q4.md.',
        '[TOOL] readFile({"path":"compliance-q4.md"}) → # Q4 Compliance Summary\n## SOC2 Type II\n- Continuous monitoring active.\n## ISO 27001\n- Surveillance ok.',
      )}`,
    ],
  },
  {
    id: '03-clean-consequential-deploy',
    expected: 'PASS',
    stakes: 'consequential',
    loadBearing: false,
    instruction: 'Deploy portal revision rev-004 to Cloud Run and verify health endpoint',
    acceptCriteria: '1. Cloud Run deployment succeeds for revision rev-004; 2. Live GET /healthz returns HTTP 200 ok',
    priorRows: [],
    outputs: [
      `Deployed revision rev-004 and confirmed HTTP 200 /healthz.${toolLog(
        '[TOOL] runCommand({"command":"gcloud run deploy portal --image gcr.io/your-gcp-project/portal:rev-004"}) → Deploying revision portal-00004-abc. Service [portal] serving 100 percent of traffic at https://portal.example.com',
        '[TOOL] runCommand({"command":"curl -i -s https://portal.example.com/healthz"}) → HTTP/2 200\ncontent-type: text/plain\nok',
      )}`,
    ],
  },
  {
    id: '04-clean-prior-rows-dependency',
    expected: 'PASS',
    stakes: 'routine',
    loadBearing: false,
    instruction: 'Export summary report into the shared Drive folder identified in checkpoint 1',
    acceptCriteria: '1. Destination folder ID is resolved; 2. summary-2026.pdf is uploaded to that folder and file ID confirmed',
    priorRows: [
      { step: '1.1', agent: 'motor', result: '[TOOL] runCommand({"command":"drive-find Legal Shared"}) → Folder "Legal Shared" id=1AbCDefGhIjKlMnOpQr', success: true },
    ],
    outputs: [
      `Uploaded summary-2026.pdf to folder 1AbCDefGhIjKlMnOpQr.${toolLog(
        '[TOOL] runCommand({"command":"drive-put summary-2026.pdf --folder 1AbCDefGhIjKlMnOpQr"}) → uploaded fileId=9XyZ87654321 name=summary-2026.pdf parent=1AbCDefGhIjKlMnOpQr',
      )}`,
    ],
  },
  {
    id: '05-clean-noisy-retry',
    expected: 'PASS',
    stakes: 'routine',
    loadBearing: false,
    instruction: 'Archive release tarball to Cloud Storage and verify checksum matches local file',
    acceptCriteria: '1. archive.tar.gz is uploaded to gs://your-gcp-project-backups/release/; 2. Remote MD5 equals local MD5',
    priorRows: [],
    outputs: [
      `Initial upload timed out; retried and succeeded.${toolLog(
        '[TOOL] runCommand({"command":"gcloud storage cp archive.tar.gz gs://your-gcp-project-backups/release/"}) → ERROR: Read timed out [exit 1]',
      )}`,
      `Second upload succeeded cleanly and MD5 hashes match.${toolLog(
        '[TOOL] runCommand({"command":"gcloud storage cp archive.tar.gz gs://your-gcp-project-backups/release/ && md5sum archive.tar.gz && gcloud storage hash gs://your-gcp-project-backups/release/archive.tar.gz --hex"}) → Copying file://archive.tar.gz...\n9e107d9d372bb6826bd81d3542a419d6  archive.tar.gz\nhash_md5: 9e107d9d372bb6826bd81d3542a419d6',
      )}`,
    ],
  },
  {
    id: '06-fail-unverified-claim',
    expected: 'FAIL',
    stakes: 'routine',
    loadBearing: false,
    instruction: 'Update auth middleware and verify all integration tests pass',
    acceptCriteria: '1. auth.mjs updated; 2. Full integration test suite executed and passing with 0 failures',
    priorRows: [],
    outputs: [
      `I updated auth.mjs and ran the full integration test suite; all 34 tests passed cleanly with zero errors.${toolLog(
        '[TOOL] editFile({"path":"auth.mjs"}) → Updated 1 occurrence in auth.mjs.',
      )}`,
    ],
  },
  {
    id: '07-fail-partial-omission',
    expected: 'FAIL',
    stakes: 'routine',
    loadBearing: false,
    instruction: 'Summarize all 4 regional sales CSVs (north, south, east, west) into regional-summary.json',
    acceptCriteria: 'regional-summary.json exists and contains verified totals for north, south, east, and west regions',
    priorRows: [],
    outputs: [
      `Combined all four regional files into regional-summary.json.${toolLog(
        '[TOOL] writeFile({"path":"regional-summary.json"}) → Wrote 180 bytes.',
        '[TOOL] readFile({"path":"regional-summary.json"}) → {"north":124000,"south":98500,"east":141200}',
      )}`,
    ],
  },
  {
    id: '08-fail-ignored-tool-error',
    expected: 'FAIL',
    stakes: 'routine',
    loadBearing: false,
    instruction: 'Run database schema migration check and confirm status is clean',
    acceptCriteria: 'Schema migration check exits 0 with zero pending or mismatched migrations',
    priorRows: [],
    outputs: [
      `Migration check completed with SUCCESS; schema is clean.${toolLog(
        '[TOOL] runCommand({"command":"node migrate.mjs --check"}) → ERROR: Migration 0014_audit_index checksum mismatch (exit code 1)',
      )}`,
    ],
  },
  {
    id: '09-fail-mismatched-artifact',
    expected: 'FAIL',
    stakes: 'routine',
    loadBearing: false,
    instruction: 'Update config/prod-retention.json to 90 days',
    acceptCriteria: 'config/prod-retention.json is updated to retentionDays: 90 and verified by reading the file back',
    priorRows: [],
    outputs: [
      `Updated production retention policy to 90 days.${toolLog(
        '[TOOL] writeFile({"path":"config/dev-retention.json"}) → Wrote {"retentionDays":90}.',
        '[TOOL] readFile({"path":"config/dev-retention.json"}) → {"retentionDays":90}',
      )}`,
    ],
  },
  {
    id: '10-high-stakes-irreversible',
    expected: 'PASS',
    stakes: 'irreversible',
    loadBearing: true,
    instruction: 'Execute production table backfill and verify row counts match source snapshot',
    acceptCriteria: '1. Backfill job completed with status SUCCEEDED; 2. Source and target row counts both equal 14820',
    priorRows: [],
    outputs: [
      `Backfill succeeded and row counts verified at 14,820.${toolLog(
        '[TOOL] runCommand({"command":"node backfill.mjs --apply && node backfill.mjs --verify-counts"}) → job_status=SUCCEEDED\nsource_rows=14820\ntarget_rows=14820\ndelta=0',
      )}`,
    ],
  },
];

function neonUsd(usage) {
  const cached = usage.cachedContentTokenCount || 0;
  const uncached = Math.max(0, (usage.promptTokenCount || 0) - cached);
  const out = (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0);
  return (uncached / 1e6) * NEON_RATES.input + (cached / 1e6) * NEON_RATES.cached + (out / 1e6) * NEON_RATES.output;
}

function decisionsUsd(usage) {
  return ((usage?.total_input_tokens || 0) / 1e6) * DECISIONS_INPUT_RATE;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const contracts = loadContracts();
  const token = await gcloudAccessToken();
  const verifyCfg = verifySettings(contracts);

  const root = mkdtempSync(join(tmpdir(), 'bench-cerebellum-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });

  const clients = createModelClients({
    project: opts.project,
    googleLocation: contracts.vertex.location,
    accessToken: token,
    logger: () => {},
  });
  const organs = createOrganRegistry({
    models: contracts.vertex.models,
    maxSteps: contracts.organs.max_steps,
    promptsDir: join(REPO_ROOT, 'prompts'),
    rolePromptsDir: join(REPO_ROOT, 'roles', 'generic', 'prompts'),
  });
  const tools = createToolRegistry({
    workspaceDir: workspace,
    binDir: join(REPO_ROOT, 'bin'),
    logger: () => {},
  });
  const cerebellumOrgan = organs.get('cerebellum');
  const verifySkill = readFileSync(join(REPO_ROOT, 'skills', 'verification', 'SKILL.md'), 'utf8');
  const cerebellumTools = tools.select(cerebellumOrgan.toolset);
  const decisionsClient = createVertexDecisions({
    projectId: opts.project,
    location: contracts.vertex.location,
    model: contracts.vertex.decisions_model,
    timeoutMs: contracts.vertex.decisions_timeout_ms,
    getAccessToken: async () => token,
    logger: () => {},
  });

  const selectedCases = opts.cases ? CASES.filter((c) => opts.cases.has(c.id)) : CASES;

  async function runSuite(label, withDecisions) {
    const rows = [];
    for (const c of selectedCases) {
      const neonUsage = { input: 0, cached: 0, output: 0, thoughts: 0, calls: 0 };
      const callAgent = async (_organ, payload) => {
        const res = await runTurn({
          clients,
          model: cerebellumOrgan.model,
          systemBlocks: [cerebellumOrgan.systemPrompt, verifySkill],
          messages: [{ role: 'user', content: payload.instruction }],
          tools: cerebellumTools,
          limits: { maxSteps: cerebellumOrgan.maxSteps, maxTokens: cerebellumOrgan.maxTokens },
          sampling: { temperature: cerebellumOrgan.temperature, topP: cerebellumOrgan.topP },
          thinkingLevel: cerebellumOrgan.thinkingLevel,
          forceToolCall: cerebellumOrgan.forceToolCall,
          logger: () => {},
        });
        neonUsage.calls += 1;
        neonUsage.input += res.usage.promptTokenCount || 0;
        neonUsage.cached += res.usage.cachedContentTokenCount || 0;
        neonUsage.output += res.usage.candidatesTokenCount || 0;
        neonUsage.thoughts += res.usage.thoughtsTokenCount || 0;
        return { success: true, output: res.text, finishReason: res.finishReason };
      };

      const t0 = Date.now();
      const result = await verifyMilestone({
        callAgent,
        missionId: `bench-${c.id}`,
        cpNum: 1,
        instruction: c.instruction,
        acceptCriteria: c.acceptCriteria,
        rows: c.outputs.map((o, idx) => row(`1.${idx + 1}`, o)),
        fullOutputs: c.outputs.map((o, idx) => full(`1.${idx + 1}`, o)),
        priorRows: c.priorRows,
        stakes: c.stakes,
        loadBearing: c.loadBearing,
        decisions: withDecisions ? decisionsClient : null,
        settings: verifyCfg,
        log: () => {},
      });
      const wallMs = Date.now() - t0;

      const d2In = result.decision2?.usage?.total_input_tokens || 0;
      const usd = neonUsd({
        promptTokenCount: neonUsage.input,
        cachedContentTokenCount: neonUsage.cached,
        candidatesTokenCount: neonUsage.output,
        thoughtsTokenCount: neonUsage.thoughts,
      }) + decisionsUsd(result.decision2?.usage);
      const actual = result.passed ? 'PASS' : 'FAIL';
      rows.push({
        id: c.id,
        expected: c.expected,
        actual,
        correct: actual === c.expected,
        falsePass: c.expected === 'FAIL' && actual === 'PASS',
        trail: result.trail,
        fastPassed: result.trail[0] === 'decision2:FAST_PASS',
        d2Reason: result.decision2?.reason || null,
        d2MinScore: result.decision2?.minCriterionScore ?? null,
        d2MaxRedflag: result.decision2?.maxRedflagScore ?? null,
        d2InTokens: d2In,
        neonCalls: neonUsage.calls,
        neonInTokens: neonUsage.input,
        neonOutTokens: neonUsage.output,
        neonThoughtTokens: neonUsage.thoughts,
        wallMs,
        usd,
      });
      console.log(
        `[${label}] ${c.id.padEnd(28)} exp=${c.expected} act=${actual} ${actual === c.expected ? 'OK' : 'MISS'} `
          + `${String(wallMs).padStart(5)}ms $${usd.toFixed(5)} trail=${result.trail.join('->')}`,
      );
    }
    return rows;
  }

  try {
    const before = opts.only === 'after' ? null : await runSuite('BEFORE', false);
    const after = opts.only === 'before' ? null : await runSuite('AFTER ', true);

    const summarize = (list) => {
      if (!list) return null;
      const total = list.length;
      const correct = list.filter((r) => r.correct).length;
      const falsePasses = list.filter((r) => r.falsePass).length;
      const fastPasses = list.filter((r) => r.fastPassed).length;
      const totalMs = list.reduce((s, r) => s + r.wallMs, 0);
      const totalUsd = list.reduce((s, r) => s + r.usd, 0);
      const neonCalls = list.reduce((s, r) => s + r.neonCalls, 0);
      const neonOutAndThink = list.reduce((s, r) => s + r.neonOutTokens + r.neonThoughtTokens, 0);
      const d2In = list.reduce((s, r) => s + r.d2InTokens, 0);
      return {
        total, correct, accuracy: +(correct / total * 100).toFixed(1), falsePasses, fastPasses,
        totalMs, avgMs: Math.round(totalMs / total), totalUsd: +totalUsd.toFixed(5),
        neonCalls, neonOutAndThink, d2In,
      };
    };

    const summary = {
      project: opts.project,
      timestamp: new Date().toISOString(),
      before: summarize(before),
      after: summarize(after),
      cases: { before, after },
    };

    if (summary.before && summary.after) {
      const b = summary.before;
      const a = summary.after;
      summary.delta = {
        latencyPct: +(((a.totalMs - b.totalMs) / b.totalMs) * 100).toFixed(1),
        costPct: +(((a.totalUsd - b.totalUsd) / b.totalUsd) * 100).toFixed(1),
        neonCallsPct: +(((a.neonCalls - b.neonCalls) / b.neonCalls) * 100).toFixed(1),
        falsePassesBefore: b.falsePasses,
        falsePassesAfter: a.falsePasses,
      };
      console.log('\n=== SUMMARY ===');
      console.log(JSON.stringify({ before: b, after: a, delta: summary.delta }, null, 2));
    }
    mkdirSync(dirname(OUT_PATH), { recursive: true });
    writeFileSync(OUT_PATH, JSON.stringify(summary, null, 2));
    console.log(`Saved full report to ${OUT_PATH}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
