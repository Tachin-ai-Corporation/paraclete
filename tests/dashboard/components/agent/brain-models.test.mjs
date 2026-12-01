// Tests for dashboard/components/agent/brain-models.js: options come strictly from the live
// Vertex AI catalog with no hardcoded lists, diffs emit null when reverting to contracts defaults,
// and unlisted catalog lookups merge cleanly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TIER_SLOTS,
  SERVICE_SLOTS,
  optionsForSlot,
  initialDraft,
  buildBrainModelsPatch,
  resetAllPatch,
  mergeCatalogs,
} from '../../../../dashboard/components/agent/brain-models.js';

const BASE_CONFIG = {
  settings: { brain_models: { cortex: 'vertex-google/gemini-4-neon' } },
  tiers: {
    cortex: 'vertex-google/gemini-4-neon',
    strong: 'vertex-google/gemini-4-argon',
    fast: 'vertex-google/gemini-3.8-flash',
    fallback: 'vertex-google/gemini-3.8-flash',
    claude: 'vertex-anthropic/claude-opus-4-6',
    claude_fallback: 'vertex-google/gemini-4-argon',
  },
  default_tiers: {
    cortex: 'vertex-google/gemini-4-argon',
    strong: 'vertex-google/gemini-4-argon',
    fast: 'vertex-google/gemini-3.8-flash',
    fallback: 'vertex-google/gemini-3.8-flash',
    claude_fallback: 'vertex-google/gemini-4-argon',
  },
  service_models: {
    utility: 'gemini-3.8-flash',
    ears_preprocess: 'gemini-3.8-flash',
    mouth: 'gemini-3.8-flash',
  },
  default_service_models: {
    utility: 'gemini-3.8-flash',
    ears_preprocess: 'gemini-3.8-flash',
    mouth: 'gemini-3.8-flash',
  },
};

const CATALOG = {
  checked_at: '2026-12-01T14:00:00.000Z',
  google: [
    { model: 'vertex-google/gemini-4-neon', id: 'gemini-4-neon', launch_stage: 'PREVIEW' },
    { model: 'vertex-google/gemini-4-argon', id: 'gemini-4-argon', launch_stage: 'GA' },
    { model: 'vertex-google/gemini-3.8-flash', id: 'gemini-3.8-flash', launch_stage: 'GA' },
  ],
  anthropic: [
    { model: 'vertex-anthropic/claude-opus-4-6', id: 'claude-opus-4-6', launch_stage: 'GA' },
  ],
};

test('optionsForSlot uses only the live catalog (Gemini-only for fallbacks/services) and preserves current before load', () => {
  const cortexSlot = TIER_SLOTS.find((s) => s.id === 'cortex');
  const fallbackSlot = TIER_SLOTS.find((s) => s.id === 'fallback');
  const utilitySlot = SERVICE_SLOTS.find((s) => s.id === 'utility');

  // Before catalog arrives: only the active model appears (no hardcoded options).
  assert.deepEqual(
    optionsForSlot(cortexSlot, null, { currentValue: 'vertex-google/gemini-4-neon', defaultValue: 'vertex-google/gemini-4-argon' }),
    [{ value: 'vertex-google/gemini-4-neon', label: 'vertex-google/gemini-4-neon', listed: false }],
  );

  // Loaded catalog: cortex sees Google + Anthropic; fallback sees Google only; utility uses bare ids.
  const cortexOpts = optionsForSlot(cortexSlot, CATALOG, { currentValue: 'vertex-google/gemini-4-neon', defaultValue: 'vertex-google/gemini-4-argon' });
  assert.deepEqual(cortexOpts.map((o) => o.value), [
    'vertex-google/gemini-4-neon',
    'vertex-google/gemini-4-argon',
    'vertex-google/gemini-3.8-flash',
    'vertex-anthropic/claude-opus-4-6',
  ]);
  assert.equal(cortexOpts[0].label, 'vertex-google/gemini-4-neon [preview]');
  assert.equal(cortexOpts[1].label, 'vertex-google/gemini-4-argon (default)');

  const fbOpts = optionsForSlot(fallbackSlot, CATALOG, { currentValue: 'vertex-google/gemini-3.8-flash', defaultValue: 'vertex-google/gemini-3.8-flash' });
  assert.equal(fbOpts.some((o) => o.value.startsWith('vertex-anthropic/')), false);

  const utilOpts = optionsForSlot(utilitySlot, CATALOG, { currentValue: 'gemini-3.8-flash', defaultValue: 'gemini-3.8-flash' });
  assert.deepEqual(utilOpts.map((o) => o.value), ['gemini-4-neon', 'gemini-4-argon', 'gemini-3.8-flash']);
});

test('buildBrainModelsPatch computes minimal patch, emits null when reverting to default, and resetAllPatch clears overrides', () => {
  const draft = initialDraft(BASE_CONFIG);
  assert.equal(buildBrainModelsPatch(draft, BASE_CONFIG).changed, false);

  const edited = {
    ...draft,
    cortex: 'vertex-google/gemini-4-argon', // back to default -> null
    strong: 'vertex-google/gemini-4-neon',
    utility: 'gemini-4-neon',
  };
  const res = buildBrainModelsPatch(edited, BASE_CONFIG);
  assert.equal(res.changed, true);
  assert.equal(res.count, 3);
  assert.deepEqual(res.patch, {
    cortex: null,
    strong: 'vertex-google/gemini-4-neon',
    utility: 'gemini-4-neon',
  });

  assert.deepEqual(resetAllPatch(BASE_CONFIG), { cortex: null });
});

test('mergeCatalogs retains earlier looked-up entries across subsequent lookups', () => {
  const first = {
    checked_at: '2026-12-01T14:00:00Z',
    google: [{ model: 'vertex-google/gemini-4-neon', id: 'gemini-4-neon' }],
    anthropic: [],
  };
  const second = {
    checked_at: '2026-12-01T14:01:00Z',
    google: [{ model: 'vertex-google/gemini-3.8-flash', id: 'gemini-3.8-flash' }],
    anthropic: [{ model: 'vertex-anthropic/claude-opus-4-6', id: 'claude-opus-4-6' }],
  };
  const merged = mergeCatalogs(first, second);
  assert.deepEqual(merged.google.map((m) => m.id), ['gemini-4-neon', 'gemini-3.8-flash']);
  assert.deepEqual(merged.anthropic.map((m) => m.id), ['claude-opus-4-6']);
});
