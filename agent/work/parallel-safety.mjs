// agent/work/parallel-safety.mjs: deterministic safety gate for concurrent task execution within a
// checkpoint. Tasks run serially by default; only contiguous tasks explicitly grouped by the planner
// via `parallel_group` are considered, and every candidate batch must clear five static fences
// (step type/scope, Brief risk and dependency edges, disjoint write targets with read-after-write
// checks, mutating/stateful verb screening, and explicit sequential back-reference detection) before
// running in parallel. Any task that trips a fence degrades cleanly to serial execution. Pure.
// Called by agent/work/checkpoint-executor.mjs.

/** Default upper bound on tasks run concurrently in one batch; callers pass brain.max_parallel_tasks. */
export const DEFAULT_MAX_PARALLEL_TASKS = 3;

// Active mutating, stateful, build, install, git-write, or outbound verbs that make concurrent
// execution unsafe against a shared working tree or external system.
const MUTATING_VERB_PATTERNS = [
  /\b(deploy|redeploy|publish|rollback|delete|remove|destroy|purge|terminate|wipe)\b/i,
  /\b(git\s+(?:commit|push|merge|rebase|checkout|reset|cherry-pick|stash|tag)|npm\s+(?:install|ci|update|publish|run\s+build)|yarn\s+(?:add|install)|pip\s+install|apt(?:-get)?\s+install|systemctl\s+(?:restart|stop|start|reload)|docker\s+(?:build|push|run))\b/i,
  /\b(send\s+(?:an?\s+)?(?:email|message|reply|notification)|post\s+(?:a\s+)?(?:message|reply|comment)|create\s+(?:a\s+)?(?:pr|pull\s+request|ticket|issue|draft|doc|sheet|folder|file)|upload\s+|provision\s+|migrate\s+|apply\s+(?:the\s+)?(?:changes|fix|patch|migration|redline))\b/i,
  /\b(edit|modify|patch|overwrite|refactor|rename|rewrite|mutate|update\s+(?:the\s+)?(?:file|code|config|doc|sheet|record|database|firestore|settings|policy|rule|page|site))\b/i,
];

// Explicit sequential references to a preceding task's output inside the same checkpoint.
const SEQUENTIAL_BACKREF_RE = /\b(from\s+(?:the\s+)?(?:previous|prior|above|earlier)\s+(?:task|step)|identified\s+(?:in\s+(?:the\s+)?(?:previous|prior|earlier)\s+(?:task|step)|above)|using\s+the\s+(?:results?|outputs?|ids?|findings?)\s+(?:from|of)\s+(?:the\s+)?(?:previous|prior|earlier)|once\s+(?:task|step)\s+\d+\s+(?:finishes|completes))\b/i;

