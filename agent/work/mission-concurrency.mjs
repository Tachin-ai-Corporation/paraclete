// agent/work/mission-concurrency.mjs: deterministic conflict fences and slot admission for
// concurrent mission execution in the brain runner. Decides which queued or resumable missions may
// safely execute simultaneously without racing on the same conversation thread, mutable project
// repository, external Google Drive resource, scheduled responsibility, or memory consolidation. It
// holds no state and performs no I/O; the runner passes active slots and candidates here.

import { isMemoryScoped } from './memory-scope.mjs';
import { DEFAULT_PROJECT_ID } from './projects.mjs';

/** Default upper bound on concurrent missions; callers pass brain.max_concurrent_missions. */
export const DEFAULT_MAX_CONCURRENT_MISSIONS = 3;
/** Default slots reserved for live human requests; callers pass brain.interactive_reserved_slots. */
export const DEFAULT_INTERACTIVE_RESERVED_SLOTS = 1;

const DRIVE_URL_PATTERNS = [
  /https?:\/\/drive\.google\.com\/(?:file\/d\/|drive\/(?:u\/\d+\/)?folders\/)([A-Za-z0-9_-]{10,})/gi,
  /https?:\/\/docs\.google\.com\/(?:document|spreadsheets|presentation|forms)\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{10,})/gi,
  /https?:\/\/(?:drive|docs)\.google\.com\/[^\s"'<>]*[?&]id=([A-Za-z0-9_-]{10,})/gi,
];

const MAX_EXTRACTED_DRIVE_IDS = 10;

/**
 * Resolves the deterministic conversation thread key for an envelope, or null when the mission is
 * not bound to a thread.
 *
 * @param {object} env
 * @returns {string|null}
 */
export function threadKeyFromEnvelope(env) {
  if (!env || typeof env !== 'object') return null;
  if (typeof env.thread_key === 'string' && env.thread_key.trim()) {
    return env.thread_key.trim();
  }
  const addr = env.source_meta?.address;
  if (addr && typeof addr === 'object') {
    if (addr.channel === 'gchat') {
      const ref = addr.thread || addr.space;
      return ref ? `gchat-${ref}` : null;
    }
    if (addr.thread) return addr.channel ? `${addr.channel}:${addr.thread}` : String(addr.thread);
    if (addr.space) return addr.channel ? `${addr.channel}:${addr.space}` : String(addr.space);
  }
  if (typeof env.source_meta?.threadName === 'string' && env.source_meta.threadName.trim()) {
    return `gchat-${env.source_meta.threadName.trim()}`;
  }
  return null;
}

/**
 * Extracts explicit Google Drive / Docs resource IDs referenced by an envelope's metadata or
 * instruction so two missions touching the same external file serialize instead of racing.
 *
 * @param {object} env
 * @returns {string[]}
 */
export function extractDriveIds(env) {
  if (!env || typeof env !== 'object') return [];
  const ids = new Set();
  const meta = env.source_meta || {};
  for (const field of ['drive_id', 'folder_id', 'file_id']) {
    const val = typeof meta[field] === 'string' ? meta[field].trim() : '';
    if (val) ids.add(val);
  }
  const text = String(env.instruction || '');
  for (const re of DRIVE_URL_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[1]) ids.add(m[1]);
      if (ids.size >= MAX_EXTRACTED_DRIVE_IDS) return [...ids];
    }
  }
  return [...ids];
}

/**
 * Computes the conflict keys and exclusivity flag for a mission envelope.
 *
 * @param {object} env
 * @param {object} [opts]
 * @param {string|null} [opts.coalesceKey]
 * @returns {{exclusive: boolean, keys: string[]}}
 */
