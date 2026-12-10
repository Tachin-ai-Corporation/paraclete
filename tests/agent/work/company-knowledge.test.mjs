import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chunkDocumentText,
  evaluateSourceFreshness,
  parseCsvRows,
  parseQaRows,
  renderKnowledgeRecallBlock,
  resolveKnowledgeProjectId,
  sanitizePrecedentText,
  searchCompanyKnowledge,
  upsertCompanyPrecedent,
  upsertCompanySource,
} from '../../../agent/work/company-knowledge.mjs';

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
