// Tests for agent/providers/knowledge-desk.mjs: config discovery from Firestore config/addons,
// OIDC token attachment, and Knowledge Desk API v1 endpoints.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createKnowledgeDeskClient,
  resolveKnowledgeDeskConfig,
} from '../../../agent/providers/knowledge-desk.mjs';
import { fakeDb } from '../services/ears/fake-db.mjs';

describe('knowledge-desk provider client', () => {
  test('resolves worker_url from config/addons and calls Knowledge Desk v1 endpoints with OIDC token', async () => {
    const db = fakeDb();
    await db.write('config/addons', {
      knowledge_desk: {
        installed: true,
        default_url: 'https://knowledge-desk-ui.example.com',
        worker_url: 'https://knowledge-desk-worker.example.com',
        url: 'https://kb.example.com',
      },
    });
    const runtime = { db, collections: { config: 'config' } };
    const cfg = await resolveKnowledgeDeskConfig({ runtime });
    assert.equal(cfg.apiUrl, 'https://knowledge-desk-worker.example.com');
    assert.equal(cfg.webUrl, 'https://kb.example.com');

    const calls = [];
    const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    const jwt = `${header}.${payload}.sig`;

    const fakeFetch = async (url, init = {}) => {
      calls.push({ url: String(url), init });
      if (String(url).startsWith('http://metadata.google.internal')) {
        return new Response(jwt, { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, submissions: [{ id: 'sub_1' }], verified: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const client = createKnowledgeDeskClient({ runtime, fetch: fakeFetch });
    const listed = await client.listSubmissions({ status: 'pending_agent', limit: 15 });
    assert.equal(listed.submissions[0].id, 'sub_1');
    await client.stageReview({ submissionId: 'sub_1', actionType: 'publish_new_precedent' });
    await client.reportConflict({ sourceId: 'src_1', precedentId: 'prec_1', severity: 'high' });
    await client.upsertChase({ sourceId: 'src_1', ownerEmail: 'owner@example.com', status: 'pending_reply' });
    const audit = await client.verifyAudit();
    assert.equal(audit.verified, true);

    assert.equal(calls.filter((c) => c.url.includes('metadata.google.internal')).length, 1);
    assert.equal(calls[1].init.headers.Authorization, `Bearer ${jwt}`);
    assert.match(calls[1].url, /\/api\/v1\/submissions\?status=pending_agent&limit=15$/);
    assert.match(calls[2].url, /\/api\/v1\/reviews$/);
    assert.match(calls[3].url, /\/api\/v1\/conflicts$/);
    assert.match(calls[4].url, /\/api\/v1\/chases$/);
    assert.match(calls[5].url, /\/api\/v1\/audit\/verify$/);
  });

  test('resolves Knowledge Desk hub across GCP projects via company_knowledge_project and calls feeder/pulse endpoints', async () => {
    const spokeDb = fakeDb();
    const hubDb = fakeDb();
    await spokeDb.write('config/settings', { company_knowledge_project: 'hub-project-01' });
    await hubDb.write('config/addons', {
      knowledge_desk: {
        installed: true,
        hub_project: 'hub-project-01',
        worker_url: 'https://knowledge-desk-hub.example.com',
        url: 'https://kb-hub.example.com',
      },
    });
    spokeDb.forProject = (proj) => (proj === 'hub-project-01' ? hubDb : spokeDb);

    const runtime = { db: spokeDb, instance: { project: 'spoke-project-01' }, collections: { config: 'config' } };
    const cfg = await resolveKnowledgeDeskConfig({ runtime });
    assert.equal(cfg.apiUrl, 'https://knowledge-desk-hub.example.com');

    const calls = [];
    const fakeFetch = async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method || 'GET' });
      if (String(url).startsWith('http://metadata.google.internal')) {
        const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
        const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
        return new Response(`${header}.${payload}.sig`, { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, items: [], categories: [] }), { status: 200 });
    };

    const client = createKnowledgeDeskClient({ runtime, fetch: fakeFetch });
    await client.getCategories();
    await client.listPulse({ category: 'product', days: 7 });
    await client.ingestFeederItem({ title: 'Release Note', category: 'product', knowledgeLayer: 'pulse', content: 'v2 launched.' });
    await client.listEngagements({ status: 'open' });
    await client.createEngagement({ engageAll: true });
    await client.respondEngagement('eng_1', { nothingNew: true });
    await client.collectEngagements();
    assert.ok(calls.some((c) => /\/api\/v1\/categories$/.test(c.url)));
    assert.ok(calls.some((c) => /\/api\/v1\/pulse\?category=product&days=7$/.test(c.url)));
    assert.ok(calls.some((c) => c.method === 'POST' && /\/api\/v1\/feeders\/ingest$/.test(c.url)));
    assert.ok(calls.some((c) => c.method === 'GET' && /\/api\/v1\/engagements\?status=open$/.test(c.url)));
    assert.ok(calls.some((c) => c.method === 'POST' && /\/api\/v1\/engagements$/.test(c.url)));
    assert.ok(calls.some((c) => c.method === 'POST' && /\/api\/v1\/engagements\/eng_1\/respond$/.test(c.url)));
    assert.ok(calls.some((c) => c.method === 'POST' && /\/api\/v1\/engagements\/collect$/.test(c.url)));
  });
});
