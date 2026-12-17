// agent/services/brain/intake-triage.mjs: confidence-gated Decision2 pre-router for inbound messages.
// Builds structured multi-question classification requests for `gemini-decision-2` and resolves
// clear-cut `new_mission`, `continue`, and `cancel` turns in one fast forward pass without calling
// Cortex `mode: 'classify'`. Any conversational `respond`, `attach`, pronoun-dependent, duplicate,
// or uncertain turn fails open to full generative Cortex classification. Called by intake.mjs.

import { choiceQuestion, noulQuestion, readChoiceAnswer, readNoulScore } from '../../providers/vertex-decisions.mjs';
import { toStr } from '../../providers/to-str.mjs';
import { CANCELLABLE_STATUSES } from './envelope-store.mjs';
import { stripChatFraming } from './intake-handlers.mjs';

/** Default confidence thresholds for Decision2 intake triage pre-routing. */
export const INTAKE_DECISIONS_DEFAULTS = Object.freeze({
  enabled: true,
  minConfidence: 0.9,
  selfContainedMin: 0.85,
  targetMin: 0.85,
  stakesMin: 0.75,
  projectMin: 0.8,
  dupMax: 0.25,
  liveRefreshMin: 0.8,
  lookupMin: 0.85,
});

const AWAITING_PERSON = new Set(['needs_input', 'blocked']);
const MAX_ACTIVE_ITEMS = 15;
const MAX_RECENT_ITEMS = 5;
const MAX_PROJECT_ITEMS = 30;
const CONVERSATION_TAIL_CHARS = 2500;
const MEMORY_PREVIEW_CHARS = 1500;

function formatProjectEntries(projects) {
  return Object.values(projects || {})
    .filter((p) => p && p.id)
    .slice(0, MAX_PROJECT_ITEMS);
}

/**
 * Builds a single-pass Vertex AI Decisions request for intake routing, stakes assessment,
 * self-containment, duplicate checking, active-mission targeting, and project matching.
 *
 * @param {object} p
 * @param {object}        p.inbound
 * @param {string|null}   [p.conversation]
 * @param {string|null}   [p.lastAgentReply]
 * @param {object}        [p.memory]
 * @param {object[]}      [p.activeEnvelopes]
 * @param {object[]}      [p.recentMissions]
 * @param {object}        [p.projects]
 * @returns {{input: string, questions: Record<string, object>}}
 */
