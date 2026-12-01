// agent/services/control/vertex-models.mjs: live Vertex AI model catalog lookup (`vertex_models`)
// and single-model liveness probing (`probeVertexModel`, used before `set_brain_models` saves an
// admin's choice). Calls Vertex AI directly with fetch and the VM's access token; never imports
// agent/gateway/ or npm packages (agent/README.md). Zero hardcoded model lists: available options
// come strictly from Vertex AI responses.

import {
  ANTHROPIC_VERSION,
  PROBE_MAX_TOKENS,
  PROBE_MESSAGE,
  answerError,
  claudeFix,
  quotaUrl,
  rawPredictUrl,
} from './claude-check.mjs';

const CALL_TIMEOUT_MS = 30_000;
const MAX_LIST_PAGES = 10;
const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9.@_-]*$/i;
const GOOGLE_LLM_ID = /^gemini-[a-z0-9.@_-]+$/i;
const GOOGLE_NON_CHAT_ID = /(?:embedding|-tts\b|-image\b|-audio\b|-live\b|-native-audio\b|-robotics\b|-computer-use\b)/i;
const ANTHROPIC_LLM_ID = /^claude-[a-z0-9.@_-]+$/i;

const API_OFF = /SERVICE_DISABLED|has not been used in project|it is disabled|API is disabled|accessNotConfigured/i;
const ORG_POLICY = /organi[sz]ation polic|orgpolicy|constraints\//i;
const NO_PERMISSION = /PERMISSION_DENIED|IAM_PERMISSION|permission .*denied|aiplatform\.endpoints\.predict|does not have permission/i;

/** Vertex AI API origin for a location (`global` has no region subdomain). */
export function vertexHost(location) {
  return !location || location === 'global'
    ? 'https://aiplatform.googleapis.com'
    : `https://${location}-aiplatform.googleapis.com`;
}

/** Extracts the bare model id from a Vertex publisher resource name (`publishers/.../models/<id>`). */
export function extractPublisherModelId(name) {
  const s = String(name ?? '').trim();
  const match = /(?:^|\/)models\/([^/]+)$/.exec(s);
  return match ? match[1] : s;
}

function normalizePublisherEntry(item, publisher) {
  const id = extractPublisherModelId(item?.name);
  if (!id) return null;
  const launchStage = typeof item?.launchStage === 'string' ? item.launchStage : null;
  if (launchStage === 'DEPRECATED') return null;
  if (publisher === 'google') {
    if (!GOOGLE_LLM_ID.test(id) || GOOGLE_NON_CHAT_ID.test(id)) return null;
  } else if (publisher === 'anthropic') {
    if (!ANTHROPIC_LLM_ID.test(id)) return null;
  } else {
    return null;
  }
  const prefix = publisher === 'anthropic' ? 'vertex-anthropic' : 'vertex-google';
  return {
    model: `${prefix}/${id}`,
    id,
    publisher,
    display_name: item?.displayName || id,
    version_id: item?.versionId || null,
    launch_stage: launchStage,
  };
}

function versionNumbers(id) {
  const base = String(id).split('@')[0];
  const m = /(\d+(?:[.-]\d+)*)/.exec(base);
  if (!m) return [0];
  return m[1].split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0);
}

/** Sorts discovered models newest version first, breaking ties alphabetically by id. */
export function compareModelsNewestFirst(a, b) {
  const va = versionNumbers(a.id);
  const vb = versionNumbers(b.id);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i++) {
    const da = va[i] ?? 0;
    const db = vb[i] ?? 0;
    if (da !== db) return db - da;
  }
  return a.id.localeCompare(b.id);
}

function requestHeaders(token, project) {
  return {
    Authorization: `Bearer ${token}`,
    ...(project ? { 'x-goog-user-project': project } : {}),
  };
}

