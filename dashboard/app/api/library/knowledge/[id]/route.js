// GET /api/library/knowledge/[id]: returns one company source with all indexed sections.
// PATCH /api/library/knowledge/[id]: admin archives a source or retires a precedent.
import { route, readBody } from '@/lib/server/http.mjs';
import { readCompanySourceDetail, updateCompanyKnowledgeItem } from '@/lib/server/company-knowledge.mjs';

export const dynamic = 'force-dynamic';

export const GET = route(async ({ params, runtime }) => {
  const { id } = await params;
  return readCompanySourceDetail(runtime, id);
});

export const PATCH = route(async ({ params, request, user, runtime }) => {
  const { id } = await params;
  const body = await readBody(request);
  return updateCompanyKnowledgeItem(runtime, id, body, user);
}, { admin: true });