// Backticked relative file paths or filenames (e.g. `report.md`, `notes/audit.json`).
const BACKTICK_PATH_RE = /`([^`\s]{2,160})`/g;

/**
 * Normalizes a relative file path for conflict comparison.
 *
 * @param {string} raw
 * @returns {string}
 */
export function normalizePath(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '').toLowerCase();
}

/**
 * Extracts normalized write targets declared by the planner on a task (`writes: [...]`).
 *
 * @param {object} task
 * @returns {string[]}
 */
export function extractDeclaredWrites(task) {
  const raw = Array.isArray(task?.writes) ? task.writes : [];
  const seen = new Set();
  for (const entry of raw) {
    const norm = normalizePath(entry);
    if (norm) seen.add(norm);
  }
  return [...seen];
}

/**
 * Extracts backticked filenames or relative paths mentioned in task text, skipping URLs and flags.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function extractMentionedPaths(text) {
  const s = typeof text === 'string' ? text : '';
  const found = new Set();
  let match;
  BACKTICK_PATH_RE.lastIndex = 0;
  while ((match = BACKTICK_PATH_RE.exec(s)) !== null) {
    const token = match[1].trim();
    if (!token || /^https?:\/\//i.test(token) || token.startsWith('-')) continue;
    if (/\.[a-z0-9]{1,6}$/i.test(token) || token.includes('/')) {
      const norm = normalizePath(token);
      if (norm) found.add(norm);
    }
  }
  return [...found];
}

// Explicit negative prohibition clauses that forbid mutations rather than requesting them
// (e.g. "without modifying external systems", "do not send emails", "zero posts sent").
const NEGATION_CLAUSE_BOUNDARY = "(?:(?!(?:[,.;\\n)—]|\\b(?:but|instead|unless|otherwise|then)\\b))[\\s\\S])*";
const NEGATED_PROHIBITION_PATTERNS = [
  new RegExp(
    `\\b(?:without|never)\\s+(?:ever\\s+)?(?:[a-z-]+\\s+){0,2}?(?:deploying|redeploying|publishing|deleting|removing|destroying|purging|terminating|wiping|committing|pushing|merging|rebasing|installing|restarting|stopping|starting|reloading|sending|posting|creating|uploading|provisioning|migrating|applying|editing|modifying|patching|overwriting|refactoring|renaming|rewriting|mutating|updating|altering|changing|touching|disturbing|forwarding)\\b${NEGATION_CLAUSE_BOUNDARY}`,
    'gi',
  ),
  new RegExp(
    `\\b(?:do\\s+not|don't|must\\s+not|shall\\s+not|never)\\s+(?:ever\\s+)?(?:deploy|redeploy|publish|rollback|delete|remove|destroy|purge|terminate|wipe|git\\s+\\w+|npm\\s+\\w+|yarn\\s+\\w+|pip\\s+install|apt(?:-get)?\\s+install|systemctl\\s+\\w+|docker\\s+\\w+|send|post|create|upload|provision|migrate|apply|edit|modify|patch|overwrite|refactor|rename|rewrite|mutate|update|alter|change|forward)\\b${NEGATION_CLAUSE_BOUNDARY}`,
    'gi',
  ),
  /\b(?:zero|no)\s+(?:unapproved\s+|external\s+|outbound\s+|per-ticket\s+|state\s+|system\s+)*(?:emails?|messages?|replies|notifications?|posts?|drafts?|changes?|mutations?|modifications?|updates?|edits?|deletions?|writes?)\b(?:\s+(?:were\s+|are\s+|be\s+)?(?:sent|posted|created|made|performed|executed|applied|allowed|permitted))?/gi,
];

/**
 * Strips explicit negated prohibition phrases (e.g. "without modifying", "do not send an email")
 * before mutating-verb screening so read-only safety instructions do not false-positive as
 * mutations while positive or conditional mutating verbs still match. Pure.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripNegatedProhibitions(text) {
  let out = typeof text === 'string' ? text : '';
  for (const re of NEGATED_PROHIBITION_PATTERNS) {
    out = out.replace(re, ' ');
  }
  return out;
}

/**
 * Returns the matched mutating verb phrase if task prose indicates a state-changing operation, or
 * null when the prose looks read-only.
 *
 * @param {string} text
 * @returns {string|null}
 */
export function detectMutatingTaskText(text) {
  const s = stripNegatedProhibitions(text);
  for (const re of MUTATING_VERB_PATTERNS) {
    const m = s.match(re);
    if (m) return m[0];
  }
  return null;
}

/** True when two normalized paths name the same file or share a basename (e.g. `notes.md` vs `dir/notes.md`). */
function pathsConflict(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const baseA = a.split('/').pop();
  const baseB = b.split('/').pop();
  return Boolean(baseA && baseB && baseA === baseB);
}

/** Finds a Brief part matching `briefPartId` (case-insensitive id match). */
function findBriefPart(briefParts, briefPartId) {
  if (!briefPartId || !Array.isArray(briefParts)) return null;
  const target = briefPartId.trim().toLowerCase();
  return briefParts.find((p) => p && typeof p.id === 'string' && p.id.trim().toLowerCase() === target) || null;
}

/**
 * Checks whether a single checkpoint task clears all per-task safety fences for parallel execution.
 *
 * @param {object} task - normalized or raw task object
 * @param {object} [opts]
 * @param {Array}  [opts.briefParts=[]] - envelope._brief.parts
 * @param {boolean} [opts.isMemoryScoped=false]
 * @param {string[]} [opts.validOrgans=[]]
 * @returns {{safe: boolean, group: string|null, reason: string|null, writes: string[], briefPartId: string|null}}
 */