async function fetchPublisherPage({ host, publisher, pageToken, token, project, fetch }) {
  const params = new URLSearchParams({ pageSize: '200' });
  if (pageToken) params.set('pageToken', pageToken);
  const url = `${host}/v1beta1/publishers/${publisher}/models?${params.toString()}`;
  const resp = await fetch(url, {
    headers: requestHeaders(token, project),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  const text = await resp.text().catch(() => '');
  return { resp, text, url };
}

async function listPublisher({ host, publisher, project, token, fetch }) {
  const raw = [];
  let pageToken = null;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    let outcome;
    try {
      outcome = await fetchPublisherPage({ host, publisher, pageToken, token, project, fetch });
    } catch (err) {
      return {
        models: [],
        error: `Vertex AI could not be reached for publishers/${publisher}/models: ${err?.message || err}`,
        status: null,
      };
    }
    const { resp, text } = outcome;
    if (!resp.ok) {
      const e = answerError(resp.status, text);
      return {
        models: [],
        error: `HTTP ${resp.status}${e.message ? `: ${e.message}` : ''}`,
        status: resp.status,
      };
    }
    let body = null;
    try { body = JSON.parse(text || '{}'); } catch {
      return { models: [], error: 'Vertex AI returned unreadable JSON', status: resp.status };
    }
    const items = body?.publisherModels || body?.models || [];
    for (const item of items) {
      const normalized = normalizePublisherEntry(item, publisher);
      if (normalized) raw.push(normalized);
    }
    pageToken = body?.nextPageToken || null;
    if (!pageToken) break;
  }
  return { models: raw, error: null, status: 200 };
}

function parseLookupSpec(lookup) {
  const s = String(lookup ?? '').trim();
  if (!s) return null;
  let publisher = null;
  let id = s;
  if (s.startsWith('vertex-google/')) {
    publisher = 'google';
    id = s.slice('vertex-google/'.length);
  } else if (s.startsWith('vertex-anthropic/')) {
    publisher = 'anthropic';
    id = s.slice('vertex-anthropic/'.length);
  } else if (/^claude-/i.test(s)) {
    publisher = 'anthropic';
  } else {
    publisher = 'google';
  }
  if (!MODEL_ID_PATTERN.test(id)) {
    throw new Error(`Invalid model id for lookup: ${JSON.stringify(lookup)}`);
  }
  return { publisher, id };
}

async function fetchSinglePublisherModel({ publisher, id, project, token, fetch }) {
  const url = `${vertexHost('global')}/v1beta1/publishers/${publisher}/models/${encodeURIComponent(id)}`;
  let resp;
  try {
    resp = await fetch(url, {
      headers: requestHeaders(token, project),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  } catch (err) {
    return { entry: null, error: `Vertex AI lookup failed: ${err?.message || err}` };
  }
  const text = await resp.text().catch(() => '');
  if (!resp.ok) {
    const e = answerError(resp.status, text);
    return { entry: null, error: `HTTP ${resp.status}${e.message ? `: ${e.message}` : ''}` };
  }
  let body = null;
  try { body = JSON.parse(text || '{}'); } catch {
    return { entry: null, error: 'Vertex AI returned unreadable JSON for model lookup' };
  }
  const normalized = normalizePublisherEntry(
    { ...body, name: body?.name || `publishers/${publisher}/models/${id}` },
    publisher,
  );
  if (!normalized) {
    return {
      entry: null,
      error: `Model ${id} is deprecated or not a text chat/tool model for Brain use`,
    };
  }
  return { entry: normalized, error: null };
}

function mergeSorted(entries) {
  const byModel = new Map();
  for (const entry of entries) {
    if (!entry?.model) continue;
    const prev = byModel.get(entry.model);
    if (!prev || (!prev.launch_stage && entry.launch_stage)) byModel.set(entry.model, entry);
  }
  return [...byModel.values()].sort(compareModelsNewestFirst);
}

/**
 * Lists live available Gemini and Claude models from Vertex AI Model Garden / Publisher Models.
 * Optionally resolves an explicit `lookup` model id (`gemini-4-neon`, `vertex-google/...`,
 * `vertex-anthropic/...`) so allowlisted preview models not returned by ListPublisherModels can
 * still be discovered live.
 *
 * @param {object}   o
 * @param {string}   o.project
 * @param {string}   [o.googleLocation='global']
 * @param {string}   [o.anthropicLocation='us-east5']
 * @param {string}   [o.lookup]
 * @param {Function} o.fetch
 * @param {Function} o.getAccessToken
 * @param {Function} [o.now]
 */
export async function listVertexModels({
  project,
  googleLocation = 'global',
  anthropicLocation = 'us-east5',
  lookup,
  fetch,
  getAccessToken,
  now = () => new Date(),
}) {
  const parsedLookup = lookup !== undefined && lookup !== null && String(lookup).trim()
    ? parseLookupSpec(lookup)
    : null;

  let token;
  try {
    token = await getAccessToken();
  } catch (err) {
    throw new Error(`the VM could not get its access token (${err.message}), so Vertex AI models were not queried`);
  }

  let googleRes = await listPublisher({
    host: vertexHost(googleLocation),
    publisher: 'google',
    project,
    token,
    fetch,
  });
  if (googleRes.error && googleLocation !== 'global' && (googleRes.status === 404 || googleRes.status === 400)) {
    googleRes = await listPublisher({
      host: vertexHost('global'),
      publisher: 'google',
      project,
      token,
      fetch,
    });
  }

  const anthropicRes = await listPublisher({
    host: vertexHost('global'),
    publisher: 'anthropic',
    project,
    token,
    fetch,
  });

  const googleEntries = [...googleRes.models];
  const anthropicEntries = [...anthropicRes.models];
  let lookupResult = null;
  let lookupError = null;

  if (parsedLookup) {
    const single = await fetchSinglePublisherModel({ ...parsedLookup, project, token, fetch });
    if (single.entry) {
      lookupResult = single.entry;
      if (single.entry.publisher === 'google') googleEntries.push(single.entry);
      else anthropicEntries.push(single.entry);
    } else {
      lookupError = single.error;
    }
  }

  const google = mergeSorted(googleEntries);
  const anthropic = mergeSorted(anthropicEntries);

  if (googleRes.error && google.length === 0) {
    throw new Error(`Vertex AI could not list Google models in ${googleLocation}: ${googleRes.error}`);
  }

  return {
    checked_at: now().toISOString(),
    project,
    locations: { google: googleLocation, anthropic: anthropicLocation },
    google,
    anthropic,
    google_error: googleRes.error,
    anthropic_error: anthropicRes.error,
    ...(parsedLookup ? { lookup_result: lookupResult, lookup_error: lookupError } : {}),
  };
}

function googleFix(e, { id, project, location }) {
  const garden = `https://console.cloud.google.com/vertex-ai/publishers/google/model-garden/${encodeURIComponent(id.split('@')[0])}?project=${encodeURIComponent(project)}`;
  const agent = `paraclete-agent@${project}.iam.gserviceaccount.com`;
  const text = `${e.message} ${e.kind}`;
  if (e.status === null) return 'Vertex AI could not be reached from the agent\'s VM. Try again in a minute.';
  if (e.status === 429) {
    return `${project} has no quota left for ${id} in ${location}. Ask for quota under IAM & Admin, Quotas: ${quotaUrl(project)}.`;
  }
  if (e.status === 404) {
    return `${id} is not available to ${project} in ${location}. Check its Model Garden page (${garden}) or verify your project's access.`;
  }
  if (e.status === 403 && API_OFF.test(text)) {
    return `The Vertex AI API (aiplatform.googleapis.com) is off in ${project}. Turn it on and try again.`;
  }
  if ((e.status === 403 || e.status === 400) && ORG_POLICY.test(text)) {
    return `An organization policy restricts ${id} in ${project}. Allow publishers/google/models/${id} and try again.`;
  }
  if (e.status === 403 && NO_PERMISSION.test(text)) {
    return `${agent} lacks Vertex AI User (roles/aiplatform.user) in ${project}. Re-run install/install.sh.`;
  }
  if (e.status === 403) {
    return `Vertex AI refused ${id} for ${project}. Check Model Garden (${garden}) and try again.`;
  }
  if (e.status === 401) return 'Vertex AI did not accept the VM\'s token. Try again in a minute.';
  if (e.status >= 500) return `Vertex AI failed on its side for ${id}. Try again in a minute.`;
  return `Vertex AI refused ${id} (HTTP ${e.status}).`;
}

/**
 * Probes one candidate model from the VM (`generateContent` for `vertex-google/...`, `rawPredict`
 * for `vertex-anthropic/...`) before saving a Brain model selection.
 *
 * @param {object}   o
 * @param {string}   o.model
 * @param {string}   o.project
 * @param {string}   [o.googleLocation='global']
 * @param {string}   [o.anthropicLocation='us-east5']
 * @param {string}   o.token
 * @param {Function} o.fetch
 * @returns {Promise<{model: string, id: string, ok: boolean, status: number|null, error: string|null, fix: string|null}>}
 */
export async function probeVertexModel({
  model,
  project,
  googleLocation = 'global',
  anthropicLocation = 'us-east5',
  token,
  fetch,
}) {
  const s = String(model ?? '').trim();
  const isAnthropic = s.startsWith('vertex-anthropic/');
  const id = isAnthropic
    ? s.slice('vertex-anthropic/'.length)
    : (s.startsWith('vertex-google/') ? s.slice('vertex-google/'.length) : s);
  const fullModel = isAnthropic ? `vertex-anthropic/${id}` : `vertex-google/${id}`;
  const url = isAnthropic
    ? rawPredictUrl({ project, location: anthropicLocation, model: fullModel })
    : `${vertexHost(googleLocation)}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(googleLocation)}`
      + `/publishers/google/models/${encodeURIComponent(id)}:generateContent`;
  const body = isAnthropic
    ? {
        anthropic_version: ANTHROPIC_VERSION,
        messages: [{ role: 'user', content: PROBE_MESSAGE }],
        max_tokens: PROBE_MAX_TOKENS,
      }
    : {
        contents: [{ role: 'user', parts: [{ text: PROBE_MESSAGE }] }],
        generationConfig: { maxOutputTokens: PROBE_MAX_TOKENS, temperature: 0 },
      };

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  } catch (err) {
    const error = String(err?.message || err).slice(0, 300);
    return {
      model: fullModel,
      id,
      ok: false,
      status: null,
      error,
      fix: isAnthropic
        ? claudeFix({ status: null, message: error, kind: '' }, { model: fullModel, project, location: anthropicLocation })
        : googleFix({ status: null, message: error, kind: '' }, { id, project, location: googleLocation }),
    };
  }

  const text = await response.text().catch(() => '');
  if (response.ok) {
    return { model: fullModel, id, ok: true, status: response.status, error: null, fix: null };
  }
  const e = answerError(response.status, text);
  return {
    model: fullModel,
    id,
    ok: false,
    status: response.status,
    error: e.message,
    fix: isAnthropic
      ? claudeFix(e, { model: fullModel, project, location: anthropicLocation })
      : googleFix(e, { id, project, location: googleLocation }),
  };
}
