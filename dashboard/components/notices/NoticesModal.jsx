'use client';
// dashboard/components/notices/NoticesModal.jsx: accessible portal modal for reviewing,
// searching, filtering, and marking notices from the agent as read or unread.

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { formatDate, timeAgo } from '@/lib/client/format.js';
import { Markdown } from '@/components/ui/Markdown.jsx';
import { Attachments } from '@/components/chat/Attachments.jsx';
import { countUnread, filterNotices, isLongNotice } from './notices-state.js';
import styles from './Notices.module.css';

function NoticeItem({ notice, forceExpanded, busy, onToggleRead }) {
  const [open, setOpen] = useState(false);
  const long = isLongNotice(notice.text);
  const expanded = open || forceExpanded;

  function handleExpand() {
    const next = !open;
    setOpen(next);
    if (next && !notice.read) onToggleRead(notice.id, true);
  }

  return (
    <li className={`${styles.notice} ${notice.read ? '' : styles.noticeUnread}`}>
      <div className={styles.noticeMeta}>
        <span className={styles.metaLeft}>
          {!notice.read && <span className={styles.unreadDot} title="Unread" aria-label="Unread" />}
          <time dateTime={notice.timestamp || undefined} title={formatDate(notice.timestamp)}>
            {timeAgo(notice.timestamp)}
          </time>
        </span>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={busy}
          onClick={() => onToggleRead(notice.id, !notice.read)}
        >
          {notice.read ? 'Mark unread' : 'Mark read'}
        </button>
      </div>
      <div className={`${styles.text} ${long && !expanded ? styles.clamped : ''}`}>
        <Markdown>{notice.text}</Markdown>
      </div>
      {long && !forceExpanded && (
        <div className={styles.noticeActions}>
          <button type="button" className="btn btn-ghost btn-sm" onClick={handleExpand} aria-expanded={expanded}>
            {expanded ? 'Show less' : 'Show more'}
          </button>
        </div>
      )}
      <Attachments files={notice.attachments} />
    </li>
  );
}

/**
 * @param {{
 *   agentName: string,
 *   notices: object[],
 *   loading: boolean,
 *   error: Error|null,
 *   saving: boolean,
 *   mutationError: string|null,
 *   onToggleRead: (id: string, read: boolean) => void,
 *   onMarkAllRead: () => void,
 *   onClose: () => void,
 * }} props
 */
export function NoticesModal({
  agentName, notices, loading, error, saving, mutationError, onToggleRead, onMarkAllRead, onClose,
}) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const searchRef = useRef(null);

  useEffect(() => {
    searchRef.current?.focus();
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  if (typeof document === 'undefined') return null;

  const unreadCount = countUnread(notices);
  const filtered = filterNotices(notices, { query, filter });
  const hasQuery = Boolean(query.trim());

  const content = (
    <div
      className={styles.backdrop}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="notices-modal-title"
      >
        <div className={styles.modalHeader}>
          <div>
            <h2 id="notices-modal-title">Notices from {agentName}</h2>
            <p className="muted">
              {unreadCount > 0 ? `${unreadCount} unread` : 'All caught up'}
              {notices.length > 0 ? ` · ${notices.length} recent` : ''}
            </p>
          </div>
          <div className={styles.headerActions}>
            {unreadCount > 0 && (
              <button type="button" className="btn btn-sm" disabled={saving} onClick={onMarkAllRead}>
                Mark all read
              </button>
            )}
            <button type="button" className={styles.closeButton} aria-label="Close notices" onClick={onClose}>
              ×
            </button>
          </div>
        </div>

        <div className={styles.toolbar}>
          <div className={styles.searchWrap}>
            <input
              ref={searchRef}
              type="search"
              className={`input ${styles.searchInput}`}
              placeholder="Search notices or attachment names…"
              aria-label="Search notices"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {hasQuery && (
              <button
                type="button"
                className={styles.clearSearch}
                aria-label="Clear search"
                onClick={() => setQuery('')}
              >
                ×
              </button>
            )}
          </div>
          <div className={styles.filters} role="group" aria-label="Filter notices">
            <button
              type="button"
              className={`${styles.filterBtn} ${filter === 'all' ? styles.filterBtnActive : ''}`}
              aria-pressed={filter === 'all'}
              onClick={() => setFilter('all')}
            >
              All ({notices.length})
            </button>
            <button
              type="button"
              className={`${styles.filterBtn} ${filter === 'unread' ? styles.filterBtnActive : ''}`}
              aria-pressed={filter === 'unread'}
              onClick={() => setFilter('unread')}
            >
              Unread ({unreadCount})
            </button>
          </div>
        </div>

        <div className={styles.bodyScroll}>
          {error && <p className="error-text">Notices could not be loaded: {error.message}</p>}
          {mutationError && <p className="error-text">Could not update read state: {mutationError}</p>}
          {loading && notices.length === 0 ? (
            <p className={styles.empty}>Loading notices…</p>
          ) : filtered.length === 0 ? (
            <p className={styles.empty}>
              {hasQuery
                ? 'No notices match that search.'
                : filter === 'unread'
                  ? 'No unread notices.'
                  : `No notices from ${agentName} yet.`}
            </p>
          ) : (
            <ul className={styles.list}>
              {filtered.map((notice) => (
                <NoticeItem
                  key={notice.id}
                  notice={notice}
                  forceExpanded={hasQuery}
                  busy={saving}
                  onToggleRead={onToggleRead}
                />
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );

  return createPortal(content, document.body);
}
