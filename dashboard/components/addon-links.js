// dashboard/components/addon-links.js: pure presentation helpers for installed optional
// departmental add-ons registered in `config/addons`. Keeps JSX-free logic testable under node --test.

const KNOWN_LABELS = Object.freeze({
  support_desk: 'Support Desk',
  legal_desk: 'Legal Desk',
  knowledge_desk: 'Knowledge Desk',
});

/**
 * Formats a human-readable label for an installed add-on entry.
 *
 * @param {string} key
 * @param {object} [entry]
 * @returns {string}
 */
export function addonLabel(key, entry = null) {
  const custom = typeof entry?.label === 'string' ? entry.label.trim() : '';
  if (custom) return custom;
  if (KNOWN_LABELS[key]) return KNOWN_LABELS[key];
  return String(key || '')
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/**
 * Returns ordered sidebar navigation links for installed add-ons that expose an HTTPS URL.
 *
 * @param {object|null} addons
 * @returns {Array<{key: string, label: string, url: string, title: string}>}
 */
export function addonNavLinks(addons) {
  if (!addons || typeof addons !== 'object') return [];
  const links = [];
  for (const [key, entry] of Object.entries(addons)) {
    if (!entry || entry.installed !== true || !entry.url) continue;
    const label = addonLabel(key, entry);
    links.push({
      key,
      label,
      url: entry.url,
      title: `Open ${label}${entry.version ? ` (${entry.version})` : ''}`,
    });
  }
  return links;
}

/**
 * Returns overview display records for all installed add-ons.
 *
 * @param {object|null} addons
 * @returns {Array<{key: string, label: string, status: string, version: string|null, url: string|null, custom_domain: string|null}>}
 */
export function addonOverviewEntries(addons) {
  if (!addons || typeof addons !== 'object') return [];
  const rows = [];
  for (const [key, entry] of Object.entries(addons)) {
    if (!entry || entry.installed !== true) continue;
    rows.push({
      key,
      label: addonLabel(key, entry),
      status: entry.status || 'ready',
      version: entry.version || null,
      url: entry.url || null,
      custom_domain: entry.custom_domain || null,
    });
  }
  return rows;
}