export function isTaskParallelSafe(task, { briefParts = [], isMemoryScoped = false, validOrgans = [] } = {}) {
  const t = task && typeof task === 'object' ? task : {};
  const groupRaw = typeof t.parallelGroup === 'string' ? t.parallelGroup : (typeof t.parallel_group === 'string' ? t.parallel_group : '');
  const group = groupRaw.trim() || null;
  const writes = extractDeclaredWrites(t);
  const briefPartRaw = typeof t.briefPart === 'string' ? t.briefPart : (typeof t.brief_part === 'string' ? t.brief_part : '');
  const briefPartId = briefPartRaw.trim() || null;

  if (!group) {
    return { safe: false, group: null, reason: 'no parallel_group declared', writes, briefPartId };
  }
  if (isMemoryScoped) {
    return { safe: false, group, reason: 'memory-scoped mission', writes, briefPartId };
  }
  const stepType = t.stepType || t._step_type || t.step_type || t.type || 'standard';
  if (stepType !== 'standard') {
    return { safe: false, group, reason: `non-standard step_type (${stepType})`, writes, briefPartId };
  }
  const organ = typeof t.organ === 'string' ? t.organ : (typeof t.agent === 'string' ? t.agent : null);
  if (!organ || (validOrgans.length > 0 && !validOrgans.includes(organ))) {
    return { safe: false, group, reason: `invalid or missing organ (${organ || 'none'})`, writes, briefPartId };
  }

  const parts = Array.isArray(briefParts) ? briefParts : [];
  if (parts.length > 0) {
    if (briefPartId) {
      const part = findBriefPart(parts, briefPartId);
      if (part && part.risk && part.risk !== 'none') {
        return { safe: false, group, reason: `brief part '${briefPartId}' has risk '${part.risk}'`, writes, briefPartId };
      }
    } else if (parts.some((p) => p && p.risk && p.risk !== 'none')) {
      return { safe: false, group, reason: 'unmapped task in brief with mutating parts', writes, briefPartId };
    }
  }

  const text = typeof t.text === 'string' ? t.text : (typeof t.task === 'string' ? t.task : (typeof t.instruction === 'string' ? t.instruction : ''));
  const mutating = detectMutatingTaskText(text);
  if (mutating) {
    return { safe: false, group, reason: `mutating verb detected ('${mutating}')`, writes, briefPartId };
  }

  return { safe: true, group, reason: null, writes, briefPartId };
}

/**
 * Checks whether a checkpoint's tasks are strictly read-only, combining Brief risk annotations with
 * static task-text screening. Returns false when no Brief parts are present (fail closed).
 *
 * @param {Array} tasks - checkpoint tasks
 * @param {Array} [briefParts=[]] - envelope._brief.parts
 * @returns {boolean}
 */
export function isCheckpointReadOnly(tasks, briefParts = []) {
  const parts = Array.isArray(briefParts) ? briefParts.filter((p) => p && typeof p === 'object') : [];
  if (parts.length === 0) return false;
  const list = Array.isArray(tasks) ? tasks : [];
  if (list.length === 0) return false;

  const allBriefReadOnly = parts.every((p) => p.risk === 'none');
  for (const raw of list) {
    const t = raw && typeof raw === 'object' ? raw : {};
    const stepType = t.stepType || t._step_type || t.step_type || t.type || 'standard';
    if (stepType === 'approval_gate') return false;
    const briefPartRaw = typeof t.briefPart === 'string' ? t.briefPart : (typeof t.brief_part === 'string' ? t.brief_part : '');
    const part = briefPartRaw ? findBriefPart(parts, briefPartRaw) : null;
    if (part) {
      if (part.risk !== 'none') return false;
    } else if (!allBriefReadOnly) {
      return false;
    }
    const text = typeof t.text === 'string' ? t.text : (typeof t.task === 'string' ? t.task : (typeof t.instruction === 'string' ? t.instruction : ''));
    if (detectMutatingTaskText(text)) return false;
  }
  return true;
}

/**
 * Partitions checkpoint tasks starting at `startIdx` into ordered execution batches. Contiguous
 * tasks sharing a `parallel_group` run together (up to `maxParallel`) only when every pair-wise
 * dependency, write-target, read-after-write, and back-reference fence passes; otherwise each task
 * executes as a singleton serial batch.
 *
 * @param {Array} tasks - checkpoint tasks
 * @param {number} [startIdx=0]
 * @param {object} [opts]
 * @param {Array}    [opts.briefParts=[]]
 * @param {boolean}  [opts.isMemoryScoped=false]
 * @param {string[]} [opts.validOrgans=[]]
 * @param {number}   [opts.maxParallel=DEFAULT_MAX_PARALLEL_TASKS]
 * @param {Function} [opts.log] - (level, msg)
 * @returns {Array<{parallel: boolean, group: string|null, indices: number[]}>}
 */
