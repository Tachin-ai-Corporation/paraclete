// GET /api/chat/notices?limit=<n>: the agent's newest messages that belong to no conversation, newest
// first, annotated with the caller's read state (lib/server/chat.mjs).
// PATCH /api/chat/notices: marks specific notices read/unread or marks all read for the caller.
import { route, readBody } from '@/lib/server/http.mjs';
import { listNotices, markNotices } from '@/lib/server/chat.mjs';

export const dynamic = 'force-dynamic';

export const GET = route(async ({ request, user, runtime }) => {
  const limit = new URL(request.url).searchParams.get('limit') ?? undefined;
  return listNotices(runtime, { user, limit });
});

export const PATCH = route(async ({ request, user, runtime }) => {
  const body = await readBody(request);
  return markNotices(runtime, {
    user,
    ids: body.ids ?? [],
    read: body.read ?? true,
    markAll: body.mark_all === true,
    through: body.through ?? null,
  });
});
