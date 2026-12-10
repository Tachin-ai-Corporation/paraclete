// Tests for agent/work/parallel-safety.mjs: the deterministic safety fences governing concurrent
// task execution within a checkpoint and read-only checkpoint classification.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MAX_PARALLEL_TASKS,
  detectMutatingTaskText,
  extractDeclaredWrites,
  extractMentionedPaths,
  isCheckpointReadOnly,
  isTaskParallelSafe,
  normalizePath,
  partitionTaskBatches,
  stripNegatedProhibitions,
} from '../../../agent/work/parallel-safety.mjs';

const VALID = ['motor', 'temporal-research', 'temporal-memory'];

describe('path and text helpers', () => {
  it('normalizes relative paths consistently across slashes and casing', () => {
    assert.equal(normalizePath('./Reports\\Audit.MD/'), 'reports/audit.md');
    assert.equal(normalizePath('/notes/a.txt'), 'notes/a.txt');
    assert.equal(normalizePath(''), '');
  });

  it('extracts declared writes and backticked paths while ignoring URLs and flags', () => {
    assert.deepEqual(extractDeclaredWrites({ writes: ['./a.md', 'a.md', 'dir\\b.json'] }), ['a.md', 'dir/b.json']);
    assert.deepEqual(
      extractMentionedPaths('Read `notes/audit.md`, inspect `summary.json`, ignore `https://example.com/a.md` and `--flag`'),
      ['notes/audit.md', 'summary.json'],
    );
  });

  it('flags mutating, stateful, git-write, install, and outbound verbs while allowing read-only prose', () => {
    assert.ok(detectMutatingTaskText('Deploy the staging site to Cloud Run'));
    assert.ok(detectMutatingTaskText('Edit index.html to change the headline'));
    assert.ok(detectMutatingTaskText('Run git commit and git push'));
    assert.ok(detectMutatingTaskText('Send an email notification to the requester'));
    assert.ok(detectMutatingTaskText('Delete stale records from Firestore'));
    assert.equal(detectMutatingTaskText('Inspect Firestore tickets and list all routing rules in Gmail'), null);
    assert.equal(detectMutatingTaskText('Audit Drive runbooks and summarize support SLA policies'), null);
    assert.equal(
      detectMutatingTaskText('Audit open tickets without modifying Firestore, do not send emails, zero posts to Chat'),
      null,
    );
    assert.equal(
      detectMutatingTaskText('Inspect queue without modifying Firestore, then create a draft reply'),
      'create a draft',
    );
    assert.match(stripNegatedProhibitions('Read inbox without sending emails or creating drafts'), /^\s*Read inbox\s*$/);
  });
});

describe('isTaskParallelSafe', () => {
  const base = { agent: 'motor', task: 'Inspect the Firestore ticket schema and counts', parallel_group: 'gather', brief_part: 'p1' };
  const safeBrief = [{ id: 'p1', risk: 'none' }, { id: 'p2', risk: 'none' }];

  it('requires explicit parallel_group opt-in and passes clean read-only tasks', () => {
    assert.equal(isTaskParallelSafe({ agent: 'motor', task: 'Inspect logs' }, { validOrgans: VALID }).safe, false);
    const ok = isTaskParallelSafe(base, { briefParts: safeBrief, validOrgans: VALID });
    assert.equal(ok.safe, true);
    assert.equal(ok.group, 'gather');
  });

  it('refuses memory-scoped missions, approval gates, invalid organs, mutating brief risk, and mutating verbs', () => {
    assert.equal(isTaskParallelSafe(base, { briefParts: safeBrief, isMemoryScoped: true, validOrgans: VALID }).safe, false);
    assert.equal(isTaskParallelSafe({ ...base, step_type: 'approval_gate' }, { briefParts: safeBrief, validOrgans: VALID }).safe, false);
    assert.equal(isTaskParallelSafe({ ...base, agent: 'cortex' }, { briefParts: safeBrief, validOrgans: VALID }).safe, false);
    assert.equal(isTaskParallelSafe(base, { briefParts: [{ id: 'p1', risk: 'mutating' }], validOrgans: VALID }).safe, false);
    assert.equal(
      isTaskParallelSafe({ agent: 'motor', task: 'Inspect state', parallel_group: 'gather' }, { briefParts: [{ id: 'p1', risk: 'destructive_or_public' }], validOrgans: VALID }).safe,
      false,
      'unmapped task in a mutating brief is forced serial',
    );
    assert.equal(
      isTaskParallelSafe({ ...base, task: 'Update the config file with new values' }, { briefParts: safeBrief, validOrgans: VALID }).safe,
      false,
    );
  });
});

