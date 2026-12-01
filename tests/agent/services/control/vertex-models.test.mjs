// Tests for agent/services/control/vertex-models.mjs: live Vertex AI model catalog discovery
// (`listVertexModels`), optional unlisted model lookup, filtering/sorting, and `probeVertexModel`
// for both Google Gemini (`generateContent`) and Anthropic Claude (`rawPredict`) endpoints.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  listVertexModels,
  probeVertexModel,
  compareModelsNewestFirst,
  extractPublisherModelId,
} from '../../../../agent/services/control/vertex-models.mjs';

const NOW = () => new Date('2026-12-01T14:00:00.000Z');

test('extractPublisherModelId and compareModelsNewestFirst normalize and order models newest-first', () => {
  assert.equal(extractPublisherModelId('publishers/google/models/gemini-4-neon'), 'gemini-4-neon');
  assert.equal(extractPublisherModelId('projects/p/locations/global/publishers/anthropic/models/claude-opus-5-5'), 'claude-opus-5-5');

  const items = [
    { id: 'gemini-2.5-flash' },
    { id: 'gemini-4-argon' },
    { id: 'gemini-3.8-flash' },
    { id: 'gemini-4-neon' },
  ];
  items.sort(compareModelsNewestFirst);
  assert.deepEqual(items.map((x) => x.id), [
    'gemini-4-argon',
    'gemini-4-neon',
    'gemini-3.8-flash',
    'gemini-2.5-flash',
  ]);
});

test('listVertexModels paginates, filters non-LLM/deprecated entries, handles Anthropic denial, and falls back to global host', async () => {
  const seen = [];
  const fetch = async (url, init = {}) => {
    seen.push({ url: String(url), headers: init.headers });
    const u = String(url);
    if (u.startsWith('https://us-central1-aiplatform.googleapis.com/v1beta1/publishers/google/models')) {
      return { ok: false, status: 404, text: async () => '{"error":{"message":"Not found in region"}}' };
    }
    if (u.includes('/publishers/google/models') && !u.includes('pageToken=p2')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          publisherModels: [
            { name: 'publishers/google/models/gemini-2.5-flash', launchStage: 'GA', versionId: '001' },
            { name: 'publishers/google/models/gemini-2.5-flash-tts', launchStage: 'GA' },
            { name: 'publishers/google/models/text-embedding-005', launchStage: 'GA' },
            { name: 'publishers/google/models/gemini-1.5-pro', launchStage: 'DEPRECATED' },
          ],
          nextPageToken: 'p2',
        }),
      };
    }
    if (u.includes('/publishers/google/models') && u.includes('pageToken=p2')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          publisherModels: [
            { name: 'publishers/google/models/gemini-4-argon', launchStage: 'GA' },
            { name: 'publishers/google/models/gemini-2.5-flash-image', launchStage: 'GA' },
          ],
        }),
      };
    }
    if (u.includes('/publishers/anthropic/models')) {
      return { ok: false, status: 403, text: async () => '{"error":{"message":"Permission denied"}}' };
    }
    throw new Error(`unexpected url ${u}`);
  };

  const out = await listVertexModels({
    project: 'your-gcp-project',
    googleLocation: 'us-central1',
    anthropicLocation: 'us-east5',
    fetch,
    getAccessToken: async () => 'vm-tok',
    now: NOW,
  });

  assert.equal(out.checked_at, NOW().toISOString());
  assert.equal(out.google_error, null);
  assert.match(out.anthropic_error, /^HTTP 403: Permission denied/);
  assert.deepEqual(out.anthropic, []);
  assert.deepEqual(out.google.map((m) => m.model), [
    'vertex-google/gemini-4-argon',
    'vertex-google/gemini-2.5-flash',
  ]);
  assert.equal(seen[0].headers.Authorization, 'Bearer vm-tok');
  assert.equal(seen[0].headers['x-goog-user-project'], 'your-gcp-project');
});

