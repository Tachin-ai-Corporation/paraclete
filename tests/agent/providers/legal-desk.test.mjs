// Tests for agent/providers/legal-desk.mjs and multi-addon normalization in dashboard/lib/server/agent.mjs.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createLegalDeskClient,
  resolveLegalDeskConfig,
} from '../../../agent/providers/legal-desk.mjs';
import { readAgent, normalizeAddons } from '../../../dashboard/lib/server/agent.mjs';
import { fakeDb } from '../services/ears/fake-db.mjs';

describe('dashboard multi-addon normalization', () => {
  test('surfaces both support_desk and legal_desk add-ons cleanly', async () => {
    const db = fakeDb();
    await db.write('agent/instance', { status: 'ready', release: 'v2026.12.09.1.1', commit: 'abc123' });
    await db.write('config/addons', {
      support_desk: {
        installed: true,
        status: 'ready',
        version: 'v0.1.0',
        default_url: 'https://support-desk.example.com',
        url: 'https://support-desk.example.com',
      },
      legal_desk: {
        installed: true,
        label: 'Legal Desk',
        status: 'ready',
        version: 'v0.1.0',
        default_url: 'https://legal-desk.example.com',
        url: 'https://legal.example.com',
        custom_domain: 'legal.example.com',
        updated_at: '2026-12-09T12:00:00Z',
      },
      disabled_desk: { installed: false, url: 'https://disabled.example.com' },
      'bad key!': { installed: true, url: 'https://bad.example.com' },
    });

    const out = await readAgent({
      db,
      collections: { agent: 'agent', config: 'config' },
      settings: { agentName: 'Legal Advisor', role: 'legal-advisor' },
    });
    assert.equal(out.addons.support_desk.url, 'https://support-desk.example.com');
    assert.equal('label' in out.addons.support_desk, false);
    assert.deepEqual(out.addons.legal_desk, {
      installed: true,
      label: 'Legal Desk',
      status: 'ready',
      version: 'v0.1.0',
      url: 'https://legal.example.com',
      default_url: 'https://legal-desk.example.com',
      custom_domain: 'legal.example.com',
      updated_at: '2026-12-09T12:00:00Z',
    });
    assert.equal(out.addons.disabled_desk, undefined);
    assert.equal(out.addons['bad key!'], undefined);
    assert.deepEqual(normalizeAddons(null), {});
  });
});

describe('legal-desk provider client', () => {
  test('resolves worker_url from config/addons and calls /api/v1 legal endpoints with OIDC token', async () => {
    const db = fakeDb();
    await db.write('config/addons', {
      legal_desk: {
        installed: true,
        default_url: 'https://legal-desk-ui.example.com',
        worker_url: 'https://legal-desk-worker.example.com',
        url: 'https://legal.example.com',
      },
    });
    const runtime = { db, collections: { config: 'config' } };
    const cfg = await resolveLegalDeskConfig({ runtime });
    assert.equal(cfg.apiUrl, 'https://legal-desk-worker.example.com');
    assert.equal(cfg.webUrl, 'https://legal.example.com');

    const calls = [];
    const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    const jwt = `${header}.${payload}.sig`;

    const fakeFetch = async (url, init = {}) => {
      calls.push({ url: String(url), init });
      if (String(url).startsWith('http://metadata.google.internal')) {
        return new Response(jwt, { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, matters: [{ id: 'mat_1' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const client = createLegalDeskClient({ runtime, fetch: fakeFetch });
    const listed = await client.listMatters({ queue: 'needs_counsel', limit: 10 });
    assert.equal(listed.matters[0].id, 'mat_1');
    await client.checkConflicts({ query: 'acct-4419' });
    await client.attachRedline('mat_1', { quotesVerified: true, diffSummary: 'Capped liability at 12 months.' });

    assert.equal(calls.filter((c) => c.url.includes('metadata.google.internal')).length, 1);
    assert.equal(calls[1].init.headers.Authorization, `Bearer ${jwt}`);
    assert.match(calls[1].url, /\/api\/v1\/matters\?queue=needs_counsel&limit=10$/);
    assert.match(calls[2].url, /\/api\/v1\/obligations\/conflicts\?query=acct-4419$/);
    assert.match(calls[3].url, /\/api\/v1\/matters\/mat_1\/redline$/);
  });
});
