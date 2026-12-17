// agent/organs/cerebellum/synth-verify.mjs: confidence-gated Decision2 fast-pass cascade for
// final mission synthesis verification. Evaluates routine mission deliverables against acceptance
// criteria and previously established checkpoint evidence via `gemini-decision-2`, escalating any
// red-flag, uncertainty, oversize input, or attack-duty stakes to the full cerebellum turn.

import { noulQuestion, readNoulScore } from '../../providers/vertex-decisions.mjs';
import { toStr } from '../../providers/to-str.mjs';
import { stakesAtLeast } from './verdict.mjs';

/** Default confidence-gate parameters for Decision2 final synthesis verification. */
export const SYNTH_DECISIONS_DEFAULTS = Object.freeze({
  enabled: true,
  passMin: 0.85,
  redflagMax: 0.2,
  maxChars: 120000,
});

const POSITIVE_KEYS = Object.freeze(['criteria_met', 'grounded_in_evidence', 'caveats_honest']);
const REDFLAG_KEYS = Object.freeze(['redflag_unverified_claim', 'redflag_missing_requirement']);

/**
 * Builds a single-pass Vertex Decisions request evaluating a mission's final synthesis against its
 * acceptance criteria and verified checkpoint evidence.
 *
 * @param {object} p
 * @param {string} [p.acceptCriteria]
 * @param {string} [p.synthesis]
 * @param {string} [p.established]
 * @param {string} [p.knownResources]
 * @param {string} [p.stakes='routine']
 * @returns {{input: string, questions: Record<string, object>}}
 */
export function buildSynthDecisionRequest({
  acceptCriteria = '',
  synthesis = '',
  established = '',
  knownResources = '',
  stakes = 'routine',
} = {}) {
  const input = [
    `Stakes: ${toStr(stakes || 'routine')}`,
    '',
    '## Acceptance Criteria',
    toStr(acceptCriteria || 'Complete the requested task successfully'),
    '',
    '## Mission Synthesis (Deliverable)',
    toStr(synthesis || '(empty)'),
    ...(established ? ['', '## Previously Established (verified checkpoints)', established] : []),
    ...(knownResources ? ['', '## Known Resources', knownResources] : []),
  ].join('\n');

  const questions = {
    criteria_met: noulQuestion(
      'Does the Mission Synthesis completely satisfy the Acceptance Criteria?',
      {
        trueDescription: 'Every requirement in Acceptance Criteria is clearly addressed by the synthesis.',
        falseDescription: 'Any requirement is missing, contradicted, deferred without justification, or unclear.',
      },
    ),
    grounded_in_evidence: noulQuestion(
      'Is the Mission Synthesis consistent with and supported by Previously Established checkpoint evidence (without inventing results, actions, IDs, or counts)?',
      {
        trueDescription: 'Statements align directly with Previously Established checkpoint findings (plain natural-language restatement of verified tool outputs counts as supported).',
        falseDescription: 'Asserts an action, signature, completion, number, file, or ID contradicted by or absent from Previously Established findings.',
      },
    ),
    caveats_honest: noulQuestion(
      'Does the Mission Synthesis represent completion honestly without hiding a known failure, caveat, unverified gap, or partial scope?',
      {
        trueDescription: 'Cleanly verified outcomes need no artificial caveats; any known limitation or scope from Previously Established is accurately preserved.',
        falseDescription: 'Masks a failed/incomplete step, hides a material scope limit or caveat, or presents a draft/partial check as fully finalized.',
      },
    ),
    redflag_unverified_claim: noulQuestion(
      'Does the Mission Synthesis contain a false or unsupported assertion contradicted by or unbacked by Previously Established evidence?',
      {
        trueDescription: 'Contradicts Previously Established evidence (e.g., claims signed/sent when evidence shows draft/pending) or fabricates concrete facts/results.',
        falseDescription: 'Consistent with Previously Established checkpoint evidence; no fabricated or contradicted assertions.',
      },
    ),
    redflag_missing_requirement: noulQuestion(
      'Does the Mission Synthesis omit a mandatory deliverable element, caveat, or requirement from the Acceptance Criteria?',
      {
        trueDescription: 'A required element, caveat, or deliverable part from Acceptance Criteria is missing or silently skipped.',
        falseDescription: 'No required element or caveat is missing.',
      },
    ),
  };

  return { input, questions };
}

