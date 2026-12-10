'use client';
// dashboard/components/notices/NoticesBell.jsx: notification bell icon rendered at the top of the
// dashboard frame, polling /api/chat/notices for unread counts and opening NoticesModal on click.

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/client/api.js';
import { usePoll } from '@/lib/client/use-poll.js';
import { applyOptimisticRead, badgeLabel, bellAriaLabel, countUnread, newestTimestamp } from './notices-state.js';
import { NoticesModal } from './NoticesModal.jsx';
import styles from './Notices.module.css';

const POLL_MS = 30_000;

function BellIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.73 21a2 2 0 0 1-3.46 0" />
    </svg>
  );
}

/**
 * @param {{agentName: string}} props
 */
export function NoticesBell({ agentName }) {
  const { data, error, loading, refresh } = usePoll('/api/chat/notices', POLL_MS);
  const [notices, setNotices] = useState([]);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [mutationError, setMutationError] = useState(null);
  const bellRef = useRef(null);

  useEffect(() => {
    if (Array.isArray(data?.notices)) setNotices(data.notices);
  }, [data]);

  const unreadCount = notices.length > 0 ? countUnread(notices) : (Number(data?.unread_count) || 0);
  const badge = badgeLabel(unreadCount);

  const handleOpen = useCallback(() => {
    setMutationError(null);
    setOpen(true);
    refresh();
  }, [refresh]);

  const handleClose = useCallback(() => {
    setOpen(false);
    bellRef.current?.focus();
  }, []);

  const handleToggleRead = useCallback(async (id, read) => {
    setMutationError(null);
    setSaving(true);
    setNotices((prev) => applyOptimisticRead(prev, { ids: [id], read }));
    try {
      await api('/api/chat/notices', { method: 'PATCH', body: { ids: [id], read } });
      await refresh();
    } catch (err) {
      setMutationError(err.message);
      await refresh();
    } finally {
      setSaving(false);
    }
  }, [refresh]);

  const handleMarkAllRead = useCallback(async () => {
    setMutationError(null);
    setSaving(true);
    const ids = notices.map((n) => n.id);
    const through = newestTimestamp(notices);
    setNotices((prev) => applyOptimisticRead(prev, { markAll: true }));
    try {
      await api('/api/chat/notices', {
        method: 'PATCH',
        body: { mark_all: true, ids, ...(through ? { through } : {}) },
      });
      await refresh();
    } catch (err) {
      setMutationError(err.message);
      await refresh();
    } finally {
      setSaving(false);
    }
  }, [notices, refresh]);

  return (
    <>
      <button
        ref={bellRef}
        type="button"
        className={`${styles.bellButton} ${badge ? styles.bellHasUnread : ''}`}
        aria-label={bellAriaLabel(agentName, unreadCount)}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={bellAriaLabel(agentName, unreadCount)}
        onClick={handleOpen}
      >
        <BellIcon />
        {badge && <span className={styles.bellBadge}>{badge}</span>}
      </button>
      {open && (
        <NoticesModal
          agentName={agentName}
          notices={notices}
          loading={loading}
          error={error}
          saving={saving}
          mutationError={mutationError}
          onToggleRead={handleToggleRead}
          onMarkAllRead={handleMarkAllRead}
          onClose={handleClose}
        />
      )}
    </>
  );
}
