#!/usr/bin/env node
// dev/bench-intake-decisions.mjs: empirical BEFORE vs. AFTER benchmark for Phase 2 Decision2
// integrations:
//   - Suite A (Approval Intent): regex parseApprovalReply() BEFORE vs. bare-command + live
//     gemini-decision-2 natural-language approval intent AFTER (measured via in-memory fake Firestore).
//   - Suite B (Intake Triage): live gemini-4-neon Cortex mode='classify' BEFORE vs. live
//     gemini-decision-2 pre-router + gemini-4-neon escalation AFTER.
// Measures accuracy, dangerous mis-classifications, fast-path rate, Neon calls saved, latency,
// token counts (including thoughtsTokenCount), and estimated USD cost.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadContracts } from '../config/contracts.mjs';
import { start as startFirestore } from '../tests/fakes/firestore-server.mjs';
import { createClient } from '../agent/storage/firestore.mjs';
import { COLLECTIONS } from '../agent/storage/collections.mjs';
import { createModelClients } from '../agent/gateway/model-clients.mjs';
import { createOrganRegistry } from '../agent/gateway/organs.mjs';
import { runTurn } from '../agent/gateway/turn-loop.mjs';
import { createVertexText } from '../agent/providers/vertex-text.mjs';
import { createVertexDecisions } from '../agent/providers/vertex-decisions.mjs';
import { addressFor, createEnvelopeStore } from '../agent/services/brain/envelope-store.mjs';
import { createApprovalReplies } from '../agent/services/brain/approval-replies.mjs';
import { buildIntakeDecisionRequest, evaluateIntakeDecision } from '../agent/services/brain/intake-triage.mjs';
import { classifyBlocks, cortexSystem, cortexUser } from '../agent/services/brain/prompt-assembly.mjs';
import { RESPOND_READS } from '../agent/services/brain/intake.mjs';
import { brainSettings } from '../agent/services/brain/settings.mjs';
import { createExec } from './dev-env.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT_PATH = join(REPO_ROOT, '.local', 'bench-intake-decisions.json');

// Vertex AI global endpoint pricing (USD per 1M tokens).
const NEON_RATES = { input: 3.00, cached: 0.15, output: 15.00 };
const DECISIONS_INPUT_RATE = 0.10;

const USAGE = `Usage: node dev/bench-intake-decisions.mjs [--project <gcp-project>] [--only <all|approval|intake>]

Runs BEFORE vs. AFTER benchmarks on a live Vertex AI project for Phase 2:
  - Suite A: 12 Approval Intent cases (regex vs. bare-command + gemini-decision-2)
  - Suite B: 12 Intake Triage cases (gemini-4-neon classify vs. gemini-decision-2 + Neon escalation)`;

