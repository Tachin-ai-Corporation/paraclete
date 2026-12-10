// dashboard/lib/server/agent.mjs: the agent as the dashboard's header shows it. `agent/instance` is
// written by install/bootstrap.sh at the end of every install or upgrade run on the VM: ready or
// failed, on which release and commit, and the installed release's version (`release` is the ref the
// run was asked for, a tag or a commit). Installed optional add-ons (such as paraclete-support-desk)
// register themselves in `config/addons` and are surfaced here so the dashboard can link to them.

export const ADDONS_DOC = 'addons';

const safeHttpsUrl = (value) => (typeof value === 'string' && /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/.*)?$/.test(value) ? value : null);
const nonEmptyText = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

const ADDON_KEY_RE = /^[a-z][a-z0-9_]{1,39}$/;

/**
 * Normalizes `config/addons` into the dashboard-safe add-on map. Pure.
 *
 * @param {object|null} doc
 * @returns {object}
 */
export function normalizeAddons(doc) {
  const out = {};
  if (!doc || typeof doc !== 'object') return out;
  for (const [key, entry] of Object.entries(doc)) {
    if (!ADDON_KEY_RE.test(key) || !entry || typeof entry !== 'object' || entry.installed !== true) continue;
    const defaultUrl = safeHttpsUrl(entry.default_url);
    const url = safeHttpsUrl(entry.url) || defaultUrl;
    const label = nonEmptyText(entry.label);
    out[key] = {
      installed: true,
      status: nonEmptyText(entry.status) || 'ready',
      version: nonEmptyText(entry.version),
      url,
      default_url: defaultUrl,
      custom_domain: nonEmptyText(entry.custom_domain),
      updated_at: nonEmptyText(entry.updated_at),
      ...(label ? { label } : {}),
    };
  }
  return out;
}

/**
 * @param {object} runtime
 * @returns {Promise<object>} `{ name, role, status, release, commit, version, ready_at, failed_at, error, addons }`
 */
export async function readAgent(runtime) {
  const [doc, addonsDoc] = await Promise.all([
    runtime.db.read(`${runtime.collections.agent}/instance`),
    runtime.db.read(`${runtime.collections.config}/${ADDONS_DOC}`).catch(() => null),
  ]);
  const inst = doc || {};
  return {
    name: runtime.settings.agentName,
    role: runtime.settings.role,
    status: inst.status || 'unknown',
    release: inst.release ?? null,
    commit: inst.commit ?? null,
    version: inst.version ?? null,
    ready_at: inst.ready_at ?? null,
    failed_at: inst.failed_at ?? null,
    error: inst.error ?? null,
    addons: normalizeAddons(addonsDoc),
  };
}