export function buildIntakeDecisionRequest({
  inbound = {},
  conversation = null,
  lastAgentReply = null,
  memory = {},
  activeEnvelopes = [],
  recentMissions = [],
  projects = {},
} = {}) {
  const active = (activeEnvelopes || []).slice(0, MAX_ACTIVE_ITEMS);
  const recent = (recentMissions || []).slice(0, MAX_RECENT_ITEMS);
  const projectEntries = formatProjectEntries(projects);

  const meta = inbound.source_meta || {};
  const attachments = Array.isArray(inbound.attachments) ? inbound.attachments : [];
  const attachmentNames = attachments.map((a) => toStr(a?.name || a?.gcsPath).trim()).filter(Boolean);
  const convoTail = toStr(conversation).slice(-CONVERSATION_TAIL_CHARS);
  const memText = toStr(typeof memory === 'string' ? memory : memory?.recalled).slice(0, MEMORY_PREVIEW_CHARS);

  const sections = [
    '## Inbound Message',
    `Source: ${toStr(inbound.source || 'unknown')}`,
    ...(meta.sender_name || meta.sender ? [`Sender: ${toStr(meta.sender_name || meta.sender)}`] : []),
    `Text: ${toStr(inbound.text)}`,
    ...(attachmentNames.length > 0 ? [`Attachments: ${attachmentNames.length} file(s): ${attachmentNames.join(', ')}`] : []),
  ];

  if (lastAgentReply || convoTail) {
    sections.push('', '## Conversation Context');
    if (lastAgentReply) sections.push(`Last Agent Reply: ${toStr(lastAgentReply).slice(0, 1000)}`);
    if (convoTail) sections.push(`Recent Turns:\n${convoTail}`);
  }

  if (active.length > 0) {
    sections.push('', '## Active Missions');
    active.forEach((e, i) => {
      const blocker = e.blocker ? ` blocker="${toStr(e.blocker).slice(0, 120)}"` : '';
      sections.push(`A${i + 1}: id=${e.id} status=${e.status}${blocker} instruction="${toStr(e.instruction).replace(/\s+/g, ' ').slice(0, 180)}"`);
    });
  }

  if (recent.length > 0) {
    sections.push('', '## Recent Completed Missions');
    recent.forEach((e, i) => {
      sections.push(`R${i + 1}: id=${e.id} instruction="${toStr(e.instruction).replace(/\s+/g, ' ').slice(0, 140)}" outcome="${toStr(e.output).replace(/\s+/g, ' ').slice(0, 140)}"`);
    });
  }

  if (memText) {
    sections.push('', '## Recalled Memory Preview', memText);
  }

  if (projectEntries.length > 1) {
    sections.push('', '## Registered Projects');
    projectEntries.forEach((p) => {
      const rp = p.required_processes || p.context?.required_processes;
      const rpNote = Array.isArray(rp) && rp.length ? ` required_processes=${JSON.stringify(rp)}` : '';
      sections.push(`- ${p.id} (${toStr(p.name)}): ${toStr(p.description).slice(0, 140)}${rpNote}`);
    });
  }

  const questions = {
    classification: choiceQuestion(
      'How should the brain route this inbound message given the conversation, active missions, and recent missions?',
      {
        new_mission: 'A genuinely distinct new task, request, live check/lookup (e.g., today calendar, unread emails, latest Drive files), review, draft, or action to execute — even if a similar check ran in an earlier completed mission.',
        respond: 'Purely conversational or informational turn answerable from conversation, memory, or visible work status with NO tools, lookups, writes, or execution needed (greetings, thanks, status questions about visible work, clarifications already answerable).',
        continue: 'Answers an active needs_input question, provides info to unblock a blocked mission, or asks to resume or retry stalled work.',
        attach: 'Follow-up instruction for active/waiting work, or asks for the exact same static/offline deliverable already completed in Recent Completed Missions (not a fresh live check).',
        cancel: 'Explicitly asks to stop, abort, or cancel an active, queued, waiting, blocked, or paused mission.',
      },
    ),
    self_contained: noulQuestion(
      'Is the inbound message self-contained and clear without needing pronoun resolution ("it", "that", "those", "the second one", "same as before") or prior conversation turns?',
      {
        trueDescription: 'The request explicitly states its action and target on its own.',
        falseDescription: 'Relies on pronouns, bare affirmation/negation ("yes", "do that", "check it"), ellipsis, or missing prior context.',
      },
    ),
    stakes: choiceQuestion(
      'What are the operational stakes of carrying out this request?',
      {
        routine: 'Read-only lookups, summaries, analysis, internal notes, or cheap reversible local work.',
        consequential: 'Editing shared docs, policies, contracts, spreadsheets, configuration, or work where money or decisions move.',
        irreversible: 'Sending external emails/messages, production deploys, publishing externally, deleting data, or binding external commitments.',
      },
    ),
    is_routine_lookup: noulQuestion(
      'Is this request strictly a single-step read-only live lookup (checking an email, calendar, folder, status, or record without creating, editing, or sending anything)?',
      {
        trueDescription: 'Pure read-only inspection or live status/record lookup with zero side effects or drafting.',
        falseDescription: 'Creates/edits/sends artifacts, runs multi-step analysis or review, mutates state, or is conversational.',
      },
    ),
  };

  if (recent.length > 0) {
    questions.is_duplicate_of_recent = noulQuestion(
      'Does this message ask for substantially the same goal and action already completed in Recent Completed Missions?',
      {
        trueDescription: 'Same task/goal/target already completed recently (should be attached/deduped rather than run fresh).',
        falseDescription: 'Distinct request or different target/period/action from recent completed missions.',
      },
    );
    questions.live_state_refresh = noulQuestion(
      'Does this message ask to inspect or refresh mutable live external state (current calendar events, unread/recent inbox messages, live Drive folder contents, or current system status) rather than repeating a static artifact?',
      {
        trueDescription: 'Requests live current state (calendar, inbox, folder listing, service status) where fresh execution is needed even if checked before.',
        falseDescription: 'Static generation/review/action not requiring a fresh live external read, or conversational reference.',
      },
    );
  }

  if (active.length > 0) {
    const targetCriteria = {
      none: 'Does not refer to, answer, follow up on, or cancel any active mission listed above.',
    };
    active.forEach((e, idx) => {
      const key = `A${idx + 1}`;
      targetCriteria[key] = `Active mission ${key} (${e.status}): ${toStr(e.instruction).replace(/\s+/g, ' ').slice(0, 120)}`;
    });
    questions.active_target = choiceQuestion(
      'Which active mission (if any) is this message answering, updating, or cancelling?',
      targetCriteria,
    );
  }

  if (projectEntries.length > 1) {
    const projectCriteria = {
      default: 'General / none of the specific projects listed above.',
    };
    projectEntries.forEach((p) => {
      const rp = p.required_processes || p.context?.required_processes;
      const rpNote = Array.isArray(rp) && rp.length ? ` [required processes: ${rp.join(', ')}]` : '';
      projectCriteria[p.id] = `${toStr(p.name || p.id)}: ${toStr(p.description).slice(0, 120)}${rpNote}`;
    });
    questions.project = choiceQuestion(
      'Which registered project best matches this message?',
      projectCriteria,
    );
  }

  return { input: sections.join('\n'), questions };
}

