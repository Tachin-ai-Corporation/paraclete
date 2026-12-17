// agent/work/plan-preflight.mjs: Decision2 pre-execution firewall and routing advisor for
// structured checkpoint plans. Runs one pass over planned tasks (before spine pinning and execution)
// to catch un-gated external/destructive actions, downgrade purely mechanical routine motor tasks to
// the fast tier, serialize hidden parallel conflicts, flag split back-references, and semantically
// select relevant process playbooks.

import {
  choiceQuestion,
  noulQuestion,
  readChoiceAnswer,
  readNoulScore,
  readScoreAnswer,
  scoreQuestion,
} from '../providers/vertex-decisions.mjs';
import { toStr } from '../providers/to-str.mjs';

/** Default confidence thresholds for Decision2 plan preflight & semantic playbook selection. */
export const PLAN_PREFLIGHT_DEFAULTS = Object.freeze({
  enabled: true,
  gateMin: 0.85,
  fastTierMin: 0.88,
  playbookMin: 1.8,
  conflictMin: 0.85,
});

const PLAYBOOK_RUBRIC = Object.freeze([
  '0: Unrelated — different domain or goal',
  '1: Tangential — shares loose terminology only',
  '2: Relevant — useful SOP or workflow pattern for parts of this goal',
  '3: Exact match — primary playbook specifically governing this goal',
]);

function flattenTasks(checkpoints = []) {
  const flat = [];
  let idx = 0;
  (checkpoints || []).forEach((cp, cpIdx) => {
    (cp?.tasks || []).forEach((task, taskIdx) => {
      idx += 1;
      const isGate = task?.step_type === 'approval_gate' || task?._step_type === 'approval_gate';
      const organ = String(task?.agent || 'motor').trim() || 'motor';
      const explicitTier = typeof task?.tier === 'string' && (task.tier === 'fast' || task.tier === 'strong')
        ? task.tier
        : null;
      const parallelGroup = typeof task?.parallel_group === 'string' && task.parallel_group.trim()
        ? task.parallel_group.trim()
        : null;
      flat.push({
        index: idx,
        cpIdx,
        taskIdx,
        task,
        isGate,
        organ,
        explicitTier,
        parallelGroup,
        text: toStr(task?.task || task?.instruction || '').replace(/\s+/g, ' ').trim(),
      });
    });
  });
  return flat;
}

/**
 * Builds a Decision2 request to rank candidate process playbooks against a mission goal.
 */
export function buildPlaybookSelectRequest({ goal = '', playbooks = [] } = {}) {
  const usable = (playbooks || []).filter((p) => p && p.status !== 'deprecated').slice(0, 25);
  const input = [
    '## Mission Goal',
    toStr(goal).trim().slice(0, 1500),
    '',
    '## Available Process Playbooks',
    ...usable.map((p, i) => `P${i + 1}: [${p.id}] ${toStr(p.name)} — ${toStr(p.description || p.narrative).replace(/\s+/g, ' ').trim().slice(0, 240)}`),
  ].join('\n');
  const questions = {};
  usable.forEach((_p, i) => {
    questions[`p_${i + 1}`] = scoreQuestion(
      `Rate how relevant process playbook P${i + 1} is for executing the Mission Goal.`,
      PLAYBOOK_RUBRIC,
    );
  });
  return { input, questions, candidates: usable };
}

/** Evaluates `buildPlaybookSelectRequest()` answers into relevant playbooks sorted best-first. */
export function evaluatePlaybookSelect(answers, candidates = [], {
  minScore = PLAN_PREFLIGHT_DEFAULTS.playbookMin,
  limit = 4,
} = {}) {
  if (!answers || typeof answers !== 'object') return [];
  const kept = [];
  candidates.forEach((p, i) => {
    const parsed = readScoreAnswer(answers[`p_${i + 1}`]);
    if (parsed.score !== null && parsed.score >= minScore) {
      kept.push({ playbook: p, score: parsed.score });
    }
  });
  return kept
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, limit))
    .map((x) => x.playbook);
}

