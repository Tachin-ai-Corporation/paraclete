// agent/providers/workspace-chat.mjs: a read-only Google Chat API v1 client for the agent's own
// Workspace account (agent/providers/workspace.mjs). Lists spaces and reads messages/threads using
// only the CHAT_READ scopes (chat.messages.readonly, chat.spaces.readonly). Posting messages belongs
// exclusively to the mouth service, never here.

import { CHAT_READ } from '../auth/workspace-scopes.mjs';
import { createWorkspaceSession } from './workspace.mjs';

const DEFAULT_SPACE_LIMIT = 100;
const MAX_SPACE_LIMIT = 1000;
const DEFAULT_MESSAGE_LIMIT = 100;
const MAX_MESSAGE_LIMIT = 1000;

/** Normalizes a space id or resource name to `spaces/<id>`. Pure. */
export function normalizeSpace(space) {
  const s = String(space ?? '').trim().replace(/^\/+/, '');
  if (!s) return '';
  return s.startsWith('spaces/') ? s : `spaces/${s}`;
}

/** Normalizes a thread id or resource name to `spaces/<space>/threads/<thread>`. Pure. */
export function normalizeThread(space, thread) {
  const t = String(thread ?? '').trim().replace(/^\/+/, '');
  if (!t) return '';
  if (t.startsWith('spaces/')) return t;
  const sp = normalizeSpace(space);
  if (!sp) return t;
  return t.startsWith('threads/') ? `${sp}/${t}` : `${sp}/threads/${t}`;
}

/** Compact normalized shape of one Google Chat space. Pure. */
export function parseSpace(raw = {}) {
  return {
    name: raw.name || '',
    displayName: raw.displayName || '',
    spaceType: raw.spaceType || raw.type || '',
    singleUserBotDm: Boolean(raw.singleUserBotDm),
    externalUserAllowed: Boolean(raw.externalUserAllowed),
    spaceThreadingState: raw.spaceThreadingState || '',
    spaceHistoryState: raw.spaceHistoryState || '',
    lastActiveTime: raw.lastActiveTime || null,
    createTime: raw.createTime || null,
  };
}

/** Compact normalized shape of one Google Chat message. Pure. */
export function parseMessage(raw = {}) {
  return {
    name: raw.name || '',
    thread: raw.thread?.name || '',
    threadReply: Boolean(raw.threadReply),
    sender: {
      name: raw.sender?.name || '',
      displayName: raw.sender?.displayName || '',
      type: raw.sender?.type || '',
    },
    createTime: raw.createTime || null,
    lastUpdateTime: raw.lastUpdateTime || null,
    deleteTime: raw.deleteTime || null,
    text: raw.text ?? raw.formattedText ?? '',
    ...(raw.formattedText ? { formattedText: raw.formattedText } : {}),
    argumentText: raw.argumentText ?? '',
    attachments: Array.isArray(raw.attachment)
      ? raw.attachment.map((a) => ({ name: a.name || '', contentName: a.contentName || '', contentType: a.contentType || '' }))
      : [],
    reactions: Array.isArray(raw.emojiReactionSummaries)
      ? raw.emojiReactionSummaries.map((r) => ({ emoji: r.emoji?.unicode || r.emoji?.customEmoji?.uid || '', count: r.reactionCount || 0 }))
      : [],
  };
}

/**
 * Builds the Chat API `filter` string from `since` (RFC-3339 timestamp) and/or `thread` resource name.
 * Pure.
 */
export function buildMessageFilter({ space = '', since = '', thread = '' } = {}) {
  const parts = [];
  if (since) {
    const cleanSince = String(since).trim();
    if (!Number.isFinite(Date.parse(cleanSince))) {
      throw new Error(`--since must be an ISO-8601 / RFC-3339 timestamp (for example 2026-12-04T15:00:00Z), got ${JSON.stringify(since)}`);
    }
    parts.push(`createTime > "${cleanSince}"`);
  }
  if (thread) {
    const fullThread = normalizeThread(space, thread);
    parts.push(`thread.name = "${fullThread}"`);
  }
  return parts.join(' AND ');
}

/**
 * Creates a read-only Google Chat API v1 client acting as the agent's Workspace account.
 *
 * @param {object} [opts] see createWorkspaceSession() in workspace.mjs
 */
export function createChatClient(opts = {}) {
  const session = createWorkspaceSession(opts);

  async function listSpaces({ limit = DEFAULT_SPACE_LIMIT } = {}) {
    const cap = Math.max(1, Math.min(Number(limit) || DEFAULT_SPACE_LIMIT, MAX_SPACE_LIMIT));
    const spaces = [];
    let pageToken = '';
    let capped = false;
    while (spaces.length < cap) {
      const pageSize = Math.min(1000, cap - spaces.length);
      const data = await session.request('chat', 'GET', '/v1/spaces', {
        scopes: CHAT_READ,
        query: { pageSize, ...(pageToken ? { pageToken } : {}) },
        about: { what: 'Google Chat spaces', action: 'list spaces' },
      });
      for (const item of data?.spaces || []) {
        spaces.push(parseSpace(item));
        if (spaces.length >= cap) break;
      }
      pageToken = data?.nextPageToken || '';
      if (!pageToken) break;
      if (spaces.length >= cap) { capped = true; break; }
    }
    return { spaces, capped };
  }

  async function getSpace(space) {
    const name = normalizeSpace(space);
    if (!name) throw new Error('a space id or resource name (e.g. spaces/AAAA...) is required');
    const data = await session.request('chat', 'GET', `/v1/${name}`, {
      scopes: CHAT_READ,
      about: { what: `Google Chat space ${name}`, action: 'read space metadata' },
    });
    return parseSpace(data);
  }

  async function listMessages({
    space,
    since = '',
    thread = '',
    order = 'asc',
    includeDeleted = false,
    limit = DEFAULT_MESSAGE_LIMIT,
  } = {}) {
    const name = normalizeSpace(space);
    if (!name) throw new Error('a space id or resource name (e.g. spaces/AAAA...) is required');
    const dir = String(order || 'asc').toLowerCase() === 'desc' ? 'desc' : 'asc';
    const cap = Math.max(1, Math.min(Number(limit) || DEFAULT_MESSAGE_LIMIT, MAX_MESSAGE_LIMIT));
    const filter = buildMessageFilter({ space: name, since, thread });

    const messages = [];
    let pageToken = '';
    let capped = false;
    while (messages.length < cap) {
      const pageSize = Math.min(1000, cap - messages.length);
      const data = await session.request('chat', 'GET', `/v1/${name}/messages`, {
        scopes: CHAT_READ,
        query: {
          pageSize,
          orderBy: `createTime ${dir}`,
          ...(filter ? { filter } : {}),
          ...(includeDeleted ? { showDeleted: 'true' } : {}),
          ...(pageToken ? { pageToken } : {}),
        },
        about: { what: `messages in ${name}`, action: 'read Google Chat messages' },
      });
      for (const item of data?.messages || []) {
        messages.push(parseMessage(item));
        if (messages.length >= cap) break;
      }
      pageToken = data?.nextPageToken || '';
      if (!pageToken) break;
      if (messages.length >= cap) { capped = true; break; }
    }
    return { space: name, filter: filter || null, order: dir, messages, capped };
  }

  return {
    account: session.account,
    listSpaces,
    getSpace,
    listMessages,
  };
}