test('listVertexModels supports direct unlisted model lookup and merges valid entries', async () => {
  const fetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/publishers/google/models/gemini-4-neon')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ name: 'publishers/google/models/gemini-4-neon', launchStage: 'PREVIEW' }),
      };
    }
    if (u.endsWith('/publishers/google/models/gemini-missing')) {
      return { ok: false, status: 404, text: async () => '{"error":{"message":"Model not found"}}' };
    }
    if (u.includes('/publishers/google/models?')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ publisherModels: [{ name: 'publishers/google/models/gemini-3.8-flash', launchStage: 'GA' }] }),
      };
    }
    if (u.includes('/publishers/anthropic/models?')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ publisherModels: [{ name: 'publishers/anthropic/models/claude-opus-4-6', launchStage: 'GA' }] }),
      };
    }
    throw new Error(`unexpected ${u}`);
  };

  const found = await listVertexModels({
    project: 'your-gcp-project',
    lookup: 'gemini-4-neon',
    fetch,
    getAccessToken: async () => 'vm-tok',
    now: NOW,
  });
  assert.equal(found.lookup_error, null);
  assert.equal(found.lookup_result.model, 'vertex-google/gemini-4-neon');
  assert.deepEqual(found.google.map((m) => m.id), ['gemini-4-neon', 'gemini-3.8-flash']);
  assert.deepEqual(found.anthropic.map((m) => m.id), ['claude-opus-4-6']);

  const miss = await listVertexModels({
    project: 'your-gcp-project',
    lookup: 'vertex-google/gemini-missing',
    fetch,
    getAccessToken: async () => 'vm-tok',
    now: NOW,
  });
  assert.equal(miss.lookup_result, null);
  assert.match(miss.lookup_error, /HTTP 404: Model not found/);

  await assert.rejects(
    listVertexModels({ project: 'your-gcp-project', lookup: '../bad', fetch, getAccessToken: async () => 'vm-tok' }),
    /Invalid model id for lookup/,
  );
});

test('listVertexModels fails cleanly when Google listing errors and returns no models', async () => {
  await assert.rejects(
    listVertexModels({
      project: 'your-gcp-project',
      googleLocation: 'global',
      fetch: async () => ({ ok: false, status: 403, text: async () => '{"error":{"message":"API disabled"}}' }),
      getAccessToken: async () => 'vm-tok',
    }),
    /Vertex AI could not list Google models in global: HTTP 403: API disabled/,
  );
});

test('probeVertexModel checks Gemini generateContent and Anthropic rawPredict with actionable fixes', async () => {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    if (String(url).includes('/models/gemini-4-neon:generateContent')) {
      return { ok: true, status: 200, text: async () => '{"candidates":[{"content":{"parts":[{"text":"ready"}]}}]}' };
    }
    if (String(url).includes('/models/gemini-bad:generateContent')) {
      return { ok: false, status: 404, text: async () => '{"error":{"message":"Not found"}}' };
    }
    if (String(url).includes('/models/claude-opus-4-8:rawPredict')) {
      return { ok: false, status: 429, text: async () => '{"error":{"message":"Quota exceeded"}}' };
    }
    throw new Error(`unexpected ${url}`);
  };

  const ok = await probeVertexModel({
    model: 'vertex-google/gemini-4-neon',
    project: 'your-gcp-project',
    googleLocation: 'global',
    token: 'tok',
    fetch,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.model, 'vertex-google/gemini-4-neon');
  assert.match(calls[0].url, /^https:\/\/aiplatform\.googleapis\.com\/v1\/projects\/your-gcp-project\/locations\/global\/publishers\/google\/models\/gemini-4-neon:generateContent$/);

  const notFound = await probeVertexModel({
    model: 'vertex-google/gemini-bad',
    project: 'your-gcp-project',
    googleLocation: 'global',
    token: 'tok',
    fetch,
  });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.status, 404);
  assert.match(notFound.fix, /Model Garden/);

  const quota = await probeVertexModel({
    model: 'vertex-anthropic/claude-opus-4-8',
    project: 'your-gcp-project',
    anthropicLocation: 'us-east5',
    token: 'tok',
    fetch,
  });
  assert.equal(quota.ok, false);
  assert.equal(quota.status, 429);
  assert.match(quota.fix, /no quota left/);
});