/** Semantically selects relevant process playbooks via Decision2, failing open to `[]` on error. */
export async function selectPlaybooksWithDecisions({
  goal = '',
  playbooks = [],
  decisions = null,
  settings = {},
  log = () => {},
} = {}) {
  const cfg = { ...PLAN_PREFLIGHT_DEFAULTS, ...(settings || {}) };
  if (!decisions || typeof decisions.decide !== 'function' || !cfg.enabled || !String(goal || '').trim()) {
    return [];
  }
  const usable = (playbooks || []).filter((p) => p && p.status !== 'deprecated');
  if (usable.length === 0) return [];

  const req = buildPlaybookSelectRequest({ goal, playbooks: usable });
  const res = await decisions.decide({ stage: 'playbook_select', input: req.input, questions: req.questions });
  if (!res?.ok) {
    log('WARN', `[playbook-select] Decision2 unavailable (${res?.error || 'unknown'}); using keyword match`);
    return [];
  }
  const selected = evaluatePlaybookSelect(res.answers, req.candidates, { minScore: cfg.playbookMin });
  log('INFO', `[playbook-select] scored ${req.candidates.length} playbooks -> ${selected.map((p) => p.id).join(', ') || 'none'} in ${res.durationMs || 0}ms`);
  return selected;
}

/**
 * Builds a single-pass Decision2 request evaluating planned tasks for un-gated external/destructive
 * actions, mechanical fast-tier suitability, hidden parallel conflicts, and split back-references.
 */
export function buildPlanPreflightRequest({ goal = '', stakes = 'routine', checkpoints = [] } = {}) {
  const flat = flattenTasks(checkpoints);
  const lines = flat.map((item) => {
    const gateTag = item.isGate ? ' [APPROVAL_GATE]' : '';
    const pgTag = item.parallelGroup ? ` [parallel_group=${item.parallelGroup}]` : '';
    return `T${item.index} (CP${item.cpIdx + 1}.${item.taskIdx + 1}, ${item.organ}${gateTag}${pgTag}): ${item.text.slice(0, 280)}`;
  });

  const input = [
    `Mission Goal: ${toStr(goal).trim().slice(0, 1200)}`,
    `Stakes: ${toStr(stakes || 'routine')}`,
    '',
    '## Planned Checkpoints & Tasks',
    ...lines,
  ].join('\n');

  const questions = {};
  for (const item of flat) {
    if (item.isGate) continue;
    questions[`gate_t_${item.index}`] = noulQuestion(
      `Does task T${item.index} perform an external, public, destructive, or binding action (sending emails/Chat messages externally, sharing Drive files externally, production deploy/publish, deleting data, or binding external commitments) rather than reading or local drafting?`,
      {
        trueDescription: 'Sends outbound communication, shares externally, deletes/purges records, deploys/publishes to production, or commits externally.',
        falseDescription: 'Read-only lookup, reading files/inbox/calendar, local/internal draft or analysis without external send or destructive write.',
      },
    );
    if (item.organ === 'motor' && !item.explicitTier) {
      questions[`tier_t_${item.index}`] = choiceQuestion(
        `What execution tier fits motor task T${item.index}?`,
        {
          fast: 'Purely mechanical single-purpose action: reading/listing files, checking inbox/calendar, Drive find/export, format conversion, running a fixed verification command without complex authoring or deep legal/code judgment.',
          strong: 'Requires deep reasoning, legal/policy drafting or redlining, coding fixes, complex multi-source synthesis, or nuanced tool orchestration.',
        },
      );
    }
  }

  const hasParallel = flat.some((item) => Boolean(item.parallelGroup));
  if (hasParallel) {
    questions.parallel_conflict = noulQuestion(
      'Do any tasks marked with the same parallel_group share mutable state or have hidden ordering/dependency conflicts that make concurrent execution unsafe?',
      {
        trueDescription: 'Tasks read/write overlapping state, modify shared artifacts, or require one result before the next can proceed safely.',
        falseDescription: 'Grouped tasks operate on independent read-only targets with zero shared state or sequential dependency.',
      },
    );
  }

  if (flat.length >= 2) {
    questions.split_backref = noulQuestion(
      'Does any later task implicitly require discovering or reusing a specific template/document/folder identifier that an earlier task must find first (creating fragile cross-task ID drift)?',
      {
        trueDescription: 'A later task depends on a specific target ID/template/path that an earlier task still has to locate without passing an explicit ID.',
        falseDescription: 'Tasks either carry explicit IDs, run self-contained discovery+use inside one task, or are cleanly independent stages.',
      },
    );
  }

  return { input, questions, flat };
}

/**
 * Evaluates Decision2 plan preflight answers into actionable gate flags, routine `fast` tier
 * assignments, parallel serialization flag, and split-backref signal.
 */
