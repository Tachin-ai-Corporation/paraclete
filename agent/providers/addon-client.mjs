// agent/providers/addon-client.mjs: shared OIDC service-to-service HTTP client for optional
// co-hosted Paraclete departmental add-on portals (such as paraclete-support-desk and
// paraclete-legal-desk). Resolves endpoint configuration from CLI/env overrides or Firestore
// `config/addons`, fetches and caches Google-signed OIDC identity tokens from the GCE metadata
// server for the target Cloud Run worker audience, and retries transient GET failures once.

const METADATA_IDENTITY_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity';
const REFRESH_MARGIN_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const TRANSIENT_STATUSES = new Set([502, 503, 504]);
const HUB_DISCOVERY_TTL_MS = 10 * 60_000;

let hubDiscoveryCache = new Map();

/** Clears cached cross-project Knowledge Hub discovery results (used in tests). */
export function clearKnowledgeHubCache() {
  hubDiscoveryCache.clear();
}

/**
 * Discovers the organization's active `knowledge-curator` Paraclete project with `knowledge_desk`
 * installed via Cloud Resource Manager (`labels.paraclete:knowledge-curator`) and cross-project
 * Firestore `config/addons` inspection.
 */
export async function discoverKnowledgeHubProject({
  db = null,
  getAccessToken = null,
  fetch = globalThis.fetch,
  localProject = '',
  now = Date.now,
} = {}) {
  if (typeof getAccessToken !== 'function' || typeof db?.forProject !== 'function') return null;
  const cacheKey = `${localProject || '_default'}`;
  const nowMs = typeof now === 'function' ? now() : Date.now();
  const cached = hubDiscoveryCache.get(cacheKey);
  if (cached && nowMs - cached.at < HUB_DISCOVERY_TTL_MS) return cached.value;

  let found = null;
  try {
    const token = await getAccessToken();
    if (token) {
      const url = `https://cloudresourcemanager.googleapis.com/v3/projects:search?query=${encodeURIComponent('labels.paraclete:knowledge-curator')}&pageSize=20`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        const candidates = Array.isArray(data?.projects) ? data.projects : [];
        for (const p of candidates) {
          if (p?.lifecycleState && p.lifecycleState !== 'ACTIVE') continue;
          const pid = String(p?.projectId || '').trim();
          if (!pid || pid === localProject) continue;
          const addons = await db.forProject(pid).read('config/addons').catch(() => null);
          if (addons?.knowledge_desk?.installed === true) {
            found = { projectId: pid, addons };
            break;
          }
        }
      }
    }
  } catch {
    found = null;
  }

  hubDiscoveryCache.set(cacheKey, { at: nowMs, value: found });
  return found;
}

/**
 * Normalizes an HTTP(S) base URL without trailing slashes, or returns an empty string if invalid.
 *
 * @param {string} value
 * @returns {string}
 */
