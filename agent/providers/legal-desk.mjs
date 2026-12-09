// agent/providers/legal-desk.mjs: HTTP client for the optional paraclete-legal-desk add-on.
// Built on `agent/providers/addon-client.mjs` to discover the add-on's OIDC-authenticated worker/API
// endpoint from Firestore `config/addons` (or `--url` / `LEGAL_DESK_API_URL`), authenticate using
// a Google OIDC identity token from the VM's metadata server (`paraclete-agent@`), and expose clean
// methods for legal matters, triage, redline packages, drafts, counsel-gated replies, internal
// notes, obligations/litigation-hold conflict checks, governance policies, and the audit ledger.

import { createAddonHttpClient, resolveAddonConfig } from './addon-client.mjs';

const ADDON_KEY = 'legal_desk';
const LABEL = 'Legal Desk';
const ENV_URLS = ['LEGAL_DESK_API_URL', 'LEGAL_DESK_URL'];

/**
 * Resolves the Legal Desk add-on's API base URL and web portal URL from CLI/env overrides or
 * Firestore `config/addons`.
 *
 * @param {object} [o]
 * @param {object} [o.runtime]
 * @param {string} [o.urlOverride]
 * @returns {Promise<{apiUrl: string, webUrl: string|null, customDomain: string|null}>}
 */
export async function resolveLegalDeskConfig({ runtime = null, urlOverride = '' } = {}) {
  return resolveAddonConfig({ addonKey: ADDON_KEY, label: LABEL, envUrls: ENV_URLS, runtime, urlOverride });
}

/**
 * Creates a Legal Desk API v1 client for `roles/legal-advisor/skills/legal-desk/`.
 *
 * @param {object} [o]
 * @param {object} [o.runtime]
 * @param {string} [o.url]
 * @param {Function} [o.fetch]
 * @param {Function} [o.getIdToken]
 */
export function createLegalDeskClient({ runtime = null, url = '', fetch = globalThis.fetch, getIdToken = null } = {}) {
  const { config, request } = createAddonHttpClient({
    addonKey: ADDON_KEY,
    label: LABEL,
    envUrls: ENV_URLS,
    idTokenEnv: 'LEGAL_DESK_ID_TOKEN',
    runtime,
    url,
    fetch,
    getIdToken,
  });

  return {
    config,
    getIntakeConfig: () => request('GET', '/api/v1/intake'),
    listMatters: (query = {}) => request('GET', '/api/v1/matters', { query }),
    getMatter: (id) => request('GET', `/api/v1/matters/${encodeURIComponent(id)}`),
    createMatter: (body) => request('POST', '/api/v1/matters', { body }),
    updateMatter: (id, body) => request('PATCH', `/api/v1/matters/${encodeURIComponent(id)}`, { body }),
    recordTriage: (id, body) => request('POST', `/api/v1/matters/${encodeURIComponent(id)}/triage`, { body }),
    attachRedline: (id, body) => request('POST', `/api/v1/matters/${encodeURIComponent(id)}/redline`, { body }),
    saveDraft: (id, body) => request('POST', `/api/v1/matters/${encodeURIComponent(id)}/draft`, { body }),
    sendReply: (id, body) => request('POST', `/api/v1/matters/${encodeURIComponent(id)}/reply`, { body }),
    addNote: (id, body) => request('POST', `/api/v1/matters/${encodeURIComponent(id)}/notes`, { body }),
    listObligations: (query = {}) => request('GET', '/api/v1/obligations', { query }),
    upsertObligation: (body) => request('POST', '/api/v1/obligations', { body }),
    updateObligation: (id, body) => request('PATCH', `/api/v1/obligations/${encodeURIComponent(id)}`, { body }),
    checkConflicts: (query = {}) => request('GET', '/api/v1/obligations/conflicts', { query }),
    listPolicies: (query = {}) => request('GET', '/api/v1/policies', { query }),
    syncPlaybookDoc: (body) => request('POST', '/api/v1/kb/sync-doc', { body }),
    queryAuditEvents: (query = {}) => request('GET', '/api/v1/audit/events', { query }),
    getAuditTrace: (id) => request('GET', `/api/v1/audit/traces/${encodeURIComponent(id)}`),
    getMatterInteractions: (id) => request('GET', `/api/v1/matters/${encodeURIComponent(id)}/interactions`),
    getAuditStats: (query = {}) => request('GET', '/api/v1/audit/stats', { query }),
    verifyAuditChain: (query = {}) => request('GET', '/api/v1/audit/verify', { query }),
    exportAuditBundle: (body) => request('POST', '/api/v1/audit/exports', { body }),
  };
}
