import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemory, createMemoryFiles } from '../../../agent/organs/temporal-memory/memory.mjs';
import { COLLECTIONS } from '../../../agent/storage/collections.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearKnowledgeHubCache, discoverKnowledgeHubProject } from '../../../agent/providers/addon-client.mjs';
import { resolveKnowledgeHub } from '../../../agent/work/company-knowledge-hub.mjs';
import {
  abstractDocument,
  chunkDocumentText,
  evaluateSourceFreshness,
  inferKnowledgeLayer,
  parseCsvRows,
  parseQaRows,
  renderKnowledgeRecallBlock,
  resolveKnowledgeProjectId,
  sanitizePrecedentText,
  searchCompanyKnowledge,
  upsertCompanyPrecedent,
  upsertCompanySource,
} from '../../../agent/work/company-knowledge.mjs';
import {
  classifyCompanyKnowledgeWithDecisions,
  searchCompanyKnowledgeWithDecisions,
} from '../../../agent/work/company-knowledge-decisions.mjs';

function makeFakeDb() {
  const store = new Map();
  return {
    async read(path) {
      const v = store.get(path);
      return v ? structuredClone(v) : null;
    },
    async write(path, data) {
      store.set(path, { ...structuredClone(data), id: path.split('/').pop() });
      return store.get(path);
    },
    async query(_parent, col) {
      const prefix = `${col}/`;
      return [...store.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([, v]) => structuredClone(v));
    },
  };
}

test('chunkDocumentText splits sections safely under Firestore size bounds', () => {
  const md = [
    '# Security Architecture',
    '## Encryption',
    'All customer data is encrypted with AES-256 at rest and TLS 1.3 in transit.',
    '## Key Management',
    'Customer Cloud KMS keys rotate every 90 days automatically.',
  ].join('\n');
  const res = chunkDocumentText(md, { maxChunkChars: 120 });
  assert.ok(res.chunks.length >= 2);
  assert.ok(res.headings.some((h) => /Encryption|Security/.test(h)));
  assert.equal(res.sha256.length, 64);
});

test('parseCsvRows and parseQaRows normalize spreadsheet Q&A rows and sanitizePrecedentText strips PII', () => {
  const csv = 'Question,Approved Answer,Category,Fallback\n"Do you train on customer data?","No, zero customer data is used for training (see legal@example.org).","product","Contractual commitment via DPA"';
  const rows = parseCsvRows(csv);
  assert.equal(rows.length, 2);
  const qa = parseQaRows(rows, { sourceDocId: 'sheet_1' });
  assert.equal(qa.length, 1);
  assert.equal(qa[0].category, 'product');
  const cleaned = sanitizePrecedentText(qa[0].approvedAnswer, { redactTerms: ['Vendor Corp'] });
  assert.doesNotMatch(cleaned, /legal@example\.org/);
  assert.match(cleaned, /\[redacted-email\]/);
});

test('upsert, search, freshness evaluation, and recall rendering work cleanly together', async () => {
  const db = makeFakeDb();
  let t = Date.parse('2026-12-10T10:00:00Z');
  const now = () => t;

  await upsertCompanySource(db, {
    kind: 'drive_doc',
    title: 'Security Posture Overview',
    category: 'security',
    driveId: 'doc_sec_001',
    freshnessDays: 30,
    driveModifiedTime: '2026-08-01T00:00:00Z',
    content: '# Breach SLA\nStandard security incident breach notification window is 48 hours from confirmation.',
  }, { now });

  await upsertCompanyPrecedent(db, {
    category: 'privacy',
    topic: 'Breach Notification',
    question: 'Can we accept a 12-hour breach notification SLA in enterprise DPAs?',
    approvedAnswer: 'Standard breach notice window is 48 hours.',
    fallbackPosition: 'Counsel may approve 36-hour compromise for Fortune 500 accounts.',
    approvedBy: 'counsel@example.com',
    sourceRef: 'MAT-1042',
  }, { now });

  const hits = await searchCompanyKnowledge(db, { query: 'breach notification 12-hour 48 hours', limit: 5, now });
  assert.equal(hits.length, 2);
  assert.equal(hits[0].hitType, 'precedent');
  assert.match(hits[0].snippet, /36-hour/);
  const srcHit = hits.find((h) => h.hitType === 'source');
  assert.equal(srcHit.isStale, true);
  assert.ok(srcHit.ageDays > 30);

  const block = renderKnowledgeRecallBlock(hits);
  assert.match(block, /Company Knowledge/);
  assert.match(block, /MAT-1042/);
  assert.match(block, /STALE/);
  assert.equal(resolveKnowledgeProjectId({ company_knowledge_project: 'shared-hub-123' }, 'local-1'), 'shared-hub-123');
  assert.equal(evaluateSourceFreshness({ driveModifiedTime: '2026-12-09T00:00:00Z', freshnessDays: 30 }, t).isStale, false);
});

