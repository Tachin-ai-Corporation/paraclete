// GET /api/library/knowledge: lists company source documents, approved precedents, and search hits.
// POST /api/library/knowledge: admin adds a manual doc, registers a Drive target, adds a precedent, or imports CSV Q&A rows.
import { route, readBody } from '@/lib/server/http.mjs';
import { createCompanyKnowledgeItem, readCompanyKnowledge } from '@/lib/server/company-knowledge.mjs';

export const dynamic = 'force-dynamic';

export const GET = route(async ({ request, runtime }) => {
  const url = new URL(request.url);
  return readCompanyKnowledge(runtime, {
    query: url.searchParams.get('q') || '',
    category: url.searchParams.get('category') || '',
  });
});

export const POST = route(async ({ request, user, runtime }) => {
  const body = await readBody(request);
  return createCompanyKnowledgeItem(runtime, body, user);
}, { admin: true });
