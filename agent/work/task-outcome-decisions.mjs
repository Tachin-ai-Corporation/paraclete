// agent/work/task-outcome-decisions.mjs: Decision2 semantic recovery judge for motor task
// results when deterministic tool-log checks detect a command failure. Determines whether the
// motor genuinely recovered and fulfilled the task intent or needs a full retry, never relaxing
// strict command verification on delivery-critical tasks.

import { noulQuestion, readNoulScore } from '../providers/vertex-decisions.mjs';
import { toStr } from '../providers/to-str.mjs';

/** Default thresholds for Decision2 motor failure-vs-recovery judging. */
export const MOTOR_RECOVERY_DEFAULTS = Object.freeze({
  enabled: true,
  recoveryMin: 0.85,
  brokenMax: 0.25,
});

/**
 * Builds a single-pass Vertex Decisions request inspecting a motor task's goal, detected tool
 * error detail, and trailing output to determine if the motor recovered cleanly.
 */
export function buildMotorRecoveryRequest({ taskText = '', failureDetail = '', output = '' } = {}) {
  const out = toStr(output);
  const excerpt = out.length > 3600 ? `${out.slice(0, 1200)}\n...\n${out.slice(-2400)}` : out;
  const input = [
    `## Task Instruction\n${toStr(taskText).trim().slice(0, 800)}`,
    `## Detected Tool Failure Signal\n${toStr(failureDetail).trim().slice(0, 400)}`,
    `## Motor Output Excerpt\n${excerpt}`,
  ].join('\n\n');

  const questions = {
    recovered_cleanly: noulQuestion(
      'Did the motor recover from the detected tool error later in the turn and cleanly produce the requested task outcome using concrete tool results?',
      {
        trueDescription: 'Subsequent tool calls succeeded or found an alternate valid path, and concrete tool outputs support the requested deliverable.',
        falseDescription: 'The error remained unresolved, later tool calls failed, or the answer only apologizes / hallucinates around a failed command.',
      },
    ),
  };

  return { input, questions };
}

/** Evaluates Decision2 answers into `'recovered' | 'failed' | 'uncertain'`. */
export function evaluateMotorRecovery(answers, { settings = {} } = {}) {
  const cfg = { ...MOTOR_RECOVERY_DEFAULTS, ...(settings || {}) };
  const score = answers ? readNoulScore(answers.recovered_cleanly) : null;
  if (score === null) return { verdict: 'uncertain', score: null };
  if (score >= cfg.recoveryMin) return { verdict: 'recovered', score };
  if (score <= cfg.brokenMax) return { verdict: 'failed', score };
  return { verdict: 'uncertain', score };
}

/**
 * Arbitrates ambiguous motor tool-error recovery via Decision2 before spending a full retry turn.
 * Leaves `requireActionRecovery` (delivery/deploy/publish) tasks under strict heuristic checks.
 */
export async function judgeMotorRecovery({
  checked,
  rawResult,
  taskText = '',
  requireActionRecovery = false,
  decisions = null,
  settings = {},
  log = () => {},
} = {}) {
  const cfg = { ...MOTOR_RECOVERY_DEFAULTS, ...(settings || {}) };
  if (!decisions || typeof decisions.decide !== 'function' || !cfg.enabled || requireActionRecovery) {
    return { checked, usedDecisions: false };
  }
  const hasFailedSignal = Boolean(!checked?.result?.success || checked?.recoveredFrom);
  const rawSucceeded = rawResult?.success === true;
  if (!hasFailedSignal || !rawSucceeded) {
    return { checked, usedDecisions: false };
  }

  const detail = checked?.recoveredFrom || checked?.result?.error || 'tool command error';
  const output = checked?.result?.output || rawResult?.output || '';
  const req = buildMotorRecoveryRequest({ taskText, failureDetail: detail, output });
  const res = await decisions.decide({ stage: 'motor_recovery', input: req.input, questions: req.questions });
  if (!res?.ok) {
    log('WARN', `[motor-recovery] Decision2 unavailable (${res?.error || 'unknown'}); keeping heuristic outcome`);
    return { checked, usedDecisions: false };
  }

  const judged = evaluateMotorRecovery(res.answers, { settings: cfg });
  log('INFO', `[motor-recovery] score=${judged.score?.toFixed?.(3) ?? 'null'} -> ${judged.verdict} in ${res.durationMs || 0}ms`);

  if (!checked.result.success && judged.verdict === 'recovered') {
    return {
      usedDecisions: true,
      verdict: 'recovered',
      score: judged.score,
      checked: {
        recoveredFrom: detail,
        result: {
          ...rawResult,
          success: true,
          error: null,
          output: `${rawResult.output || ''}\n[EVIDENCE WARNING: a tool call reported "${detail}" during this task; Decision2 recovery judge (${judged.score.toFixed(2)}) confirmed recovery.]`,
        },
      },
    };
  }
  if (checked.result.success && judged.verdict === 'failed') {
    return {
      usedDecisions: true,
      verdict: 'failed',
      score: judged.score,
      checked: {
        recoveredFrom: null,
        result: { ...checked.result, success: false, error: detail },
      },
    };
  }
  return { checked, usedDecisions: true, verdict: judged.verdict, score: judged.score };
}
