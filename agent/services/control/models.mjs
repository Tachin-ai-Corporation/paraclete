// agent/services/control/models.mjs: the dashboard's model switch and model view. Whether Claude is on,
// and which Claude model, live in the admin settings document, `config/settings`, fields
// `claude_enabled` and `claude_model`; the gateway reads them when it starts. Turning Claude on or off
// therefore writes the fields, restarts the gateway, and checks that the restarted gateway runs the
// models the switch implies. Which model each tier uses is decided by the gateway's own code
// (isClaudeEnabled, claudeModel and organModels in agent/services/gateway/settings.mjs), imported here
// so the expectation and the gateway cannot disagree. Whether a Claude model answers at all is the
// claude_check command's (claude-check.mjs). The document's path and its reader are
// service-runtime.mjs's (ADMIN_SETTINGS_PATH, readAdminSettings).

import { firestoreEncode } from '../../storage/firestore.mjs';
import {
  ADMIN_SETTINGS_PATH,
  SERVICE_MODEL_SLOTS,
  effectiveServiceModels,
  normalizeServiceModelId,
  readAdminSettings,
} from '../service-runtime.mjs';
import { BRAIN_TIER_SLOTS, claudeModel, effectiveTiers, isClaudeEnabled, organModels } from '../gateway/settings.mjs';
import { waitForGateway, probeGateway } from './gateway-probe.mjs';
import { probeVertexModel } from './vertex-models.mjs';

/** The fields set_model always writes; `claude_model` too when the command names one. Nothing else. */
const CLAUDE_FIELDS = Object.freeze(['claude_enabled', 'claude_updated_at', 'claude_updated_by']);
const BRAIN_MODEL_FIELDS = Object.freeze(['brain_models', 'brain_models_updated_at', 'brain_models_updated_by']);
const ALL_BRAIN_SLOTS = Object.freeze([...BRAIN_TIER_SLOTS, ...SERVICE_MODEL_SLOTS]);
const SERVICE_SLOT_UNITS = Object.freeze({ utility: 'brain', ears_preprocess: 'ears', mouth: 'mouth' });
const ANY_VERTEX_MODEL = /^vertex-(google|anthropic)\/[a-z0-9][a-z0-9.@_-]*$/;
const GEMINI_ONLY_SLOTS = new Set(['fallback', 'claude_fallback']);
const GEMINI_VERTEX_MODEL = /^vertex-google\/[a-z0-9][a-z0-9.@_-]*$/;

function defaultServiceModels(contracts) {
  return {
    utility: contracts.utility.model,
    ears_preprocess: contracts.ears.preprocess.model,
    mouth: contracts.mouth.model,
  };
}

function buildSettingsView(doc, contracts) {
  const effTiers = effectiveTiers(contracts.vertex.models, doc);
  const effSvc = effectiveServiceModels(contracts, doc);
  const claude = claudeModel(effTiers.tiers, doc);
  const mergedIgnored = (effTiers.ignored || effSvc.ignored)
    ? { ...(effTiers.ignored || {}), ...(effSvc.ignored || {}) }
    : null;
  return {
    claude_enabled: isClaudeEnabled(doc),
    claude_model: claude.model,
    claude_model_ignored: claude.ignored,
    effort: typeof doc.effort === 'string' ? doc.effort : contracts.effort.default,
    claude_updated_at: doc.claude_updated_at ?? null,
    claude_updated_by: doc.claude_updated_by ?? null,
    brain_models: { ...effTiers.overrides, ...effSvc.overrides },
    brain_models_ignored: mergedIgnored,
    brain_models_updated_at: doc.brain_models_updated_at ?? null,
    brain_models_updated_by: doc.brain_models_updated_by ?? null,
  };
}

/**
 * The admin settings the dashboard shows beside the models. Read strictly: an outage is an error,
 * never "Claude is off". `claude_model` is the Claude model the cortex and the strong tier run while
 * Claude is on (the stored choice when the contracts list it, else the contracts' `claude`);
 * `claude_model_ignored` is a stored choice the contracts do not list, which the gateway does not run.
 * `brain_models` holds valid admin overrides for individual tiers and service models.
 *
 * @param {object} o
 * @param {object} o.db
 * @param {object} o.contracts
 * @returns {Promise<object>}
 */
