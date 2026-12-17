// agent/work/company-knowledge-decisions.mjs: Vertex AI Decision2 semantic reranking and
// curator classification for Company Knowledge, isolated from agent/work/company-knowledge.mjs
// so the Cloud Run dashboard bundle stays independent of agent/providers/.

import {
  choiceQuestion,
  noulQuestion,
  readChoiceAnswer,
  readNoulScore,
  readScoreAnswer,
  scoreQuestion,
} from '../providers/vertex-decisions.mjs';
import {
  KNOWLEDGE_CATEGORIES,
  KNOWLEDGE_LAYERS,
  KNOWLEDGE_TAXONOMY,
  inferKnowledgeLayer,
  normalizeCategory,
  searchCompanyKnowledge,
} from './company-knowledge.mjs';

export const KB_RERANK_DEFAULTS = Object.freeze({
  enabled: true,
  minScore: 1.6,
  maxCandidates: 40,
});

const KB_RELEVANCE_RUBRIC = Object.freeze([
  '0: Irrelevant — unrelated subject or policy',
  '1: Tangential — shares loose terminology only',
  '2: Relevant — useful company source or precedent for this topic',
  '3: Directly authoritative — exact policy, Q&A precedent, or commitment answering this request',
]);

/**
 * Builds a single-pass Decision2 request to semantically score candidate Company Knowledge items
 * against `query`.
 *
 * @param {object} p
 * @param {string}   p.query
 * @param {object[]} p.candidates
 * @returns {{input: string, questions: Record<string, object>}}
 */
export function buildKnowledgeRerankRequest({ query, candidates = [] }) {
  const lines = candidates.map((h, i) => {
    const body = String(h.snippet || h.abstract || '').replace(/\s+/g, ' ').trim().slice(0, 260);
    return `K${i + 1}: [${h.hitType}:${h.category}] ${h.title} — ${body}`;
  });
  const input = [
    '## Query',
    String(query || '').trim().slice(0, 1500),
    '',
    '## Candidate Company Knowledge Items',
    ...lines,
  ].join('\n');
  const questions = {};
  candidates.forEach((_h, i) => {
    questions[`k_${i + 1}`] = scoreQuestion(
      `Rate how relevant knowledge item K${i + 1} is to answering the Query.`,
      KB_RELEVANCE_RUBRIC,
    );
  });
  return { input, questions };
}

/**
 * Evaluates Decision2 scores for Company Knowledge candidates, filtering below `minScore` and
 * sorting best-first while preserving lexical & precedent tie-breakers.
 *
 * @param {object}   answers
 * @param {object[]} candidates
 * @param {object}   [opts]
 * @param {number}   [opts.minScore=1.6]
 * @param {number}   [opts.limit=8]
 * @returns {object[]}
 */
export function evaluateKnowledgeRerank(answers, candidates = [], {
  minScore = KB_RERANK_DEFAULTS.minScore,
  limit = 8,
} = {}) {
  if (!answers || typeof answers !== 'object') return [];
  const scored = [];
  candidates.forEach((item, i) => {
    const parsed = readScoreAnswer(answers[`k_${i + 1}`]);
    if (parsed.score === null || parsed.score < minScore) return;
    scored.push({ ...item, semanticScore: Number(parsed.score.toFixed(3)) });
  });
  return scored
    .sort((a, b) => (b.semanticScore - a.semanticScore) || (b.score - a.score) || (a.hitType === 'precedent' ? -1 : 1))
    .slice(0, Math.max(1, limit));
}

/**
 * Searches Company Knowledge with optional Vertex AI Decision2 semantic reranking across zero-overlap
 * candidates, failing open to lexical ranking when Decision2 is disabled or unavailable.
 */
export async function searchCompanyKnowledgeWithDecisions(db, {
  query = '',
  category = '',
  layer = 'all',
  kind = 'all',
  freshOnly = false,
  sinceDays = 0,
  limit = 8,
  now = Date.now,
  decisions = null,
  decisionsSettings = {},
  log = () => {},
} = {}) {
  const qStr = String(query || '').trim();
  const cfg = { ...KB_RERANK_DEFAULTS, ...(decisionsSettings || {}) };
  const wantSemanticPool = Boolean(decisions && typeof decisions.decide === 'function' && cfg.enabled && qStr);
  if (!wantSemanticPool) {
    return searchCompanyKnowledge(db, { query, category, layer, kind, freshOnly, sinceDays, limit, now });
  }

  const maxLimit = Math.max(1, Math.min(Number(limit) || 8, 50));
  const maxCand = Number.isInteger(cfg.maxCandidates) && cfg.maxCandidates > 0 ? cfg.maxCandidates : KB_RERANK_DEFAULTS.maxCandidates;
  const allCandidates = await searchCompanyKnowledge(db, {
    query,
    category,
    layer,
    kind,
    freshOnly,
    sinceDays,
    limit: maxLimit,
    now,
    includeZeroOverlap: true,
  });

  const pool = allCandidates.slice(0, maxCand);
  if (pool.length > 0) {
    const req = buildKnowledgeRerankRequest({ query: qStr, candidates: pool });
    const res = await decisions.decide({ stage: 'kb_rerank', input: req.input, questions: req.questions });
    if (res?.ok) {
      const reranked = evaluateKnowledgeRerank(res.answers, pool, { minScore: cfg.minScore, limit: maxLimit });
      log('INFO', `[kb-rerank] scored ${pool.length} KB items -> ${reranked.length} relevant in ${res.durationMs || 0}ms`);
      return reranked;
    }
    log('WARN', `[kb-rerank] Decision2 unavailable (${res?.error || 'unknown'}); using lexical KB hits`);
  }

  return allCandidates.filter((h) => h.score > 0).slice(0, maxLimit);
}

