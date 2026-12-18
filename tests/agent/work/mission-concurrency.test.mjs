// Tests for agent/work/mission-concurrency.mjs: deterministic conflict keys, exclusive
// memory consolidation barrier, and interactive slot reservation.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_INTERACTIVE_RESERVED_SLOTS,
  DEFAULT_MAX_CONCURRENT_MISSIONS,
  extractDriveIds,
  missionConflictKeys,
  selectConcurrentBatch,
  threadKeyFromEnvelope,
} from '../../../agent/work/mission-concurrency.mjs';

const env = (id, over = {}) => ({
  id,
  type: 'M',
  intent: 'decide',
  stakes: 'routine',
  project_id: 'general',
  instruction: `Do ${id}`,
  source_channel: 'dashboard',
  source_meta: { address: { channel: 'dashboard', thread: `th-${id}` }, sender: 'person@example.com' },
  ...over,
});

describe('threadKeyFromEnvelope and extractDriveIds', () => {
  it('resolves thread keys across thread_key, gchat address, and channel threads', () => {
    assert.equal(threadKeyFromEnvelope({ thread_key: 'explicit-1' }), 'explicit-1');
    assert.equal(threadKeyFromEnvelope({ source_meta: { address: { channel: 'gchat', space: 'spaces/AAA', thread: 'spaces/AAA/threads/BBB' } } }), 'gchat-spaces/AAA/threads/BBB');
    assert.equal(threadKeyFromEnvelope({ source_meta: { address: { channel: 'dashboard', thread: 't-1' } } }), 'dashboard:t-1');
    assert.equal(threadKeyFromEnvelope({}), null);
  });

  it('extracts Drive and Docs ids from metadata and instruction URLs without duplicates', () => {
    const ids = extractDriveIds({
      instruction: 'Compare https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrSt/view and https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrSt/edit and https://drive.google.com/drive/folders/2XyZ1234567890AbCdEf',
      source_meta: { drive_id: '1AbCdEfGhIjKlMnOpQrSt', file_id: '3File9876543210ZyXwVu' },
    });
    assert.deepEqual(ids.sort(), ['1AbCdEfGhIjKlMnOpQrSt', '2XyZ1234567890AbCdEf', '3File9876543210ZyXwVu']);
  });
});

describe('missionConflictKeys', () => {
  it('marks memory-scoped missions exclusive', () => {
    const res = missionConflictKeys(env('w-mem', {
      source_channel: 'scheduler',
      source_meta: { responsibility_id: 'r-memory', effect_scope: 'memory' },
    }));
    assert.deepEqual(res, { exclusive: true, keys: ['scope:memory'] });
  });

  it('serializes mutating missions on named projects, but allows general and routine lookups concurrently', () => {
    const namedMutating = missionConflictKeys(env('w-site', { project_id: 'site', intent: 'decide' }));
    assert.ok(namedMutating.keys.includes('project:site'));

    const namedLookup = missionConflictKeys(env('w-lookup', { project_id: 'site', intent: 'lookup', stakes: 'routine' }));
    assert.ok(!namedLookup.keys.includes('project:site'));

    const generalMission = missionConflictKeys(env('w-gen', { project_id: 'general', intent: 'decide' }));
    assert.ok(!generalMission.keys.includes('project:general'));
  });
});

describe('selectConcurrentBatch', () => {
  const isBg = (e) => e.source_channel === 'scheduler' || e.source_meta?.automated === true;

  it('fills up to maxConcurrent conflict-free missions while serializing same-thread and same-project work', () => {
    const candidates = [
      env('w-1', { project_id: 'site', source_meta: { address: { channel: 'dashboard', thread: 'th-A' } } }),
      env('w-2', { project_id: 'site', source_meta: { address: { channel: 'dashboard', thread: 'th-B' } } }), // conflicts on project:site
      env('w-3', { project_id: 'general', source_meta: { address: { channel: 'dashboard', thread: 'th-A' } } }), // conflicts on thread:dashboard:th-A
      env('w-4', { project_id: 'general', source_meta: { address: { channel: 'dashboard', thread: 'th-C' } } }), // eligible
      env('w-5', { project_id: 'docs', source_meta: { address: { channel: 'dashboard', thread: 'th-D' } } }), // eligible
    ];
    const picked = selectConcurrentBatch(candidates, [], { maxConcurrent: DEFAULT_MAX_CONCURRENT_MISSIONS, interactiveReservedSlots: 0 });
    assert.deepEqual(picked.map((m) => m.id), ['w-1', 'w-4', 'w-5']);
  });

  it('keeps reserved slots free for interactive human missions during background bursts', () => {
    const candidates = [
      env('w-bg-1', { source_channel: 'scheduler', source_meta: { responsibility_id: 'r-1', address: { channel: 'dashboard', thread: 't1' } } }),
      env('w-bg-2', { source_channel: 'scheduler', source_meta: { responsibility_id: 'r-2', address: { channel: 'dashboard', thread: 't2' } } }),
      env('w-bg-3', { source_channel: 'scheduler', source_meta: { responsibility_id: 'r-3', address: { channel: 'dashboard', thread: 't3' } } }),
      env('w-human', { source_channel: 'gchat', source_meta: { address: { channel: 'gchat', thread: 'th-live' } } }),
    ];
    const picked = selectConcurrentBatch(candidates, [], {
      maxConcurrent: 3,
      interactiveReservedSlots: DEFAULT_INTERACTIVE_RESERVED_SLOTS,
      isBackground: isBg,
    });
    assert.deepEqual(picked.map((m) => m.id), ['w-bg-1', 'w-bg-2', 'w-human']);
  });

  it('never starves background work when maxConcurrent is 1', () => {
    const candidates = [
      env('w-bg-1', { source_channel: 'scheduler', source_meta: { responsibility_id: 'r-1', address: { channel: 'dashboard', thread: 't1' } } }),
    ];
    const picked = selectConcurrentBatch(candidates, [], {
      maxConcurrent: 1,
      interactiveReservedSlots: 0,
      isBackground: isBg,
    });
    assert.deepEqual(picked.map((m) => m.id), ['w-bg-1']);
  });

  it('holds an exclusive barrier for memory-scoped consolidation missions', () => {
    const mem = env('w-mem', { source_meta: { effect_scope: 'memory', responsibility_id: 'r-mem' } });
    const regular = env('w-reg');

    // Busy slot prevents exclusive mission from starting alongside active work.
    const active = [{ id: 'w-busy', exclusive: false, background: false, keys: ['thread:dashboard:th-busy'] }];
    assert.deepEqual(selectConcurrentBatch([mem, regular], active).map((m) => m.id), ['w-reg']);

    // When idle, exclusive mission runs alone and nothing else joins the batch.
    assert.deepEqual(selectConcurrentBatch([mem, regular], []).map((m) => m.id), ['w-mem']);

    // While exclusive mission is active, nothing else can start.
    const memActive = [{ id: 'w-mem', exclusive: true, background: true, keys: ['scope:memory'] }];
    assert.deepEqual(selectConcurrentBatch([regular], memActive), []);
  });
});
