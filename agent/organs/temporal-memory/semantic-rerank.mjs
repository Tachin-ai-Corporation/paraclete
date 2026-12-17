// agent/organs/temporal-memory/semantic-rerank.mjs: Decision2 semantic reranking and short-circuit
// gates for temporal memory recall and post-mission lesson maintenance. Scores Core Memory, recent
// episodic work hits, and digest entries via `gemini-decision-2`, short-circuits empty Flash recall
// synthesis when no layer is relevant, and gates unnecessary lesson-maintenance Flash calls.

import { noulQuestion, readNoulScore, readScoreAnswer, scoreQuestion } from '../../providers/vertex-decisions.mjs';
import { rankCoreMemory } from './core-memory-rank.mjs';

/** Default parameters for Decision2 Core Memory reranking. */
export const MEMORY_RERANK_DEFAULTS = Object.freeze({
  enabled: true,
  minScore: 1.6,
  maxCandidates: 60,
  topK: 10,
});

/** Default parameters for Decision2 episodic work reranking & recall short-circuiting. */
export const WORK_RERANK_DEFAULTS = Object.freeze({
  enabled: true,
  minScore: 1.6,
  maxCandidates: 25,
  shortcircuitEnabled: true,
  deepHistoryMax: 0.3,
});

/** Default parameters for Decision2 post-mission lesson worthiness gating. */
export const LESSON_GATE_DEFAULTS = Object.freeze({
  enabled: true,
  minScore: 0.65,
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

/** Extracts individual bullet lines from `recentWorkDigest()` markdown output. */
export function extractDigestLines(digestText, limit = 15) {
  if (!digestText) return [];
  return String(digestText)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('- '))
    .slice(0, Math.max(1, limit));
}

/**
 * Builds a single-pass Decision2 request scoring episodic work hits, recent digest bullets,
 * optional working-memory context, and whether older 180-day work history is likely required.
 */
export function buildWorkRerankRequest({
  query = '',
  workHits = [],
  digestLines = [],
  workingMemory = '',
  maxCandidates = WORK_RERANK_DEFAULTS.maxCandidates,
} = {}) {
  const candidates = [];
  for (const h of workHits || []) {
    if (candidates.length >= maxCandidates) break;
    const summary = `[work:${h.type || 'M'}] (${h.id || '?'}) ${h.title || h.instruction_blurb || ''} — ${String(h.output_blurb || '').replace(/\s+/g, ' ').trim()}`.slice(0, 260);
    candidates.push({ kind: 'work', item: h, line: summary });
  }
  for (const d of digestLines || []) {
    if (candidates.length >= maxCandidates) break;
    candidates.push({ kind: 'digest', item: d, line: String(d).replace(/\s+/g, ' ').trim().slice(0, 240) });
  }

  const wmText = String(workingMemory || '').trim().slice(0, 1500);
  const input = [
    '## Query / Task Context',
    String(query || '').trim().slice(0, 2000),
    ...(wmText ? ['', '## Working Memory (MEMORY.md)', wmText] : []),
    ...(candidates.length ? ['', '## Candidate Episodic Work & Recent Digest Items', ...candidates.map((c, i) => `W${i + 1}: ${c.line}`)] : []),
  ].join('\n');

  const questions = {
    needs_deep_history: noulQuestion(
      'Does answering or executing the Query safely depend on recalling older past work or prior project history not provided above?',
      {
        trueDescription: 'References an earlier project, past decision, prior email/contract, or historical workflow likely stored in 180-day work history.',
        falseDescription: 'Self-contained request, live external check (calendar/inbox/files), or covered by current context without digging into 180-day history.',
      },
    ),
  };
  if (wmText) {
    questions.working_memory_relevant = noulQuestion(
      'Does Working Memory (MEMORY.md) contain facts, active tasks, or notes directly useful for this Query?',
      {
        trueDescription: 'Contains a note, constraint, or ongoing thread related to the Query.',
        falseDescription: 'Contains only unrelated notes for other tasks or days.',
      },
    );
  }
  candidates.forEach((_c, i) => {
    questions[`w_${i + 1}`] = scoreQuestion(
      `Rate how relevant episodic work item W${i + 1} is for answering or executing the Query.`,
      RELEVANCE_RUBRIC,
    );
  });

  return { input, questions, candidates };
}

/** Evaluates `buildWorkRerankRequest()` answers into relevant work hits, digest lines, and flags. */
export function evaluateWorkRerank(answers, candidates = [], {
  minScore = WORK_RERANK_DEFAULTS.minScore,
} = {}) {
  const relevantWork = [];
  const relevantDigestLines = [];
  if (!answers || typeof answers !== 'object') {
    return { relevantWork, relevantDigestLines, deepHistoryScore: null, workingMemoryScore: null };
  }
  candidates.forEach((c, i) => {
    const parsed = readScoreAnswer(answers[`w_${i + 1}`]);
    if (parsed.score === null || parsed.score < minScore) return;
    if (c.kind === 'work') relevantWork.push({ ...c.item, semanticScore: parsed.score });
    else relevantDigestLines.push(c.item);
  });
  return {
    relevantWork,
    relevantDigestLines,
    deepHistoryScore: readNoulScore(answers.needs_deep_history),
    workingMemoryScore: answers.working_memory_relevant ? readNoulScore(answers.working_memory_relevant) : null,
  };
}

/**
 * Semantically filters episodic work hits + recent digest bullets and evaluates whether working
 * memory or deep 180-day history is needed. Fails open cleanly when disabled or unavailable.
 */
export async function rerankWorkHistory({
  query = '',
  workHits = [],
  digestText = '',
  workingMemory = '',
  decisions = null,
  settings = {},
  log = () => {},
} = {}) {
  const cfg = { ...WORK_RERANK_DEFAULTS, ...(settings || {}) };
  const digestLines = extractDigestLines(digestText, cfg.maxCandidates);
  if (!decisions || typeof decisions.decide !== 'function' || !cfg.enabled || !String(query || '').trim()) {
    return {
      usedDecisions: false,
      relevantWork: workHits,
      digestText,
      digestCount: digestLines.length,
      deepHistoryScore: null,
      workingMemoryRelevant: Boolean(String(workingMemory || '').trim()),
    };
  }
  if (workHits.length === 0 && digestLines.length === 0 && !String(workingMemory || '').trim()) {
    return {
      usedDecisions: false,
      relevantWork: [],
      digestText: '',
      digestCount: 0,
      deepHistoryScore: null,
      workingMemoryRelevant: false,
    };
  }

  const req = buildWorkRerankRequest({
    query,
    workHits,
    digestLines,
    workingMemory,
    maxCandidates: cfg.maxCandidates,
  });
  const res = await decisions.decide({ stage: 'work_rerank', input: req.input, questions: req.questions });
  if (!res?.ok) {
    log('WARN', `[work-rerank] Decision2 unavailable (${res?.error || 'unknown'}); keeping lexical work history`);
    return {
      usedDecisions: false,
      relevantWork: workHits,
      digestText,
      digestCount: digestLines.length,
      deepHistoryScore: null,
      workingMemoryRelevant: Boolean(String(workingMemory || '').trim()),
    };
  }

  const evaluated = evaluateWorkRerank(res.answers, req.candidates, { minScore: cfg.minScore });
  const wmRel = evaluated.workingMemoryScore === null
    ? Boolean(String(workingMemory || '').trim())
    : evaluated.workingMemoryScore >= 0.5;
  const filteredDigest = evaluated.relevantDigestLines.length > 0
    ? `## Recent Work (Decision2 relevant)\n${evaluated.relevantDigestLines.join('\n')}`
    : '';
  log('INFO', `[work-rerank] scored ${req.candidates.length} episodic items -> work=${evaluated.relevantWork.length} digest=${evaluated.relevantDigestLines.length} deepHistory=${(evaluated.deepHistoryScore ?? 0).toFixed(2)} in ${res.durationMs || 0}ms`);
  return {
    usedDecisions: true,
    relevantWork: evaluated.relevantWork,
    digestText: filteredDigest,
    digestCount: evaluated.relevantDigestLines.length,
    deepHistoryScore: evaluated.deepHistoryScore,
    workingMemoryRelevant: wmRel,
    usage: res.usage,
    durationMs: res.durationMs,
  };
}

/**
 * Determines whether memory synthesis (`callAgent('temporal-memory', ...)`) can be safely
 * skipped because Decision2 confirmed zero relevant items across Core Memory, KB, episodic work,
 * recent digest, working memory, resource ledger, and deep history.
 */
export function shouldSkipRecallSynthesis({
  matchedCoreCount = 0,
  kbCount = 0,
  workCount = 0,
  digestCount = 0,
  resourceCount = 0,
  workingMemoryRelevant = false,
  deepHistoryScore = null,
  usedDecisions = false,
  settings = {},
} = {}) {
  const cfg = { ...WORK_RERANK_DEFAULTS, ...(settings || {}) };
  if (!cfg.shortcircuitEnabled || !usedDecisions) {
    return { skip: false, reason: !usedDecisions ? 'no-decisions' : 'disabled' };
  }
  const hasAnyRelevant = matchedCoreCount > 0 || kbCount > 0 || workCount > 0 || digestCount > 0 || resourceCount > 0 || workingMemoryRelevant;
  if (hasAnyRelevant) {
    return { skip: false, reason: 'has-relevant-candidates' };
  }
  if ((deepHistoryScore ?? 0) >= cfg.deepHistoryMax) {
    return { skip: false, reason: 'deep-history-needed' };
  }
  return { skip: true, reason: 'zero-relevant-candidates' };
}

/**
 * Gates post-mission lesson maintenance (`recordLessons`) before calling Flash on the
 * temporal-memory organ. Fails open (`worthy: true`) whenever disabled or unavailable.
 */
export async function evaluateLessonWorthiness({
  scope = 'project',
  targetName = '',
  existingContext = '',
  goal = '',
  outcome = '',
  decisions = null,
  settings = {},
  log = () => {},
} = {}) {
  const cfg = { ...LESSON_GATE_DEFAULTS, ...(settings || {}) };
  if (!decisions || typeof decisions.decide !== 'function' || !cfg.enabled) {
    return { worthy: true, usedDecisions: false, reason: 'disabled' };
  }
  const input = [
    `Scope: ${scope === 'playbook' ? 'process_playbook' : 'project'} (${targetName || 'unknown'})`,
    ...(existingContext ? [`Existing Context (already recorded):\n${String(existingContext).slice(0, 1500)}`] : []),
    `Mission Goal: ${String(goal || '').replace(/\s+/g, ' ').trim().slice(0, 500)}`,
    `Mission Outcome: ${String(outcome || '').replace(/\s+/g, ' ').trim().slice(0, 1800)}`,
  ].join('\n\n');

  const res = await decisions.decide({
    stage: 'lesson_gate',
    input,
    questions: {
      contains_durable_lesson: noulQuestion(
        'Did this mission reveal a NEW durable, reusable lesson (constraint, pitfall, edge case, or workflow nuance) NOT already captured in Existing Context?',
        {
          trueDescription: 'Reveals a reusable rule, constraint, failure cause, workaround, or domain nuance worth preserving for future runs.',
          falseDescription: 'Routine read-only lookup, normal execution with nothing new learned, or only restates Existing Context.',
        },
      ),
    },
  });
  if (!res?.ok) {
    log('WARN', `[lesson-gate] Decision2 unavailable (${res?.error || 'unknown'}); allowing Flash lesson check`);
    return { worthy: true, usedDecisions: false, reason: 'api-error' };
  }
  const score = readNoulScore(res.answers?.contains_durable_lesson);
  if (score === null) {
    return { worthy: true, usedDecisions: false, reason: 'unparseable' };
  }
  const worthy = score >= cfg.minScore;
  log('INFO', `[lesson-gate] ${scope}:${targetName || 'target'} score=${score.toFixed(3)} -> ${worthy ? 'RUN_FLASH' : 'SKIP'} in ${res.durationMs || 0}ms`);
  return {
    worthy,
    score,
    usedDecisions: true,
    reason: worthy ? 'durable-lesson-likely' : 'routine-nothing-new',
    usage: res.usage,
    durationMs: res.durationMs,
  };
}