export async function readSettingsView({ db, contracts }) {
  const doc = await readAdminSettings(db, { strict: true });
  return buildSettingsView(doc, contracts);
}

/**
 * Checks set_model's optional `claude_model`: absent, or one of the contracts' `claude_candidates`.
 *
 * @param {unknown} model
 * @param {object}  models the contracts' vertex.models
 * @returns {string|undefined}
 */
export function checkClaudeModel(model, models) {
  if (model === undefined) return undefined;
  const candidates = models.claude_candidates || [];
  if (typeof model !== 'string' || !candidates.includes(model)) {
    throw new Error(`params.claude_model must be one of ${candidates.join(', ')}, got ${JSON.stringify(model)}`);
  }
  return model;
}

/**
 * Turns Claude on or off, and with `model` sets which Claude model runs. Writes only the Claude
 * fields (the effort setting and anything else in the document stay), restarts the gateway, and waits
 * for it to be ready on the expected cortex and strong-tier model. A gateway that is not ready, or
 * runs other models, fails the command with what it reported; the setting stays as written.
 *
 * @param {object}   o
 * @param {boolean}  o.enabled
 * @param {string}   [o.model]          one of the contracts' claude_candidates; absent keeps the stored one
 * @param {string}   [o.actor]          who asked (the command's requested_by)
 * @param {object}   o.db
 * @param {object}   o.contracts
 * @param {object}   o.systemd          from createSystemd()
 * @param {object}   o.gateway          { url, token, readyTimeoutMs, fetch?, sleep?, now? }
 * @param {Function} [o.nowIso]
 * @returns {Promise<object>} the command result
 */
export async function setClaude({
  enabled, model, actor, db, contracts, systemd, gateway, nowIso = () => new Date().toISOString(),
}) {
  if (typeof enabled !== 'boolean') throw new Error('params.claude_enabled must be true or false');
  const models = contracts.vertex.models;
  const chosen = checkClaudeModel(model, models);
  // Without a model named, or when turning Claude off, read the stored settings to preserve custom Brain tier overrides.
  const stored = (!enabled || chosen === undefined) ? await readAdminSettings(db, { strict: true }) : {};
  const tierBase = enabled && chosen !== undefined ? models : effectiveTiers(models, stored).tiers;
  const claude = claudeModel(tierBase, chosen !== undefined ? { claude_model: chosen } : stored).model;

  const fields = {
    claude_enabled: enabled,
    claude_updated_at: nowIso(),
    claude_updated_by: actor || null,
    ...(chosen !== undefined ? { claude_model: chosen } : {}),
  };
  await db.patch(ADMIN_SETTINGS_PATH, [...CLAUDE_FIELDS, ...(chosen !== undefined ? ['claude_model'] : [])],
    firestoreEncode(fields), { strict: true });
  await systemd.restart('gateway');
  const probe = await waitForGateway({
    url: gateway.url,
    token: gateway.token,
    timeoutMs: gateway.readyTimeoutMs,
    fetch: gateway.fetch,
    sleep: gateway.sleep,
    now: gateway.now,
  });
  const expected = organModels(tierBase, { claudeEnabled: enabled, claude });
  const result = { claude_enabled: enabled, claude_model: enabled ? claude : null, expected_cortex: expected.cortex, gateway: probe };
  const switched = `Claude is ${enabled ? `on (${claude})` : 'off'} in the settings, but`;
  if (!probe.ready) {
    throw withResult(new Error(`${switched} the restarted gateway is not ready${probe.error ? ` (${probe.error})` : ''}. `
      + (enabled ? "Check in Settings, Models that the model passes Test (Anthropic's terms accepted in Model Garden), or turn Claude off." : '')), result);
  }
  for (const [tier, label] of [['cortex', 'the cortex'], ['strong', 'the strong tier']]) {
    if (probe.models?.[tier] !== expected[tier]) {
      throw withResult(new Error(`${switched} the gateway runs ${probe.models?.[tier] ?? 'an unknown model'} for ${label}, not ${expected[tier]}`), result);
    }
  }
  return result;
}

function validateBrainPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('params.models must be an object mapping model slots to values');
  }
  const entries = Object.entries(patch);
  if (entries.length === 0) {
    throw new Error('params.models must name at least one slot to change');
  }
  const normalized = {};
  for (const [slot, value] of entries) {
    if (!ALL_BRAIN_SLOTS.includes(slot)) {
      throw new Error(`params.models.${slot} is not a valid slot (expected one of ${ALL_BRAIN_SLOTS.join(', ')})`);
    }
    if (value === null) {
      normalized[slot] = null;
      continue;
    }
    if (SERVICE_MODEL_SLOTS.includes(slot)) {
      const bare = normalizeServiceModelId(value);
      if (!bare) {
        throw new Error(`params.models.${slot} must be a Gemini model id ('<id>' or 'vertex-google/<id>'), got ${JSON.stringify(value)}`);
      }
      normalized[slot] = bare;
      continue;
    }
    const trimmed = typeof value === 'string' ? value.trim() : '';
    const pattern = GEMINI_ONLY_SLOTS.has(slot) ? GEMINI_VERTEX_MODEL : ANY_VERTEX_MODEL;
    if (!trimmed || !pattern.test(trimmed)) {
      const kind = GEMINI_ONLY_SLOTS.has(slot) ? "'vertex-google/<id>'" : "'vertex-google/<id>' or 'vertex-anthropic/<id>'";
      throw new Error(`params.models.${slot} must be ${kind}, got ${JSON.stringify(value)}`);
    }
    normalized[slot] = trimmed;
  }
  return normalized;
}

/**
 * Updates individual Brain tier and service model overrides (`config/settings.brain_models`),
 * probes every changed destination model live on Vertex AI before writing, and restarts the
 * affected services (`gateway`, `brain`, `ears`, `mouth`).
 */