/**
 * Classifies a Company Knowledge document (9 categories, core vs. pulse layer, PII presence, and
 * duplicate check) via one Decision2 pass, failing open to deterministic heuristics when disabled
 * or unavailable.
 *
 * @param {object} p
 * @param {string}        [p.title]
 * @param {string}        [p.kind]
 * @param {string}        [p.subject]
 * @param {string}        [p.summary]
 * @param {string}        [p.bodyPreview]
 * @param {string[]}      [p.existingTitles]
 * @param {object|null}   [p.decisions]
 * @returns {Promise<{category: string, layer: string, containsPii: boolean, isDuplicate: boolean, usedDecisions: boolean, confidence?: object}>}
 */
export async function classifyCompanyKnowledgeWithDecisions({
  title = '',
  kind = '',
  subject = '',
  summary = '',
  bodyPreview = '',
  existingTitles = [],
  decisions = null,
} = {}) {
  const fallbackCategory = normalizeCategory(`${title} ${kind} ${subject} ${summary}`, 'general');
  const fallbackLayer = inferKnowledgeLayer({ title, kind, subject, summary });
  if (!decisions || typeof decisions.decide !== 'function') {
    return { category: fallbackCategory, layer: fallbackLayer, containsPii: false, isDuplicate: false, usedDecisions: false };
  }

  const input = [
    `Title: ${String(title || '').trim()}`,
    ...(kind ? [`Kind: ${String(kind).trim()}`] : []),
    ...(subject ? [`Subject: ${String(subject).trim()}`] : []),
    ...(summary ? [`Summary: ${String(summary).trim().slice(0, 600)}`] : []),
    ...(bodyPreview ? [`Body Excerpt:\n${String(bodyPreview).trim().slice(0, 2000)}`] : []),
    ...(existingTitles.length ? [`Existing Indexed Titles:\n- ${existingTitles.slice(0, 25).join('\n- ')}`] : []),
  ].join('\n');

  const categoryCriteria = Object.fromEntries(
    KNOWLEDGE_CATEGORIES.map((id) => [id, KNOWLEDGE_TAXONOMY[id]?.label || id]),
  );
  const questions = {
    category: choiceQuestion('Which knowledge category best fits this document?', categoryCriteria),
    layer: choiceQuestion('Should this document live in Core Canon or Live Pulse?', {
      core: 'Durable company canon: policies, standards, playbooks, architectures, SOPs, handbooks, legal/security specs',
      pulse: 'Point-in-time live operational update: weekly digest, announcement, release notes, incident update, ticket triage, chat note',
    }),
    contains_pii: noulQuestion(
      'Does the document excerpt contain unredacted personal identifiers (private emails, phone numbers, SSNs, home addresses, or confidential personal employee/customer records)?',
      {
        trueDescription: 'Unredacted sensitive personal identifiers or private HR/customer data present.',
        falseDescription: 'Corporate product/policy/security content without unredacted sensitive personal data (corporate contact placeholders excluded).',
      },
    ),
  };
  if (existingTitles.length > 0) {
    questions.is_duplicate = noulQuestion(
      'Does this document duplicate one of the Existing Indexed Titles?',
      {
        trueDescription: 'Covers the exact same document, version, or update already listed in Existing Indexed Titles.',
        falseDescription: 'New or substantially distinct document not covered by Existing Indexed Titles.',
      },
    );
  }

  const res = await decisions.decide({ stage: 'kb_classify', input, questions });
  if (!res?.ok) {
    return { category: fallbackCategory, layer: fallbackLayer, containsPii: false, isDuplicate: false, usedDecisions: false };
  }

  const catAns = readChoiceAnswer(res.answers?.category);
  const layerAns = readChoiceAnswer(res.answers?.layer);
  const piiScore = readNoulScore(res.answers?.contains_pii) ?? 0;
  const dupScore = existingTitles.length > 0 ? (readNoulScore(res.answers?.is_duplicate) ?? 0) : 0;

  const catConf = catAns.choice ? (catAns.probabilities[catAns.choice] ?? catAns.confidence ?? 0) : 0;
  const layerConf = layerAns.choice ? (layerAns.probabilities[layerAns.choice] ?? layerAns.confidence ?? 0) : 0;

  return {
    category: catConf >= 0.6 && KNOWLEDGE_CATEGORIES.includes(catAns.choice) ? catAns.choice : fallbackCategory,
    layer: layerConf >= 0.6 && KNOWLEDGE_LAYERS.includes(layerAns.choice) ? layerAns.choice : fallbackLayer,
    containsPii: piiScore >= 0.85,
    isDuplicate: dupScore >= 0.85,
    usedDecisions: true,
    confidence: { category: catConf, layer: layerConf, containsPii: piiScore, isDuplicate: dupScore },
  };
}
