// agent/providers/support-desk.mjs: HTTP client for the optional paraclete-support-desk add-on.
// Discovers the add-on's OIDC-authenticated worker/API endpoint from Firestore `config/addons`
// (or `--url` / `SUPPORT_DESK_API_URL`), authenticates using a Google OIDC identity token from the
// VM's metadata server (`paraclete-agent@`), and exposes clean methods for tickets, drafts,
// replies, internal notes, security policies, and the hash-chained audit/interaction API.

const METADATA_IDENTITY_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity';
const REFRESH_MARGIN_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;

const cleanUrl = (value) => {
  const s = String(value || '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[A-Za-z0-9._:-]+$/.test(s) ? s : '';
};

function jwtExpiryMs(token) {
  try {
    const [, payload] = String(token || '').split('.');
    if (!payload) return 0;
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return Number.isFinite(claims?.exp) ? claims.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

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
  const direct = cleanUrl(urlOverride || process.env.SUPPORT_DESK_API_URL || process.env.SUPPORT_DESK_URL || '');
  if (direct) return { apiUrl: direct, webUrl: direct, customDomain: null };

  if (runtime?.db && runtime?.collections?.config) {
    const doc = await runtime.db.read(`${runtime.collections.config}/addons`).catch(() => null);
    const sd = doc?.support_desk;
    if (sd && typeof sd === 'object' && sd.installed === true) {
      const apiUrl = cleanUrl(sd.worker_url || sd.api_url || sd.default_url || sd.url || '');
      const webUrl = cleanUrl(sd.url || sd.default_url || sd.worker_url || '') || null;
      const customDomain = typeof sd.custom_domain === 'string' && sd.custom_domain.trim()
        ? sd.custom_domain.trim()
        : null;
      if (apiUrl) return { apiUrl, webUrl, customDomain };
    }
  }

  throw new Error(
    'Support Desk add-on is not configured in config/addons; install paraclete-support-desk or pass --url <https://...>',
  );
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
export function createIdentityTokenSource({ fetch = globalThis.fetch, now = Date.now, override = '' } = {}) {
  const cache = new Map();

  return async function getIdToken(audience) {
    if (override) return override;
    const aud = cleanUrl(audience);
    if (!aud) throw new Error(`Support Desk audience URL is invalid: '${audience}'`);
    const cached = cache.get(aud);
    if (cached && now() < cached.expiresAt - REFRESH_MARGIN_MS) return cached.token;

    const url = `${METADATA_IDENTITY_URL}?audience=${encodeURIComponent(aud)}&format=full`;
    const res = await fetch(url, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      throw new Error(`Metadata server OIDC token request failed for ${aud}: HTTP ${res.status}`);
    }
    const token = String(await res.text()).trim();
    if (!token || token.split('.').length !== 3) {
      throw new Error('Metadata server returned an invalid OIDC identity token');
    }
    const expMs = jwtExpiryMs(token) || (now() + 3_000_000);
    cache.set(aud, { token, expiresAt: expMs });
    return token;
  };
}

function buildQueryString(params = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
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
  const tokenSource = getIdToken || createIdentityTokenSource({
    fetch,
    override: process.env.SUPPORT_DESK_ID_TOKEN || '',
  });
  let resolved = null;

  async function config() {
    if (!resolved) resolved = await resolveSupportDeskConfig({ runtime, urlOverride: url });
    return resolved;
  }

  async function request(method, path, { query = {}, body = null } = {}) {
    const cfg = await config();
    const token = await tokenSource(cfg.apiUrl);
    const qs = buildQueryString(query);
    const target = `${cfg.apiUrl}${path}${qs}`;
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== null) headers['Content-Type'] = 'application/json';

    const res = await fetch(target, {
      method,
      headers,
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const msg = parsed?.error || parsed?.message || text || `HTTP ${res.status}`;
      throw new Error(`Support Desk ${method} ${path} failed (${res.status}): ${msg}`);
    }
    return parsed ?? { ok: true };
  }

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