export function missionConflictKeys(env, { coalesceKey = null } = {}) {
  if (!env || typeof env !== 'object') return { exclusive: false, keys: [] };
  if (isMemoryScoped(env)) {
    return { exclusive: true, keys: ['scope:memory'] };
  }

  const keys = new Set();
  const threadKey = threadKeyFromEnvelope(env);
  if (threadKey) keys.add(`thread:${threadKey}`);

  const isRoutineLookup = env.intent === 'lookup' && (env.stakes || 'routine') === 'routine';
  if (env.project_id && env.project_id !== DEFAULT_PROJECT_ID && !isRoutineLookup) {
    keys.add(`project:${env.project_id}`);
  }

  for (const driveId of extractDriveIds(env)) {
    keys.add(`drive:${driveId}`);
  }

  const meta = env.source_meta || {};
  if (typeof meta.canonical_submission_id === 'string' && meta.canonical_submission_id.trim()) {
    keys.add(`sub:${meta.canonical_submission_id.trim()}`);
  }
  if (typeof meta.responsibility_id === 'string' && meta.responsibility_id.trim()) {
    keys.add(`resp:${meta.responsibility_id.trim()}`);
  }
  if (typeof coalesceKey === 'string' && coalesceKey.trim()) {
    keys.add(`coalesce:${coalesceKey.trim()}`);
  }

  return { exclusive: false, keys: [...keys] };
}

/**
 * Selects up to the remaining slot budget of conflict-free missions from ordered candidates while
 * honoring exclusive barriers (memory consolidation) and reserved slots for interactive human work.
 *
 * @param {Array<object>} candidates - ordered candidates ready to claim (dependencies already met)
 * @param {Array<{id: string, exclusive?: boolean, background?: boolean, keys?: string[]}>} activeEntries
 * @param {object} [opts]
 * @param {number} [opts.maxConcurrent=DEFAULT_MAX_CONCURRENT_MISSIONS]
 * @param {number} [opts.interactiveReservedSlots=DEFAULT_INTERACTIVE_RESERVED_SLOTS]
 * @param {(env: object) => boolean} [opts.isBackground]
 * @param {(env: object) => string|null} [opts.coalesceKeyFor]
 * @returns {Array<object>} selected candidate envelopes
 */
export function selectConcurrentBatch(candidates, activeEntries = [], {
  maxConcurrent = DEFAULT_MAX_CONCURRENT_MISSIONS,
  interactiveReservedSlots = DEFAULT_INTERACTIVE_RESERVED_SLOTS,
  isBackground = () => false,
  coalesceKeyFor = () => null,
} = {}) {
  const active = Array.isArray(activeEntries) ? activeEntries : [];
  if (active.some((e) => e?.exclusive === true)) return [];

  const cap = Number.isInteger(maxConcurrent) && maxConcurrent >= 1
    ? maxConcurrent
    : DEFAULT_MAX_CONCURRENT_MISSIONS;
  if (active.length >= cap) return [];

  const reserved = cap > 1
    ? Math.min(cap - 1, Math.max(0, Number.isInteger(interactiveReservedSlots) ? interactiveReservedSlots : 0))
    : 0;
  const maxBgSlots = cap > 1 ? cap - reserved : 1;

  const heldKeys = new Set();
  const activeIds = new Set();
  let runningCount = active.length;
  let runningBgCount = 0;
  for (const entry of active) {
    if (!entry) continue;
    if (entry.id) activeIds.add(entry.id);
    if (entry.background) runningBgCount += 1;
    for (const k of entry.keys || []) heldKeys.add(k);
  }

  const selected = [];
  for (const env of candidates || []) {
    if (!env || !env.id || activeIds.has(env.id)) continue;
    const bg = Boolean(isBackground(env));
    const { exclusive, keys } = missionConflictKeys(env, { coalesceKey: coalesceKeyFor(env) });

    if (exclusive) {
      if (runningCount === 0 && selected.length === 0) {
        selected.push(env);
        break;
      }
      continue;
    }

    if (bg && cap > 1 && runningBgCount >= maxBgSlots) {
      continue;
    }

    if (keys.some((k) => heldKeys.has(k))) {
      continue;
    }

    selected.push(env);
    activeIds.add(env.id);
    for (const k of keys) heldKeys.add(k);
    runningCount += 1;
    if (bg) runningBgCount += 1;
    if (runningCount >= cap) break;
  }

  return selected;
}
