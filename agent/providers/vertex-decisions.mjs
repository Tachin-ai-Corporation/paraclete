// agent/providers/vertex-decisions.mjs: single-pass structured evaluation calls to Gemini Decision
// models on Vertex AI (locations/global/decisions), using the VM's IAM OAuth2 token with zero API
// keys. Evaluates multiple typed questions (noul, choice, score) over a shared context with zero
// output tokens. Used by Cerebellum milestone verification and other high-frequency brain gates;
// callers always fail open to generative Vertex organs when a call fails or confidence is uncertain.

import { getAccessToken as getVmAccessToken } from '../auth/metadata-token.mjs';

/** Default Decision model and Vertex endpoint location. Callers pass the contracts values. */
export const DEFAULT_DECISIONS_MODEL = 'gemini-decision-2';
export const DEFAULT_DECISIONS_LOCATION = 'global';

/**
 * Builds a binary yes/no (`noul`) question for the Vertex AI Decisions API.
 *
 * @param {string} instructions
 * @param {object} [o]
 * @param {string} [o.trueDescription]
 * @param {string} [o.falseDescription]
 * @returns {object}
 */
export function noulQuestion(instructions, { trueDescription, falseDescription } = {}) {
  const criteria = {
    ...(trueDescription ? { true_description: trueDescription } : {}),
    ...(falseDescription ? { false_description: falseDescription } : {}),
  };
  return {
    type: 'noul',
    instructions,
    ...(Object.keys(criteria).length > 0 ? { criteria } : {}),
  };
}

/**
 * Builds a discrete single-select (`choice`) question (2–255 options) for the Decisions API.
 *
 * @param {string} instructions
 * @param {Record<string, string>} criteria - map of option key to description
 * @returns {object}
 */
export function choiceQuestion(instructions, criteria) {
  return { type: 'choice', instructions, criteria };
}

/**
 * Builds an ordered rubric (`score`) question (2–255 levels) for the Decisions API.
 *
 * @param {string} instructions
 * @param {string[]} criteria - ordered rubric descriptions, lowest level first (0-indexed)
 * @returns {object}
 */
export function scoreQuestion(instructions, criteria) {
  return { type: 'score', instructions, criteria };
}

/**
 * Extracts a numeric probability/score from a Decisions API `noul` answer, or null if absent.
 * Handles Vertex wire keys (`noul`, `confidence`) and synthetic test fixtures (`score`).
 *
 * @param {object|null|undefined} answer
 * @returns {number|null}
 */
