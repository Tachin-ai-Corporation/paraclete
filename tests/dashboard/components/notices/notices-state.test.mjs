// Tests for dashboard/components/notices/notices-state.js: unread counters, badge labels,
// multi-token search across notice text and attachments, filter pills, and optimistic read state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FOLD_CHARS, FOLD_LINES, applyOptimisticRead, badgeLabel, bellAriaLabel, countUnread,
  filterNotices, isLongNotice, newestTimestamp,
} from '../../../../dashboard/components/notices/notices-state.js';

const NOTICES = [
  {
    id: 'n1',
    text: 'Daily Support Report: 2 POs forwarded to finance@example.com.',
    timestamp: '2026-12-10T15:00:00.000Z',
    read: false,
    attachments: [{ name: 'daily-reconciliation-2026-12-10.md', size: 1200 }],
  },
  {
    id: 'n2',
    text: 'Nightly memory consolidation finished cleanly.',
    timestamp: '2026-12-10T08:00:00.000Z',
    read: true,
    attachments: [],
  },
  {
    id: 'n3',
    text: 'Security alert: expired credential warning on Sandbox.',
    timestamp: '2026-12-09T20:00:00.000Z',
    read: false,
    attachments: [{ name: 'audit-log.csv', size: 400 }],
  },
];

test('unread counting, compact badge formatting, and bell accessible label', () => {
  assert.equal(countUnread(NOTICES), 2);
  assert.equal(countUnread([]), 0);
  assert.equal(badgeLabel(0), null);
  assert.equal(badgeLabel(5), '5');
  assert.equal(badgeLabel(99), '99');
  assert.equal(badgeLabel(120), '99+');
  assert.equal(bellAriaLabel('Ava', 2), 'Notices from Ava (2 unread)');
  assert.equal(bellAriaLabel('Ava', 0), 'Notices from Ava');
});

test('filterNotices supports All/Unread filters and searches both body text and attachment filenames', () => {
  assert.equal(filterNotices(NOTICES, { filter: 'all' }).length, 3);
  assert.deepEqual(filterNotices(NOTICES, { filter: 'unread' }).map((n) => n.id), ['n1', 'n3']);
  assert.deepEqual(filterNotices(NOTICES, { query: 'finance po' }).map((n) => n.id), ['n1']);
  assert.deepEqual(filterNotices(NOTICES, { query: 'audit-log.csv' }).map((n) => n.id), ['n3']);
  assert.deepEqual(filterNotices(NOTICES, { query: 'daily', filter: 'unread' }).map((n) => n.id), ['n1']);
  assert.deepEqual(filterNotices(NOTICES, { query: 'memory', filter: 'unread' }), []);
});

test('applyOptimisticRead, newestTimestamp, and isLongNotice behave predictably', () => {
  const afterOne = applyOptimisticRead(NOTICES, { ids: ['n1'], read: true });
  assert.equal(countUnread(afterOne), 1);
  assert.equal(afterOne[0].read, true);

  const afterUnread = applyOptimisticRead(afterOne, { ids: ['n2'], read: false });
  assert.equal(afterUnread[1].read, false);

  const afterAll = applyOptimisticRead(NOTICES, { markAll: true });
  assert.equal(countUnread(afterAll), 0);

  assert.equal(newestTimestamp(NOTICES), '2026-12-10T15:00:00.000Z');
  assert.equal(newestTimestamp([]), null);

  assert.equal(isLongNotice('short line'), false);
  assert.equal(isLongNotice('a'.repeat(FOLD_CHARS + 1)), true);
  assert.equal(isLongNotice(Array(FOLD_LINES + 1).fill('line').join('\n')), true);
});