export async function setBrainModels({
  models: rawPatch,
  actor,
  project,
  db,
  contracts,
  systemd,
  gateway,
  fetch,
  getAccessToken,
  nowIso = () => new Date().toISOString(),
}) {
  const patch = validateBrainPatch(rawPatch);
  const doc = await readAdminSettings(db, { strict: true });
  const curTiers = effectiveTiers(contracts.vertex.models, doc);
  const curSvc = effectiveServiceModels(contracts, doc);
  const svcDefaults = defaultServiceModels(contracts);

  const nextOverrides = { ...curTiers.overrides, ...curSvc.overrides };
  for (const [slot, val] of Object.entries(patch)) {
    if (val === null) {
      delete nextOverrides[slot];
    } else if (SERVICE_MODEL_SLOTS.includes(slot)) {
      if (val === svcDefaults[slot]) delete nextOverrides[slot];
      else nextOverrides[slot] = val;
    } else if (val === contracts.vertex.models[slot]) {
      delete nextOverrides[slot];
    } else {
      nextOverrides[slot] = val;
    }
  }

  const nextDoc = { ...doc, brain_models: nextOverrides };
  const nextTiers = effectiveTiers(contracts.vertex.models, nextDoc);
  const nextSvc = effectiveServiceModels(contracts, nextDoc);

  const targets = new Set();
  for (const slot of BRAIN_TIER_SLOTS) {
    if (nextTiers.tiers[slot] !== curTiers.tiers[slot]) targets.add(nextTiers.tiers[slot]);
  }
  for (const slot of SERVICE_MODEL_SLOTS) {
    if (nextSvc.models[slot] !== curSvc.models[slot]) targets.add(`vertex-google/${nextSvc.models[slot]}`);
  }

  if (targets.size > 0) {
    let token;
    try {
      token = await getAccessToken();
    } catch (err) {
      throw new Error(`the VM could not get its access token (${err.message}), so Vertex AI models were not checked`);
    }
    const probes = await Promise.all([...targets].map((model) => probeVertexModel({
      model,
      project,
      googleLocation: contracts.vertex.location,
      anthropicLocation: contracts.vertex.anthropic_location,
      token,
      fetch,
    })));
    const failed = probes.find((p) => !p.ok);
    if (failed) {
      throw new Error(`Vertex AI refused ${failed.model}: ${failed.error || `HTTP ${failed.status}`}. ${failed.fix || ''}`.trim());
    }
  }

  const fields = {
    brain_models: nextOverrides,
    brain_models_updated_at: nowIso(),
    brain_models_updated_by: actor || null,
  };
  await db.patch(ADMIN_SETTINGS_PATH, [...BRAIN_MODEL_FIELDS], firestoreEncode(fields), { strict: true });

  const restarted = [];
  let gatewayProbe = null;
  const tierChanged = BRAIN_TIER_SLOTS.some((slot) => nextTiers.tiers[slot] !== curTiers.tiers[slot]);
  if (tierChanged) {
    await systemd.restart('gateway');
    gatewayProbe = await waitForGateway({
      url: gateway.url,
      token: gateway.token,
      timeoutMs: gateway.readyTimeoutMs,
      fetch: gateway.fetch,
      sleep: gateway.sleep,
      now: gateway.now,
    });
    restarted.push('gateway');
    const claudeEnabled = isClaudeEnabled(doc);
    const claude = claudeModel(nextTiers.tiers, doc).model;
    const expected = organModels(nextTiers.tiers, { claudeEnabled, claude });
    const partial = { brain_models: nextOverrides, tiers: nextTiers.tiers, service_models: nextSvc.models, restarted, gateway: gatewayProbe };
    if (!gatewayProbe.ready) {
      throw withResult(new Error(`Brain models saved, but the restarted gateway is not ready${gatewayProbe.error ? ` (${gatewayProbe.error})` : ''}.`), partial);
    }
    for (const tier of ['cortex', 'strong', 'fast', 'fallback']) {
      if (gatewayProbe.models?.[tier] !== expected[tier]) {
        throw withResult(new Error(`Brain models saved, but the gateway runs ${gatewayProbe.models?.[tier] ?? 'an unknown model'} for ${tier}, not ${expected[tier]}`), partial);
      }
    }
  }

  for (const slot of SERVICE_MODEL_SLOTS) {
    if (nextSvc.models[slot] === curSvc.models[slot]) continue;
    const service = SERVICE_SLOT_UNITS[slot];
    await systemd.restart(service);
    const state = await systemd.serviceState(service);
    restarted.push(service);
    if (state?.active !== 'active') {
      const partial = { brain_models: nextOverrides, tiers: nextTiers.tiers, service_models: nextSvc.models, restarted, gateway: gatewayProbe };
      throw withResult(new Error(`Brain models saved, but paraclete-${service}.service is ${state?.active || 'not active'} (${state?.sub || 'unknown'}) after restart`), partial);
    }
  }

  return {
    brain_models: nextOverrides,
    tiers: nextTiers.tiers,
    service_models: nextSvc.models,
    restarted,
    gateway: gatewayProbe,
  };
}

/**
 * What the brain runs on: the admin settings, effective & default model tiers (with the Claude
 * candidates), effective & default service models, and the models the running gateway reports.
 *
 * @param {object} o
 * @param {object} o.db
 * @param {object} o.contracts
 * @param {object} o.gateway  { url, token, fetch? }
 * @returns {Promise<object>}
 */
export async function readBrainConfig({ db, contracts, gateway }) {
  const [doc, running] = await Promise.all([
    readAdminSettings(db, { strict: true }),
    probeGateway({ url: gateway.url, token: gateway.token, fetch: gateway.fetch }),
  ]);
  const effTiers = effectiveTiers(contracts.vertex.models, doc);
  const effSvc = effectiveServiceModels(contracts, doc);
  return {
    settings: buildSettingsView(doc, contracts),
    tiers: { ...effTiers.tiers },
    default_tiers: { ...contracts.vertex.models },
    locations: { google: contracts.vertex.location, anthropic: contracts.vertex.anthropic_location },
    running,
    organ_max_steps: contracts.organs.max_steps,
    service_models: { ...effSvc.models },
    default_service_models: defaultServiceModels(contracts),
  };
}

function withResult(err, result) {
  err.result = result;
  return err;
}
