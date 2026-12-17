// agent/organs/temporal-memory/semantic-rerank.mjs: single-pass Decision2 semantic reranker for
// Core Memory entries during recall. Supplements lexical keyword matching by scoring up to
// `maxCandidates` active non-resource entries against the enriched query with parallel rubric
// questions (`gemini-decision-2`), surfacing synonym/semantic matches and dropping irrelevant hits.
// Called by agent/organs/temporal-memory/memory.mjs; fails open to lexical matches on any error.

import { readScoreAnswer, scoreQuestion } from '../../providers/vertex-decisions.mjs';
import { rankCoreMemory } from './core-memory-rank.mjs';

/** Default parameters for Decision2 Core Memory reranking. */
export const MEMORY_RERANK_DEFAULTS = Object.freeze({
  enabled: true,
  minScore: 1.6,
  maxCandidates: 60,
  topK: 10,
});

/** Ordered 0–3 relevance rubric for Decision2 `score` evaluation. */
export const RELEVANCE_RUBRIC = Object.freeze([
  '0: Irrelevant — unrelated topic, person, system, or project',
  '1: Tangential — shares a generic word or domain but does not help answer this request',
  '2: Relevant — useful background, preference, constraint, or related precedent',
  '3: Directly critical — exact policy, precedent, command, ID, or answer needed for this request',
]);

function entryValueScore(e) {
  const imp = Number.isFinite(Number(e?.importance)) ? Number(e.importance) : 0.5;
  const conf = Number.isFinite(Number(e?.confidence)) ? Number(e.confidence) : 0.9;
  return imp * conf;
}

/**
 * Selects a deduplicated pool of active non-resource Core Memory candidates: lexical matches first,
 * followed by remaining entries ranked by intrinsic value so semantic hits without keyword overlap
 * still enter evaluation.
 *
 * @param {object} p
 * @param {object[]} [p.entries]
 * @param {object[]} [p.lexicalMatched]
 * @param {number}   [p.maxCandidates=60]
 * @returns {object[]}
 */
export function selectRerankPool({ entries = [], lexicalMatched = [], maxCandidates = MEMORY_RERANK_DEFAULTS.maxCandidates } = {}) {
  const cap = Number.isInteger(maxCandidates) && maxCandidates > 0 ? maxCandidates : MEMORY_RERANK_DEFAULTS.maxCandidates;
  const seen = new Set();
  const pool = [];
  const pushIfEligible = (e) => {
    if (!e || e.category === 'resources') return;
    const key = e.id || `${e.category || '?'}:${e.fact || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    pool.push(e);
  };
  for (const e of lexicalMatched || []) {
    if (pool.length >= cap) break;
    pushIfEligible(e);
  }
  if (pool.length < cap) {
    const rest = rankCoreMemory((entries || []).filter((e) => e && e.category !== 'resources'), []);
    for (const e of rest) {
      if (pool.length >= cap) break;
      pushIfEligible(e);
    }
  }
  return pool;
}

/**
 * Builds the Vertex AI Decisions request to score candidate Core Memory entries against `query`.
 *
 * @param {object} p
 * @param {string}   p.query
 * @param {object[]} p.candidates
 * @returns {{input: string, questions: Record<string, object>}}
 */
export function buildMemoryRerankRequest({ query, candidates = [] }) {
  const lines = candidates.map((e, i) => {
    const tags = Array.isArray(e.tags) && e.tags.length ? ` [tags: ${e.tags.join(', ')}]` : '';
    const fact = String(e.fact || '').replace(/\s+/g, ' ').trim().slice(0, 260);
    return `M${i + 1}: [${e.category || 'general'}] (${e.id || `entry_${i + 1}`}) ${fact}${tags}`;
  });
  const input = [
    '## Query / Task Context',
    String(query || '').trim().slice(0, 2000),
    '',
    '## Candidate Core Memory Entries',
    ...lines,
  ].join('\n');

  const questions = {};
  candidates.forEach((_e, i) => {
    const key = `m_${i + 1}`;
    questions[key] = scoreQuestion(
      `Rate how relevant candidate memory entry M${i + 1} is for answering or executing the Query.`,
      RELEVANCE_RUBRIC,
    );
  });
  return { input, questions };
}

/**
 * Evaluates Decision2 rubric scores into the filtered, ranked Core Memory subset.
 *
 * @param {object}   answers
 * @param {object[]} candidates
 * @param {object}   [opts]
 * @param {number}   [opts.minScore=1.6]
 * @param {number}   [opts.topK=10]
 * @returns {{entries: object[], scores: Record<string, number>}}
 */
export function evaluateMemoryRerank(answers, candidates = [], {
  minScore = MEMORY_RERANK_DEFAULTS.minScore,
  topK = MEMORY_RERANK_DEFAULTS.topK,
} = {}) {
  const scores = {};
  const kept = [];
  if (!answers || typeof answers !== 'object') return { entries: [], scores };
  candidates.forEach((entry, i) => {
    const key = `m_${i + 1}`;
    const parsed = readScoreAnswer(answers[key]);
    if (parsed.score === null) return;
    scores[entry.id || key] = parsed.score;
    if (parsed.score >= minScore) {
      kept.push({ entry, score: parsed.score });
    }
  });
  kept.sort((a, b) => (
    (b.score - a.score)
    || (entryValueScore(b.entry) - entryValueScore(a.entry))
    || String(b.entry.createdAt || '').localeCompare(String(a.entry.createdAt || ''))
  ));
  return { entries: kept.slice(0, Math.max(1, topK)).map((x) => x.entry), scores };
}

/**
 * Reranks Core Memory entries using Decision2 when enabled, failing open to `lexicalMatched` on
 * missing client, disabled setting, or API error.
 *
 * @param {object} p
 * @param {string}        p.query
 * @param {object[]}      [p.entries]
 * @param {object[]}      [p.lexicalMatched]
 * @param {object|null}   [p.decisions]
 * @param {object}        [p.settings]
 * @param {Function}      [p.log]
 * @returns {Promise<{matched: object[], usedDecisions: boolean, scores?: object, usage?: object, durationMs?: number}>}
 */
export async function rerankCoreMemory({
  query,
  entries = [],
  lexicalMatched = [],
  decisions = null,
  settings = {},
  log = () => {},
} = {}) {
  const cfg = { ...MEMORY_RERANK_DEFAULTS, ...(settings || {}) };
  if (!decisions || typeof decisions.decide !== 'function' || !cfg.enabled || !String(query || '').trim()) {
    return { matched: lexicalMatched, usedDecisions: false };
  }
  const pool = selectRerankPool({ entries, lexicalMatched, maxCandidates: cfg.maxCandidates });
  if (pool.length === 0) return { matched: lexicalMatched, usedDecisions: false };

  const req = buildMemoryRerankRequest({ query, candidates: pool });
  const res = await decisions.decide({ stage: 'memory_rerank', input: req.input, questions: req.questions });
  if (!res?.ok) {
    log('WARN', `[memory-rerank] Decision2 unavailable (${res?.error || 'unknown'}); using lexical matches`);
    return { matched: lexicalMatched, usedDecisions: false };
  }
  const { entries: ranked, scores } = evaluateMemoryRerank(res.answers, pool, { minScore: cfg.minScore, topK: cfg.topK });
  log('INFO', `[memory-rerank] scored ${pool.length} entries -> ${ranked.length} relevant in ${res.durationMs || 0}ms`);
  return { matched: ranked, usedDecisions: true, scores, usage: res.usage, durationMs: res.durationMs };
}