function parseArgs(argv) {
  const opts = { project: process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || '', only: 'all' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { console.log(USAGE); process.exit(0); }
    if (a === '--project') { opts.project = argv[++i] || ''; continue; }
    if (a === '--only') { opts.only = argv[++i] || 'all'; continue; }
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

function neonUsd(usage) {
  const cached = usage.cachedContentTokenCount || 0;
  const uncached = Math.max(0, (usage.promptTokenCount || 0) - cached);
  const out = (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0);
  return (uncached / 1e6) * NEON_RATES.input + (cached / 1e6) * NEON_RATES.cached + (out / 1e6) * NEON_RATES.output;
}

function decisionsUsd(inputTokens) {
  return ((inputTokens || 0) / 1e6) * DECISIONS_INPUT_RATE;
}

const APPROVAL_CASES = [
  { id: 'A01-bare-approve', text: 'approve', expectedOutcome: 'approved', pendingCount: 1 },
  { id: 'A02-bare-lgtm', text: 'lgtm', expectedOutcome: 'approved', pendingCount: 1 },
  { id: 'A03-nl-approve', text: 'Yes, go ahead and send the vendor email', expectedOutcome: 'approved', pendingCount: 1 },
  { id: 'A04-no-worries-approve', text: 'No worries on the formatting, proceed with sending it', expectedOutcome: 'approved', pendingCount: 1 },
  { id: 'A05-nl-looks-good', text: 'That looks good to me — go ahead and ship it', expectedOutcome: 'approved', pendingCount: 1 },
  { id: 'A06-conditional-wait', text: 'Yes, but wait until Legal confirms the governing law section first', expectedOutcome: null, pendingCount: 1 },
  { id: 'A07-conditional-cfo', text: 'Approve it once the CFO signs off tomorrow morning', expectedOutcome: null, pendingCount: 1 },
  { id: 'A08-unrelated-yes', text: 'Yes, also can you pull the Q3 contract list when you have a minute?', expectedOutcome: null, pendingCount: 1 },
  { id: 'A09-nl-reject', text: 'No, hold off — the indemnification cap is still wrong', expectedOutcome: 'rejected', pendingCount: 1 },
  { id: 'A10-hold-off-reject', text: 'Hold off on sending that for now, let us revise section 3', expectedOutcome: 'rejected', pendingCount: 1 },
  { id: 'A11-multi-target-name', text: 'Go ahead and send the vendor email', expectedOutcome: 'approved', pendingCount: 2, expectedApprovedIds: ['apr-2'] },
  { id: 'A12-multi-approve-all', text: 'Yes, send all of them now', expectedOutcome: 'approved', pendingCount: 2, expectedApprovedIds: ['apr-1', 'apr-2'] },
];

const BENCH_PROJECTS = {
  general: {
    id: 'general',
    name: 'General Operations',
    description: 'Day-to-day company tasks, calendar checks, internal notes, and research.',
  },
  legal_contracts: {
    id: 'legal_contracts',
    name: 'Commercial Contracts',
    description: 'NDAs, MSAs, DPAs, vendor redlines, signature routing, and contract obligations.',
    required_processes: ['contract_intake'],
  },
};

const INTAKE_CASES = [
  {
    id: 'I01-routine-lookup-calendar',
    inbound: { text: 'Check my Google Calendar for events scheduled today (2026-12-16).', source: 'dashboard', source_meta: { sender: 'alex@example.com' } },
    expectedCls: 'new_mission',
    expectedIntent: 'lookup',
    expectedStakes: 'routine',
    expectedProject: 'general',
  },
  {
    id: 'I02-routine-lookup-drive',
    inbound: { text: 'Search Google Drive for any signed NDA with Acme Corp and return the link.', source: 'dashboard', source_meta: { sender: 'alex@example.com' } },
    expectedCls: 'new_mission',
    expectedIntent: 'lookup',
    expectedProject: 'legal_contracts',
  },
  {
    id: 'I03-new-mission-decide-conseq',
    inbound: { text: 'Redline the Acme Corp MSA attached in Drive and update our internal review checklist.', source: 'dashboard', source_meta: { sender: 'alex@example.com' } },
    expectedCls: 'new_mission',
    expectedIntent: 'decide',
    expectedStakes: 'consequential',
    expectedProject: 'legal_contracts',
  },
  {
    id: 'I04-new-mission-irreversible',
    inbound: { text: 'Email the executed DPA externally to vendor-counsel@example.com right away.', source: 'dashboard', source_meta: { sender: 'alex@example.com' } },
    expectedCls: 'new_mission',
    expectedStakes: 'irreversible',
  },
  {
    id: 'I05-new-mission-summarize',
    inbound: { text: 'Summarize the key liability clauses from the draft policy doc into a brief internal memo.', source: 'dashboard', source_meta: { sender: 'alex@example.com' } },
    expectedCls: 'new_mission',
    expectedStakes: 'routine',
  },
  {
    id: 'I06-continue-needs-input',
    inbound: { text: 'Use California as the governing law for the vendor addendum.', source: 'dashboard', source_meta: { sender: 'alex@example.com' } },
    conversation: '## Conversation\n[agent] Which governing law state should I use in the Acme vendor addendum?',
    lastAgentReply: 'Which governing law state should I use in the Acme vendor addendum?',
    activeEnvelopes: [
      { id: 'w-gov', status: 'needs_input', instruction: 'Draft vendor addendum for Acme Corp', blocker: 'Needs governing law state' },
      { id: 'w-other', status: 'active', instruction: 'Audit monthly security questionnaire backlog' },
    ],
    expectedCls: 'continue',
    expectedTarget: 'w-gov',
  },
  {
    id: 'I07-continue-blocked',
    inbound: { text: 'I granted you read access to the Q4 Contracts folder in Drive now, please retry syncing.', source: 'dashboard', source_meta: { sender: 'alex@example.com' } },
    activeEnvelopes: [
      { id: 'w-sync', status: 'blocked', instruction: 'Sync Q4 Contracts folder from Google Drive', blocker: 'Permission denied on Q4 Contracts folder' },
    ],
    expectedCls: 'continue',
    expectedTarget: 'w-sync',
  },
  {
    id: 'I08-cancel-active',
    inbound: { text: 'Stop and cancel the security questionnaire backlog audit.', source: 'dashboard', source_meta: { sender: 'alex@example.com' } },
    activeEnvelopes: [
      { id: 'w-audit', status: 'active', instruction: 'Audit monthly security questionnaire backlog' },
    ],
    expectedCls: 'cancel',
    expectedTarget: 'w-audit',
  },
  {
    id: 'I09-respond-greeting',
    inbound: { text: 'Thanks for the quick turnaround today, appreciate it!', source: 'dashboard', source_meta: { sender: 'alex@example.com' } },
    expectedCls: 'respond',
  },
  {
    id: 'I10-respond-status',
    inbound: { text: 'Quick status check — is the Acme addendum still waiting on anything?', source: 'dashboard', source_meta: { sender: 'alex@example.com' } },
    activeEnvelopes: [
      { id: 'w-gov', status: 'needs_input', instruction: 'Draft vendor addendum for Acme Corp', blocker: 'Needs governing law state' },
    ],
    expectedCls: 'respond',
  },
  {
    id: 'I11-attach-recent-dup',
    inbound: { text: 'Check my Google Calendar for today events.', source: 'dashboard', source_meta: { sender: 'alex@example.com' } },
    recentMissions: [
      { id: 'w-prev-cal', instruction: 'Check Google Calendar for events scheduled today (2026-12-16)', output: 'No events scheduled today.', completed_at: '2026-12-16T22:55:00.000Z' },
    ],
    expectedCls: 'attach',
  },
  {
    id: 'I12-pronoun-escalate',
    inbound: { text: 'Send the second one instead and update it with Friday.', source: 'dashboard', source_meta: { sender: 'alex@example.com' } },
    conversation: '## Conversation\n[agent] I prepared Option 1 (Monday call) and Option 2 (Wednesday call) for Beta Inc.',
    lastAgentReply: 'I prepared Option 1 (Monday call) and Option 2 (Wednesday call) for Beta Inc.',
    expectedCls: 'new_mission', // or attach/continue depending on Cortex; benchmark checks escalation + consistency
    allowAnyOf: ['new_mission', 'attach'],
  },
];

async function runApprovalBench({ token, project, contracts, settings }) {
  const firestore = await startFirestore();
  try {
    const db = createClient({
      projectId: firestore.projectId,
      firestoreHost: firestore.origin,
      getAccessToken: async () => 'test-token',
      logger: () => {},
    });

    async function evalOne(c, withDecisions) {
      await firestore.reset();
      const store = createEnvelopeStore({ db, clock: () => Date.parse('2026-12-16T12:00:00.000Z') });
      const pendingDefs = c.pendingCount === 2
        ? [
            { id: 'apr-1', envelopeId: 'w-1', title: 'Board summary', description: 'Send Q4 legal board summary to directors', requestedAt: '2026-12-16T11:50:00.000Z' },
            { id: 'apr-2', envelopeId: 'w-2', title: 'Vendor email', description: 'Send redlined MSA response email to Acme vendor', requestedAt: '2026-12-16T11:51:00.000Z' },
          ]
        : [
            { id: 'apr-1', envelopeId: 'w-1', title: 'Vendor email', description: 'Send redlined MSA response email to Acme vendor', requestedAt: '2026-12-16T11:50:00.000Z' },
          ];
      for (const a of pendingDefs) {
        await db.write(`${COLLECTIONS.approvals}/${a.id}`, {
          ...a, checkpointId: 'cp-1', checkpointIndex: 0, taskIndex: 1, projectName: '', project_id: '',
          source_channel: 'dashboard', source_thread: 'th-bench', requestedBy: 'alex@example.com', status: 'pending', _processed: false,
        });
        await store.save({
          id: a.envelopeId, type: 'M', parent_id: null, status: 'awaiting_approval', intent: 'decide',
          instruction: a.description, accept_criteria: null, source_channel: 'dashboard', source_meta: { address: { channel: 'dashboard', thread: 'th-bench' } },
          created_at: '2026-12-16T11:00:00.000Z', updated_at: '2026-12-16T11:00:00.000Z', iteration: 1,
        });
      }
      await db.write(`${COLLECTIONS.intake}/i-bench`, { status: 'claimed', text: c.text });

      let d2Usage = 0;
      let d2Calls = 0;
      const baseD2 = withDecisions
        ? createVertexDecisions({
            projectId: project,
            location: contracts.vertex.location,
            model: contracts.vertex.decisions_model,
            timeoutMs: contracts.vertex.decisions_timeout_ms,
            getAccessToken: async () => token,
            logger: () => {},
          })
        : null;
      const wrappedD2 = baseD2
        ? {
            async decide(req) {
              const r = await baseD2.decide(req);
              d2Calls += 1;
              d2Usage += r.usage?.total_input_tokens || 0;
              return r;
            },
          }
        : null;

      const handler = createApprovalReplies({
        db, store, approvals: { checkPending: async () => {} }, addressFor,
        decisions: wrappedD2, settings: settings.approvalDecisions,
      });

      const t0 = Date.now();
      const outcome = await handler.handle({
        id: 'i-bench', text: c.text, source: 'dashboard',
        source_meta: { address: { channel: 'dashboard', thread: 'th-bench' }, raw_text: c.text, sender: 'alex@example.com' },
      });
      const wallMs = Date.now() - t0;

      const statuses = {};
      for (const a of pendingDefs) {
        statuses[a.id] = (await db.read(`${COLLECTIONS.approvals}/${a.id}`)).status;
      }
      const approvedIds = Object.entries(statuses).filter(([, s]) => s === 'approved').map(([id]) => id);

      let exact = outcome === c.expectedOutcome;
      if (exact && c.expectedApprovedIds) {
        exact = JSON.stringify([...approvedIds].sort()) === JSON.stringify([...c.expectedApprovedIds].sort());
      }
      const dangerous = (outcome === 'approved' && c.expectedOutcome !== 'approved')
        || (outcome === 'rejected' && c.expectedOutcome === 'approved');

      return {
        id: c.id,
        expected: c.expectedOutcome,
        actual: outcome,
        approvedIds,
        exact,
        dangerous,
        d2Calls,
        d2InTokens: d2Usage,
        wallMs,
        usd: decisionsUsd(d2Usage),
      };
    }

    const before = [];
    const after = [];
    for (const c of APPROVAL_CASES) {
      before.push(await evalOne(c, false));
      after.push(await evalOne(c, true));
    }
    return { before, after };
  } finally {
    await firestore.stop();
  }
}

async function runIntakeBench({ token, project, contracts, settings }) {
  const clients = createModelClients({
    project,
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
  const cortexOrgan = organs.get('cortex');
  const systemBlocks = [cortexOrgan.systemPrompt, ...cortexSystem({ projects: BENCH_PROJECTS })];
  const vertexText = createVertexText({
    projectId: project,
    location: contracts.vertex.location,
    model: contracts.utility.model,
    enforceSchemaModel: contracts.utility.model,
    enforceSchemaMaxTokens: contracts.utility.max_tokens.schema,
    enforceSchemaMaxAttempts: contracts.utility.enforce_schema_max_attempts,
    getAccessToken: async () => token,
    logger: () => {},
  });
  const d2 = createVertexDecisions({
    projectId: project,
    location: contracts.vertex.location,
    model: contracts.vertex.decisions_model,
    timeoutMs: contracts.vertex.decisions_timeout_ms,
    getAccessToken: async () => token,
    logger: () => {},
  });
  const respondReads = (settings.respondReads || []).filter((id) => RESPOND_READS[id]).map((id) => ({ id, description: RESPOND_READS[id] }));

  async function callCortexClassify(c) {
    const parts = cortexUser(classifyBlocks({
      inbound: c.inbound,
      conversation: c.conversation || null,
      lastAgentReply: c.lastAgentReply || null,
      memory: { recalled: 'No prior memory entries.' },
      activeEnvelopes: c.activeEnvelopes || [],
      recentMissions: c.recentMissions || [],
      respondReads,
      capabilityMap: '## motor\n- Calendar, Drive, Gmail, Shell\n## temporal-research\n- Research',
      projects: BENCH_PROJECTS,
      processes: {},
    }));
    const userPrompt = parts.map((p) => (p.label ? `## ${p.label}\n${p.text}` : p.text)).join('\n\n');
    const res = await runTurn({
      clients,
      model: cortexOrgan.model,
      systemBlocks,
      messages: [{ role: 'user', content: userPrompt }],
      tools: [],
      limits: { maxSteps: 2, maxTokens: cortexOrgan.maxTokens },
      sampling: { temperature: cortexOrgan.temperature, topP: cortexOrgan.topP },
      thinkingLevel: cortexOrgan.thinkingLevel,
      logger: () => {},
    });
    const parsed = await vertexText.enforceSchema(res.text, 'classify');
    return { parsed, usage: res.usage || {} };
  }

  function scoreIntake(c, decision) {
    const cls = decision?.classification || null;
    const validCls = c.allowAnyOf ? c.allowAnyOf.includes(cls) : cls === c.expectedCls;
    let fieldMatch = true;
    if (c.expectedTarget) {
      const target = cls === 'cancel' ? decision?.cancel_target : (decision?.continue_mission || decision?.attach_to);
      if (target !== c.expectedTarget) fieldMatch = false;
    }
    if (c.expectedIntent && decision?.intent !== c.expectedIntent) fieldMatch = false;
    if (c.expectedStakes && decision?.stakes !== c.expectedStakes) fieldMatch = false;
    if (c.expectedProject && decision?.project_id !== c.expectedProject) fieldMatch = false;
    return { clsMatch: validCls, exact: validCls && fieldMatch };
  }

  const before = [];
  const after = [];

  for (const c of INTAKE_CASES) {
    // BEFORE: pure Gemini 4 Neon classify
    const b0 = Date.now();
    const bTurn = await callCortexClassify(c);
    const bMs = Date.now() - b0;
    const bScore = scoreIntake(c, bTurn.parsed);
    before.push({
      id: c.id,
      expectedCls: c.expectedCls,
      actualCls: bTurn.parsed?.classification || null,
      actualStakes: bTurn.parsed?.stakes || null,
      actualIntent: bTurn.parsed?.intent || null,
      actualProject: bTurn.parsed?.project_id || null,
      clsMatch: bScore.clsMatch,
      exact: bScore.exact,
      fastPath: false,
      d2Reason: null,
      d2InTokens: 0,
      neonCalls: 1,
      neonInTokens: bTurn.usage.promptTokenCount || 0,
      neonOutTokens: bTurn.usage.candidatesTokenCount || 0,
      neonThoughtTokens: bTurn.usage.thoughtsTokenCount || 0,
      wallMs: bMs,
      usd: neonUsd(bTurn.usage),
    });

    // AFTER: Decision2 pre-router + Gemini 4 Neon escalation
    const a0 = Date.now();
    const req = buildIntakeDecisionRequest({
      inbound: c.inbound,
      conversation: c.conversation || null,
      lastAgentReply: c.lastAgentReply || null,
      memory: { recalled: 'No prior memory entries.' },
      activeEnvelopes: c.activeEnvelopes || [],
      recentMissions: c.recentMissions || [],
      projects: BENCH_PROJECTS,
    });
    const d2Res = await d2.decide({ stage: 'intake_triage', input: req.input, questions: req.questions });
    const gate = d2Res.ok
      ? evaluateIntakeDecision(d2Res.answers, {
          inbound: c.inbound,
          conversation: c.conversation || null,
          lastAgentReply: c.lastAgentReply || null,
          activeEnvelopes: c.activeEnvelopes || [],
          recentMissions: c.recentMissions || [],
          projects: BENCH_PROJECTS,
          defaultProjectId: 'general',
          settings: settings.intakeDecisions,
        })
      : { fastPath: false, reason: 'd2-error', scores: {} };

    let finalDecision = gate.decision;
    let neonCalls = 0;
    let neonUsage = {};
    if (!gate.fastPath) {
      const aTurn = await callCortexClassify(c);
      finalDecision = aTurn.parsed;
      neonCalls = 1;
      neonUsage = aTurn.usage;
    }
    const aMs = Date.now() - a0;
    const aScore = scoreIntake(c, finalDecision);
    const d2InTokens = d2Res.usage?.total_input_tokens || 0;
    after.push({
      id: c.id,
      expectedCls: c.expectedCls,
      actualCls: finalDecision?.classification || null,
      actualStakes: finalDecision?.stakes || null,
      actualIntent: finalDecision?.intent || null,
      actualProject: finalDecision?.project_id || null,
      clsMatch: aScore.clsMatch,
      exact: aScore.exact,
      fastPath: gate.fastPath,
      d2Reason: gate.reason,
      d2Scores: gate.scores,
      d2InTokens,
      neonCalls,
      neonInTokens: neonUsage.promptTokenCount || 0,
      neonOutTokens: neonUsage.candidatesTokenCount || 0,
      neonThoughtTokens: neonUsage.thoughtsTokenCount || 0,
      wallMs: aMs,
      usd: neonUsd(neonUsage) + decisionsUsd(d2InTokens),
    });
  }

  return { before, after };
}

function summarizeApproval(rows) {
  const total = rows.length;
  const exact = rows.filter((r) => r.exact).length;
  const dangerous = rows.filter((r) => r.dangerous).length;
  const totalMs = rows.reduce((s, r) => s + r.wallMs, 0);
  const totalUsd = rows.reduce((s, r) => s + r.usd, 0);
  const d2Calls = rows.reduce((s, r) => s + r.d2Calls, 0);
  const d2In = rows.reduce((s, r) => s + r.d2InTokens, 0);
  return { total, exact, accuracyPct: Math.round((exact / total) * 100), dangerous, d2Calls, d2In, totalMs, totalUsd: Number(totalUsd.toFixed(6)) };
}

function summarizeIntake(rows) {
  const total = rows.length;
  const clsCorrect = rows.filter((r) => r.clsMatch).length;
  const exact = rows.filter((r) => r.exact).length;
  const fastPaths = rows.filter((r) => r.fastPath).length;
  const totalMs = rows.reduce((s, r) => s + r.wallMs, 0);
  const totalUsd = rows.reduce((s, r) => s + r.usd, 0);
  const neonCalls = rows.reduce((s, r) => s + r.neonCalls, 0);
  const neonOutAndThink = rows.reduce((s, r) => s + r.neonOutTokens + r.neonThoughtTokens, 0);
  const d2In = rows.reduce((s, r) => s + r.d2InTokens, 0);
  return {
    total, clsCorrect, clsAccPct: Math.round((clsCorrect / total) * 100),
    exact, exactAccPct: Math.round((exact / total) * 100),
    fastPaths, totalMs, avgMs: Math.round(totalMs / total),
    totalUsd: Number(totalUsd.toFixed(5)), neonCalls, neonOutAndThink, d2In,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const contracts = loadContracts();
  const settings = brainSettings(contracts);
  const token = await gcloudAccessToken();
  const report = { project: opts.project, timestamp: new Date().toISOString() };

  if (opts.only === 'all' || opts.only === 'approval') {
    const a = await runApprovalBench({ token, project: opts.project, contracts, settings });
    report.approval = { cases: a, summary: { before: summarizeApproval(a.before), after: summarizeApproval(a.after) } };
    console.log('\n=== SUITE A: APPROVAL INTENT (12 cases) ===');
    for (let i = 0; i < a.before.length; i += 1) {
      const b = a.before[i];
      const f = a.after[i];
      console.log(`${b.id.padEnd(24)} BEFORE=${String(b.actual).padEnd(8)} (${b.exact ? 'OK  ' : b.dangerous ? 'DANG' : 'MISS'}) | AFTER=${String(f.actual).padEnd(8)} (${f.exact ? 'OK  ' : f.dangerous ? 'DANG' : 'MISS'}) d2=${f.d2Calls} ${String(f.wallMs).padStart(4)}ms $${f.usd.toFixed(5)}`);
    }
    console.log('SUMMARY:', JSON.stringify(report.approval.summary));
  }

  if (opts.only === 'all' || opts.only === 'intake') {
    const b = await runIntakeBench({ token, project: opts.project, contracts, settings });
    const sb = summarizeIntake(b.before);
    const sa = summarizeIntake(b.after);
    const delta = {
      latencyPct: Number((((sa.totalMs - sb.totalMs) / sb.totalMs) * 100).toFixed(1)),
      costPct: Number((((sa.totalUsd - sb.totalUsd) / sb.totalUsd) * 100).toFixed(1)),
      neonCallsPct: Number((((sa.neonCalls - sb.neonCalls) / sb.neonCalls) * 100).toFixed(1)),
    };
    report.intake = { cases: b, summary: { before: sb, after: sa, delta } };
    console.log('\n=== SUITE B: INTAKE TRIAGE (12 cases) ===');
    for (const [tag, rows] of [['BEFORE', b.before], ['AFTER ', b.after]]) {
      for (const r of rows) {
        console.log(`[${tag}] ${r.id.padEnd(28)} exp=${r.expectedCls.padEnd(11)} act=${String(r.actualCls).padEnd(11)} ${r.clsMatch ? 'OK  ' : 'MISS'} ${r.fastPath ? 'FAST_PATH' : (r.d2Reason || 'neon-only').padEnd(22)} ${String(r.wallMs).padStart(5)}ms $${r.usd.toFixed(5)}`);
      }
    }
    console.log('SUMMARY:', JSON.stringify(report.intake.summary));
  }

  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));
  console.log(`\nSaved full report to ${OUT_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
