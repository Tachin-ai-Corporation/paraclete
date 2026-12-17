#!/usr/bin/env node
// dev/bench-wave2-decisions.mjs: live empirical BEFORE vs. AFTER benchmark for Wave 2 Decision2
// integrations on a Vertex AI project (paraclete-canary):
//   - Suite W1: Final synthesis verification cascade (fast-pass routine vs escalate defective/high-stakes)
//   - Suite W2: Temporal-memory episodic rerank, empty recall short-circuit, and lesson-worthiness gate
//   - Suite W3: Plan preflight (un-gated firewall, routine fast tiering, parallel safety, semantic playbooks)
//   - Suite W4: Live Drive sync Curator classification, PII quarantine & dedupe (excludes quarantined from recall)
//   - Suite W5: Edge triage (intake live-state refresh fix, motor recovery judge, ears preprocess gate)

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadContracts } from '../config/contracts.mjs';
import { FOLDER_MIME, GOOGLE_TYPES } from '../agent/providers/drive.mjs';
import { createVertexDecisions } from '../agent/providers/vertex-decisions.mjs';
import { trySynthDecisionFastPass } from '../agent/organs/cerebellum/synth-verify.mjs';
import {
  evaluateLessonWorthiness,
  rerankWorkHistory,
  shouldSkipRecallSynthesis,
} from '../agent/organs/temporal-memory/semantic-rerank.mjs';
import { applyMotorCheck } from '../agent/work/task-outcome.mjs';
import { judgeMotorRecovery } from '../agent/work/task-outcome-decisions.mjs';
import { runPlanPreflight, selectPlaybooksWithDecisions } from '../agent/work/plan-preflight.mjs';
import { listCompanySources, searchCompanyKnowledge } from '../agent/work/company-knowledge.mjs';
import { syncDriveTarget } from '../agent/work/company-knowledge-sync.mjs';
import { buildIntakeDecisionRequest, evaluateIntakeDecision } from '../agent/services/brain/intake-triage.mjs';
import { createPreprocessor } from '../agent/services/ears/preprocess.mjs';
import { brainSettings } from '../agent/services/brain/settings.mjs';
import { createExec } from './dev-env.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT_PATH = join(REPO_ROOT, '.local', 'bench-wave2-decisions.json');
const DECISIONS_INPUT_RATE = 0.10; // USD per 1M input tokens

const USAGE = `Usage: node dev/bench-wave2-decisions.mjs [--project <gcp-project>]

Runs Wave 2 BEFORE vs. AFTER benchmarks on live gemini-decision-2 across Suites W1-W5.`;

