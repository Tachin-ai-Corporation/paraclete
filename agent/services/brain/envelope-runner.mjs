// agent/services/brain/envelope-runner.mjs: the mission loop. The brain runs up to
// `brain.max_concurrent_missions` conflict-free missions concurrently while preserving
// `brain.interactive_reserved_slots` for live human requests: the runner picks the next eligible
// missions (resumable active work first, then interactive queued before background/automated
// work), enforces deterministic conflict fences (agent/work/mission-concurrency.mjs), claims each
// durably via compare-and-swap, and runs it until its run ends (complete, failed, blocked, waiting,
// paused at an approval gate, or asking a question). Within each mission, checkpoints execute
// sequentially: after an approval, the plan resumes at the task after the gate; after a crash, from
// the progress the checkpoint executor saved; otherwise the cortex decides move by move.

import { ApprovalNotRaised, requesterOf } from '../../work/checkpoint-executor.mjs';
import { rebuildFromSpine } from '../../work/checkpoint-spine.mjs';
import { isMemoryScoped } from '../../work/memory-scope.mjs';
import {
  DEFAULT_INTERACTIVE_RESERVED_SLOTS,
  DEFAULT_MAX_CONCURRENT_MISSIONS,
  missionConflictKeys,
  selectConcurrentBatch,
} from '../../work/mission-concurrency.mjs';
import { StoreUnavailable } from '../../storage/firestore.mjs';
import { COLLECTIONS } from '../../storage/collections.mjs';
import { smartTruncate } from '../../providers/vertex-text.mjs';
import { toStr } from '../../providers/to-str.mjs';
import { ACTION_HANDLERS, ACTION_NAMES } from './actions/index.mjs';
import { accumulateContext, boundPriorResults } from './mission-context.mjs';
import { createCortexSession } from './gateway-client.mjs';
import { analyzeRequest, cortexSystem, cortexUser, decideBlocks, decideDeltaBlocks, decidePayload } from './prompt-assembly.mjs';

/** How long a mission that hit an error waits before the runner tries it again. */
const RETRY_DELAY_MS = 60_000;
/** Consecutive errors (not storage outages) after which a mission is failed instead of retried. */
const MAX_MISSION_ERRORS = 3;
/** The paused-at-a-gate state on a mission's source_meta, cleared once the plan resumes. */
const PAUSED_KEYS = ['paused_approval_id', 'paused_checkpoints', 'paused_checkpoint_index', 'paused_task_index', 'paused_all_results'];
/** Statuses a mission's run can end in that close the cortex's session and may compact its context. */
const SUSPENDED = ['waiting', 'needs_input', 'blocked', 'awaiting_approval'];

/**
 * The results of a plan the brain resumed (after an approval or a crash), as the context the cortex
 * decides from next. Labelled by what happened: a plan that ran to its end on resume is told to
 * synthesize, never to re-plan or ask again for an approval already granted for work already done. A
 * 200-character summary once hid that an approved production deploy had succeeded, and the cortex
 * re-planned, re-gated and asked again, on every approval.
 *
 * @param {Array} results - the executor's rows
 * @param {boolean} failed
 * @param {number} previewChars - brain.result_preview_chars
 * @returns {string}
 */
export function resumeContext(results, failed, previewChars) {
  const header = failed
    ? '[CHECKPOINT PLAN RESULTS — a step FAILED on resume; use synthesize_with_failure or needs_input, do not silently retry]'
    : '[CHECKPOINT PLAN RESULTS — every step COMPLETED on resume; SYNTHESIZE the deliverable from these results. Do NOT re-plan or re-request an approval already granted for work already done.]';
  return `${header}\n${(results || []).map((r) => `${r.step || r.checkpoint_step || '?'} (${r.agent || '?'}): ${r.success ? 'OK' : 'FAIL'} — ${smartTruncate(toStr(r.result), previewChars)}`).join('\n')}`;
}

/** The executor's result rows as the decide loop's results. */
function asPriorResults(results) {
  return (results || []).map((r) => ({
    agent: r.agent, task: r.task, result: r.result, summary: r.summary, ref: r.ref, success: r.success,
    durationMs: r.durationMs, checkpoint_step: r.step,
    ...(r.notePath ? { notePath: r.notePath } : {}),
    ...(r.inconclusive ? { inconclusive: true } : {}), ...(r.timedOut ? { timedOut: true } : {}),
  }));
}

/**
 * Whether a queued mission came from a scheduled responsibility or automated/system trigger rather
 * than a live human waiting in Chat or the dashboard. Interactive work is picked before background
 * bursts, preserving FIFO order within each tier.
 *
 * @param {object} env
 * @returns {boolean}
 */
export function isBackgroundMission(env) {
  if (!env || typeof env !== 'object') return false;
  if (['system', 'scheduler', 'brain'].includes(env.source_channel)) return true;
  const meta = env.source_meta || {};
  if (meta.responsibility_id || meta.automated === true) return true;
  const sender = String(meta.sender || '').trim();
  return /(?:^|-)system$/i.test(sender);
}

