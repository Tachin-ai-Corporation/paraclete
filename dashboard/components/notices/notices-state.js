// dashboard/components/notices/notices-state.js: pure client-side state helpers for the
// dashboard's notification bell and searchable notices modal (no JSX or React imports so
// node --test runs these directly).

export const FOLD_CHARS = 320;
export const FOLD_LINES = 7;

/** Whether a notice body should start folded when no search query is active. */
export function isLongNotice(text) {
  const s = String(text ?? '');
  return s.length > FOLD_CHARS || s.split('\n').length > FOLD_LINES;
}

/** Number of unread notices in a notice array. */
export function countUnread(notices) {
  return (Array.isArray(notices) ? notices : []).reduce((n, item) => n + (item && !item.read ? 1 : 0), 0);
}

/** Compact badge label for the bell button (`null` when 0, `'99+'` above 99). */
export function badgeLabel(unreadCount) {
  const n = Number(unreadCount) || 0;
  if (n <= 0) return null;
  return n > 99 ? '99+' : String(n);
}

/** Accessible label for the header bell button. */
export function bellAriaLabel(agentName, unreadCount) {
  const name = agentName || 'Agent';
  const n = Number(unreadCount) || 0;
  return n > 0 ? `Notices from ${name} (${n} unread)` : `Notices from ${name}`;
}

/**
 * Filters notices by read state (`'all'` | `'unread'`) and multi-token case-insensitive query
 * matching both notice text and attachment filenames.
 *
 * @param {object[]} notices
 * @param {{query?: string, filter?: 'all'|'unread'}} [o]
 * @returns {object[]}
 */
export function filterNotices(notices, { query = '', filter = 'all' } = {}) {
  const list = Array.isArray(notices) ? notices : [];
  const tokens = String(query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  return list.filter((item) => {
    if (!item) return false;
    if (filter === 'unread' && item.read) return false;
    if (!tokens.length) return true;
    const files = Array.isArray(item.attachments) ? item.attachments.map((a) => a?.name || '').join(' ') : '';
    const haystack = `${item.text || ''}\n${files}`.toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  });
}

/**
 * Applies an optimistic read/unread update to a local list of notices.
 *
 * @param {object[]} notices
 * @param {{ids?: string[], read?: boolean, markAll?: boolean}} [o]
 * @returns {object[]}
 */
export function applyOptimisticRead(notices, { ids = [], read = true, markAll = false } = {}) {
  const list = Array.isArray(notices) ? notices : [];
  if (markAll) return list.map((item) => (item ? { ...item, read: true } : item));
  const idSet = new Set(Array.isArray(ids) ? ids : []);
  if (!idSet.size) return list;
  return list.map((item) => (item && idSet.has(item.id) ? { ...item, read: Boolean(read) } : item));
}

/** Returns the newest valid ISO timestamp among `notices`, or null. */
export function newestTimestamp(notices) {
  let maxMs = -Infinity;
  let maxIso = null;
  for (const item of Array.isArray(notices) ? notices : []) {
    const ms = item?.timestamp ? Date.parse(item.timestamp) : NaN;
    if (Number.isFinite(ms) && ms > maxMs) {
      maxMs = ms;
      maxIso = new Date(ms).toISOString();
    }
  }
  return maxIso;
}
