// Tests for agent/providers/support-desk.mjs and dashboard/lib/server/agent.mjs add-on support.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSupportDeskClient, createIdentityTokenSource, resolveSupportDeskConfig } from '../../../agent/providers/support-desk.mjs';
import { readAgent, normalizeAddons } from '../../../dashboard/lib/server/agent.mjs';
import { fakeDb } from '../../agent/services/ears/fake-db.mjs';

describe('dashboard readAgent add-on normalization', () => {
  test('surfaces installed support_desk add-on with safe HTTPS URL and ignores invalid/missing add-ons', async () => {
    const db = fakeDb();
    await db.write('agent/instance', { status: 'ready', release: 'v2026.12.01.3.1', commit: 'abc123' });
    await db.write('config/addons', {
      support_desk: {
        installed: true,
        status: 'ready',
        version: 'v0.1.0',
        default_url: 'https://support-desk-abc-uc.a.run.app',
        url: 'https://desk.example.com',
        custom_domain: 'desk.example.com',
        updated_at: '2026-12-01T18:00:00Z',
      },
    });

    const out = await readAgent({
      db,
      collections: { agent: 'agent', config: 'config' },
      settings: { agentName: 'Support Agent', role: 'support-specialist' },
    });
    assert.equal(out.status, 'ready');
    assert.deepEqual(out.addons, {
      support_desk: {
        installed: true,
        status: 'ready',
        version: 'v0.1.0',
        url: 'https://desk.example.com',
        default_url: 'https://support-desk-abc-uc.a.run.app',
        custom_domain: 'desk.example.com',
        updated_at: '2026-12-01T18:00:00Z',
      },
    });
    assert.deepEqual(normalizeAddons({ support_desk: { installed: true, url: 'javascript:alert(1)' } }), {
      support_desk: {
        installed: true,
        status: 'ready',
        version: null,
        url: null,
        default_url: null,
        custom_domain: null,
        updated_at: null,
      },
    });
  });
});

describe('support-desk provider client', () => {
  test('resolves worker_url from config/addons, fetches OIDC ID token for audience, and calls /api/v1 endpoints', async () => {
    const db = fakeDb();
    await db.write('config/addons', {
      support_desk: {
        installed: true,
        default_url: 'https://support-desk-ui-uc.a.run.app',
        worker_url: 'https://support-desk-worker-uc.a.run.app',
        url: 'https://desk.example.com',
        custom_domain: 'desk.example.com',
      },
    });
    const runtime = { db, collections: { config: 'config' } };
    const cfg = await resolveSupportDeskConfig({ runtime });
    assert.equal(cfg.apiUrl, 'https://support-desk-worker-uc.a.run.app');
    assert.equal(cfg.webUrl, 'https://desk.example.com');

    const calls = [];
    const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    const jwt = `${header}.${payload}.sig`;

    const fakeFetch = async (url, init = {}) => {
      calls.push({ url, init });
      if (String(url).startsWith('http://metadata.google.internal')) {
        return new Response(jwt, { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, tickets: [{ id: 'tkt_1' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const getIdToken = createIdentityTokenSource({ fetch: fakeFetch });
    const client = createSupportDeskClient({ runtime, fetch: fakeFetch, getIdToken });
    const listed = await client.listTickets({ status: 'open', limit: 10 });
    assert.equal(listed.tickets[0].id, 'tkt_1');
    await client.verifyAuditChain({ from: '2026-12-01' });

    // OIDC token fetched once for worker audience and reused on second call.
    const metaCalls = calls.filter((c) => String(c.url).includes('metadata.google.internal'));
    assert.equal(metaCalls.length, 1);
    assert.match(metaCalls[0].url, /audience=https%3A%2F%2Fsupport-desk-worker-uc\.a\.run\.app/);
    assert.equal(calls[1].init.headers.Authorization, `Bearer ${jwt}`);
    assert.match(calls[2].url, /\/api\/v1\/audit\/verify\?from=2026-12-01$/);
  });
});
