// dashboard/components/agent/brain-models.js: pure selection, option-building, and diff logic for
// the Agent -> Brain Models panel. Never imports JSX, Next.js, agent/, config/, or server modules so
// `node --test` tests it directly and `tests/repo/dashboard-boundaries.test.mjs` stays clean.
// Available model options come strictly from the live `vertex_models` catalog response; there are
// no hardcoded model lists here.

/** Organ model tiers editable on Brain (`config/settings.brain_models`). */
export const TIER_SLOTS = Object.freeze([
  { id: 'cortex', label: 'Cortex', serves: 'Decides the next step of a mission', geminiOnly: false, bareId: false },
  { id: 'strong', label: 'Strong', serves: 'Prefrontal, motor and cerebellum', geminiOnly: false, bareId: false },
  { id: 'fast', label: 'Fast', serves: 'Temporal memory and temporal research', geminiOnly: false, bareId: false },
  { id: 'fallback', label: 'Fallback', serves: 'Any organ whose model fails mid-turn', geminiOnly: true, bareId: false },
  { id: 'claude_fallback', label: 'Claude fallback', serves: 'Fallback when Claude is turned on', geminiOnly: true, bareId: false },
]);

/** Service-level Vertex AI text models editable on Brain (`config/settings.brain_models`). */
export const SERVICE_SLOTS = Object.freeze([
  { id: 'utility', label: 'Utility model', serves: 'Classifies intake, writes acknowledgments, digests results', geminiOnly: true, bareId: true },
  { id: 'ears_preprocess', label: 'Ears', serves: 'Repairs Google Chat messages the Chat formatting mangled', geminiOnly: true, bareId: true },
  { id: 'mouth', label: 'Mouth', serves: 'Voices replies and status notes', geminiOnly: true, bareId: true },
]);

export const ALL_BRAIN_SLOTS = Object.freeze([...TIER_SLOTS, ...SERVICE_SLOTS]);

/**
 * Merges a newer live `vertex_models` result with previously looked-up entries in the same UI
 * session so looking up multiple unlisted preview IDs preserves earlier discoveries.
 */
export function mergeCatalogs(prev, next) {
  if (!next) return prev || null;
  if (!prev) return next;
  const mergeList = (a = [], b = []) => {
    const byModel = new Map();
    for (const item of [...a, ...b]) {
      if (item?.model) byModel.set(item.model, item);
    }
    return [...byModel.values()];
  };
  return {
    ...next,
    google: mergeList(prev.google, next.google),
    anthropic: mergeList(prev.anthropic, next.anthropic),
  };
}

/**
 * Builds `<select>` options for one slot strictly from the live Vertex AI catalog.
 * When the catalog has not loaded yet or does not include the currently active value, only
 * `currentValue` is included so the control never invents options or loses its selection.
 *
 * @param {{id: string, geminiOnly: boolean, bareId: boolean}} slot
 * @param {object|null} catalog
 * @param {{currentValue?: string, defaultValue?: string}} o
 * @returns {Array<{value: string, label: string, listed: boolean}>}
 */
export function optionsForSlot(slot, catalog, { currentValue = '', defaultValue = '' } = {}) {
  const entries = [
    ...(Array.isArray(catalog?.google) ? catalog.google : []),
    ...(!slot.geminiOnly && Array.isArray(catalog?.anthropic) ? catalog.anthropic : []),
  ];
  const options = [];
  const seen = new Set();

  for (const entry of entries) {
    const value = slot.bareId ? entry.id : entry.model;
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const stage = entry.launch_stage && entry.launch_stage !== 'GA' ? ` [${String(entry.launch_stage).toLowerCase()}]` : '';
    const def = defaultValue && value === defaultValue ? ' (default)' : '';
    options.push({ value, label: `${value}${stage}${def}`, listed: true });
  }

  if (currentValue && !seen.has(currentValue)) {
    const def = defaultValue && currentValue === defaultValue ? ' (default)' : '';
    const suffix = catalog ? ' (current — unlisted)' : '';
    options.unshift({ value: currentValue, label: `${currentValue}${def}${suffix}`, listed: false });
  }
  return options;
}

/**
 * Reads current effective values for all tier and service slots from `brain_config`.
 */
export function initialDraft(config) {
  const draft = {};
  for (const slot of TIER_SLOTS) draft[slot.id] = config?.tiers?.[slot.id] || '';
  for (const slot of SERVICE_SLOTS) draft[slot.id] = config?.service_models?.[slot.id] || '';
  return draft;
}

/** Current effective value of a slot in `brain_config`. */
export function currentSlotValue(config, slot) {
  return slot.bareId ? (config?.service_models?.[slot.id] || '') : (config?.tiers?.[slot.id] || '');
}

/** Contracts default value of a slot in `brain_config`. */
export function defaultSlotValue(config, slot) {
  return slot.bareId ? (config?.default_service_models?.[slot.id] || '') : (config?.default_tiers?.[slot.id] || '');
}

/**
 * Computes the `set_brain_models` `models` patch between `draft` and the active `config`.
 * Any slot moved back to its contract default emits `null` so the override is removed cleanly.
 *
 * @param {Record<string, string>} draft
 * @param {object|null} config
 * @returns {{changed: boolean, count: number, patch: Record<string, string|null>}}
 */
export function buildBrainModelsPatch(draft, config) {
  if (!config || !draft) return { changed: false, count: 0, patch: {} };
  const patch = {};
  for (const slot of ALL_BRAIN_SLOTS) {
    const cur = currentSlotValue(config, slot);
    const def = defaultSlotValue(config, slot);
    const next = draft[slot.id] ?? cur;
    if (next && next !== cur) {
      patch[slot.id] = def && next === def ? null : next;
    }
  }
  const keys = Object.keys(patch);
  return { changed: keys.length > 0, count: keys.length, patch };
}

/**
 * Builds a patch that clears every active override in `config.settings.brain_models`.
 */
export function resetAllPatch(config) {
  const overrides = config?.settings?.brain_models || {};
  const patch = {};
  for (const key of Object.keys(overrides)) patch[key] = null;
  return patch;
}
