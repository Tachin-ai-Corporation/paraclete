// Tests for agent/organs/temporal-memory/semantic-rerank.mjs: pool selection with zero-overlap
// semantic candidates, rubric request builder, threshold filtering, tie-breaking, and fail-open.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  LESSON_GATE_DEFAULTS,
  MEMORY_RERANK_DEFAULTS,
  WORK_RERANK_DEFAULTS,
  buildMemoryRerankRequest,
  buildWorkRerankRequest,
  evaluateLessonWorthiness,
  evaluateMemoryRerank,
  evaluateWorkRerank,
  rerankCoreMemory,
  rerankWorkHistory,
  selectRerankPool,
  shouldSkipRecallSynthesis,
} from '../../../../agent/organs/temporal-memory/semantic-rerank.mjs';

describe('selectRerankPool', () => {
  it('excludes resources, prioritizes lexical matches, and fills remaining active entries by value', () => {
    const entries = [
      { id: 'res-1', category: 'resources', fact: 'drive_folder: "Docs" = abcdefghij12', importance: 0.9, confidence: 0.9 },
      { id: 'syn-1', category: 'privacy', fact: 'Customer records purged after 90 days post-termination', importance: 0.8, confidence: 0.9 },
      { id: 'lex-1', category: 'product', fact: 'Widget latency SLA target', importance: 0.4, confidence: 0.9 },
      { id: 'low-1', category: 'general', fact: 'Office plants watered on Fridays', importance: 0.2, confidence: 0.5 },
    ];
    const pool = selectRerankPool({ entries, lexicalMatched: [entries[2]], maxCandidates: 3 });
    assert.deepEqual(pool.map((e) => e.id), ['lex-1', 'syn-1', 'low-1']);
  });
});

describe('buildMemoryRerankRequest & evaluateMemoryRerank', () => {
  it('scores candidates, filters by minScore, sorts descending, and preserves topK', () => {
    const candidates = [
      { id: 'm1', category: 'general', fact: 'Unrelated office snack schedule', tags: ['office'], importance: 0.9, confidence: 0.9 },
      { id: 'm2', category: 'privacy', fact: 'Personal data erased within 3 months after cancellation', tags: ['gdpr'], importance: 0.7, confidence: 0.9 },
      { id: 'm3', category: 'security', fact: 'SOC2 Type II report refreshed every October', importance: 0.8, confidence: 0.95 },
    ];
    const req = buildMemoryRerankRequest({ query: 'What is our data retention window?', candidates });
    assert.match(req.input, /M2: \[privacy\] \(m2\) Personal data erased/);
    assert.equal(Object.keys(req.questions).length, 3);
    assert.equal(req.questions.m_2.type, 'score');

    const res = evaluateMemoryRerank({
      m_1: { score: 0.2 },
      m_2: { score: 2.85, probabilities: { 2: 0.15, 3: 0.85 } },
      m_3: { score: 1.7 },
    }, candidates, { minScore: MEMORY_RERANK_DEFAULTS.minScore, topK: 2 });
    assert.deepEqual(res.entries.map((e) => e.id), ['m2', 'm3']);
  });
});

describe('rerankCoreMemory', () => {
  it('uses Decision2 when enabled and fails open to lexical matches on error', async () => {
    const entries = [
      { id: 'syn-1', category: 'privacy', fact: 'User accounts deleted after 90 days idle', importance: 0.9, confidence: 0.9 },
      { id: 'lex-1', category: 'general', fact: 'User mentioned retention in an unrelated ping', importance: 0.5, confidence: 0.8 },
    ];
    const lexicalMatched = [entries[1]];

    const okRes = await rerankCoreMemory({
      query: 'account retention period',
      entries,
      lexicalMatched,
      decisions: {
        async decide() {
          return {
            ok: true, durationMs: 140, usage: { total_input_tokens: 300 },
            answers: { m_1: { score: 0.4 }, m_2: { score: 2.9 } },
          };
        },
      },
    });
    assert.equal(okRes.usedDecisions, true);
    assert.deepEqual(okRes.matched.map((e) => e.id), ['syn-1']);

    const failRes = await rerankCoreMemory({
      query: 'account retention period',
      entries,
      lexicalMatched,
      decisions: { async decide() { return { ok: false, error: '503' }; } },
    });
    assert.equal(failRes.usedDecisions, false);
    assert.deepEqual(failRes.matched, lexicalMatched);
  });
});

describe('episodic work rerank, recall short-circuit, and lesson gate', () => {
  it('filters irrelevant work/digest items and safely short-circuits empty recalls', async () => {
    const req = buildWorkRerankRequest({
      query: 'Check calendar events for today',
      workHits: [{ id: 'w-old', type: 'M', title: 'Draft NDA', output_blurb: 'Sent NDA' }],
      digestLines: ['- [done] Draft NDA'],
      workingMemory: '- [2026-12-16] Reviewed vendor policy.',
    });
    assert.equal(req.candidates.length, 2);
    const ev = evaluateWorkRerank({
      w_1: { score: 0.2 },
      w_2: { score: 2.6 },
      needs_deep_history: { noul: 0.05 },
      working_memory_relevant: { noul: 0.1 },
    }, req.candidates, { minScore: WORK_RERANK_DEFAULTS.minScore });
    assert.equal(ev.relevantWork.length, 0);
    assert.equal(ev.relevantDigestLines.length, 1);

    const reranked = await rerankWorkHistory({
      query: 'Check calendar events for today',
      workHits: [{ id: 'w-old', type: 'M', title: 'Draft NDA', output_blurb: 'Sent NDA' }],
      digestText: '## Recent Work\n- [done] Draft NDA',
      workingMemory: '- [2026-12-16] Reviewed vendor policy.',
      decisions: {
        async decide() {
          return {
            ok: true, durationMs: 110,
            answers: { w_1: { score: 0.1 }, w_2: { score: 0.2 }, needs_deep_history: { noul: 0.05 }, working_memory_relevant: { noul: 0.05 } },
          };
        },
      },
    });
    assert.equal(reranked.usedDecisions, true);
    assert.equal(reranked.relevantWork.length, 0);
    assert.equal(reranked.digestCount, 0);
    assert.equal(reranked.workingMemoryRelevant, false);

    assert.equal(shouldSkipRecallSynthesis({
      matchedCoreCount: 0, kbCount: 0, workCount: 0, digestCount: 0, resourceCount: 0,
      workingMemoryRelevant: false, deepHistoryScore: 0.05, usedDecisions: true,
    }).skip, true);

    assert.equal(shouldSkipRecallSynthesis({
      matchedCoreCount: 0, kbCount: 0, workCount: 0, digestCount: 0, resourceCount: 0,
      workingMemoryRelevant: false, deepHistoryScore: 0.8, usedDecisions: true,
    }).skip, false);
  });

  it('skips routine lessons when below threshold and fails open on error', async () => {
    const skip = await evaluateLessonWorthiness({
      scope: 'project',
      targetName: 'General',
      goal: 'Check today calendar',
      outcome: 'No events scheduled today.',
      decisions: { async decide() { return { ok: true, durationMs: 90, answers: { contains_durable_lesson: { noul: 0.08 } } }; } },
      settings: LESSON_GATE_DEFAULTS,
    });
    assert.equal(skip.worthy, false);

    const failOpen = await evaluateLessonWorthiness({
      scope: 'project',
      targetName: 'General',
      goal: 'Migrate DB',
      outcome: 'Found locking pitfall',
      decisions: { async decide() { return { ok: false, error: 'timeout' }; } },
    });
    assert.equal(failOpen.worthy, true);
  });
});
