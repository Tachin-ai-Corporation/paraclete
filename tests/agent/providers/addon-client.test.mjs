// Tests for agent/providers/addon-client.mjs: OIDC identity token caching, config/addons
// resolution, transient GET retry behavior, and clean error messages.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanUrl,
  createAddonHttpClient,
  createIdentityTokenSource,
  resolveAddonConfig,
} from '../../../agent/providers/addon-client.mjs';
import { fakeDb } from '../services/ears/fake-db.mjs';

function makeJwt(expOffsetSec = 3600) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + expOffsetSec })).toString('base64url');
  return `${header}.${payload}.sig`;
}

describe('addon-client', () => {
  test('cleanUrl strips trailing slashes and rejects unsafe URLs', () => {
    assert.equal(cleanUrl('https://desk.example.com///'), 'https://desk.example.com');
    assert.equal(cleanUrl('javascript:alert(1)'), '');
    assert.equal(cleanUrl('https://desk.example.com/path'), '');
  });

  test('resolveAddonConfig reads config/addons.<key> and enforces installed === true', async () => {
    const db = fakeDb();
    await db.write('config/addons', {
      finance_desk: { installed: false, url: 'https://fin.example.com' },
      legal_desk: {
        installed: true,
        default_url: 'https://legal-ui.example.com',
        worker_url: 'https://legal-worker.example.com',
        url: 'https://legal.example.com',
        custom_domain: 'legal.example.com',
      },
    });
    const runtime = { db, collections: { config: 'config' } };
    const cfg = await resolveAddonConfig({ addonKey: 'legal_desk', label: 'Legal Desk', runtime });
    assert.deepEqual(cfg, {
      apiUrl: 'https://legal-worker.example.com',
      webUrl: 'https://legal.example.com',
      customDomain: 'legal.example.com',
    });

    await assert.rejects(
      () => resolveAddonConfig({ addonKey: 'finance_desk', label: 'Finance Desk', runtime }),
      /Finance Desk add-on is not configured/,
    );
  });

  test('retries transient 503 on GET once, never retries POST', async () => {
    const db = fakeDb();
    await db.write('config/addons', {
      legal_desk: { installed: true, worker_url: 'https://legal-worker.example.com' },
    });
    const runtime = { db, collections: { config: 'config' } };
    const jwt = makeJwt();
    let getCalls = 0;
    let postCalls = 0;

    const fakeFetch = async (url, init = {}) => {
      if (String(url).startsWith('http://metadata.google.internal')) {
        return new Response(jwt, { status: 200 });
      }
      if (init.method === 'GET') {
        getCalls += 1;
        if (getCalls === 1) return new Response('unavailable', { status: 503 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      postCalls += 1;
      return new Response(JSON.stringify({ error: 'bad gateway' }), { status: 502 });
    };

    const getIdToken = createIdentityTokenSource({ fetch: fakeFetch, label: 'Legal Desk' });
    const client = createAddonHttpClient({
      addonKey: 'legal_desk',
      label: 'Legal Desk',
      runtime,
      fetch: fakeFetch,
      getIdToken,
    });

    const ok = await client.request('GET', '/api/v1/matters');
    assert.deepEqual(ok, { ok: true });
    assert.equal(getCalls, 2);

    await assert.rejects(
      () => client.request('POST', '/api/v1/matters', { body: { title: 'Test' } }),
      /Legal Desk POST \/api\/v1\/matters failed \(502\): bad gateway/,
    );
    assert.equal(postCalls, 1);
  });

  test('resolveAddonConfig remaps IAP web/custom-domain --url override to worker_url and appends 401 IAP hint', async () => {
    const db = fakeDb();
    await db.write('config/addons', {
      legal_desk: {
        installed: true,
        default_url: 'https://legal-ui.example.com',
        worker_url: 'https://legal-worker.example.com',
        url: 'https://legal-ui.example.com',
        custom_domain: 'legal.example.com',
      },
    });
    const runtime = { db, collections: { config: 'config' } };

    const remappedWeb = await resolveAddonConfig({
      addonKey: 'legal_desk',
      label: 'Legal Desk',
      runtime,
      urlOverride: 'https://legal-ui.example.com',
    });
    assert.equal(remappedWeb.apiUrl, 'https://legal-worker.example.com');
    assert.equal(remappedWeb.webUrl, 'https://legal-ui.example.com');

    const remappedDomain = await resolveAddonConfig({
      addonKey: 'legal_desk',
      label: 'Legal Desk',
      runtime,
      urlOverride: 'https://legal.example.com',
    });
    assert.equal(remappedDomain.apiUrl, 'https://legal-worker.example.com');

    const unknown = await resolveAddonConfig({
      addonKey: 'legal_desk',
      label: 'Legal Desk',
      runtime,
      urlOverride: 'https://custom-staging.example.com',
    });
    assert.equal(unknown.apiUrl, 'https://custom-staging.example.com');

    const fakeFetch = async () => new Response('Invalid IAP credentials: Invalid bearer token. Invalid JWT audience.', { status: 401 });
    const client = createAddonHttpClient({
      addonKey: 'legal_desk',
      label: 'Legal Desk',
      url: 'https://custom-staging.example.com',
      fetch: fakeFetch,
      getIdToken: async () => 'tok',
    });
    await assert.rejects(
      () => client.request('GET', '/api/v1/obligations'),
      /hint: omit --url to use the configured OIDC worker endpoint/,
    );
  });
});
