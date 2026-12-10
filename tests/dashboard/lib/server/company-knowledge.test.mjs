import test from 'node:test';
import assert from 'node:assert/strict';
import { startDashboard } from '../../harness.mjs';
import {
  createCompanyKnowledgeItem,
  readCompanyKnowledge,
  readCompanySourceDetail,
  updateCompanyKnowledgeItem,
} from '../../../../dashboard/lib/server/company-knowledge.mjs';
import { readKnowledgeSettings, setKnowledgeSettings } from '../../../../dashboard/lib/server/settings.mjs';

const admin = { email: 'admin@example.com', role: 'admin' };
const member = { email: 'member@example.com', role: 'member' };

test('dashboard company knowledge service manages sources, Q&A CSV imports, hub settings, and permissions', async (t) => {
  const dash = await startDashboard();
  t.after(dash.stop);
  const { runtime } = dash;

  await assert.rejects(createCompanyKnowledgeItem(runtime, { title: 'x', content: 'y' }, member), (e) => e.status === 403);

  const created = await createCompanyKnowledgeItem(runtime, {
    title: 'Data Retention Standard',
    category: 'product',
    content: '# Retention\nProduction backups purge within 30 days.',
  }, admin);
  assert.equal(created.ok, true);

  const imported = await createCompanyKnowledgeItem(runtime, {
    action: 'import_qa_csv',
    category: 'security',
    csv: 'Question,Answer\n"Where is customer data hosted?","US-Central1 GCP region."',
  }, admin);
  assert.equal(imported.importedCount, 1);

  const listing = await readCompanyKnowledge(runtime, { query: '30 days US-Central1' });
  assert.equal(listing.sources.length, 1);
  assert.equal(listing.precedents.length, 1);
  assert.equal(listing.hits.length, 2);
  assert.equal(listing.knowledgeDesk, null);

  await runtime.db.write(`${runtime.collections.config}/addons`, {
    knowledge_desk: { installed: true, url: 'https://kb.example.com', worker_url: 'https://kb-worker.example.com' },
  });
  const withDesk = await readCompanyKnowledge(runtime, {});
  assert.deepEqual(withDesk.knowledgeDesk, {
    installed: true,
    url: 'https://kb.example.com',
    workerUrl: 'https://kb-worker.example.com',
    hubProject: runtime.settings.project,
  });

  const detail = await readCompanySourceDetail(runtime, created.source.id);
  assert.match(detail.chunks[0].text, /30 days/);

  await assert.rejects(setKnowledgeSettings(runtime, { project: 'bad id!', user: admin }), (e) => e.status === 400);
  const hub = await setKnowledgeSettings(runtime, { project: 'central-kb-hub', user: admin });
  assert.equal(hub.company_knowledge_project, 'central-kb-hub');
  assert.equal((await readKnowledgeSettings(runtime)).effective_project, 'central-kb-hub');

  await setKnowledgeSettings(runtime, { project: null, user: admin });
  const archived = await updateCompanyKnowledgeItem(runtime, created.source.id, { itemType: 'source' }, admin);
  assert.equal(archived.source.status, 'archived');
});
