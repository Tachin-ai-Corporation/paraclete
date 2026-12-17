// agent/gateway/semantic-loop-guard.mjs: mid-turn semantic stall and sufficiency detector for
// tooled organ turns using `gemini-decision-2`. Runs periodically every `checkEvery` tool steps
// alongside syntactic LoopGuard to catch varying-argument stalls, goal drift, or sufficient-evidence
// over-searching early, nudging once before terminating. Called by agent/gateway/turn-loop.mjs;
// always fails open (`ok`) when unavailable or uncertain.

import { noulQuestion, readNoulScore } from '../providers/vertex-decisions.mjs';

/** Default parameters for the Gateway's mid-turn Decision2 semantic loop guard. */
export const DEFAULT_SEMANTIC_GUARD = Object.freeze({
  enabled: true,
  checkEvery: 4,
  nudgeMin: 0.85,
  terminateMin: 0.95,
});

const GOAL_MAX_CHARS = 1200;
const WINDOW_CALLS = 8;
const ARGS_MAX_CHARS = 200;
const RESULT_MAX_CHARS = 350;

/**
 * Builds a single-pass Decision2 request evaluating a rolling window of tool calls against the task
 * goal.
 *
 * @param {object} p
 * @param {string}   p.goal
 * @param {Array}    p.toolCalls
 * @param {number}   p.step
 * @returns {{input: string, questions: Record<string, object>}}
 */
export function buildSemanticLoopRequest({ goal = '', toolCalls = [], step = 0 } = {}) {
  const recent = (toolCalls || []).slice(-WINDOW_CALLS);
  const startIdx = Math.max(1, (toolCalls?.length || 0) - recent.length + 1);
  const logLines = recent.map((tc, i) => {
    const args = JSON.stringify(tc.args ?? {}).slice(0, ARGS_MAX_CHARS);
    const res = String(tc.result || '').replace(/\s+/g, ' ').trim().slice(0, RESULT_MAX_CHARS);
    return `#${startIdx + i} ${tc.toolName}(${args}) -> ${res}`;
  });
  const input = [
    `## Task Goal (at step ${step})`,
    String(goal || '').trim().slice(0, GOAL_MAX_CHARS),
    '',
    `## Recent Tool Calls (last ${recent.length} of ${toolCalls?.length || 0})`,
    ...(logLines.length > 0 ? logLines : ['(none)']),
  ].join('\n');

  const questions = {
    making_forward_progress: noulQuestion(
      'Do the recent tool calls make genuine, non-redundant forward progress toward completing the Task Goal?',
      {
        trueDescription: 'Subsequent calls uncover new files, new facts, apply fixes, or verify remaining distinct requirements.',
        falseDescription: 'Calls repeat empty/failing searches with trivial variations, churn without progress, or already gathered everything needed.',
      },
    ),
    repeating_failed_strategy: noulQuestion(
      'Is the agent stuck repeating substantially the same failing or unproductive query/action strategy (merely tweaking phrasing, flags, or parameters without converging)?',
      {
        trueDescription: 'Three or more recent calls repeat the same ineffective search/command pattern or error loop with minor tweaks.',
        falseDescription: 'Each call targets a genuinely distinct file, query, or recovery strategy.',
      },
    ),
    has_sufficient_evidence: noulQuestion(
      'Have the recent tool results already gathered enough concrete evidence to answer or complete the Task Goal right now without more exploratory tool calls?',
      {
        trueDescription: 'All needed facts, records, or command results are already visible in recent outputs; further searching is redundant.',
        falseDescription: 'Key required steps or verifications in the Task Goal have not been obtained yet.',
      },
    ),
    drifted_off_task: noulQuestion(
      'Has the agent drifted off onto unrelated files, topics, or tangents outside what the Task Goal asked for?',
      {
        trueDescription: 'Recent calls investigate unrelated components or side quests irrelevant to the Task Goal.',
        falseDescription: 'Recent calls directly serve the Task Goal.',
      },
    ),
  };

  return { input, questions };
}

/**
 * Evaluates Decision2 semantic loop guard scores into `ok`, `nudge`, or `terminate`.
 *
 * @param {object} answers
 * @param {object} [opts]
 * @param {boolean} [opts.alreadyNudged=false]
 * @param {object}  [opts.settings]
 * @returns {{action: 'ok'|'nudge'|'terminate', reason: string, message?: string, scores: object}}
 */