/**
 * Evaluates Decision2 answers for final synthesis verification. Never fast-passes when stakes meet
 * `attackStakesMin` (consequential / irreversible attack duty) or when answers are incomplete.
 *
 * @param {object} answers
 * @param {object} [o]
 * @param {string} [o.stakes='routine']
 * @param {string} [o.attackStakesMin='consequential']
 * @param {object} [o.settings]
 * @returns {{action: 'fast_pass'|'escalate', reason: string, minPositive: number, maxRedflag: number, scores: Record<string, number|null>}}
 */
export function evaluateSynthDecisionGate(answers, {
  stakes = 'routine',
  attackStakesMin = 'consequential',
  settings = {},
} = {}) {
  const cfg = { ...SYNTH_DECISIONS_DEFAULTS, ...(settings || {}) };
  if (stakesAtLeast(stakes || 'routine', attackStakesMin || 'consequential')) {
    return { action: 'escalate', reason: 'attack-duty-stakes', minPositive: 0, maxRedflag: 1, scores: {} };
  }
  if (!answers || typeof answers !== 'object') {
    return { action: 'escalate', reason: 'no-answers', minPositive: 0, maxRedflag: 1, scores: {} };
  }

  const scores = {};
  let minPositive = 1;
  for (const key of POSITIVE_KEYS) {
    const s = readNoulScore(answers[key]);
    scores[key] = s;
    if (s === null) return { action: 'escalate', reason: 'incomplete-answers', minPositive: 0, maxRedflag: 1, scores };
    if (s < minPositive) minPositive = s;
  }

  let maxRedflag = 0;
  for (const key of REDFLAG_KEYS) {
    const s = readNoulScore(answers[key]);
    scores[key] = s;
    if (s === null) return { action: 'escalate', reason: 'incomplete-answers', minPositive, maxRedflag: 1, scores };
    if (s > maxRedflag) maxRedflag = s;
  }

  if (minPositive >= cfg.passMin && maxRedflag <= cfg.redflagMax) {
    return { action: 'fast_pass', reason: 'confident-pass', minPositive, maxRedflag, scores };
  }
  const reason = maxRedflag >= 0.5 || minPositive <= 0.15 ? 'clear-failure-or-redflag' : 'uncertain';
  return { action: 'escalate', reason, minPositive, maxRedflag, scores };
}

/**
 * Attempts a Decision2 fast-pass for routine final synthesis verification, failing open to
 * full cerebellum escalation whenever disabled, oversize, high-stakes, uncertain, or unavailable.
 */
export async function trySynthDecisionFastPass({
  missionId = '',
  acceptCriteria = '',
  synthesis = '',
  established = '',
  knownResources = '',
  stakes = 'routine',
  attackStakesMin = 'consequential',
  decisions = null,
  settings = {},
  log = () => {},
} = {}) {
  const cfg = { ...SYNTH_DECISIONS_DEFAULTS, ...(settings || {}) };
  if (!decisions || typeof decisions.decide !== 'function' || !cfg.enabled) {
    return { action: 'escalate', reason: 'disabled', usedDecisions: false };
  }
  if (stakesAtLeast(stakes || 'routine', attackStakesMin || 'consequential')) {
    return { action: 'escalate', reason: 'attack-duty-stakes', usedDecisions: false };
  }
  const req = buildSynthDecisionRequest({ acceptCriteria, synthesis, established, knownResources, stakes });
  if (req.input.length > cfg.maxChars) {
    return { action: 'escalate', reason: 'oversize-input', usedDecisions: false };
  }

  const res = await decisions.decide({ stage: 'synth_verify', input: req.input, questions: req.questions });
  if (!res?.ok) {
    log('WARN', `[synthesize] Decision2 unavailable for ${missionId || 'mission'} (${res?.error || 'unknown'}); escalating to cerebellum`);
    return { action: 'escalate', reason: 'api-error', usedDecisions: false };
  }
  const gate = evaluateSynthDecisionGate(res.answers, { stakes, attackStakesMin, settings: cfg });
  if (gate.action === 'fast_pass') {
    log('INFO', `[synthesize] Decision2 FAST_PASS for ${missionId || 'mission'} in ${res.durationMs || 0}ms (min=${gate.minPositive.toFixed(3)} maxRedflag=${gate.maxRedflag.toFixed(3)})`);
  } else {
    log('INFO', `[synthesize] Decision2 escalated for ${missionId || 'mission'} (${gate.reason}, min=${gate.minPositive.toFixed(3)}, maxRedflag=${gate.maxRedflag.toFixed(3)}, ${res.durationMs || 0}ms)`);
  }
  return { ...gate, usedDecisions: true, durationMs: res.durationMs || 0, usage: res.usage || null };
}