/**
 * Evaluates Decision2 answers for intake triage. Returns `{ fastPath: true, decision, ... }` only
 * when confidence and safety guards hold for `new_mission`, `continue`, or `cancel`; otherwise
 * returns `{ fastPath: false, reason, scores }` so intake fails open to Cortex `mode: 'classify'`.
 *
 * @param {object} answers
 * @param {object} o
 * @param {object}        o.inbound
 * @param {string|null}   [o.conversation]
 * @param {string|null}   [o.lastAgentReply]
 * @param {object[]}      [o.activeEnvelopes]
 * @param {object[]}      [o.recentMissions]
 * @param {object}        [o.projects]
 * @param {string|null}   [o.defaultProjectId]
 * @param {object}        [o.settings]
 * @returns {{fastPath: boolean, reason: string, decision?: object, scores: object}}
 */
export function evaluateIntakeDecision(answers, {
  inbound = {},
  conversation = null,
  lastAgentReply = null,
  activeEnvelopes = [],
  recentMissions = [],
  projects = {},
  defaultProjectId = null,
  settings = {},
} = {}) {
  const cfg = { ...INTAKE_DECISIONS_DEFAULTS, ...(settings || {}) };
  if (!answers || typeof answers !== 'object') {
    return { fastPath: false, reason: 'missing-answers', scores: {} };
  }

  const cls = readChoiceAnswer(answers.classification);
  const clsProb = cls.choice ? (cls.probabilities[cls.choice] ?? cls.confidence ?? 0) : 0;
  const selfContained = readNoulScore(answers.self_contained);
  const stakesAns = readChoiceAnswer(answers.stakes);
  const stakesProb = stakesAns.choice ? (stakesAns.probabilities[stakesAns.choice] ?? stakesAns.confidence ?? 0) : 0;
  const lookupScore = readNoulScore(answers.is_routine_lookup) ?? 0;
  const hasRecent = (recentMissions || []).length > 0;
  const dupScore = hasRecent ? (readNoulScore(answers.is_duplicate_of_recent) ?? 0) : 0;
  const liveRefreshScore = hasRecent ? (readNoulScore(answers.live_state_refresh) ?? 0) : 0;

  const active = (activeEnvelopes || []).slice(0, MAX_ACTIVE_ITEMS);
  const targetAns = active.length > 0 ? readChoiceAnswer(answers.active_target) : { choice: 'none', confidence: 1, probabilities: { none: 1 } };
  const targetKey = targetAns.choice;
  const targetProb = targetKey ? (targetAns.probabilities[targetKey] ?? targetAns.confidence ?? 0) : 0;
  const targetMatch = targetKey && /^A(\d+)$/.exec(targetKey);
  const targetEnv = targetMatch ? active[Number(targetMatch[1]) - 1] || null : null;

  const projectEntries = formatProjectEntries(projects);
  const projectAns = projectEntries.length > 1 ? readChoiceAnswer(answers.project) : null;
  const projectProb = projectAns?.choice ? (projectAns.probabilities[projectAns.choice] ?? projectAns.confidence ?? 0) : 1;

  const scores = {
    classification: cls.choice,
    clsProb,
    selfContained,
    stakes: stakesAns.choice,
    stakesProb,
    lookupScore,
    dupScore,
    liveRefreshScore,
    targetKey,
    targetProb,
    project: projectAns?.choice || null,
    projectProb,
  };

  if (!cls.choice || clsProb < cfg.minConfidence) {
    return { fastPath: false, reason: 'low-classification-confidence', scores };
  }
  if (!['new_mission', 'continue', 'cancel'].includes(cls.choice)) {
    return { fastPath: false, reason: `escalate-${cls.choice}`, scores };
  }

  const resolveProjectId = () => {
    if (projectEntries.length === 0) return defaultProjectId || null;
    if (projectEntries.length === 1) return projectEntries[0].id;
    if (!projectAns?.choice || projectProb < cfg.projectMin) return undefined;
    return projectAns.choice === 'default' ? (defaultProjectId || null) : projectAns.choice;
  };

  const cleanInstruction = stripChatFraming(inbound.text) || toStr(inbound.text).trim();

  if (cls.choice === 'new_mission') {
    if (selfContained === null || selfContained < cfg.selfContainedMin) {
      return { fastPath: false, reason: 'not-self-contained', scores };
    }
    if (hasRecent && dupScore > cfg.dupMax && liveRefreshScore < cfg.liveRefreshMin) {
      return { fastPath: false, reason: 'possible-recent-duplicate', scores };
    }
    if (active.length > 0) {
      if (targetKey && targetKey !== 'none' && targetProb >= 0.25) {
        return { fastPath: false, reason: 'possible-active-target', scores };
      }
      const hasAwaitingPerson = active.some((e) => AWAITING_PERSON.has(e.status));
      if (hasAwaitingPerson && (conversation || lastAgentReply) && !(targetKey === 'none' && targetProb >= 0.85)) {
        return { fastPath: false, reason: 'awaiting-input-ambiguous', scores };
      }
    }
    if (!['routine', 'consequential', 'irreversible'].includes(stakesAns.choice) || stakesProb < cfg.stakesMin) {
      return { fastPath: false, reason: 'ambiguous-stakes', scores };
    }
    const projectId = resolveProjectId();
    if (projectId === undefined) {
      return { fastPath: false, reason: 'ambiguous-project', scores };
    }
    const intent = stakesAns.choice === 'routine' && lookupScore >= cfg.lookupMin ? 'lookup' : 'decide';
    return {
      fastPath: true,
      reason: 'confident-new-mission',
      decision: {
        classification: 'new_mission',
        instruction: cleanInstruction,
        stakes: stakesAns.choice,
        intent,
        ...(projectId ? { project_id: projectId } : {}),
        reasoning: 'Decision2 confident pre-triage',
      },
      scores,
    };
  }

  if (cls.choice === 'continue') {
    if (!targetEnv || targetProb < cfg.targetMin || !AWAITING_PERSON.has(targetEnv.status)) {
      return { fastPath: false, reason: 'ambiguous-continue-target', scores };
    }
    return {
      fastPath: true,
      reason: 'confident-continue',
      decision: {
        classification: 'continue',
        continue_mission: targetEnv.id,
        instruction: cleanInstruction,
        reasoning: 'Decision2 confident continue',
      },
      scores,
    };
  }

  // cancel
  if (!targetEnv || targetProb < cfg.targetMin || !CANCELLABLE_STATUSES.includes(targetEnv.status)) {
    return { fastPath: false, reason: 'ambiguous-cancel-target', scores };
  }
  return {
    fastPath: true,
    reason: 'confident-cancel',
    decision: {
      classification: 'cancel',
      cancel_target: targetEnv.id,
      reasoning: 'Decision2 confident cancel',
    },
    scores,
  };
}