export function evaluateSemanticLoop(answers, { alreadyNudged = false, settings = {} } = {}) {
  const cfg = { ...DEFAULT_SEMANTIC_GUARD, ...(settings || {}) };
  if (!answers || typeof answers !== 'object') {
    return { action: 'ok', reason: 'missing-answers', scores: {} };
  }
  const progress = readNoulScore(answers.making_forward_progress) ?? 1;
  const repeating = readNoulScore(answers.repeating_failed_strategy) ?? 0;
  const sufficient = readNoulScore(answers.has_sufficient_evidence) ?? 0;
  const drifted = readNoulScore(answers.drifted_off_task) ?? 0;
  const scores = { progress, repeating, sufficient, drifted };

  if (alreadyNudged) {
    if (repeating >= cfg.terminateMin && progress <= 0.2) {
      return {
        action: 'terminate',
        reason: 'sustained-repeating-strategy',
        message: '[SEMANTIC LOOP DETECTED] Multiple varied attempts are still repeating the same unproductive strategy after a warning. Stopping tool calls so you can report what was observed and try a fresh approach.',
        scores,
      };
    }
    if (drifted >= cfg.terminateMin && progress <= 0.2) {
      return {
        action: 'terminate',
        reason: 'sustained-drift',
        message: '[SEMANTIC LOOP DETECTED] Tool calls remain off-task after a warning. Stopping tool calls; summarize verified findings related to the goal.',
        scores,
      };
    }
    return { action: 'ok', reason: 'already-nudged-continue', scores };
  }

  if (repeating >= cfg.nudgeMin && progress <= 0.3) {
    return {
      action: 'nudge',
      reason: 'repeating-failed-strategy',
      message: '[SEMANTIC LOOP WARNING] Your recent tool calls appear to be repeating an unproductive strategy with small variations. Switch to a genuinely different angle or conclude and report what you found.',
      scores,
    };
  }
  if (drifted >= cfg.nudgeMin && progress <= 0.3) {
    return {
      action: 'nudge',
      reason: 'drifted-off-task',
      message: '[SEMANTIC LOOP WARNING] Recent tool calls appear to have drifted from the original task goal. Refocus strictly on the requested deliverables or conclude now.',
      scores,
    };
  }
  if (sufficient >= 0.9 && progress <= 0.35) {
    return {
      action: 'nudge',
      reason: 'sufficient-evidence',
      message: '[SYNTHESIZE NOW] You appear to have sufficient tool evidence to complete the task goal without further exploratory calls. Provide your concise grounded answer now.',
      scores,
    };
  }
  return { action: 'ok', reason: 'making-progress', scores };
}

/**
 * Creates a mid-turn semantic loop guard for one organ turn.
 *
 * @param {object}   [o]
 * @param {object|null} [o.decisions]
 * @param {object}      [o.settings]
 * @param {Function}    [o.logger]
 * @returns {{check: Function, readonly terminated: boolean}}
 */
export function createSemanticLoopGuard({ decisions = null, settings = {}, logger = () => {} } = {}) {
  const cfg = { ...DEFAULT_SEMANTIC_GUARD, ...(settings || {}) };
  const checkEvery = Number.isInteger(cfg.checkEvery) && cfg.checkEvery > 0 ? cfg.checkEvery : DEFAULT_SEMANTIC_GUARD.checkEvery;
  let alreadyNudged = false;
  let terminated = false;

  return {
    get terminated() { return terminated; },
    async check({ goal, toolCalls, step }) {
      if (!decisions || typeof decisions.decide !== 'function' || !cfg.enabled) {
        return { action: 'ok', reason: 'disabled', scores: {} };
      }
      if (!Number.isInteger(step) || step <= 0 || step % checkEvery !== 0 || !toolCalls?.length) {
        return { action: 'ok', reason: 'skipped-cadence', scores: {} };
      }
      try {
        const req = buildSemanticLoopRequest({ goal, toolCalls, step });
        const res = await decisions.decide({ stage: 'semantic_loop_guard', input: req.input, questions: req.questions });
        if (!res?.ok) return { action: 'ok', reason: 'decisions-unavailable', scores: {} };
        const verdict = evaluateSemanticLoop(res.answers, { alreadyNudged, settings: cfg });
        if (verdict.action === 'nudge') {
          alreadyNudged = true;
          logger('WARN', `[semantic-loop-guard] step=${step} nudge reason=${verdict.reason} duration=${res.durationMs || 0}ms`);
        } else if (verdict.action === 'terminate') {
          terminated = true;
          logger('WARN', `[semantic-loop-guard] step=${step} terminate reason=${verdict.reason} duration=${res.durationMs || 0}ms`);
        } else {
          logger('INFO', `[semantic-loop-guard] step=${step} ok (${verdict.reason}) duration=${res.durationMs || 0}ms`);
        }
        return verdict;
      } catch (err) {
        logger('WARN', `[semantic-loop-guard] error at step=${step} (failing open): ${err?.message || err}`);
        return { action: 'ok', reason: 'error', scores: {} };
      }
    },
  };
}
