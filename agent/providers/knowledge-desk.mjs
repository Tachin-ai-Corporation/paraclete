// agent/providers/knowledge-desk.mjs: HTTP client for the optional paraclete-knowledge-desk
// add-on. Built on `agent/providers/addon-client.mjs` to discover the add-on's OIDC-authenticated
// worker/API endpoint from Firestore `config/addons` (or `--url` / `KNOWLEDGE_DESK_API_URL`),
// authenticate using a Google OIDC identity token from the VM's metadata server (`paraclete-agent@`),
// and expose clean methods for submissions, 1-click curation reviews, contradictions, sources,
// precedents, owner freshness chases, unified knowledge search, and the hash-chained audit ledger.

import { createAddonHttpClient, resolveAddonConfig } from './addon-client.mjs';

const ADDON_KEY = 'knowledge_desk';
const LABEL = 'Knowledge Desk';
const ENV_URLS = ['PARACLETE_KNOWLEDGE_DESK_URL', 'KNOWLEDGE_DESK_API_URL', 'KNOWLEDGE_DESK_URL'];

/**
 * Resolves the Knowledge Desk add-on's API base URL and web portal URL from CLI/env overrides or
 * Firestore `config/addons`.
 *
 * @param {object} [o]
 * @param {object} [o.runtime]
 * @param {string} [o.urlOverride]
 * @returns {Promise<{apiUrl: string, webUrl: string|null, customDomain: string|null}>}
 */
export async function resolveKnowledgeDeskConfig({ runtime = null, urlOverride = '' } = {}) {
  return resolveAddonConfig({ addonKey: ADDON_KEY, label: LABEL, envUrls: ENV_URLS, runtime, urlOverride });
}

/**
 * Creates a Knowledge Desk API v1 client for `roles/knowledge-curator/skills/knowledge-desk/`.
 *
 * @param {object} [o]
 * @param {object} [o.runtime]
 * @param {string} [o.url]
 * @param {Function} [o.fetch]
 * @param {Function} [o.getIdToken]
 */
export function createKnowledgeDeskClient({ runtime = null, url = '', fetch = globalThis.fetch, getIdToken = null } = {}) {
  const { config, request } = createAddonHttpClient({
    addonKey: ADDON_KEY,
    label: LABEL,
    envUrls: ENV_URLS,
    idTokenEnv: 'KNOWLEDGE_DESK_ID_TOKEN',
    runtime,
    url,
    fetch,
    getIdToken,
  });

  return {
    config,
    getOverview: () => request('GET', '/api/v1/overview'),
    getCategories: () => request('GET', '/api/v1/categories'),
    searchKnowledge: (query = {}) => request('GET', '/api/v1/search', { query }),
    listPulse: (query = {}) => request('GET', '/api/v1/pulse', { query }),
    promotePulse: (id, body = {}) => request('POST', `/api/v1/pulse/${encodeURIComponent(id)}/promote`, { body }),
    listFeeders: () => request('GET', '/api/v1/feeders'),
    ingestFeederItem: (body) => request('POST', '/api/v1/feeders/ingest', { body }),
    syncFeeders: (body = {}) => request('POST', '/api/v1/feeders/sync', { body }),
    listEngagements: (query = {}) => request('GET', '/api/v1/engagements', { query }),
    createEngagement: (body = {}) => request('POST', '/api/v1/engagements', { body }),
    respondEngagement: (id, body = {}) => request('POST', `/api/v1/engagements/${encodeURIComponent(id)}/respond`, { body }),
    collectEngagements: (body = {}) => request('POST', '/api/v1/engagements/collect', { body }),
    listSubmissions: (query = {}) => request('GET', '/api/v1/submissions', { query }),
    getSubmission: (id) => request('GET', `/api/v1/submissions/${encodeURIComponent(id)}`),
    createSubmission: (body) => request('POST', '/api/v1/submissions', { body }),
    updateSubmission: (id, body) => request('PATCH', `/api/v1/submissions/${encodeURIComponent(id)}`, { body }),
    listReviews: (query = {}) => request('GET', '/api/v1/reviews', { query }),
    getReview: (id) => request('GET', `/api/v1/reviews/${encodeURIComponent(id)}`),
    stageReview: (body) => request('POST', '/api/v1/reviews', { body }),
    updateReview: (id, body) => request('PATCH', `/api/v1/reviews/${encodeURIComponent(id)}`, { body }),
    decideReview: (id, body) => request('POST', `/api/v1/reviews/${encodeURIComponent(id)}/decide`, { body }),
    listSources: (query = {}) => request('GET', '/api/v1/sources', { query }),
    getSource: (id) => request('GET', `/api/v1/sources/${encodeURIComponent(id)}`),
    syncSource: (body) => request('POST', '/api/v1/sources', { body }),
    updateSource: (id, body) => request('PATCH', `/api/v1/sources/${encodeURIComponent(id)}`, { body }),
    listPrecedents: (query = {}) => request('GET', '/api/v1/precedents', { query }),
    upsertPrecedent: (body) => request('POST', '/api/v1/precedents', { body }),
    updatePrecedent: (id, body) => request('PATCH', `/api/v1/precedents/${encodeURIComponent(id)}`, { body }),
    listConcepts: (query = {}) => request('GET', '/api/v1/concepts', { query }),
    upsertConcept: (body) => request('POST', '/api/v1/concepts', { body }),
    retireConcept: (id, body = {}) => request('DELETE', `/api/v1/concepts/${encodeURIComponent(id)}`, { body }),
    applyConcepts: (body = {}) => request('POST', '/api/v1/concepts/apply', { body }),
    listConflicts: (query = {}) => request('GET', '/api/v1/conflicts', { query }),
    reportConflict: (body) => request('POST', '/api/v1/conflicts', { body }),
    resolveConflict: (id, body) => request('POST', `/api/v1/conflicts/${encodeURIComponent(id)}/resolve`, { body }),
    listChases: (query = {}) => request('GET', '/api/v1/chases', { query }),
    upsertChase: (body) => request('POST', '/api/v1/chases', { body }),
    updateChase: (body) => request('PATCH', '/api/v1/chases', { body }),
    verifyAudit: (query = {}) => request('GET', '/api/v1/audit/verify', { query }),
  };
}