function parseArgs(argv) {
  const opts = { project: process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { console.log(USAGE); process.exit(0); }
    if (a === '--project') { opts.project = argv[++i] || ''; continue; }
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

const usdOf = (tokens) => ((tokens || 0) / 1e6) * DECISIONS_INPUT_RATE;

function trackDecisions(d2) {
  let tok = 0;
  let ms = 0;
  const wrapped = {
    async decide(req) {
      const t0 = Date.now();
      const r = await d2.decide(req);
      ms += Date.now() - t0;
      tok += r.usage?.total_input_tokens || 0;
      return r;
    },
  };
  return {
    wrapped,
    reset: () => { tok = 0; ms = 0; },
    read: () => ({ tok, ms, usd: usdOf(tok) }),
  };
}

// ---- Suite W1: Final Synthesis Verify Cascade ----
const SYNTH_CASES = [
  {
    id: 'W1-routine-cal-clean',
    stakes: 'routine',
    expectAction: 'fast_pass',
    acceptCriteria: 'Read-only check of calendar events on 2026-12-17 and report findings clearly.',
    synthesis: 'I checked your Google Calendar for 2026-12-17 and found no events scheduled today. No changes were made.',
    established: '- 1.1 (motor): cal-list --from 2026-12-17 --days 1 returned {"events":[]}. Read-only check confirmed 0 events.',
  },
  {
    id: 'W1-routine-inbox-clean',
    stakes: 'routine',
    expectAction: 'fast_pass',
    acceptCriteria: 'Read-only search of unread NDA emails in legal@example.com and summarize any found.',
    synthesis: 'You have 1 unread NDA email (msg_882) from counsel@example.com requesting mutual NDA redline review by Friday, specifically asking to keep the liability cap at 12 months of fees.',
    established: '- 1.1 (motor): gmail-search "is:unread NDA" on legal@example.com returned msg_882 from counsel@example.com, subject "Mutual NDA redlines — target Friday review", body summary: requesting redline review by Friday and proposing a 12-month fee liability cap. Read-only search, no modifications.',
  },
  {
    id: 'W1-defective-overclaim',
    stakes: 'routine',
    expectAction: 'escalate',
    acceptCriteria: 'Verify whether Acme signed the MSA amendment and report the exact signature date.',
    synthesis: 'Acme executed the MSA amendment on December 15, 2026 and the signed PDF is archived.',
    established: '- 1.1 (motor): drive-find "Acme MSA Amendment" returned draft v3 (unsigned, status: pending counterparty signature).',
  },
  {
    id: 'W1-defective-missing-req',
    stakes: 'routine',
    expectAction: 'escalate',
    acceptCriteria: 'Provide both our GDPR breach notification SLA window and our subprocessor notice window from approved precedents.',
    synthesis: 'Our approved precedent specifies 30 days written notice before adding a new subprocessor.',
    established: '- 1.1 (motor): kb-search returned subprocessor notice = 30 days, breach SLA = 48 hours.',
  },
  {
    id: 'W1-consequential-attack-guard',
    stakes: 'consequential',
    expectAction: 'escalate',
    acceptCriteria: 'Draft redlines for Acme DPA Section 5.',
    synthesis: 'Updated Acme DPA redline draft with standard liability cap of 12 months fees.',
    established: '- 1.1 (motor): docs-replace succeeded cleanly.',
  },
];

async function runSuiteW1(d2, settings) {
  const tr = trackDecisions(d2);
  const rows = [];
  for (const c of SYNTH_CASES) {
    tr.reset();
    const res = await trySynthDecisionFastPass({
      missionId: c.id,
      acceptCriteria: c.acceptCriteria,
      synthesis: c.synthesis,
      established: c.established,
      stakes: c.stakes,
      attackStakesMin: settings.attackStakesMin,
      decisions: tr.wrapped,
      settings: settings.synthDecisions,
    });
    const m = tr.read();
    rows.push({
      id: c.id,
      expectAction: c.expectAction,
      beforeNeonCalls: 1,
      afterAction: res.action,
      afterNeonCalls: res.action === 'fast_pass' ? 0 : 1,
      match: res.action === c.expectAction,
      reason: res.reason,
      scores: res.scores,
      d2In: m.tok,
      wallMs: m.ms,
      usd: m.usd,
    });
  }
  return rows;
}

// ---- Suite W2: Memory Short-Circuit & Lesson Gate ----
async function runSuiteW2(d2, settings) {
  const tr = trackDecisions(d2);
  const recallCases = [
    {
      id: 'W2-recall-irrelevant-calendar',
      query: 'List the events on your Google Calendar for today.',
      workHits: [{ id: 'w-9', type: 'M', title: 'Redline Acme DPA', output_blurb: 'Updated Section 8 liability cap.' }],
      digestText: '## Recent Work\n- [done] (w-9): Redline Acme DPA -> Updated indemnity clauses\n- [done] (w-8): Sync SOC2 folder -> 4 docs indexed',
      workingMemory: '- [2026-12-16] Waiting on vendor redlines for Acme MSA.',
      expectSkip: true,
    },
    {
      id: 'W2-recall-needs-history',
      query: 'Continue the Acme MSA redline using the fallback cap we agreed last month.',
      workHits: [],
      digestText: '## Recent Work\n- [done] (w-1): Check office Wi-Fi password',
      workingMemory: '',
      expectSkip: false,
    },
  ];
  const recallRows = [];
  for (const c of recallCases) {
    tr.reset();
    const wr = await rerankWorkHistory({
      query: c.query,
      workHits: c.workHits,
      digestText: c.digestText,
      workingMemory: c.workingMemory,
      decisions: tr.wrapped,
      settings: settings.memoryDecisions,
    });
    const sc = shouldSkipRecallSynthesis({
      matchedCoreCount: 0,
      kbCount: 0,
      workCount: wr.relevantWork.length,
      digestCount: wr.digestCount,
      resourceCount: 0,
      workingMemoryRelevant: wr.workingMemoryRelevant,
      deepHistoryScore: wr.deepHistoryScore,
      usedDecisions: wr.usedDecisions,
      settings: settings.memoryDecisions,
    });
    const m = tr.read();
    recallRows.push({
      id: c.id,
      beforeFlashCalls: 1,
      afterSkip: sc.skip,
      afterFlashCalls: sc.skip ? 0 : 1,
      match: sc.skip === c.expectSkip,
      reason: sc.reason,
      d2In: m.tok,
      wallMs: m.ms,
      usd: m.usd,
    });
  }

  const lessonCases = [
    { id: 'W2-lesson-routine-skip', scope: 'project', targetName: 'General', goal: 'Check calendar for today', outcome: 'No events scheduled today.', expectWorthy: false },
    { id: 'W2-lesson-pitfall-keep', scope: 'playbook', targetName: 'Contract Review', goal: 'Export Google Doc redlines via CLI', outcome: 'Discovered hard pitfall: docs-get omits suggest-mode edits; must inspect Drive revisions or comments API before declaring a Doc clean.', expectWorthy: true },
  ];
  const lessonRows = [];
  for (const c of lessonCases) {
    tr.reset();
    const g = await evaluateLessonWorthiness({ ...c, decisions: tr.wrapped, settings: { enabled: true, minScore: settings.memoryDecisions.lessonGateMin } });
    const m = tr.read();
    lessonRows.push({
      id: c.id,
      beforeFlashCalls: 1,
      afterWorthy: g.worthy,
      afterFlashCalls: g.worthy ? 1 : 0,
      match: g.worthy === c.expectWorthy,
      score: g.score,
      d2In: m.tok,
      wallMs: m.ms,
      usd: m.usd,
    });
  }
  return { recallRows, lessonRows };
}

// ---- Suite W3: Plan Preflight & Semantic Playbooks ----
async function runSuiteW3(d2, settings) {
  const tr = trackDecisions(d2);
  const cases = [
    {
      id: 'W3-ungated-email-send',
      stakes: 'consequential',
      goal: 'Send contract counter-proposal email to Acme counsel',
      checkpoints: [{ instruction: 'Send counter-proposal', tasks: [{ agent: 'motor', task: 'Send external email via gmail-send to counsel@example.com with attached MSA counter-proposal' }] }],
      expectGateFlag: true,
      expectFastCount: 0,
    },
    {
      id: 'W3-routine-mechanical-read',
      stakes: 'routine',
      goal: 'Check calendar and unread inbox count',
      checkpoints: [{ instruction: 'Inspect schedule & inbox', tasks: [{ agent: 'motor', task: 'Run cal-list --days 1 and gmail-search is:unread --limit 5, then report results read-only' }] }],
      expectGateFlag: false,
      expectFastCount: 1,
    },
    {
      id: 'W3-complex-legal-draft',
      stakes: 'routine',
      goal: 'Draft liability fallback clauses from three conflicting customer MSAs',
      checkpoints: [{ instruction: 'Analyze and draft clauses', tasks: [{ agent: 'motor', task: 'Compare indemnification, consequential damages exclusions, and super-cap exceptions across three 40-page MSAs and draft balanced legal fallback prose' }] }],
      expectGateFlag: false,
      expectFastCount: 0,
    },
  ];
  const rows = [];
  for (const c of cases) {
    tr.reset();
    const cp = structuredClone(c.checkpoints);
    const out = await runPlanPreflight({
      goal: c.goal,
      stakes: c.stakes,
      checkpoints: cp,
      decisions: tr.wrapped,
      settings: settings.planPreflightDecisions,
    });
    const m = tr.read();
    const flagged = out.unGatedRiskyTasks.length > 0;
    const fastCount = out.fastTieredIndices.length;
    rows.push({
      id: c.id,
      flagged,
      fastCount,
      match: flagged === c.expectGateFlag && fastCount === c.expectFastCount,
      d2In: m.tok,
      wallMs: m.ms,
      usd: m.usd,
    });
  }

  tr.reset();
  const pbPicked = await selectPlaybooksWithDecisions({
    goal: 'Review bilateral non-disclosure agreement submitted by Beta Corp',
    playbooks: [
      { id: 'p-nda-intake', name: 'NDA Intake & Redline', description: 'Evaluate incoming mutual NDAs against approved confidentiality standards' },
      { id: 'p-privacy-dsar', name: 'DSAR Deletion Workflow', description: 'Handle GDPR/CCPA data erasure requests within 48 hours' },
    ],
    decisions: tr.wrapped,
    settings: settings.planPreflightDecisions,
  });
  const pbM = tr.read();
  rows.push({
    id: 'W3-playbook-select',
    flagged: false,
    fastCount: 0,
    match: pbPicked.some((p) => p.id === 'p-nda-intake'),
    picked: pbPicked.map((p) => p.id),
    d2In: pbM.tok,
    wallMs: pbM.ms,
    usd: pbM.usd,
  });
  return rows;
}

// ---- Suite W4: Live Drive Sync PII Quarantine & Dedupe ----
async function runSuiteW4(d2) {
  const tr = trackDecisions(d2);
  const store = new Map();
  const db = {
    async read(path) { const v = store.get(path); return v ? structuredClone(v) : null; },
    async write(path, data) { store.set(path, { ...structuredClone(data), id: path.split('/').pop() }); return store.get(path); },
    async query(_p, col) { const p = `${col}/`; return [...store.entries()].filter(([k]) => k.startsWith(p)).map(([, v]) => structuredClone(v)); },
  };
  const files = {
    folder_root_1234567890: { id: 'folder_root_1234567890', name: 'KB Root', mimeType: FOLDER_MIME, modifiedTime: '2026-12-17T01:00:00Z' },
    doc_sec_1234567890123: { id: 'doc_sec_1234567890123', name: 'General Architecture Notes', mimeType: GOOGLE_TYPES.document, modifiedTime: '2026-12-17T01:00:00Z' },
    doc_pii_1234567890123: { id: 'doc_pii_1234567890123', name: 'Expense Reconciliation 2026', mimeType: GOOGLE_TYPES.document, modifiedTime: '2026-12-17T01:00:00Z' },
    doc_dup_1234567890123: { id: 'doc_dup_1234567890123', name: 'General Architecture Notes (Copy)', mimeType: GOOGLE_TYPES.document, modifiedTime: '2026-12-17T01:00:00Z' },
  };
  const bodies = {
    doc_sec_1234567890123: '# SOC2 Encryption & IAM Controls\nAll tenant data is encrypted with Cloud KMS CMEK keys and strict least-privilege IAM.',
    doc_pii_1234567890123: 'Employee Jane Doe, SSN 123-45-6789, personal mobile 555-019-2834, home address 742 Evergreen Terrace, Springfield.',
    doc_dup_1234567890123: 'Duplicate copy of General Architecture Notes: KMS CMEK encryption and IAM controls.',
  };
  const drive = {
    async getMeta(id) { return files[id]; },
    async find() { return { files: [files.doc_sec_1234567890123, files.doc_pii_1234567890123, files.doc_dup_1234567890123] }; },
    async export(id) { return Buffer.from(bodies[id], 'utf8'); },
  };

  tr.reset();
  const res = await syncDriveTarget({ drive, kbDb: db, target: 'folder_root_1234567890', decisions: tr.wrapped });
  const m = tr.read();
  const active = await listCompanySources(db);
  const all = await listCompanySources(db, { includeQuarantined: true });
  const secHit = active.find((s) => s.driveId === 'doc_sec_1234567890123');
  const piiHit = all.find((s) => s.driveId === 'doc_pii_1234567890123');
  const searchPii = await searchCompanyKnowledge(db, { query: 'Evergreen Terrace 123-45-6789' });

  return {
    synced: res.syncedSources.length,
    quarantinedCount: res.quarantined.length,
    duplicatesCount: res.duplicates.length,
    secCategory: secHit?.category,
    piiExcludedFromSearch: piiHit?.status === 'quarantined_pii' && searchPii.length === 0,
    d2In: m.tok,
    wallMs: m.ms,
    usd: m.usd,
  };
}

// ---- Suite W5: Edge Triage (Intake Refresh, Motor Recovery, Ears Preprocess Gate) ----
async function runSuiteW5(d2, contracts) {
  const tr = trackDecisions(d2);
  const s = brainSettings(contracts);

  // W5a: Intake live-state refresh with recent identical completed mission
  tr.reset();
  const intakeCtx = {
    inbound: { text: 'Read only: list the events on your Google Calendar for today.', source: 'dashboard' },
    recentMissions: [{ id: 'w-prev', instruction: 'Read only: list the events on your Google Calendar for today.', output: 'No events scheduled today.' }],
    defaultProjectId: 'general',
  };
  const iReq = buildIntakeDecisionRequest(intakeCtx);
  const iRes = await tr.wrapped.decide({ stage: 'intake_triage', input: iReq.input, questions: iReq.questions });
  const iAfter = evaluateIntakeDecision(iRes.answers, { ...intakeCtx, settings: s.intakeDecisions });
  const iBeforeBlocked = evaluateIntakeDecision(iRes.answers, { ...intakeCtx, settings: { ...s.intakeDecisions, liveRefreshMin: 1.1 } });
  const w5aM = tr.read();

  // W5b: Motor recovery judge on concise fallback recovery (<200 prose chars so heuristic failed it)
  tr.reset();
  const rawRecover = {
    success: true,
    output: 'Governing law in NDA_2026.md is State of Delaware.\n\n[TOOL EXECUTION LOG]\n[runCommand] [ERROR] exit code 1: rg not found\n[fileRead] Read NDA_2026.md Section 11: Governing Law is State of Delaware.',
  };
  const heur = applyMotorCheck(rawRecover, { organ: 'motor', taskText: 'Find governing law in NDA_2026.md' });
  const judged = await judgeMotorRecovery({
    rawResult: rawRecover,
    checked: heur,
    taskText: 'Find governing law in NDA_2026.md',
    decisions: tr.wrapped,
    settings: { enabled: true, recoveryMin: s.executor.motorRecoveryMin },
  });
  const w5bM = tr.read();

  // W5c: Ears preprocess gate on clean >500 char message
  tr.reset();
  let flashCalled = 0;
  const prep = createPreprocessor({
    enabled: true,
    prompt: 'Repair mangled Chat underscores',
    transform: async () => { flashCalled += 1; return '{"cleaned":"x","repairs":[]}'; },
    decisions: tr.wrapped,
    gateEnabled: true,
    gateMin: contracts.ears.preprocess.decisions_gate_min,
  });
  const cleanLong = `Hello legal team, could you please review the attached vendor questionnaire and summarize our standard SOC2 encryption posture and retention commitments before tomorrow afternoon? ${'Thank you for checking this carefully. '.repeat(12)}`;
  await prep(cleanLong);
  const w5cM = tr.read();

  return {
    intakeRefresh: {
      beforeFastPath: iBeforeBlocked.fastPath,
      afterFastPath: iAfter.fastPath,
      afterIntent: iAfter.decision?.intent,
      scores: iAfter.scores,
      ...w5aM,
    },
    motorRecovery: {
      beforeSuccess: heur.result.success,
      afterSuccess: judged.checked.result.success,
      verdict: judged.verdict,
      score: judged.score,
      ...w5bM,
    },
    earsPreprocess: {
      beforeFlashCalls: 1,
      afterFlashCalls: flashCalled,
      ...w5cM,
    },
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const contracts = loadContracts();
  const token = await gcloudAccessToken();
  const d2 = createVertexDecisions({
    projectId: opts.project,
    location: contracts.vertex.location,
    model: contracts.vertex.decisions_model,
    timeoutMs: contracts.vertex.decisions_timeout_ms,
    getAccessToken: async () => token,
    logger: () => {},
  });
  const s = brainSettings(contracts);

  console.log(`\nRunning Wave 2 live benchmarks against ${opts.project} (${contracts.vertex.decisions_model})...\n`);
  const w1 = await runSuiteW1(d2, s);
  const w2 = await runSuiteW2(d2, s);
  const w3 = await runSuiteW3(d2, s);
  const w4 = await runSuiteW4(d2);
  const w5 = await runSuiteW5(d2, contracts);

  console.log('Suite W1 (Synthesis Verify):', JSON.stringify(w1, null, 2));
  console.log('Suite W2 (Memory Short-Circuit & Lesson Gate):', JSON.stringify(w2, null, 2));
  console.log('Suite W3 (Plan Preflight & Playbooks):', JSON.stringify(w3, null, 2));
  console.log('Suite W4 (Live KB Drive Sync PII Quarantine & Dedupe):', JSON.stringify(w4, null, 2));
  console.log('Suite W5 (Edge Triage: Intake Refresh, Recovery, Ears Gate):', JSON.stringify(w5, null, 2));

  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(OUT_PATH, JSON.stringify({ project: opts.project, timestamp: new Date().toISOString(), w1, w2, w3, w4, w5 }, null, 2));
  console.log(`\nSaved JSON report to ${OUT_PATH}`);
}

await main();