describe('partitionTaskBatches', () => {
  const safeBrief = [
    { id: 'p1', risk: 'none' },
    { id: 'p2', risk: 'none' },
    { id: 'p3', risk: 'none' },
    { id: 'p4', risk: 'none' },
  ];

  it('keeps tasks serial by default when parallel_group is omitted', () => {
    const tasks = [
      { agent: 'motor', task: 'Read A' },
      { agent: 'motor', task: 'Read B' },
    ];
    assert.deepEqual(partitionTaskBatches(tasks, 0, { briefParts: safeBrief, validOrgans: VALID }), [
      { parallel: false, group: null, indices: [0] },
      { parallel: false, group: null, indices: [1] },
    ]);
  });

  it('groups contiguous safe tasks sharing a parallel_group and respects maxParallel cap', () => {
    const tasks = [
      { agent: 'motor', task: 'Audit Firestore tickets', parallel_group: 'audit', brief_part: 'p1' },
      { agent: 'motor', task: 'Audit Gmail routing settings', parallel_group: 'audit', brief_part: 'p2' },
      { agent: 'motor', task: 'Audit Drive policy documents', parallel_group: 'audit', brief_part: 'p3' },
      { agent: 'temporal-research', task: 'Check public status page', parallel_group: 'audit', brief_part: 'p4' },
      { agent: 'motor', task: 'Compile the final findings into report.md', writes: ['report.md'] },
    ];
    const batches = partitionTaskBatches(tasks, 0, { briefParts: safeBrief, validOrgans: VALID, maxParallel: DEFAULT_MAX_PARALLEL_TASKS });
    assert.deepEqual(batches, [
      { parallel: true, group: 'audit', indices: [0, 1, 2] },
      { parallel: false, group: null, indices: [3] },
      { parallel: false, group: null, indices: [4] },
    ]);
  });

  it('splits on Brief depends_on edges in either direction', () => {
    const depBrief = [
      { id: 'p1', risk: 'none' },
      { id: 'p2', risk: 'none', depends_on: ['p1'] },
    ];
    const tasks = [
      { agent: 'motor', task: 'Inspect system A', parallel_group: 'g', brief_part: 'p1' },
      { agent: 'motor', task: 'Inspect system B', parallel_group: 'g', brief_part: 'p2' },
    ];
    const batches = partitionTaskBatches(tasks, 0, { briefParts: depBrief, validOrgans: VALID });
    assert.deepEqual(batches, [
      { parallel: false, group: null, indices: [0] },
      { parallel: false, group: null, indices: [1] },
    ]);
  });

  it('splits on overlapping writes, read-after-write, write-after-read, and sequential back-references', () => {
    const writeOverlap = partitionTaskBatches([
      { agent: 'motor', task: 'Inspect A', parallel_group: 'g', writes: ['notes.md'] },
      { agent: 'motor', task: 'Inspect B', parallel_group: 'g', writes: ['./notes.md'] },
    ], 0, { briefParts: safeBrief, validOrgans: VALID });
    assert.deepEqual(writeOverlap.map((b) => b.indices), [[0], [1]]);

    const readAfterWrite = partitionTaskBatches([
      { agent: 'motor', task: 'Inspect A', parallel_group: 'g', writes: ['audit-a.json'] },
      { agent: 'motor', task: 'Summarize `audit-a.json` findings', parallel_group: 'g' },
    ], 0, { briefParts: safeBrief, validOrgans: VALID });
    assert.deepEqual(readAfterWrite.map((b) => b.indices), [[0], [1]]);

    const backref = partitionTaskBatches([
      { agent: 'motor', task: 'Inspect A', parallel_group: 'g' },
      { agent: 'motor', task: 'Check tickets identified in the previous task', parallel_group: 'g' },
    ], 0, { briefParts: safeBrief, validOrgans: VALID });
    assert.deepEqual(backref.map((b) => b.indices), [[0], [1]]);
  });
});

describe('isCheckpointReadOnly', () => {
  it('returns true only when Brief parts exist, all relevant parts are risk=none, and no task mutates', () => {
    const readTasks = [
      { agent: 'motor', task: 'Audit Firestore tickets', brief_part: 'p1' },
      { agent: 'motor', task: 'Inspect Gmail routing', brief_part: 'p2' },
    ];
    assert.equal(isCheckpointReadOnly(readTasks, []), false, 'fails closed without a Brief');
    assert.equal(isCheckpointReadOnly(readTasks, [{ id: 'p1', risk: 'none' }, { id: 'p2', risk: 'none' }]), true);
    assert.equal(isCheckpointReadOnly(readTasks, [{ id: 'p1', risk: 'none' }, { id: 'p2', risk: 'mutating' }]), false);
    assert.equal(
      isCheckpointReadOnly([{ agent: 'motor', task: 'Deploy the service', brief_part: 'p1' }], [{ id: 'p1', risk: 'none' }]),
      false,
    );
    assert.equal(
      isCheckpointReadOnly(
        [{ agent: 'motor', task: 'Audit open tickets without modifying Firestore or sending emails', brief_part: 'p1' }],
        [{ id: 'p1', risk: 'none' }],
      ),
      true,
    );
  });
});