export function partitionTaskBatches(tasks, startIdx = 0, {
  briefParts = [],
  isMemoryScoped = false,
  validOrgans = [],
  maxParallel = DEFAULT_MAX_PARALLEL_TASKS,
  log = () => {},
} = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const cap = Number.isInteger(maxParallel) && maxParallel >= 1 ? maxParallel : DEFAULT_MAX_PARALLEL_TASKS;
  const parts = Array.isArray(briefParts) ? briefParts : [];
  const batches = [];

  let i = Math.max(0, startIdx | 0);
  while (i < list.length) {
    const first = isTaskParallelSafe(list[i], { briefParts: parts, isMemoryScoped, validOrgans });
    if (!first.safe || cap <= 1) {
      if (first.group && !first.safe) {
        log('INFO', `[parallel-safety] Task ${i + 1} (group=${first.group}) forced serial: ${first.reason}`);
      }
      batches.push({ parallel: false, group: null, indices: [i] });
      i += 1;
      continue;
    }

    const group = first.group;
    const indices = [i];
    const batchWrites = [...first.writes];
    const batchPartIds = new Set(first.briefPartId ? [first.briefPartId.toLowerCase()] : []);
    const batchPartDeps = new Set();
    const firstPart = findBriefPart(parts, first.briefPartId);
    for (const dep of Array.isArray(firstPart?.depends_on) ? firstPart.depends_on : []) {
      if (typeof dep === 'string' && dep.trim()) batchPartDeps.add(dep.trim().toLowerCase());
    }
    const firstText = typeof list[i]?.text === 'string' ? list[i].text : (typeof list[i]?.task === 'string' ? list[i].task : (typeof list[i]?.instruction === 'string' ? list[i].instruction : ''));
    const batchMentioned = [...extractMentionedPaths(firstText)];

    for (let j = i + 1; j < list.length && indices.length < cap; j++) {
      const next = isTaskParallelSafe(list[j], { briefParts: parts, isMemoryScoped, validOrgans });
      if (!next.safe || next.group !== group) {
        if (next.group === group && !next.safe) {
          log('INFO', `[parallel-safety] Task ${j + 1} (group=${group}) forced serial: ${next.reason}`);
        }
        break;
      }

      const nextText = typeof list[j]?.text === 'string' ? list[j].text : (typeof list[j]?.task === 'string' ? list[j].task : (typeof list[j]?.instruction === 'string' ? list[j].instruction : ''));
      if (SEQUENTIAL_BACKREF_RE.test(nextText)) {
        log('INFO', `[parallel-safety] Task ${j + 1} (group=${group}) split serial: explicit sequential back-reference`);
        break;
      }

      // Brief dependency fence (both directions).
      const nextPart = findBriefPart(parts, next.briefPartId);
      const nextDeps = (Array.isArray(nextPart?.depends_on) ? nextPart.depends_on : [])
        .filter((d) => typeof d === 'string' && d.trim())
        .map((d) => d.trim().toLowerCase());
      const nextIdLower = next.briefPartId ? next.briefPartId.toLowerCase() : null;
      if (nextDeps.some((d) => batchPartIds.has(d)) || (nextIdLower && batchPartDeps.has(nextIdLower))) {
        log('INFO', `[parallel-safety] Task ${j + 1} (group=${group}) split serial: brief part dependency within batch`);
        break;
      }

      // Disjoint write targets fence.
      const writeConflict = next.writes.find((w) => batchWrites.some((bw) => pathsConflict(w, bw)));
      if (writeConflict) {
        log('INFO', `[parallel-safety] Task ${j + 1} (group=${group}) split serial: overlapping write target '${writeConflict}'`);
        break;
      }

      // Read-after-write and write-after-read fences.
      const nextMentioned = extractMentionedPaths(nextText);
      const rawConflict = nextMentioned.find((m) => batchWrites.some((bw) => pathsConflict(m, bw)));
      if (rawConflict) {
        log('INFO', `[parallel-safety] Task ${j + 1} (group=${group}) split serial: read-after-write conflict on '${rawConflict}'`);
        break;
      }
      const warConflict = next.writes.find((w) => batchMentioned.some((bm) => pathsConflict(w, bm)));
      if (warConflict) {
        log('INFO', `[parallel-safety] Task ${j + 1} (group=${group}) split serial: write-after-read conflict on '${warConflict}'`);
        break;
      }

      indices.push(j);
      batchWrites.push(...next.writes);
      batchMentioned.push(...nextMentioned);
      if (nextIdLower) batchPartIds.add(nextIdLower);
      for (const d of nextDeps) batchPartDeps.add(d);
    }

    batches.push({ parallel: indices.length > 1, group: indices.length > 1 ? group : null, indices });
    i += indices.length;
  }

  return batches;
}