export const cleanUrl = (value) => {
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
 * Resolves an installed add-on's API base URL and web portal URL from CLI/env overrides or
 * Firestore `config/addons.<addonKey>`.
 *
 * @param {object} o
 * @param {string} o.addonKey
 * @param {string} o.label
 * @param {string[]} [o.envUrls]
 * @param {object|null} [o.runtime]
 * @param {string} [o.urlOverride]
 * @returns {Promise<{apiUrl: string, webUrl: string|null, customDomain: string|null}>}
 */
export async function resolveAddonConfig({
  addonKey,
  label = 'Add-on',
  envUrls = [],
  runtime = null,
  urlOverride = '',
} = {}) {
  let direct = cleanUrl(urlOverride);
  if (!direct) {
    for (const envName of envUrls) {
      direct = cleanUrl(process.env[envName] || '');
      if (direct) break;
    }
  }

  if (runtime?.db && runtime?.collections?.config) {
    const pickEntry = (doc) => {
      const entry = doc?.[addonKey];
      if (!entry || typeof entry !== 'object' || entry.installed !== true) return null;
      const workerUrl = cleanUrl(entry.worker_url || '');
      const apiUrl = cleanUrl(entry.worker_url || entry.api_url || entry.default_url || entry.url || '');
      const webUrl = cleanUrl(entry.url || entry.default_url || entry.worker_url || '') || null;
      const defaultUrl = cleanUrl(entry.default_url || '');
      const customDomain = typeof entry.custom_domain === 'string' && entry.custom_domain.trim()
        ? entry.custom_domain.trim()
        : null;
      const customDomainUrl = customDomain ? cleanUrl(`https://${customDomain}`) : '';
      return apiUrl ? { apiUrl, webUrl, workerUrl, defaultUrl, customDomain, customDomainUrl } : null;
    };

    const resolveFromDb = async () => {
      const doc = await runtime.db.read(`${runtime.collections.config}/addons`).catch(() => null);
      const localHit = pickEntry(doc);
      if (localHit) return localHit;

      // Cross-project hub lookup when company_knowledge_project points to a central Knowledge Hub
      if (addonKey === 'knowledge_desk' && typeof runtime.db.forProject === 'function') {
        const settingsDoc = await runtime.db.read(`${runtime.collections.config}/settings`).catch(() => null);
        const hubProject = String(settingsDoc?.company_knowledge_project || '').trim();
        if (hubProject && hubProject !== runtime.instance?.project) {
          const hubDoc = await runtime.db.forProject(hubProject).read(`${runtime.collections.config}/addons`).catch(() => null);
          const hubHit = pickEntry(hubDoc);
          if (hubHit) return hubHit;
        }
        const discovered = await discoverKnowledgeHubProject({
          db: runtime.db,
          getAccessToken: runtime.getAccessToken,
          fetch: runtime.fetch,
          localProject: runtime.instance?.project || '',
        }).catch(() => null);
        const discHit = discovered ? pickEntry(discovered.addons) : null;
        if (discHit) return discHit;
      }
      return null;
    };

    const hit = await resolveFromDb().catch(() => null);
    if (direct) {
      if (
        hit?.workerUrl
        && direct !== hit.workerUrl
        && [hit.webUrl, hit.defaultUrl, hit.customDomainUrl].filter(Boolean).includes(direct)
      ) {
        return { apiUrl: hit.workerUrl, webUrl: direct, customDomain: hit.customDomain };
      }
      return { apiUrl: direct, webUrl: direct, customDomain: null };
    }
    if (hit) {
      return { apiUrl: hit.apiUrl, webUrl: hit.webUrl, customDomain: hit.customDomain };
    }
  }

  if (direct) return { apiUrl: direct, webUrl: direct, customDomain: null };

  throw new Error(
    `${label} add-on is not configured in config/addons; install paraclete-${addonKey.replace(/_/g, '-')} or pass --url <https://...>`,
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
 * @param {string} [options.label]
 * @returns {(audience: string) => Promise<string>}
 */
export function createIdentityTokenSource({
  fetch = globalThis.fetch,
  now = Date.now,
  override = '',
  label = 'Add-on',
} = {}) {
  const cache = new Map();

  return async function getIdToken(audience) {
    if (override) return override;
    const aud = cleanUrl(audience);
    if (!aud) throw new Error(`${label} audience URL is invalid: '${audience}'`);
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
 * Creates a generic OIDC-authenticated HTTP client for a co-hosted Paraclete add-on service.
 *
 * @param {object} o
 * @param {string} o.addonKey
 * @param {string} [o.label]
 * @param {string[]} [o.envUrls]
 * @param {string} [o.idTokenEnv]
 * @param {object|null} [o.runtime]
 * @param {string} [o.url]
 * @param {Function} [o.fetch]
 * @param {Function|null} [o.getIdToken]
 * @param {number} [o.timeoutMs]
 */
export function createAddonHttpClient({
  addonKey,
  label = 'Add-on',
  envUrls = [],
  idTokenEnv = '',
  runtime = null,
  url = '',
  fetch = globalThis.fetch,
  getIdToken = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const tokenSource = getIdToken || createIdentityTokenSource({
    fetch,
    override: idTokenEnv ? (process.env[idTokenEnv] || '') : '',
    label,
  });
  let resolved = null;

  async function config() {
    if (!resolved) resolved = await resolveAddonConfig({ addonKey, label, envUrls, runtime, urlOverride: url });
    return resolved;
  }

  async function request(method, path, { query = {}, body = null } = {}) {
    const cfg = await config();
    const token = await tokenSource(cfg.apiUrl);
    const qs = buildQueryString(query);
    const target = `${cfg.apiUrl}${path}${qs}`;
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== null) headers['Content-Type'] = 'application/json';
    const maxAttempts = method === 'GET' ? 2 : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let res;
      try {
        res = await fetch(target, {
          method,
          headers,
          ...(body !== null ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (attempt < maxAttempts) continue;
        throw err;
      }

      if (attempt < maxAttempts && TRANSIENT_STATUSES.has(res.status)) continue;

      const text = await res.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      if (!res.ok) {
        const msg = parsed?.error || parsed?.message || text || `HTTP ${res.status}`;
        const iapHint = res.status === 401 && /Invalid IAP credentials|Invalid JWT audience/i.test(String(msg))
          ? " (hint: omit --url to use the configured OIDC worker endpoint, or pass the add-on's *-worker URL instead of the IAP web portal URL)"
          : '';
        throw new Error(`${label} ${method} ${path} failed (${res.status}): ${msg}${iapHint}`);
      }
      return parsed ?? { ok: true };
    }
    return { ok: true };
  }

  return { config, request };
}
