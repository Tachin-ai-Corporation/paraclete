// agent/providers/support-desk.mjs: HTTP client for the optional paraclete-support-desk add-on.
// Built on `agent/providers/addon-client.mjs` to discover the add-on's OIDC-authenticated worker/API
// endpoint from Firestore `config/addons` (or `--url` / `SUPPORT_DESK_API_URL`), authenticate using
// a Google OIDC identity token from the VM's metadata server (`paraclete-agent@`), and expose clean
// methods for tickets, drafts, replies, internal notes, security policies, and the audit ledger.

import {
  createAddonHttpClient,
  createIdentityTokenSource as createBaseIdentityTokenSource,
  resolveAddonConfig,
} from './addon-client.mjs';

const ADDON_KEY = 'support_desk';
const LABEL = 'Support Desk';
const ENV_URLS = ['SUPPORT_DESK_API_URL', 'SUPPORT_DESK_URL'];

/**
 * Resolves the Support Desk add-on's API base URL and web portal URL from CLI/env overrides or
 * Firestore `config/addons`.
 *
 * @param {object} [o]
 * @param {object} [o.runtime]
 * @param {string} [o.urlOverride]
 * @returns {Promise<{apiUrl: string, webUrl: string|null, customDomain: string|null}>}
 */
export async function resolveSupportDeskConfig({ runtime = null, urlOverride = '' } = {}) {
  return resolveAddonConfig({ addonKey: ADDON_KEY, label: LABEL, envUrls: ENV_URLS, runtime, urlOverride });
}

/**
 * Fetches and caches Google-signed OIDC identity tokens for the VM's default service account from
 * the GCE metadata server (`Metadata-Flavor: Google`), keyed by target `audience`.
 *
 * @param {object} [options]
 * @param {Function} [options.fetch]
 * @param {Function} [options.now]
 * @param {string} [options.override]
 * @returns {(audience: string) => Promise<string>}
 */
export function createIdentityTokenSource(options = {}) {
  return createBaseIdentityTokenSource({ ...options, label: LABEL });
}

/**
 * Creates a Support Desk API v1 client for `roles/support-specialist/skills/support-desk/`.
 *
 * @param {object} [o]
 * @param {object} [o.runtime]
 * @param {string} [o.url]
 * @param {Function} [o.fetch]
 * @param {Function} [o.getIdToken]
 */
export function createSupportDeskClient({ runtime = null, url = '', fetch = globalThis.fetch, getIdToken = null } = {}) {
  const { config, request } = createAddonHttpClient({
    addonKey: ADDON_KEY,
    label: LABEL,
    envUrls: ENV_URLS,
    idTokenEnv: 'SUPPORT_DESK_ID_TOKEN',
    runtime,
    url,
    fetch,
    getIdToken,
  });

  return {
    config,
    listTickets: (query = {}) => request('GET', '/api/v1/tickets', { query }),
    getTicket: (id) => request('GET', `/api/v1/tickets/${encodeURIComponent(id)}`),
    updateTicket: (id, body) => request('PATCH', `/api/v1/tickets/${encodeURIComponent(id)}`, { body }),
    recordTriage: (id, body) => request('POST', `/api/v1/tickets/${encodeURIComponent(id)}/triage`, { body }),
    saveDraft: (id, body) => request('POST', `/api/v1/tickets/${encodeURIComponent(id)}/draft`, { body }),
    sendReply: (id, body) => request('POST', `/api/v1/tickets/${encodeURIComponent(id)}/reply`, { body }),
    addNote: (id, body) => request('POST', `/api/v1/tickets/${encodeURIComponent(id)}/notes`, { body }),
    listPolicies: (query = {}) => request('GET', '/api/v1/policies', { query }),
    syncPolicyDoc: (body) => request('POST', '/api/v1/kb/sync-doc', { body }),
    queryAuditEvents: (query = {}) => request('GET', '/api/v1/audit/events', { query }),
    getAuditTrace: (id) => request('GET', `/api/v1/audit/traces/${encodeURIComponent(id)}`),
    getTicketInteractions: (id) => request('GET', `/api/v1/tickets/${encodeURIComponent(id)}/interactions`),
    getAuditStats: (query = {}) => request('GET', '/api/v1/audit/stats', { query }),
    verifyAuditChain: (query = {}) => request('GET', '/api/v1/audit/verify', { query }),
    exportAuditBundle: (body) => request('POST', '/api/v1/audit/exports', { body }),
  };
}