export function readNoulScore(answer) {
  const raw = answer?.noul ?? answer?.confidence ?? answer?.score;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

/**
 * Extracts selected choice, top confidence, and per-option probability map from a Decisions API
 * `choice` answer. Handles Vertex wire keys (`choice`, `confidence`, `probabilities`) and falls
 * back to `scores` when provided by test fixtures.
 *
 * @param {object|null|undefined} answer
 * @returns {{choice: string|null, confidence: number|null, probabilities: Record<string, number>}}
 */
export function readChoiceAnswer(answer) {
  const choice = typeof answer?.choice === 'string' && answer.choice ? answer.choice : null;
  const probSource = answer?.probabilities && typeof answer.probabilities === 'object'
    ? answer.probabilities
    : (answer?.scores && typeof answer.scores === 'object' ? answer.scores : {});
  const probabilities = {};
  for (const [key, val] of Object.entries(probSource)) {
    if (typeof val === 'number' && Number.isFinite(val)) probabilities[key] = val;
  }
  let confidence = typeof answer?.confidence === 'number' && Number.isFinite(answer.confidence) ? answer.confidence : null;
  if (confidence === null && choice && typeof probabilities[choice] === 'number') {
    confidence = probabilities[choice];
  }
  return { choice, confidence, probabilities };
}

/**
 * Extracts numeric expected score, top confidence, and per-level probability map from a
 * Decisions API `score` answer. Handles Vertex wire keys (`score`, `confidence`, `probabilities`)
 * and synthetic test fixtures.
 *
 * @param {object|null|undefined} answer
 * @returns {{score: number|null, confidence: number|null, probabilities: Record<string, number>}}
 */
export function readScoreAnswer(answer) {
  const score = typeof answer?.score === 'number' && Number.isFinite(answer.score) ? answer.score : null;
  const probSource = answer?.probabilities && typeof answer.probabilities === 'object'
    ? answer.probabilities
    : (answer?.scores && typeof answer.scores === 'object' ? answer.scores : {});
  const probabilities = {};
  for (const [key, val] of Object.entries(probSource)) {
    if (typeof val === 'number' && Number.isFinite(val)) probabilities[key] = val;
  }
  const confidence = typeof answer?.confidence === 'number' && Number.isFinite(answer.confidence)
    ? answer.confidence
    : null;
  return { score, confidence, probabilities };
}

/**
 * Creates a Vertex AI Decisions client using application IAM OAuth tokens.
 *
 * @param {object}   config
 * @param {string}   config.projectId                    GCP project hosting Vertex AI calls
 * @param {string}   [config.location='global']          Vertex AI location (Decisions runs on 'global')
 * @param {string}   [config.model='gemini-decision-2']  decision model id
 * @param {number}   [config.timeoutMs=10000]            request timeout in milliseconds
 * @param {Function} [config.getAccessToken]             async () => bearer token (injectable for tests)
 * @param {Function} [config.fetch]                      fetch implementation (injectable for tests)
 * @param {Function} [config.logger]                     (level, msg) logger
 * @param {Function} [config.now]                        clock in milliseconds (injectable for tests)
 * @returns {{decide: Function, url: string, model: string}}
 */
export function createVertexDecisions(config = {}) {
  if (!config.projectId) throw new Error('createVertexDecisions: projectId is required');
  const log = config.logger || ((...args) => console.log('[vertex-decisions]', ...args));
  const getAccessToken = config.getAccessToken || getVmAccessToken;
  const fetchImpl = config.fetch || globalThis.fetch;
  const now = config.now || Date.now;
  const location = config.location || DEFAULT_DECISIONS_LOCATION;
  const model = config.model || DEFAULT_DECISIONS_MODEL;
  const defaultTimeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 10_000;
  const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
  const url = `https://${host}/v1beta1/projects/${config.projectId}/locations/${location}/decisions`;

  /**
   * Evaluates one shared input against one or more typed questions in a single forward pass.
   * Never throws on transport, auth, or API errors: logs a warning and returns `{ ok: false }`
   * so callers can fail open to the standard generative path.
   *
   * @param {object} p
   * @param {string|Array} p.input      shared text or multimodal parts evaluated across all questions
   * @param {Record<string, object>} p.questions map of question id to typed question definition
   * @param {string} [p.stage='']       telemetry stage tag
   * @param {number} [p.timeoutMs]      per-call timeout override
   * @param {string} [p.model]          per-call model override
   * @returns {Promise<{ok: boolean, answers?: object, usage?: object, durationMs: number, model: string, status?: number, error?: string}>}
   */
  async function decide({ input, questions, stage = '', timeoutMs, model: overrideModel } = {}) {
    const usedModel = overrideModel || model;
    const startedAt = now();
    if (!input || (typeof input === 'string' && !input.trim()) || (Array.isArray(input) && input.length === 0)) {
      return { ok: false, durationMs: Math.max(0, now() - startedAt), model: usedModel, error: 'input is required' };
    }
    const qKeys = questions && typeof questions === 'object' ? Object.keys(questions) : [];
    if (qKeys.length === 0) {
      return { ok: false, durationMs: Math.max(0, now() - startedAt), model: usedModel, error: 'questions must be a non-empty object' };
    }
    const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : defaultTimeoutMs;
    try {
      const token = await getAccessToken();
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: usedModel, input, questions }),
        signal: AbortSignal.timeout(effectiveTimeout),
      });
      const durationMs = Math.max(0, now() - startedAt);
      const rawText = await response.text().catch(() => '');
      let data = null;
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        data = null;
      }
      if (!response.ok) {
        const msg = data?.error?.message || rawText.slice(0, 240) || `HTTP ${response.status}`;
        log('WARN', `vertex-decisions${stage ? ` stage=${stage}` : ''} failed (${response.status}, ${durationMs}ms): ${msg}`);
        return { ok: false, status: response.status, error: msg, durationMs, model: usedModel };
      }
      if (!data || typeof data !== 'object' || !data.answers) {
        log('WARN', `vertex-decisions${stage ? ` stage=${stage}` : ''} returned malformed JSON (${durationMs}ms)`);
        return { ok: false, status: response.status, error: 'malformed decisions response', durationMs, model: usedModel };
      }
      const usage = data.usage || {};
      log(
        'INFO',
        `TELEMETRY decisions_usage${stage ? ` stage=${stage}` : ''} model=${usedModel} input=${usage.total_input_tokens || 0} questions=${qKeys.length} duration=${durationMs}ms`,
      );
      return {
        ok: true,
        answers: data.answers,
        usage,
        durationMs,
        model: usedModel,
      };
    } catch (err) {
      const durationMs = Math.max(0, now() - startedAt);
      const message = err?.message || String(err);
      log('WARN', `vertex-decisions${stage ? ` stage=${stage}` : ''} error (${durationMs}ms): ${message}`);
      return { ok: false, error: message, durationMs, model: usedModel };
    }
  }

  return { decide, url, model };
}