test('searchCompanyKnowledge accepts numeric now timestamps and memory.recall injects KB hits cleanly', async () => {
  const store = new Map();
  const baseDb = {
    async read(path) {
      const v = store.get(path);
      return v ? structuredClone(v) : null;
    },
    async write(path, data) {
      store.set(path, { ...structuredClone(data), id: path.split('/').pop() });
      return store.get(path);
    },
    async query(_parent, col) {
      const prefix = `${col}/`;
      return [...store.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => structuredClone(v));
    },
  };
  const db = {
    read: baseDb.read,
    write: baseDb.write,
    query: async (...args) => {
      if (args.length === 1 && typeof args[0] === 'object') {
        return baseDb.query('', args[0].collectionId);
      }
      return baseDb.query(...args);
    },
  };
  const nowMs = Date.parse('2026-12-10T10:00:00Z');
  await upsertCompanySource(db, {
    kind: 'drive_doc',
    title: 'Security Posture Overview',
    category: 'security',
    driveId: 'doc_sec_002',
    driveModifiedTime: '2026-12-09T00:00:00Z',
    content: '# Breach SLA\nStandard security breach notification window is 48 hours.',
  }, { now: nowMs });
  await upsertCompanyPrecedent(db, {
    category: 'privacy',
    topic: 'Breach Notification',
    question: 'Can we accept 12-hour breach notification?',
    approvedAnswer: 'Standard is 48 hours.',
    fallbackPosition: '36-hour enterprise fallback approved by Counsel.',
    sourceRef: 'SIM-MAT-1001',
  }, { now: nowMs });

  const numericHits = await searchCompanyKnowledge(db, { query: 'breach notification SLA', limit: 5, now: nowMs });
  assert.equal(numericHits.length, 2);

  const dir = mkdtempSync(join(tmpdir(), 'kb-mem-'));
  const files = createMemoryFiles({
    workingMemoryFile: join(dir, 'MEMORY.md'),
    deepTruthsFile: join(dir, 'DEEP_TRUTHS.md'),
  });
  const logs = [];
  const calls = [];
  const mem = createMemory({
    db,
    callAgent: async (_name, payload) => {
      calls.push(payload.instruction);
      return { success: true, output: 'No relevant context found.' };
    },
    files,
    clock: () => nowMs,
    log: (level, message) => logs.push({ level, message }),
  });

  await mem.recall('Review breach notification SLA request');
  assert.equal(logs.some((l) => l.level === 'WARN' && /company knowledge search failed/i.test(l.message)), false);
  const telemetry = logs.find((l) => /recall_layers/.test(l.message));
  assert.ok(telemetry && /kbHits=2\b/.test(telemetry.message), `expected kbHits=2, got ${telemetry?.message}`);
  assert.match(calls[0], /## Company Knowledge \(authoritative sources & approved precedents\)/);
  assert.match(calls[0], /36-hour enterprise fallback/);

  // Ensure Company Knowledge survives end-truncation even when work digests exceed CANDIDATE_BUDGET_CHARS.
  for (let i = 0; i < 40; i++) {
    await db.write(`${COLLECTIONS.work}/w-bulk-${i}`, {
      id: `w-bulk-${i}`,
      type: 'M',
      status: 'complete',
      title: `Breach review bulk historical item ${i} ${'x'.repeat(250)}`,
      output: `Detailed archived output ${'y'.repeat(350)}`,
      created_at: '2026-12-09T12:00:00.000Z',
      completed_at: '2026-12-09T13:00:00.000Z',
    });
  }
  await mem.recall('Review breach notification SLA request', {
    resources: { 'doc:spec': { kind: 'doc', name: 'Spec', id: '1SpecDoc00000000000' } },
  });
  const trimmedPrompt = calls[1];
  assert.ok(trimmedPrompt.indexOf('## Known Resources') < trimmedPrompt.indexOf('## Company Knowledge'));
  assert.match(trimmedPrompt, /36-hour enterprise fallback/);
});

test('dual-layer Core vs Pulse filtering, abstraction, and addons hub resolution work end-to-end', async () => {
  const db = makeFakeDb();
  const abs = abstractDocument(
    '# Rollout Plan\nLive Pulse update on customer rollout.\n- EU SSO GA launches within 7 days.',
    { title: 'EU SSO Launch', category: 'product', knowledgeLayer: 'pulse' },
  );
  assert.match(abs.abstract, /Live Pulse/);
  assert.equal(abs.keyFacts.length, 1);
  assert.equal(inferKnowledgeLayer({ title: 'Weekly Support Digest', originApp: 'agent_feeder' }), 'pulse');

  await upsertCompanySource(db, {
    title: 'Enterprise Security Policy',
    category: 'security',
    knowledgeLayer: 'core',
    content: '# KMS\nKeys rotate every 90 days.',
  });
  await upsertCompanySource(db, {
    title: 'Weekly Incident & Release Digest',
    category: 'product',
    knowledgeLayer: 'pulse',
    content: 'Deploy pipeline SLA improved to 12 minutes.',
  });

  const pulseOnly = await searchCompanyKnowledge(db, { query: 'SLA 12 minutes', layer: 'pulse' });
  assert.equal(pulseOnly.length, 1);
  assert.equal(pulseOnly[0].knowledgeLayer, 'pulse');

  const coreOnly = await searchCompanyKnowledge(db, { query: 'KMS 90 days', layer: 'core' });
  assert.equal(coreOnly.length, 1);
  assert.equal(coreOnly[0].knowledgeLayer, 'core');

  assert.equal(
    resolveKnowledgeProjectId({}, 'local-1', { knowledge_desk: { installed: true, hub_project: 'hub-99' } }),
    'hub-99',
  );

  // Notes preserved across upserts and searchable + surfaced in recall block
  const withNotes = await upsertCompanySource(db, {
    id: 'src_with_notes',
    title: 'Data Classification Guide',
    category: 'privacy',
    knowledgeLayer: 'core',
    content: '# Tiers\nConfidential data requires encryption.',
    notes: [{ id: 'note_1', text: 'Exception: quarterly board packets use password-protected vault.', authorName: 'Reviewer', createdAt: '2026-12-10T10:00:00Z' }],
  });
  assert.equal(withNotes.notes.length, 1);

  const reUpserted = await upsertCompanySource(db, {
    id: 'src_with_notes',
    title: 'Data Classification Guide',
    category: 'privacy',
    knowledgeLayer: 'core',
    content: '# Tiers\nConfidential and restricted data requires encryption.',
  });
  assert.equal(reUpserted.notes.length, 1);

  const noteHits = await searchCompanyKnowledge(db, { query: 'quarterly board packets' });
  assert.equal(noteHits.length, 1);
  assert.equal(noteHits[0].noteCount, 1);
  assert.match(renderKnowledgeRecallBlock(noteHits), /quarterly board packets/);

  // Long contract/document chunking indexes up to 64 sections without truncating at 24
  const longDoc = Array.from({ length: 40 }, (_, i) => `## Clause ${i + 1}\nLiability terms, confidentiality obligations, and governing covenants for section ${i + 1} apply.`).join('\n\n');
  const chunkedLong = chunkDocumentText(longDoc);
  assert.equal(chunkedLong.chunks.length, 40);

  // Zero-config CRM auto-discovery resolves central Knowledge Hub project & caches safely
  clearKnowledgeHubCache();
  try {
    const remoteAddons = {
      knowledge_desk: { installed: true, worker_url: 'https://kb-crm.example.com', url: 'https://kb-ui.example.com' },
    };
    const fakeHubDb = {
      forProject(pid) {
        return {
          async read(p) {
            return pid === 'hub-crm-01' && p === 'config/addons' ? remoteAddons : null;
          },
        };
      },
      async read() { return null; },
    };
    const fakeFetch = async (url) => {
      assert.match(String(url), /cloudresourcemanager\.googleapis\.com\/v3\/projects:search/);
      return {
        ok: true,
        async json() {
          return { projects: [{ projectId: 'hub-crm-01', lifecycleState: 'ACTIVE' }] };
        },
      };
    };
    const discovered = await discoverKnowledgeHubProject({
      db: fakeHubDb,
      getAccessToken: async () => 'oauth-tok',
      fetch: fakeFetch,
      localProject: 'spoke-01',
    });
    assert.equal(discovered?.projectId, 'hub-crm-01');

    const resolvedHub = await resolveKnowledgeHub({
      db: fakeHubDb,
      settingsDoc: {},
      addonsDoc: {},
      localProject: 'spoke-01',
      getAccessToken: async () => 'oauth-tok',
      fetch: fakeFetch,
    });
    assert.equal(resolvedHub.projectId, 'hub-crm-01');
    assert.equal(resolvedHub.addonsDoc?.knowledge_desk?.worker_url, 'https://kb-crm.example.com');
  } finally {
    clearKnowledgeHubCache();
  }
});

test('searchCompanyKnowledge reranks semantic hits with Decision2 and classifyCompanyKnowledgeWithDecisions handles metadata & fail-open', async () => {
  const db = makeFakeDb();
  await upsertCompanySource(db, {
    id: 'src-retention',
    title: 'Data Deletion Policy',
    category: 'privacy',
    knowledgeLayer: 'core',
    summary: 'Customer accounts and telemetry records are purged 90 days after account closure.',
    content: '# Data Deletion\nAll personal data is erased within 90 days of contract termination.',
  });
  await upsertCompanySource(db, {
    id: 'src-snacks',
    title: 'Office Pantry Guidelines',
    category: 'general',
    knowledgeLayer: 'pulse',
    summary: 'How we store and archive weekly pantry retention receipts.',
    content: '# Pantry\nReceipts are kept on file for weekly accounting.',
  });

  // Query ("how long do we hold onto user information?") has zero overlap with src-retention except "retention" hitting src-snacks!
  const lexicalOnly = await searchCompanyKnowledge(db, { query: 'pantry retention receipts', limit: 2 });
  assert.equal(lexicalOnly[0].id, 'src-snacks');

  const semanticHits = await searchCompanyKnowledgeWithDecisions(db, {
    query: 'how long do we retain user personal information before erasure',
    limit: 2,
    decisions: {
      async decide(req) {
        const idx = req.input.indexOf('Data Deletion Policy') < req.input.indexOf('Office Pantry Guidelines') ? ['k_1', 'k_2'] : ['k_2', 'k_1'];
        return {
          ok: true, durationMs: 120,
          answers: { [idx[0]]: { score: 2.9 }, [idx[1]]: { score: 0.3 } },
        };
      },
    },
  });
  assert.deepEqual(semanticHits.map((h) => h.id), ['src-retention']);
  assert.equal(semanticHits[0].semanticScore, 2.9);

  // Classify with Decision2 and fail-open fallback.
  const clsOk = await classifyCompanyKnowledgeWithDecisions({
    title: 'SOC2 Type II Controls',
    summary: 'Production KMS encryption and access controls.',
    existingTitles: ['Vendor DPA Template'],
    decisions: {
      async decide() {
        return {
          ok: true,
          answers: {
            category: { choice: 'security', confidence: 0.96, probabilities: { security: 0.96, general: 0.04 } },
            layer: { choice: 'core', confidence: 0.95, probabilities: { core: 0.95, pulse: 0.05 } },
            contains_pii: { noul: 0.02 },
            is_duplicate: { noul: 0.04 },
          },
        };
      },
    },
  });
  assert.equal(clsOk.usedDecisions, true);
  assert.equal(clsOk.category, 'security');
  assert.equal(clsOk.layer, 'core');
  assert.equal(clsOk.containsPii, false);
  assert.equal(clsOk.isDuplicate, false);

  const clsFallback = await classifyCompanyKnowledgeWithDecisions({
    title: 'Weekly Incident Digest #12',
    decisions: { async decide() { return { ok: false, error: 'down' }; } },
  });
  assert.equal(clsFallback.usedDecisions, false);
  assert.equal(clsFallback.layer, 'pulse');
  assert.equal(clsFallback.category, 'operations');
});
