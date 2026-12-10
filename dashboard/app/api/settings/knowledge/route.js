// GET /api/settings/knowledge: reads the shared Company Knowledge hub project setting.
// PATCH /api/settings/knowledge: admin sets or clears company_knowledge_project.
import { route, readBody } from '@/lib/server/http.mjs';
import { readKnowledgeSettings, setKnowledgeSettings } from '@/lib/server/settings.mjs';

export const dynamic = 'force-dynamic';

export const GET = route(async ({ runtime }) => readKnowledgeSettings(runtime));

export const PATCH = route(async ({ request, user, runtime }) => {
  const { company_knowledge_project: project } = await readBody(request);
  return setKnowledgeSettings(runtime, { project, user });
}, { admin: true });