/**
 * Returns a deterministic coalescing key for queued automated missions so burst/loop retries for the
 * same underlying target (Drive ID, canonical submission, or sequence-stripped title) collapse to
 * the newest mission instead of burning tokens on every queued copy.
 */
export function automatedCoalesceKey(env) {
  const meta = env?.source_meta;
  if (!meta || meta.automated !== true) return null;
  if (meta.paused_approval_id || (Array.isArray(env.depends_on) && env.depends_on.length > 0)) return null;
  const sender = String(meta.sender || 'system').trim().toLowerCase();
  if (meta.drive_id) return `auto:${sender}:drive:${String(meta.drive_id).trim()}`;
  if (meta.canonical_submission_id) return `auto:${sender}:sub:${String(meta.canonical_submission_id).trim()}`;
  const firstLine = String(env.title || env.instruction || '').split('\n')[0] || '';
  const stripped = firstLine
    .replace(/^\[[^\]]+\]\s*/g, '')
    .replace(/\b(?:KB|SIM)-SUB-\d+:\s*/gi, '')
    .replace(/\s+\(\d+x\)$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  if (stripped.length < 8) return null;
  return `auto:${sender}:title:${stripped.slice(0, 120)}`;
}

/**
 * Creates the runner.
 *
 * @param {object} deps
 * @param {object}   deps.store            envelope-store.mjs
 * @param {object}   deps.gateway          gateway-client.mjs: askJson, closeSession
 * @param {Function} deps.callAgent        (organ, payload) => result, accounted to the mission
 * @param {Function} deps.enforceSchema    (raw, mode) => decision; vertex-text's
 * @param {object}   deps.executor         the checkpoint executor
 * @param {object}   deps.completion       completion.mjs
 * @param {object}   deps.memory           memory.mjs
 * @param {object}   deps.memoryFiles      memory.mjs createMemoryFiles()
 * @param {object}   deps.missionContext   mission-context.mjs
 * @param {object}   deps.projects         the project registry
 * @param {object}   deps.processes        the process registry
 * @param {object}   [deps.artifacts]      the artifact manager
 * @param {object}   [deps.responsibilities] { triggerable(), fire(id, opts) }
 * @param {Function} deps.writeStatusUpdate (envelopeId, message) => Promise
 * @param {Function} deps.addressFor       (envelope) => Address
 * @param {Function} deps.capabilityMap    () => string, refreshed at each mission boundary
 * @param {Function} [deps.refreshCapabilities] () => void, called at each mission boundary
 * @param {Function} [deps.planSkill]      () => the plan-structuring skill's text
 * @param {Function} [deps.onSlotFree]     (missionId) => void, notified when a mission releases its slot
 * @param {object}   deps.settings         brainSettings()
 * @param {Function} [deps.log]
 * @param {Function} [deps.clock]
 */