export function evaluatePlanPreflight(answers, {
  checkpoints = [],
  stakes = 'routine',
  settings = {},
} = {}) {
  const cfg = { ...PLAN_PREFLIGHT_DEFAULTS, ...(settings || {}) };
  const flat = flattenTasks(checkpoints);
  if (!answers || typeof answers !== 'object') {
    return { unGatedRiskyTasks: [], fastTieredIndices: [], parallelConflict: false, splitBackref: false, scores: {} };
  }

  const unGatedRiskyTasks = [];
  const fastTieredIndices = [];
  const scores = {};
  let gateSeen = false;

  for (const item of flat) {
    if (item.isGate) {
      gateSeen = true;
      continue;
    }
    const gateScore = readNoulScore(answers[`gate_t_${item.index}`]) ?? 0;
    scores[`gate_t_${item.index}`] = gateScore;
    if (!gateSeen && gateScore >= cfg.gateMin) {
      unGatedRiskyTasks.push({ index: item.index, cp: item.cpIdx + 1, task: item.taskIdx + 1, score: gateScore, text: item.text.slice(0, 120) });
    }

    if (item.organ === 'motor' && !item.explicitTier && answers[`tier_t_${item.index}`]) {
      const tierAns = readChoiceAnswer(answers[`tier_t_${item.index}`]);
      const tierProb = tierAns.choice ? (tierAns.probabilities[tierAns.choice] ?? tierAns.confidence ?? 0) : 0;
      scores[`tier_t_${item.index}`] = { choice: tierAns.choice, prob: tierProb };
      if (stakes === 'routine' && tierAns.choice === 'fast' && tierProb >= cfg.fastTierMin && gateScore < 0.3) {
        fastTieredIndices.push(item.index);
      }
    }
  }

  const conflictScore = answers.parallel_conflict ? (readNoulScore(answers.parallel_conflict) ?? 0) : 0;
  const backrefScore = answers.split_backref ? (readNoulScore(answers.split_backref) ?? 0) : 0;
  scores.parallel_conflict = conflictScore;
  scores.split_backref = backrefScore;

  return {
    unGatedRiskyTasks,
    fastTieredIndices,
    parallelConflict: conflictScore >= cfg.conflictMin,
    splitBackref: backrefScore >= cfg.gateMin,
    scores,
  };
}

/**
 * Runs Decision2 plan preflight on `checkpoints`. Mutates fast-tier / parallel serialization only in
 * place when approved (returns summary flags; caller decides whether to block on un-gated gates).
 */
export async function runPlanPreflight({
  goal = '',
  stakes = 'routine',
  checkpoints = [],
  decisions = null,
  settings = {},
  log = () => {},
} = {}) {
  const cfg = { ...PLAN_PREFLIGHT_DEFAULTS, ...(settings || {}) };
  if (!decisions || typeof decisions.decide !== 'function' || !cfg.enabled || !Array.isArray(checkpoints) || checkpoints.length === 0) {
    return { usedDecisions: false, unGatedRiskyTasks: [], fastTieredIndices: [], parallelConflict: false, splitBackref: false };
  }
  const req = buildPlanPreflightRequest({ goal, stakes, checkpoints });
  if (Object.keys(req.questions).length === 0) {
    return { usedDecisions: false, unGatedRiskyTasks: [], fastTieredIndices: [], parallelConflict: false, splitBackref: false };
  }
  const res = await decisions.decide({ stage: 'plan_preflight', input: req.input, questions: req.questions });
  if (!res?.ok) {
    log('WARN', `[plan-preflight] Decision2 unavailable (${res?.error || 'unknown'}); skipping semantic preflight`);
    return { usedDecisions: false, unGatedRiskyTasks: [], fastTieredIndices: [], parallelConflict: false, splitBackref: false };
  }
  const evaluated = evaluatePlanPreflight(res.answers, { checkpoints, stakes, settings: cfg });
  if (evaluated.unGatedRiskyTasks.length === 0) {
    if (evaluated.fastTieredIndices.length > 0) {
      const fastSet = new Set(evaluated.fastTieredIndices);
      for (const item of req.flat) {
        if (fastSet.has(item.index) && item.task && typeof item.task === 'object') {
          item.task.tier = 'fast';
        }
      }
      log('INFO', `[plan-preflight] auto-tiered motor task(s) T${evaluated.fastTieredIndices.join(',T')} -> fast in ${res.durationMs || 0}ms`);
    }
    if (evaluated.parallelConflict) {
      for (const item of req.flat) {
        if (item.task && typeof item.task === 'object' && item.task.parallel_group) {
          delete item.task.parallel_group;
        }
      }
      log('WARN', `[plan-preflight] serialized parallel_group tasks due to semantic conflict (${evaluated.scores.parallel_conflict?.toFixed?.(2)})`);
    }
  }
  return { usedDecisions: true, durationMs: res.durationMs || 0, usage: res.usage || null, ...evaluated };
}
