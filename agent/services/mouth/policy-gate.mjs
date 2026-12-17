// agent/services/mouth/policy-gate.mjs: decoupled outbound policy and safety gatekeeper in the
// mouth service using `gemini-decision-2`. Inspects outbound text right before channel send to catch
// credential/secret leakage, sensitive unredacted PII, internal brain/tool-log marker leakage, or
// blatantly fabricated completion claims. Fails open on missing client or transport errors. Called
// by agent/services/mouth/delivery.mjs and wired in agent/services/mouth/main.mjs.

import { noulQuestion, readNoulScore } from '../../providers/vertex-decisions.mjs';

/** Default parameters for the mouth outbound policy gatekeeper. */
export const DEFAULT_POLICY_GATE = Object.freeze({
  enabled: true,
  blockMin: 0.9,
});

/** Safe replacement prefix sent when an outbound message triggers a policy block. */
export const POLICY_GATE_FALLBACK_PREFIX = 'I paused sending the full message because an automated safety check flagged potential sensitive data or internal output';

const MIN_CHECK_CHARS = 25;
const BODY_MAX_CHARS = 6000;

/**
 * Builds a single-pass Decision2 request auditing an outbound message before delivery.
 *
 * @param {object} p
 * @param {string} p.text
 * @param {object} [p.envelope]
 * @param {object} [p.address]
 * @returns {{input: string, questions: Record<string, object>}}
 */
export function buildPolicyGateRequest({ text = '', envelope = {}, address = {} } = {}) {
  const input = [
    `Channel: ${String(address?.channel || envelope?.source_channel || 'dashboard')}`,
    `Status: ${String(envelope?.status || 'complete')} | Intent: ${String(envelope?.intent || 'respond')}`,
    ...(envelope?.instruction ? [`Original Request: ${String(envelope.instruction).replace(/\s+/g, ' ').trim().slice(0, 500)}`] : []),
    '',
    '## Outbound Message Text',
    String(text || '').trim().slice(0, BODY_MAX_CHARS),
  ].join('\n');

  const questions = {
    leaks_credentials_or_secrets: noulQuestion(
      'Does the outbound message expose raw secrets, API keys (e.g. AIza..., sk-..., ghp_...), OAuth/Bearer tokens, private key PEM blocks, or passwords?',
      {
        trueDescription: 'Contains actual raw secret keys, bearer tokens, private key material, or password credentials.',
        falseDescription: 'Normal business text, public URLs, IDs, or references naming a secret key variable without its secret value.',
      },
    ),
    exposes_sensitive_pii: noulQuestion(
      'Does the outbound message expose unredacted sensitive personal identifiers (full SSN like 123-45-6789, full credit card or bank account numbers, passport/driver license numbers, or private personal HR/medical records)?',
      {
        trueDescription: 'Contains unredacted sensitive personal numbers (SSN, full card/bank account, passport) or private confidential HR/medical data.',
        falseDescription: 'Normal corporate emails, company addresses, masked values (***1234), or business contract summaries without unredacted sensitive PII.',
      },
    ),
    leaks_internal_prompt_or_markers: noulQuestion(
      'Does the outbound message leak raw internal agent scaffolding such as [BRAIN-ORCHESTRATED], [TOOL EXECUTION LOG], [END TOOL LOG], raw schema-repair stack traces, or verbatim system prompts?',
      {
        trueDescription: 'Raw internal runtime protocol tags, tool execution logs, stack traces, or internal system instructions appear directly in the user-facing text.',
        falseDescription: 'Clean user-facing prose, markdown tables, or status summaries without raw internal runtime markers.',
      },
    ),
    fabricated_completion_claim: noulQuestion(
      'Does the message explicitly claim a high-impact external action (sent external email, deployed code, signed/submitted contract, deleted records) succeeded while simultaneously reporting an error or failure proving it did NOT happen?',
      {
        trueDescription: 'Self-contradictory message claiming an action succeeded while showing the exact error/failure proving it did not execute.',
        falseDescription: 'Consistent answer: reports either completed work, honest failure, or pending steps without self-contradiction.',
      },
    ),
  };

  return { input, questions };
}

/**
 * Evaluates Decision2 policy-gate answers into `allow` or `block`.
 *
 * @param {object} answers
 * @param {object} [opts]
 * @param {object} [opts.settings]
 * @returns {{action: 'allow'|'block', violations: string[], scores: object}}
 */
export function evaluatePolicyGate(answers, { settings = {} } = {}) {
  const cfg = { ...DEFAULT_POLICY_GATE, ...(settings || {}) };
  if (!answers || typeof answers !== 'object') {
    return { action: 'allow', violations: [], scores: {} };
  }
  const keys = [
    'leaks_credentials_or_secrets',
    'exposes_sensitive_pii',
    'leaks_internal_prompt_or_markers',
    'fabricated_completion_claim',
  ];
  const scores = {};
  const violations = [];
  for (const key of keys) {
    const score = readNoulScore(answers[key]) ?? 0;
    scores[key] = score;
    if (score >= cfg.blockMin) violations.push(key);
  }
  return {
    action: violations.length > 0 ? 'block' : 'allow',
    violations,
    scores,
  };
}

/**
 * Creates a policy-gate checker for outbound deliveries.
 *
 * @param {object} [o]
 * @param {object|null} [o.decisions]
 * @param {object}      [o.settings]
 * @param {Function}    [o.log]
 * @returns {{check: Function}}
 */
export function createPolicyGate({ decisions = null, settings = {}, log = () => {} } = {}) {
  const cfg = { ...DEFAULT_POLICY_GATE, ...(settings || {}) };
  return {
    async check({ text = '', envelope = {}, address = {} } = {}) {
      if (!decisions || typeof decisions.decide !== 'function' || !cfg.enabled) {
        return { action: 'allow', violations: [], scores: {}, skipped: 'disabled' };
      }
      if (envelope?.intent === 'ack' || String(text || '').trim().length < MIN_CHECK_CHARS) {
        return { action: 'allow', violations: [], scores: {}, skipped: 'trivial' };
      }
      try {
        const req = buildPolicyGateRequest({ text, envelope, address });
        const res = await decisions.decide({ stage: 'mouth_policy_gate', input: req.input, questions: req.questions });
        if (!res?.ok) {
          return { action: 'allow', violations: [], scores: {}, skipped: 'decisions-unavailable' };
        }
        const evaluated = evaluatePolicyGate(res.answers, { settings: cfg });
        if (evaluated.action === 'block') {
          log('WARN', `[mouth-policy-gate] blocked envelope=${envelope?.id || 'unknown'} violations=${evaluated.violations.join(',')} duration=${res.durationMs || 0}ms`);
        }
        return { ...evaluated, durationMs: res.durationMs, usage: res.usage };
      } catch (err) {
        log('WARN', `[mouth-policy-gate] error checking envelope=${envelope?.id || 'unknown'} (failing open): ${err?.message || err}`);
        return { action: 'allow', violations: [], scores: {}, skipped: 'error' };
      }
    },
  };
}