export function createEnvelopeRunner(deps) {
  const {
    store, gateway, callAgent, enforceSchema, executor, completion, memory, memoryFiles, missionContext,
    projects, processes, artifacts = null, responsibilities = null, writeStatusUpdate, addressFor,
    settings, onSlotFree = null, log = () => {}, clock = Date.now,
  } = deps;

  const maxConcurrent = Number.isInteger(settings?.maxConcurrentMissions) && settings.maxConcurrentMissions >= 1
    ? settings.maxConcurrentMissions
    : DEFAULT_MAX_CONCURRENT_MISSIONS;
  const interactiveReservedSlots = Number.isInteger(settings?.interactiveReservedSlots) && settings.interactiveReservedSlots >= 0
    ? settings.interactiveReservedSlots
    : DEFAULT_INTERACTIVE_RESERVED_SLOTS;

  const activeMissions = new Map(); // missionId -> { id, claimId, since, projectId, background, exclusive, keys, promise }
  const cancelRequests = new Map(); // missionId -> reason
  const retryAt = new Map(); // missionId -> ms
  const errors = new Map(); // missionId -> consecutive errors
  let missionsRun = 0;

  const ready = (env) => !activeMissions.has(env.id) && !store.isClaimLive(env) && !((retryAt.get(env.id) || 0) > clock());
  const hasExclusiveActive = () => [...activeMissions.values()].some((entry) => entry.exclusive === true);

  /** Gathers ordered candidate missions after coalescing queued automated duplicates. */
  async function findCandidates() {
    const live = await store.query([
      { field: 'status', op: 'EQUAL', value: { stringValue: 'active' } },
      { field: 'type', op: 'EQUAL', value: { stringValue: 'M' } },
    ], { noOrderBy: true, limit: 50 });
    const resumable = live.filter(ready).sort((a, b) => String(a.updated_at || '').localeCompare(String(b.updated_at || '')));

    const queued = await store.query([
      { field: 'status', op: 'EQUAL', value: { stringValue: 'queued' } },
      { field: 'type', op: 'EQUAL', value: { stringValue: 'M' } },
    ], { noOrderBy: true, limit: 50 });
    const waiting = queued.filter(ready).sort((a, b) => (
      (Number(isBackgroundMission(a)) - Number(isBackgroundMission(b)))
      || String(a.created_at || '').localeCompare(String(b.created_at || ''))
    ));

    // Coalesce duplicate queued automated wakeups sharing the same key, keeping only the newest one.
    const groups = new Map();
    for (const env of waiting) {
      const key = automatedCoalesceKey(env);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(env);
    }
    const coalescedOut = new Set();
    for (const [key, list] of groups.entries()) {
      if (list.length < 2) continue;
      const byNewest = [...list].sort((a, b) => (
        String(b.created_at || '').localeCompare(String(a.created_at || ''))
        || String(b.id || '').localeCompare(String(a.id || ''))
      ));
      const keeper = byNewest[0];
      for (const older of byNewest.slice(1)) {
        try {
          await store.setStatus(
            older,
            'cancelled',
            `Coalesced older automated duplicate (${key}) into ${keeper.id}`,
            { actor: 'brain', event: { reason: 'coalesced_duplicate' } },
          );
          coalescedOut.add(older.id);
        } catch (err) {
          log('WARN', `could not coalesce queued mission ${older.id}: ${err.message}`);
        }
      }
    }
    if (coalescedOut.size > 0) {
      log('INFO', `[WORK QUEUE] coalesced ${coalescedOut.size} duplicate queued automated mission(s)`);
    }

    const depReadyWaiting = [];
    for (const env of waiting) {
      if (coalescedOut.has(env.id)) continue;
      if (!projects || await projects.checkDependencies(env)) depReadyWaiting.push(env);
    }
    return [...resumable, ...depReadyWaiting];
  }

  /** Selects up to `limit` conflict-free eligible missions from ordered candidates. */
  async function pickEligible(limit = maxConcurrent) {
    if (activeMissions.size >= maxConcurrent || hasExclusiveActive()) return [];
    const candidates = await findCandidates();
    if (candidates.length === 0) return [];
    const batch = selectConcurrentBatch(candidates, [...activeMissions.values()], {
      maxConcurrent,
      interactiveReservedSlots,
      isBackground: isBackgroundMission,
      coalesceKeyFor: automatedCoalesceKey,
    });
    return batch.slice(0, Math.max(0, limit));
  }

  /**
   * Synchronous single-mission step used by step-by-step test drivers: picks one eligible mission
   * and awaits its run to completion. Resolves with the mission's id, or null when idle.
   */
  async function tick() {
    if (activeMissions.size >= maxConcurrent || hasExclusiveActive()) return null;
    let picked;
    try {
      picked = await pickEligible(1);
    } catch (e) {
      log('WARN', `the runner could not look for work: ${e.message}`);
      return null;
    }
    const next = picked[0];
    if (!next) return null;
    return (await processMission(next)) ? next.id : null;
  }

  /**
   * Dispatches up to all available conflict-free concurrency slots in the background without
   * blocking the runner loop. Returns the ids of newly launched missions.
   */
  async function dispatch() {
    const freeSlots = maxConcurrent - activeMissions.size;
    if (freeSlots <= 0 || hasExclusiveActive()) return [];
    let picked;
    try {
      picked = await pickEligible(freeSlots);
    } catch (e) {
      log('WARN', `the runner could not look for work: ${e.message}`);
      return [];
    }
    if (picked.length === 0) return [];

    const launched = [];
    for (const candidate of picked) {
      if (activeMissions.has(candidate.id)) continue;
      const conflict = missionConflictKeys(candidate, { coalesceKey: automatedCoalesceKey(candidate) });
      const entry = {
        id: candidate.id,
        claimId: null,
        since: clock(),
        projectId: candidate.project_id || null,
        background: isBackgroundMission(candidate),
        exclusive: conflict.exclusive,
        keys: conflict.keys,
        promise: null,
      };
      activeMissions.set(candidate.id, entry);
      entry.promise = processMission(candidate, { reserved: true }).catch((err) => {
        log('ERROR', `mission ${candidate.id} execution failure: ${err.message}`);
        return false;
      });
      launched.push(candidate.id);
    }
    return launched;
  }

  /** Waits for every currently in-flight concurrent mission to settle. */
  async function drain() {
    const pending = [...activeMissions.values()].map((e) => e.promise).filter(Boolean);
    if (pending.length > 0) await Promise.allSettled(pending);
  }

  /**
   * Runs one mission until its run ends. Never throws: an error leaves the mission active and
   * unclaimed for a later attempt, and a mission that keeps failing for reasons other than a
   * storage outage is failed with the reason rather than retried forever.
   *
   * @param {object} candidate - the mission as found; it is re-read under the claim
   * @param {object} [opts]
   * @param {boolean} [opts.reserved=false] - true when dispatch() already reserved the slot
   * @returns {Promise<boolean>} whether this processor claimed and ran it
   */
  async function processMission(candidate, { reserved = false } = {}) {
    if (!reserved) {
      if (activeMissions.has(candidate.id)) return false;
      const conflict = missionConflictKeys(candidate, { coalesceKey: automatedCoalesceKey(candidate) });
      activeMissions.set(candidate.id, {
        id: candidate.id,
        claimId: null,
        since: clock(),
        projectId: candidate.project_id || null,
        background: isBackgroundMission(candidate),
        exclusive: conflict.exclusive,
        keys: conflict.keys,
        promise: null,
      });
    }
    let claimed = null;
    let claimId = null;
    let env = candidate;
    try {
      claimed = await store.claim(candidate.id);
      if (!claimed) return false;
      claimId = claimed.claimId;
      env = claimed.envelope;
      const entry = activeMissions.get(env.id);
      const envConflict = missionConflictKeys(env, { coalesceKey: automatedCoalesceKey(env) });
      if (entry) {
        entry.claimId = claimId;
        entry.projectId = env.project_id || null;
        entry.background = isBackgroundMission(env);
        entry.exclusive = envConflict.exclusive;
        entry.keys = envConflict.keys;
      }
      missionsRun += 1;
      log('INFO', `[WORK QUEUE] running mission ${env.id} (${env.status}): "${String(env.title || env.instruction || '').substring(0, 60)}" (active=${activeMissions.size}/${maxConcurrent})`);
      if (typeof deps.refreshCapabilities === 'function') deps.refreshCapabilities(`mission ${env.id}`);
      await projects?.ensureLoaded();
      await processes?.ensureLoaded();
      if (env.status !== 'active') {
        await store.setStatus(env, 'active', env.status === 'queued' ? 'Processing started' : `Resumed from ${env.status}`);
      }
      const mem = env.memory_context?.recalled
        ? env.memory_context
        : await memory.recall(env.instruction, { resources: env.context?.resources, contextSummary: toStr(env.context_summary).substring(0, 500) });
      const isRoutineLookup = env.intent === 'lookup' && (env.stakes || 'routine') === 'routine';
      const memoryScoped = isMemoryScoped(env);
      if (artifacts) {
        await artifacts.initWorkspace(env.id, {
          projectId: (isRoutineLookup || memoryScoped) ? null : env.project_id,
          envelope: env,
          sweepWorkspace: activeMissions.size <= 1,
        });
      }

      if (await cancelIfRequested(env)) return true;
      if (env.source_meta?.paused_approval_id) await resumeAfterApproval(env, mem);
      else if (env._cp_progress) await resumeFromProgress(env, env._cp_progress, mem, 'crash');
      else await decideLoop(env, mem);
      errors.delete(env.id);
      return true;
    } catch (e) {
      if (claimed) await onMissionError(env, e);
      else log('WARN', `claim of ${candidate.id} failed: ${e.message}`);
      return false;
    } finally {
      if (claimed && claimId) await store.release(env.id, claimId);
      activeMissions.delete(candidate.id);
      if (typeof onSlotFree === 'function') {
        try { onSlotFree(candidate.id); } catch { /* best-effort wakeup */ }
      }
    }
  }

  async function onMissionError(env, e) {
    if (e instanceof ApprovalNotRaised || e instanceof StoreUnavailable) {
      log('WARN', `mission ${env.id} could not continue (${e.message}); trying again later`);
      retryAt.set(env.id, clock() + RETRY_DELAY_MS);
      return;
    }
    const count = (errors.get(env.id) || 0) + 1;
    errors.set(env.id, count);
    log('ERROR', `mission ${env.id} hit an error (${count}/${MAX_MISSION_ERRORS}): ${e.message}`);
    if (count < MAX_MISSION_ERRORS) {
      retryAt.set(env.id, clock() + RETRY_DELAY_MS);
      return;
    }
    errors.delete(env.id);
    try {
      const fresh = (await store.read(env.id)) || env;
      if (fresh.status === 'active') {
        await completion.completeEnvelope(fresh, {
          status: 'failed',
          output: `The brain hit the same error ${MAX_MISSION_ERRORS} times while running this mission and stopped: ${e.message}`,
          historyDetail: `Failed after ${MAX_MISSION_ERRORS} errors: ${String(e.message).substring(0, 150)}`,
          skipArtifacts: true, skipMemory: true,
        });
      }
    } catch (err) {
      log('ERROR', `mission ${env.id} could not be failed after its errors: ${err.message}`);
      retryAt.set(env.id, clock() + RETRY_DELAY_MS);
    }
  }

  /**
   * Asks for a mission to stop. The running mission stops at its next decision; the intake cancels
   * a mission nobody is running itself.
   */
  function requestCancel(id, reason) {
    cancelRequests.set(id, reason || 'Cancelled at the request of a person');
  }

  /** Cancels the mission if a person asked for it to stop. */
  async function cancelIfRequested(env, session = null) {
    if (!cancelRequests.has(env.id)) return false;
    const reason = cancelRequests.get(env.id);
    cancelRequests.delete(env.id);
    if (session) await session.close();
    await store.setStatus(env, 'cancelled', `Cancelled: ${String(reason).substring(0, 100)}`, { event: { reason } });
    await store.cancelChildren(env.id);
    await writeStatusUpdate(env.id, `✅ Cancelled mission: "${toStr(env.title || env.instruction).substring(0, 100)}"`);
    log('INFO', `mission ${env.id} cancelled`);
    return true;
  }

  /**
   * After an approval: continue the paused plan at the task after the gate, deterministically.
   * Deciding again would re-plan the gate's checkpoint and insert the same gate, so a checkpoint that
   * bundles a gate with its gated action would ask for approval forever. The paused state is cleared
   * before the plan runs; from then on the executor's progress covers a crash.
   */
  async function resumeAfterApproval(env, mem) {
    const meta = env.source_meta || {};
    const ci = meta.paused_checkpoint_index;
    const ti = meta.paused_task_index;
    const saved = Array.isArray(meta.paused_all_results) ? [...meta.paused_all_results] : [];
    // The gate itself is a step of the plan: its row says who approved it. Without it, the task
    // after the gate and the verifier saw no approval anywhere, and a mission that was approved,
    // and acted on, was judged as never approved and asked again.
    if (Number.isInteger(ci) && Number.isInteger(ti)) saved.push(await approvalRow(meta.paused_approval_id, ci, ti));
    let checkpoints = meta.paused_checkpoints;
    if ((!Array.isArray(checkpoints) || checkpoints.length === 0) && Array.isArray(env._cp_spine) && env._cp_spine.length) {
      checkpoints = rebuildFromSpine(env._cp_spine).checkpoints;
    }
    const nextMeta = { ...meta };
    for (const key of PAUSED_KEYS) delete nextMeta[key];
    env.source_meta = nextMeta;
    await store.save(env);
    if (!Array.isArray(checkpoints) || checkpoints.length === 0 || !Number.isInteger(ci) || !Number.isInteger(ti)) {
      log('WARN', `approval resume of ${env.id}: the paused plan cannot be rebuilt (ci=${ci} ti=${ti}); deciding again`);
      return decideLoop(env, mem);
    }
    log('INFO', `approval resume of ${env.id}: continuing at CP${ci + 1} task ${ti + 2}, the task after the approved gate`);
    return resumeFromProgress(env, { checkpointIndex: ci, taskIndex: ti + 1, allResults: saved, checkpoints }, mem, 'approval');
  }

  /**
   * The approved gate as a result row at the gate's own step, which the checkpoint keeps as evidence
   * when it resumes after it: the tasks after the gate and the verifier read who approved, when and
   * why. An approval document that cannot be read still makes a row: the mission only resumes once
   * its gate was approved.
   */
  async function approvalRow(approvalId, ci, ti) {
    let approval = null;
    try {
      approval = await store.firestoreRead(COLLECTIONS.approvals, approvalId);
    } catch (e) {
      log('WARN', `approval resume: approval ${approvalId} could not be read (${e.message}); recording the gate without its details`);
    }
    const by = approval?.resolvedBy ? ` by ${approval.resolvedBy}` : '';
    const at = approval?.resolvedAt ? ` at ${approval.resolvedAt}` : '';
    const reason = approval?.reason ? ` Their reason: "${toStr(approval.reason).substring(0, 300)}".` : '';
    return {
      step: `${ci + 1}.${ti + 1}`,
      agent: 'approval',
      task: toStr(approval?.title || 'Approval gate').substring(0, 200),
      result: `[APPROVED] A person approved this gate${by}${at} (approval ${approvalId}).${reason} The steps after it are approved to run as planned; do not ask for this approval again.`,
      success: true,
      approval_id: approvalId,
    };
  }

  /** Runs the rest of a plan from saved progress, then lets the cortex decide on the results. */
  async function resumeFromProgress(env, progress, mem, kind) {
    const { checkpointIndex = 0, taskIndex = 0, allResults = [], checkpoints } = progress || {};
    if (!Array.isArray(checkpoints) || checkpoints.length === 0) {
      log('WARN', `${kind} resume of ${env.id}: no checkpoints in the saved progress; deciding again`);
      env._cp_progress = null;
      await store.save(env);
      return decideLoop(env, mem);
    }
    if (kind === 'crash') {
      await store.writeHistory(env.id, 'active', 'active', 'brain', `Resuming from CP${checkpointIndex + 1} task ${taskIndex + 1} (the brain restarted mid-plan)`);
    }
    log('INFO', `${kind} resume of ${env.id}: ${checkpoints.length} checkpoints, from CP${checkpointIndex + 1} task ${taskIndex + 1}`);
    const run = await executor.executeCheckpoints(checkpoints, {
      envelope: env, startCpIndex: checkpointIndex, startTaskIndex: taskIndex, savedResults: allResults,
    });
    if (run.paused) return;
    const failed = !run.success;
    env.context_forward = resumeContext(run.results, failed, settings.resultPreviewChars);
    await store.save(env);
    const rows = asPriorResults(run.results);
    rows.push({ agent: 'system', result: resumeContext([], failed, settings.resultPreviewChars).trim() });
    return decideLoop(env, mem, { results: rows });
  }

  /** The decide turn's context about the work waiting behind this mission. */
  async function queueState() {
    try {
      const [pending, queued] = await Promise.all([
        store.firestoreQuery(COLLECTIONS.intake, [{ field: 'status', op: 'EQUAL', value: { stringValue: 'pending' } }], { noOrderBy: true, limit: 20 }),
        store.query([
          { field: 'status', op: 'EQUAL', value: { stringValue: 'queued' } },
          { field: 'type', op: 'EQUAL', value: { stringValue: 'M' } },
        ], { noOrderBy: true, limit: 20 }),
      ]);
      return {
        pending_intake_count: pending.length,
        pending_queue: queued.map((q, i) => ({ position: i + 1, text: String(q.title || q.instruction || '').substring(0, 120) })),
      };
    } catch {
      return { pending_intake_count: 0, pending_queue: [] };
    }
  }

  /**
   * The cortex decide loop: decide a move, carry it out, decide again, until a move ends the run or
   * the mission reaches its iteration limit. Iterations count over the mission's life, so a resumed
   * mission does not get a fresh budget.
   *
   * @param {object} env
   * @param {object} mem - recalled memory
   * @param {object} [opts]
   * @param {Array}  [opts.results] - results to start from (a resumed plan's), instead of context_forward
   */
  async function decideLoop(env, mem, opts = {}) {
    const priorResults = [];
    if (Array.isArray(opts.results)) priorResults.push(...opts.results);
    else if (env.context_forward) priorResults.push({ agent: 'human', result: env.context_forward, success: true });

    let iteration = env.iteration || 0;
    let lastPromptTokens = 0;
    let guard = null;
    const session = createCortexSession({
      client: gateway, missionId: env.id, enabled: settings.session.enabled, breaker: settings.session.breaker,
      generation: env._session?.generation || 0, enforceSchema, log,
    });
    const requester = requesterOf(env);
    const actionDeps = {
      ...deps,
      completeEnvelope: (e, o) => completion.completeEnvelope(e, o),
      clock,
    };

    while (iteration < settings.maxIterations) {
      iteration += 1;
      env.iteration = iteration;
      if (await cancelIfRequested(env, session)) return;

      missionContext.writeBlackboard(env, priorResults, iteration);
      if (boundPriorResults(priorResults)) await session.close();

      try {
        const seq = await missionContext.compact(env, { lastPromptTokens });
        if (seq > 0) {
          await session.close();
          priorResults.push({ agent: 'system', success: true, result: `[SYSTEM] Context compacted (seq ${seq}): older iterations are summarized in the [CONTEXT COMPACTED] block. Digest claims carry their epistemic bins; treat 'assumed' as unverified. Full task outputs stay retrievable by ref.` });
        }
      } catch (e) {
        log('WARN', `compaction check failed (not fatal): ${e.message}`);
      }

      const queue = await queueState();
      const acc = accumulateContext({
        accumulated: env._accumulated_context, priorResults, memory: mem, iteration, timestamp: store.iso(),
        tokenBudget: settings.contextTokenBudget, sliceChars: settings.contextSliceChars,
      });
      if (acc.pruned > 0) log('INFO', `mission ${env.id}: ${acc.pruned} context blocks pruned for budget`);
      env._accumulated_context = acc.text;

      // ---- The Brief: the prefrontal analyzes the work once, on the first iteration ----
      // Memory-scoped and routine lookup missions start with a deterministic 1-part Brief so
      // they skip the extra prefrontal analyze round-trip.
      let brief = env._brief || null;
      if (!brief && iteration === 1) {
        if (isMemoryScoped(env)) {
          brief = {
            objective: toStr(env.instruction),
            parts: [{ id: 'p1', summary: toStr(env.instruction), risk: 'mutating', load_bearing: false }],
            process_match: env.source_meta?.process_ref || null,
            premise: 'sound',
          };
          env._brief = brief;
          log('INFO', `Brief: 1 parts (memory-scope fast-path), process_match=${brief.process_match || 'none'}`);
        } else if (env.intent === 'lookup' && (env.stakes || 'routine') === 'routine') {
          brief = {
            objective: toStr(env.instruction),
            parts: [{ id: 'p1', summary: toStr(env.instruction), risk: 'none', load_bearing: false }],
            process_match: null,
            premise: 'sound',
          };
          env._brief = brief;
          log('INFO', 'Brief: 1 parts (lookup fast-path), process_match=none');
        } else {
          const project = env.project_id ? projects?.get(env.project_id) : null;
          const req = analyzeRequest({
            envelope: env, memory: mem, priorResults, project,
            processes: processes?.getAllProcesses() || {}, capabilityMap: deps.capabilityMap(), requester,
          });
          const analyzed = await gateway.askJson({ organ: 'prefrontal', mode: 'analyze', system: req.system, user: req.user, enforceSchema, missionId: env.id });
          if (analyzed && !analyzed.error && Array.isArray(analyzed.parts)) {
            const { usage: _u, durationMs: _d, _session: _s, _coercedDecision: _c, ...clean } = analyzed;
            brief = clean;
            env._brief = brief;
            log('INFO', `Brief: ${brief.parts.length} parts, process_match=${brief.process_match || 'none'}`);
          }
        }
      }

      // ---- Decide ----
      const project = env.project_id ? projects?.get(env.project_id) : null;
      const payload = decidePayload({
        envelope: env,
        memory: mem,
        envelopeContext: acc.text,
        priorResults,
        iteration,
        queue,
        brief,
        capabilityMap: deps.capabilityMap(),
        project,
        // The project's own context; the mission's working context (its resource ledger, its git
        // state) is not a context packet and reaches the cortex as known_resources instead.
        renderedProjectContext: project ? projects.buildContext(env.project_id, null) : null,
        processes: processes?.getAllProcesses() || {},
        triggerable: responsibilities?.triggerable() || [],
        resourceLimit: settings.resourceLedger.recallLimit,
      });
      const system = cortexSystem({
        deepTruths: memoryFiles.deepTruths(),
        workingMemory: memoryFiles.workingMemory(),
        projects: projects?.getAll() || {},
        processes: processes?.getAllProcesses() || {},
      });
      const decision = await session.decide({
        system,
        openUser: cortexUser(decideBlocks(payload), { requester }),
        deltaUser: (sentUpto) => cortexUser(decideDeltaBlocks(payload, sentUpto)),
        resultsCount: priorResults.length,
      });
      env._session = session.snapshot();
      if (decision?.usage) {
        lastPromptTokens = decision.usage.last_step_input_tokens || decision.usage.promptTokenCount || decision.usage.prompt_tokens || lastPromptTokens;
      }

      if (!decision || decision.error) {
        if (decision?.error === 'parse_failed' && iteration < settings.maxIterations) {
          log('WARN', `mission ${env.id}: the cortex's reply could not be read; asking again for JSON only`);
          priorResults.push({ agent: 'system', result: '[SYSTEM] Your previous response could not be parsed as JSON. Respond with EXACTLY one JSON object, no markdown fences, no text before or after it. Required field: "action".' });
          continue;
        }
        await session.close();
        if (decision?.error && decision.error !== 'parse_failed') {
          // The gateway could not answer: that is not a verdict on the mission. The runner tries it
          // again later, and fails it only if the error persists.
          throw new Error(`the cortex could not be reached: ${decision.error}`);
        }
        await completion.completeEnvelope(env, {
          status: 'failed',
          output: `The cortex's decision could not be read: ${JSON.stringify(decision).substring(0, 300)}`,
          historyDetail: 'The cortex decision could not be parsed',
          skipArtifacts: true, skipMemory: true,
        });
        return;
      }
      const { usage: _usage, durationMs: _dur, _session: _sess, _coercedDecision: _coerced, ...lastDecision } = decision;
      env._lastDecision = lastDecision;
      let action = decision.action;
      log('INFO', `cortex decision: action=${action} (mission ${env.id}, iteration ${iteration})`);

      // ---- The full content of results the cortex asked for by ref ----
      if (Array.isArray(decision.request_context) && decision.request_context.length > 0) {
        const fetched = await missionContext.hydrate(env, decision.request_context, priorResults);
        if (fetched === 'fetched' || action === 'request_context') continue; // decide again with the content in view
      }

      // One self-unblock checkpoint_plan is allowed when awaiting_unblock (as SELF_UNBLOCK_CHECK
      // instructs); a second checkpoint_plan after an unblock attempt is a stall and ends as blocked.
      if (env._swf_state === 'awaiting_unblock' && action === 'checkpoint_plan') {
        log('INFO', `mission ${env.id}: running the one self-unblock checkpoint_plan attempt`);
        env._swf_state = 'unblock_attempted';
        await store.save(env);
      } else if (env._swf_state === 'unblock_attempted' && action === 'checkpoint_plan') {
        log('WARN', `mission ${env.id}: checkpoint_plan after a self-unblock attempt; ending as blocked`);
        action = 'blocked';
        decision.action = 'blocked';
        decision.blocker = decision.failure_summary || env._failure_synthesis || 'The failure could not be resolved another way';
        decision.blocker_type = 'task_failure';
        decision.escalation_message = env._failure_synthesis || decision.failure_summary || decision.blocker;
      }

      // ---- A guard an earlier move set: one move it forbids, and what to do instead ----
      if (guard && iteration > guard.injectedAt) {
        if (action === guard.forbidden) {
          const toSynthesis = guard.fallback === 'synthesize' || guard.fallback === 'synthesize_with_failure';
          const hasSummary = Boolean(decision.synthesis || decision.summary || decision.answer || decision.content || decision.message);
          if (toSynthesis && !hasSummary && !env._synth_grace_used) {
            // One turn to write the answer, so a forced synthesis is not empty.
            env._synth_grace_used = true;
            log('WARN', `mission ${env.id}: the cortex chose the forbidden '${action}' with no summary; one turn to write it before forcing '${guard.fallback}'`);
            priorResults.push({ agent: 'system', result: `[SYSTEM] Finish now: return action "${guard.fallback}" with a written outcome for the person in the "synthesis" field: what was accomplished, or why it could not be. Do NOT plan more work.` });
            guard = { ...guard, injectedAt: iteration };
            continue;
          }
          log('WARN', `mission ${env.id}: the cortex chose the forbidden '${action}'; forcing '${guard.fallback}'`);
          action = guard.fallback;
          decision.action = action;
          if (guard.context) Object.assign(decision, guard.context);
        }
        guard = null;
      }

      // ---- Carry out the move ----
      let handler = ACTION_HANDLERS[action];
      if (!handler) {
        log('WARN', `mission ${env.id}: unknown action '${action}'`);
        priorResults.push({ agent: 'system', result: `[SYSTEM] Invalid action "${action}". Valid actions: ${ACTION_NAMES.join(', ')}.` });
        continue;
      }
      const ctx = { envelope: env, decision, priorResults, memory: mem, iteration };
      let result = await handler(ctx, actionDeps);
      if (result?.nextAction) {
        action = result.nextAction;
        handler = ACTION_HANDLERS[action];
        decision.action = action;
        result = handler ? await handler(ctx, actionDeps) : { continue: true };
      }
      if (result?.exit) {
        await session.close();
        if (result.retryLater) retryAt.set(env.id, clock() + RETRY_DELAY_MS);
        // A mission pausing above half its working budget resumes from a digest, not from the whole
        // accumulated context, after what may be days.
        if (SUSPENDED.includes(env.status)) {
          try {
            await missionContext.compact(env, { lastPromptTokens, trigger: 'suspend', triggerPct: 0.5 });
          } catch (e) {
            log('WARN', `compact-on-suspend failed (not fatal): ${e.message}`);
          }
        }
        return;
      }
      if (result?.activeGuard) guard = result.activeGuard;
      if (result?.priorResultsAppend) priorResults.push(...result.priorResultsAppend);
    }

    await session.close();
    await completion.completeEnvelope(env, {
      status: 'failed',
      output: `The mission reached its limit of ${settings.maxIterations} decisions without finishing.`,
      historyDetail: `Max iterations (${settings.maxIterations}) reached`,
      skipArtifacts: true,
      skipMemory: true,
    });
  }

  /**
   * Startup recovery. One brain runs per instance, so every claim left on a mission at startup
   * belongs to a process that is gone: clearing it lets the runner continue the mission at once
   * (from its saved progress, when it has some). A responsibility's mission written as pending but
   * never queued is queued.
   */
  async function recover() {
    try {
      const live = await store.query([
        { field: 'status', op: 'EQUAL', value: { stringValue: 'active' } },
        { field: 'type', op: 'EQUAL', value: { stringValue: 'M' } },
      ], { noOrderBy: true, limit: 300 });
      for (const env of live.filter((e) => e.claimed_by)) {
        await store.patch(env.id, { claimed_by: null, claimed_at_ms: null });
        log('INFO', `recovery: released the claim a previous process left on ${env.id}`);
      }
      const pending = await store.query([
        { field: 'status', op: 'EQUAL', value: { stringValue: 'pending' } },
        { field: 'type', op: 'EQUAL', value: { stringValue: 'M' } },
      ], { noOrderBy: true, limit: 100 });
      for (const env of pending) {
        if (!env.source_meta?.responsibility_id || (Array.isArray(env.depends_on) && env.depends_on.length > 0)) continue;
        await store.setStatus(env, 'queued', 'Queued after a restart', { actor: 'brain' });
        log('INFO', `recovery: queued ${env.id}, a responsibility's mission a restart left pending`);
      }
    } catch (e) {
      log('WARN', `startup recovery failed: ${e.message}`);
    }
  }

  return {
    tick,
    dispatch,
    drain,
    processMission,
    recover,
    requestCancel,
    activeMissionId: () => activeMissions.keys().next().value || null,
    activeMissionIds: () => [...activeMissions.keys()],
    isMissionActive: (id) => activeMissions.has(id),
    state: () => {
      const list = [...activeMissions.values()];
      const first = list[0] || null;
      return {
        active_mission: first?.id || null,
        active_missions: list.map((m) => ({
          id: m.id,
          since: new Date(m.since).toISOString(),
          project_id: m.projectId || null,
          background: Boolean(m.background),
        })),
        since: first ? new Date(first.since).toISOString() : null,
        missions_run: missionsRun,
        max_concurrent: maxConcurrent,
      };
    },
  };
}
