// POST /api/work/:id/cancel { reason? }: cancels an open or paused mission as the signed-in
// dashboard user, closing its open children and pending approvals (lib/server/work.mjs).
import { route, readBody } from '@/lib/server/http.mjs';
import { cancelWork } from '@/lib/server/work.mjs';

export const dynamic = 'force-dynamic';

export const POST = route(async ({ request, params, user, runtime }) => {
  const body = await readBody(request).catch(() => ({}));
  return cancelWork(runtime, { id: params.id, user, reason: body?.reason });
});
