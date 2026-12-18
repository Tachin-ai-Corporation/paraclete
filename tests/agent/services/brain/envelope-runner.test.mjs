// Tests for agent/services/brain/envelope-runner.mjs, through a whole brain against fakes: which
// mission runs next, a cancel honored at the next decision, errors retried and then failed (a storage
// or gateway outage is not a verdict), an approval that could not be raised retried, the decide loop's
// guards and nudges, results fetched by ref, a session reopened after a miss, capabilities refreshed at
// a mission boundary, and effort applied to every organ.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { COLLECTIONS } from '../../../../agent/storage/collections.mjs';
import { loadContracts } from '../../../../config/contracts.mjs';
import { automatedCoalesceKey, resumeContext } from '../../../../agent/services/brain/envelope-runner.mjs';
import { approvalResolution } from '../../../../agent/work/approvals.mjs';
import { firestoreEncode } from '../../../../agent/storage/firestore.mjs';
import { startBrain, writeIntake, drainRunner, organScript, toolLog, verdict, eventually, START } from './harness.mjs';

const at = new Date(START).toISOString();
const missionDoc = (id, status, over = {}) => ({
  id, type: 'M', parent_id: null, status, intent: 'decide', title: `Mission ${id}`, instruction: `Do ${id}`, accept_criteria: null,
  context_summary: null, output: null, children: [], context_forward: null, error: null, source_channel: 'dashboard',
  source_meta: { address: { channel: 'dashboard', thread: 'th-1' }, sender: 'person@example.com' }, project_id: 'general',
  created_at: at, started_at: status === 'queued' ? null : at, completed_at: null, updated_at: at, iteration: 0,
  memory_context: { recalled: 'Nothing relevant.' }, delivery_status: 'internal', ...over,
});
const decides = (t) => t.gateway.of('cortex').filter((x) => x.user.includes('"mode":"decide"'));

test('the context a resumed plan hands the cortex says what happened, with each result at the preview budget', () => {
  const rows = [{ step: '1.1', agent: 'motor', success: true, result: `Deployed. ${'x'.repeat(2000)} HTTP 200 from production` }];
  const done = resumeContext(rows, false, 3000);
  assert.match(done, /^\[CHECKPOINT PLAN RESULTS — every step COMPLETED on resume; SYNTHESIZE the deliverable[\s\S]*Do NOT re-plan or re-request an approval already granted/);
  assert.match(done, /HTTP 200 from production/, 'the outcome is not cut away');
  assert.match(resumeContext(rows, true, 3000), /a step FAILED on resume; use synthesize_with_failure or needs_input/);
});

test('a mission ready to continue runs before a queued one; a held one and one waiting on a dependency do not run', async () => {
  const t = await startBrain();
  try {
    await t.brain.init();
    await t.db.write(`${COLLECTIONS.work}/w-queued-old`, missionDoc('w-queued-old', 'queued', { created_at: '2026-10-17T10:00:00.000Z' }));
    await t.db.write(`${COLLECTIONS.work}/w-queued-new`, missionDoc('w-queued-new', 'queued', { created_at: '2026-10-17T11:00:00.000Z' }));
    await t.db.write(`${COLLECTIONS.work}/w-blocked-dep`, missionDoc('w-blocked-dep', 'queued', { created_at: '2026-10-17T09:00:00.000Z', depends_on: ['w-queued-new'] }));
    await t.db.write(`${COLLECTIONS.work}/w-resumed`, missionDoc('w-resumed', 'active', { context_forward: 'Q3' }));
    await t.db.write(`${COLLECTIONS.work}/w-held`, missionDoc('w-held', 'active', { claimed_by: 'claim-live', claimed_at_ms: START }));
    const ran = await drainRunner(t.brain, 3);
    assert.deepEqual(ran, ['w-resumed', 'w-queued-old', 'w-queued-new']);
    assert.equal((await t.read(`${COLLECTIONS.work}/w-held`)).status, 'active', 'never two processors on one mission');
    await drainRunner(t.brain, 1);
    assert.equal((await t.read(`${COLLECTIONS.work}/w-blocked-dep`)).status, 'complete', 'its dependency done, it runs');
  } finally {
    await t.stop();
  }
});

test('a cancel for the running mission stops it at its next decision, with its children', async () => {
  const t = await startBrain();
  try {
    await t.brain.init();
    await t.db.write(`${COLLECTIONS.work}/w-1`, missionDoc('w-1', 'queued', { children: ['w-c'] }));
    await t.db.write(`${COLLECTIONS.work}/w-c`, { ...missionDoc('w-c', 'active'), type: 'C', parent_id: 'w-1' });
    t.brain.parts.runner.requestCancel('w-1', 'the person said stop');
    await drainRunner(t.brain);
    const m = await t.read(`${COLLECTIONS.work}/w-1`);
    assert.deepEqual([m.status, m.cancelled_reason], ['cancelled', 'the person said stop']);
    assert.equal((await t.read(`${COLLECTIONS.work}/w-c`)).status, 'cancelled');
    assert.equal(decides(t).length, 0, 'no decision was made after the cancel');
    const note = (await t.work()).find((w) => w.intent === 'notification');
    assert.match(note.output, /Cancelled mission: "Mission w-1"/);
  } finally {
    await t.stop();
  }
});

test('a gateway that cannot answer is retried later, not a verdict; an error that persists fails the mission with its reason', async () => {
  const t = await startBrain({ respond: organScript({ respond: (turn) => (turn.user.includes('"mode":"decide"') ? { status: 500, error: 'both models failed' } : undefined) }) });
  try {
    await t.brain.init();
    await t.db.write(`${COLLECTIONS.work}/w-1`, missionDoc('w-1', 'queued'));
    await drainRunner(t.brain, 1);
    let m = await t.read(`${COLLECTIONS.work}/w-1`);
    assert.deepEqual([m.status, m.claimed_by], ['active', null], 'still active, released for another try');
    assert.deepEqual(await drainRunner(t.brain), [], 'not before the retry delay');
    t.advance(61_000);
    await drainRunner(t.brain, 1);
    t.advance(61_000);
    await drainRunner(t.brain, 1);
    m = await t.read(`${COLLECTIONS.work}/w-1`);
    assert.equal(m.status, 'failed');
    assert.match(m.output, /hit the same error 3 times[\s\S]*the cortex could not be reached: HTTP 500/);
  } finally {
    await t.stop();
  }
});

test('an approval gate that could not be written is retried later from the saved plan, never failed', async () => {
  const gated = { action: 'checkpoint_plan', checkpoints: [{ instruction: 'Ship', accept_criteria: 'shipped', tasks: [
    { agent: 'motor', task: 'Approve shipping', step_type: 'approval_gate' }, { agent: 'motor', task: 'Ship it' },
  ] }] };
  const t = await startBrain({ respond: organScript({ decisions: [gated] }) });
  try {
    await t.brain.init();
    const create = t.brain.parts.approvals.create;
    t.brain.parts.approvals.create = async () => false;
    await t.db.write(`${COLLECTIONS.work}/w-1`, missionDoc('w-1', 'queued'));
    await drainRunner(t.brain, 1);
    let m = await t.read(`${COLLECTIONS.work}/w-1`);
    assert.equal(m.status, 'active');
    assert.equal(m._cp_progress.checkpointIndex, 0);
    assert.equal((await t.docs(COLLECTIONS.approvals)).length, 0);
    t.brain.parts.approvals.create = create;
    t.advance(61_000);
    await drainRunner(t.brain, 1);
    m = await t.read(`${COLLECTIONS.work}/w-1`);
    assert.equal(m.status, 'awaiting_approval', 'the second attempt raised the gate from the saved plan');
    assert.equal(decides(t).length, 1, 'no new plan was made for the retry');
  } finally {
    await t.stop();
  }
});

test('after an approval, the task after the gate and the verifier see who approved it', async () => {
  const gated = { action: 'checkpoint_plan', checkpoints: [{ instruction: 'Ship', accept_criteria: 'shipped, with approval', tasks: [
    { agent: 'motor', task: 'Approve shipping', step_type: 'approval_gate' }, { agent: 'motor', task: 'Ship it' },
  ] }] };
  const t = await startBrain({ respond: organScript({ decisions: [gated] }) });
  try {
    await t.brain.init();
    await t.db.write(`${COLLECTIONS.work}/w-1`, missionDoc('w-1', 'queued'));
    await drainRunner(t.brain, 1);
    assert.equal((await t.read(`${COLLECTIONS.work}/w-1`)).status, 'awaiting_approval');
    const [gate] = await t.docs(COLLECTIONS.approvals);

    // Decided the way the dashboard decides: only the fields approvalResolution() returns.
    const fields = approvalResolution({ decision: 'approved', resolvedBy: 'admin@example.com', reason: 'go ahead', now: '2026-10-17T12:05:00.000Z' });
    await t.db.patch(`${COLLECTIONS.approvals}/${gate.id}`, Object.keys(fields), firestoreEncode(fields), { strict: true });
    await t.brain.parts.approvals.checkPending();
    await drainRunner(t.brain, 1);

    const approved = /\[APPROVED\] A person approved this gate by admin@example\.com at 2026-10-17T12:05:00\.000Z \(approval apr-[^)]+\)\. Their reason: "go ahead"/;
    const ship = t.gateway.of('motor').find((turn) => turn.user.includes('Ship it'));
    assert.ok(ship, 'the task after the gate ran');
    assert.match(ship.user, approved, 'the task after the gate is told it was approved');
    const judged = t.gateway.of('cerebellum').at(-1);
    assert.match(judged.user, approved, 'the verifier sees the approval as evidence');
    assert.equal((await t.read(`${COLLECTIONS.work}/w-1`)).status, 'complete');
  } finally {
    await t.stop();
  }
});

test('a reply that cannot be read is asked again; an unknown move is named and the legal ones listed', async () => {
  const c = structuredClone(loadContracts());
  c.session.enabled = false;
  const t = await startBrain({ contracts: c, respond: organScript({ decisions: ['I think we should plan', { action: 'retask' }, { action: 'synthesize', synthesis: 'Done.' }] }) });
  try {
    await t.brain.init();
    await t.db.write(`${COLLECTIONS.work}/w-1`, missionDoc('w-1', 'queued'));
    await drainRunner(t.brain);
    assert.equal((await t.read(`${COLLECTIONS.work}/w-1`)).status, 'complete');
    const d = decides(t);
    assert.match(d[1].user, /could not be parsed as JSON/);
    assert.match(d[2].user, /Invalid action \\"retask\\"\. Valid actions: checkpoint_plan, synthesize, synthesize_with_failure, needs_input, blocked, status_update, wait, trigger_responsibility/);
  } finally {
    await t.stop();
  }
});

test('a mission that reaches its decision limit fails, saying so', async () => {
  const c = structuredClone(loadContracts());
  c.brain.max_iterations = 3;
  const t = await startBrain({ contracts: c, respond: organScript({ decisions: Array(5).fill({ action: 'status_update', message: 'still going' }) }) });
  try {
    await t.brain.init();
    await t.db.write(`${COLLECTIONS.work}/w-1`, missionDoc('w-1', 'queued'));
    await drainRunner(t.brain);
    const m = await t.read(`${COLLECTIONS.work}/w-1`);
    assert.equal(m.status, 'failed');
    assert.match(m.output, /limit of 3 decisions/);
  } finally {
    await t.stop();
  }
});

test('a result the cortex asks for by ref comes back in full before it decides again', async () => {
  const t = await startBrain({ respond: organScript({ decisions: [{ action: 'synthesize', request_context: ['tool_results/tr-9'] }, { action: 'synthesize', synthesis: 'The list has 40 rows.' }] }) });
  try {
    await t.brain.init();
    await t.db.write(`${COLLECTIONS.toolResults}/tr-9`, { result: 'ROW-1 ... ROW-40' });
    await t.db.write(`${COLLECTIONS.work}/w-1`, missionDoc('w-1', 'queued'));
    await drainRunner(t.brain);
    assert.equal((await t.read(`${COLLECTIONS.work}/w-1`)).status, 'complete');
    assert.match(decides(t)[1].user, /FULL CONTENT ref=tool_results\/tr-9.*ROW-1 \.\.\. ROW-40/);
    assert.deepEqual((await t.read(`${COLLECTIONS.work}/w-1`))._hydrated_refs, ['tool_results/tr-9']);
  } finally {
    await t.stop();
  }
});

test('a synthesis the verifier failed cannot be repeated: the move is turned into an honest failure', async () => {
  const t = await startBrain({
    respond: organScript({
      decisions: [
        { action: 'checkpoint_plan', goal: 'Write the report' },
        { action: 'synthesize', synthesis: 'Everything reconciled.' },
        { action: 'synthesize', synthesis: 'Everything reconciled, really.' },
      ],
      verify: (turn) => (turn.user.includes('mission synthesis') ? verdict(false, { reasoning: 'nothing shows the reconciliation' }) : verdict(true)),
    }),
  });
  try {
    await t.brain.init();
    await t.db.write(`${COLLECTIONS.work}/w-1`, missionDoc('w-1', 'queued', { accept_criteria: 'The report reconciles revenue and costs' }));
    await drainRunner(t.brain);
    const m = await t.read(`${COLLECTIONS.work}/w-1`);
    assert.equal(m._swf_state, 'unblock_attempted', 'the repeated synthesize was forced to synthesize_with_failure, which checked once before accepting');
    assert.equal(m.status, 'blocked',
      'the verifier rejected the answer and nothing new was tried after the check: it is never delivered as complete');
    const synthesisChecks = t.gateway.of('cerebellum').filter((x) => x.user.includes('mission synthesis')).length;
    assert.ok(synthesisChecks <= 3, `a judged answer is not re-verified in a loop (${synthesisChecks} checks)`);
  } finally {
    await t.stop();
  }
});

test('a self-unblock check allows one checkpoint_plan attempt to recover, and blocks only if a second plan stalls', async () => {
  let motorCalls = 0;
  const t = await startBrain({
    respond: organScript({
      decisions: [
        { action: 'checkpoint_plan', goal: 'Gather evidence' },
        { action: 'synthesize_with_failure', failure_summary: 'First pass failed', synthesis: 'Partial findings' },
        { action: 'checkpoint_plan', goal: 'Finish report from gathered evidence' },
        { action: 'synthesize', synthesis: 'Recovered and completed.' },
      ],
      task: () => {
        motorCalls++;
        if (motorCalls === 1) return '## Step 1\n### Status\nFAILURE\nTimed out before writing report.';
        return `## Step 1\n### Status\nSUCCESS\nWrote investigation-report.md.${toolLog(['[TOOL] writeFile({"path":"investigation-report.md"}) → wrote 500 bytes'])}`;
      },
      verify: (turn) => {
        if (turn.user.includes('mission synthesis')) return verdict(true);
        return motorCalls === 1 ? verdict(false, { reasoning: 'missing report' }) : verdict(true);
      },
    }),
  });
  try {
    await t.brain.init();
    await t.db.write(`${COLLECTIONS.work}/w-unblock`, missionDoc('w-unblock', 'queued'));
    await drainRunner(t.brain);
    const m = await t.read(`${COLLECTIONS.work}/w-unblock`);
    assert.equal(m._swf_state, 'unblock_attempted');
    assert.equal(m.status, 'complete', 'one self-unblock checkpoint_plan succeeded and completed the mission');
    assert.ok(motorCalls >= 2, 'motor ran the self-unblock checkpoint_plan');
  } finally {
    await t.stop();
  }
});

test('a session the gateway lost is reopened with the full context in the same turn', async () => {
  let t;
  t = await startBrain({
    respond: organScript({
      decisions: [{ action: 'status_update', message: 'starting' }, { action: 'status_update', message: 'midway' }, { action: 'status_update', message: 'again' }, { action: 'synthesize', synthesis: 'Done.' }],
      respond: (turn) => { if (turn.user.includes('midway')) t.gateway.sessions.clear(); return undefined; },
    }),
  });
  try {
    await t.brain.init();
    await t.db.write(`${COLLECTIONS.work}/w-1`, missionDoc('w-1', 'queued'));
    await drainRunner(t.brain);
    assert.equal((await t.read(`${COLLECTIONS.work}/w-1`)).status, 'complete');
    const ops = t.gateway.turns.filter((x) => x.organ === 'cortex' && x.session).map((x) => (x.miss ? `miss:${x.miss}` : x.session.op));
    assert.deepEqual(ops, ['open', 'continue', 'continue', 'miss:absent', 'open']);
    assert.equal((await t.read(`${COLLECTIONS.work}/w-1`))._session.generation, 2);
  } finally {
    await t.stop();
  }
});

test('a skill the agent wrote is in the next mission\'s capability map', async () => {
  const t = await startBrain();
  try {
    await t.brain.init();
    const dir = join(t.runtime.paths.data.skills, 'invoice-filing');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'skill.json'), JSON.stringify({ id: 'invoice-filing', name: 'Invoice Filing', when_to_use: 'Filing invoices into the ledger', organs: ['motor'] }));
    await t.db.write(`${COLLECTIONS.work}/w-1`, missionDoc('w-1', 'queued'));
    await drainRunner(t.brain);
    assert.match(decides(t)[0].user, /Invoice Filing — Filing invoices into the ledger/);
  } finally {
    await t.stop();
  }
});

test('effort, every instance\'s admin setting, warms every organ the brain calls', async () => {
  const t = await startBrain({ respond: organScript({ decisions: [{ action: 'checkpoint_plan', goal: 'x' }] }) });
  try {
    await t.db.write(`${COLLECTIONS.config}/settings`, { effort: 'high' });
    await t.brain.init();
    await t.brain.tickIntake();
    assert.equal(t.brain.effort.level, 'high');
    await t.db.write(`${COLLECTIONS.work}/w-1`, missionDoc('w-1', 'queued'));
    await drainRunner(t.brain);
    const temp = (organ) => t.gateway.of(organ)[0].body.temperature;
    assert.ok(Math.abs(temp('cortex') - 0.56) < 1e-9);
    assert.ok(Math.abs(temp('motor') - 0.42) < 1e-9);
    assert.ok(Math.abs(temp('cerebellum') - 0.14) < 1e-9);
  } finally {
    await t.stop();
  }
});

test('an approved mission whose paused plan is gone decides again instead of stranding', async () => {
  const t = await startBrain({ respond: organScript({ decisions: [{ action: 'synthesize', synthesis: 'Picked up where it stood.' }] }) });
  try {
    await t.brain.init();
    await t.db.write(`${COLLECTIONS.work}/w-1`, missionDoc('w-1', 'active', { source_meta: { address: { channel: 'dashboard', thread: 'th-1' }, paused_approval_id: 'apr-1' } }));
    await drainRunner(t.brain);
    const m = await t.read(`${COLLECTIONS.work}/w-1`);
    assert.equal(m.status, 'complete');
    assert.equal(m.source_meta.paused_approval_id, undefined);
  } finally {
    await t.stop();
  }
});

test('startup recovery queues a responsibility\'s mission a restart left pending', async () => {
  const t = await startBrain();
  try {
    await t.db.write(`${COLLECTIONS.work}/w-r`, { ...missionDoc('w-r', 'pending'), parent_id: 'w-req', source_meta: { responsibility_id: 'r-git-gc' } });
    await t.db.write(`${COLLECTIONS.work}/w-dep`, { ...missionDoc('w-dep', 'pending'), parent_id: 'w-req', source_meta: { responsibility_id: 'r-x' }, depends_on: ['w-other'] });
    await t.brain.init();
    assert.equal((await t.read(`${COLLECTIONS.work}/w-r`)).status, 'queued');
    assert.equal((await t.read(`${COLLECTIONS.work}/w-dep`)).status, 'pending', 'one waiting on a dependency is left to it');
  } finally {
    await t.stop();
  }
});

test('the motor\'s tool record survives into the next decision as a packet with its ref', async () => {
  const t = await startBrain({
    respond: organScript({
      decisions: [{ action: 'checkpoint_plan', goal: 'List the files' }],
      task: () => `Listed 3 files: a.txt, b.txt, c.txt.${toolLog(['[TOOL] runCommand({"command":"ls"}) → a.txt b.txt c.txt'])}`,
    }),
  });
  try {
    await t.brain.init();
    await writeIntake(t.db, { text: 'List the files' });
    await t.brain.tickIntake();
    await drainRunner(t.brain);
    const second = decides(t)[1].user;
    assert.match(second, /"checkpoint_step":"1\.1"/);
    assert.match(second, /"ref":"w-/);
    assert.match(second, /PASSED verification/);
  } finally {
    await t.stop();
  }
});

test('interactive human queued missions run ahead of older background/automated missions', async () => {
  const t = await startBrain();
  try {
    await t.brain.init();
    await t.db.write(`${COLLECTIONS.work}/w-bg-1`, missionDoc('w-bg-1', 'queued', {
      created_at: '2026-10-17T09:00:00.000Z',
      source_meta: { sender: 'webhook-system', address: { channel: 'dashboard', thread: 'bg-1' } },
    }));
    await t.db.write(`${COLLECTIONS.work}/w-bg-2`, missionDoc('w-bg-2', 'queued', {
      created_at: '2026-10-17T09:05:00.000Z',
      source_meta: { responsibility_id: 'r-daily', sender: 'scheduler' },
    }));
    await t.db.write(`${COLLECTIONS.work}/w-human`, missionDoc('w-human', 'queued', {
      created_at: '2026-10-17T11:00:00.000Z',
      source_channel: 'gchat',
      source_meta: { sender: 'person@example.com', address: { channel: 'gchat', space: 'spaces/A' } },
    }));
    const ran = await drainRunner(t.brain, 3);
    assert.deepEqual(ran, ['w-human', 'w-bg-1', 'w-bg-2']);
  } finally {
    await t.stop();
  }
});

test('a routine read-only lookup (intent: lookup) skips prefrontal analyze and dispatches directly', async () => {
  const t = await startBrain({
    respond: organScript({
      decisions: [{
        action: 'checkpoint_plan',
        checkpoints: [{ instruction: 'Check inbox', accept_criteria: 'Checked', tasks: [{ agent: 'motor', task: 'Search inbox' }] }],
      }],
    }),
  });
  try {
    await t.brain.init();
    await t.db.write(`${COLLECTIONS.work}/w-lookup`, missionDoc('w-lookup', 'queued', {
      intent: 'lookup',
      stakes: 'routine',
      instruction: 'Check whether an email with subject X is visible',
    }));
    await drainRunner(t.brain, 1);
    assert.equal((await t.read(`${COLLECTIONS.work}/w-lookup`)).status, 'complete');
    assert.equal(t.gateway.of('prefrontal').length, 0, 'prefrontal analyze skipped for routine lookup');
    assert.equal(t.gateway.of('motor').length, 1);
  } finally {
    await t.stop();
  }
});

test('a memory-scoped mission skips prefrontal analyze and runs consolidation on strong tier without committing project artifacts', async () => {
  const t = await startBrain({
    respond: organScript({
      decisions: [{ action: 'checkpoint_plan', goal: 'Run nightly memory consolidation' }],
      task: () => 'Consolidated MEMORY.md and wrote consolidation_report.md.',
    }),
  });
  try {
    await t.brain.init();
    await t.db.write(`${COLLECTIONS.work}/w-mem-run`, missionDoc('w-mem-run', 'queued', {
      project_id: 'general',
      instruction: 'Run nightly memory consolidation',
      source_channel: 'scheduler',
      source_meta: { responsibility_id: 'r-memory-consolidation', effect_scope: 'memory', process_ref: 'p-memory-consolidate' },
    }));
    await drainRunner(t.brain, 1);
    const doneDoc = await t.read(`${COLLECTIONS.work}/w-mem-run`);
    assert.equal(doneDoc.status, 'complete');
    assert.equal(t.gateway.of('prefrontal').length, 0, 'prefrontal analyze skipped for memory-scoped mission');
    assert.equal(t.gateway.of('temporal-memory').length, 1);
    assert.equal(t.gateway.of('temporal-memory')[0].body.tier, 'strong');
  } finally {
    await t.stop();
  }
});

test('queued duplicate automated wakeups coalesce to the newest mission, cancelling older copies before execution', async () => {
  assert.equal(automatedCoalesceKey({ source_meta: { automated: false }, instruction: 'Run X' }), null);
  assert.equal(
    automatedCoalesceKey({ source_meta: { automated: true, sender: 'kb-system', drive_id: 'drv_1' }, instruction: 'Check' }),
    'auto:kb-system:drive:drv_1',
  );

  const t = await startBrain();
  try {
    await t.brain.init();
    await t.db.write(`${COLLECTIONS.work}/w-dup-1`, missionDoc('w-dup-1', 'queued', {
      title: 'KB-SUB-101: Laptop Inventory',
      instruction: 'KB-SUB-101: Laptop Inventory\nInspect drive',
      created_at: '2026-10-17T10:00:00.000Z',
      source_channel: 'dashboard',
      source_meta: { automated: true, sender: 'knowledge-desk-system', address: { channel: 'dashboard', thread: 'th-dup' } },
    }));
    await t.db.write(`${COLLECTIONS.work}/w-dup-2`, missionDoc('w-dup-2', 'queued', {
      title: 'KB-SUB-102: Laptop Inventory',
      instruction: 'KB-SUB-102: Laptop Inventory\nInspect drive',
      created_at: '2026-10-17T10:15:00.000Z',
      source_channel: 'dashboard',
      source_meta: { automated: true, sender: 'knowledge-desk-system', address: { channel: 'dashboard', thread: 'th-dup' } },
    }));
    await t.db.write(`${COLLECTIONS.work}/w-dup-3`, missionDoc('w-dup-3', 'queued', {
      title: 'KB-SUB-103: Laptop Inventory',
      instruction: 'KB-SUB-103: Laptop Inventory\nInspect drive',
      created_at: '2026-10-17T10:30:00.000Z',
      source_channel: 'dashboard',
      source_meta: { automated: true, sender: 'knowledge-desk-system', address: { channel: 'dashboard', thread: 'th-dup' } },
    }));

    const ran = await drainRunner(t.brain, 5);
    assert.deepEqual(ran, ['w-dup-3']);
    assert.equal((await t.read(`${COLLECTIONS.work}/w-dup-1`)).status, 'cancelled');
    assert.equal((await t.read(`${COLLECTIONS.work}/w-dup-2`)).status, 'cancelled');
    assert.equal((await t.read(`${COLLECTIONS.work}/w-dup-3`)).status, 'complete');
  } finally {
    await t.stop();
  }
});

test('dispatch() runs conflict-free missions concurrently, serializes shared threads/projects, and reserves interactive slots', async () => {
  const inFlight = new Set();
  const overlapped = [];
  const gates = new Map();
  let t;
  t = await startBrain({
    respond: organScript({
      respond: async (turn) => {
        if (turn.organ === 'cortex' && turn.user.includes('"mode":"decide"')) {
          const m = turn.user.match(/"id":"(w-[^"]+)"/);
          const id = m?.[1];
          if (id) {
            inFlight.add(id);
            if (inFlight.size > 1) overlapped.push([...inFlight].sort());
            if (gates.has(id)) await gates.get(id).promise;
            inFlight.delete(id);
          }
          return JSON.stringify({ action: 'synthesize', synthesis: `Done ${id || ''}`.trim() });
        }
        return undefined;
      },
    }),
  });
  const defer = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };
  try {
    await t.brain.init();
    gates.set('w-bg-1', defer());
    gates.set('w-bg-2', defer());
    gates.set('w-bg-3', defer());
    gates.set('w-human-slow', defer());
    gates.set('w-same-thread', defer());

    await t.db.write(`${COLLECTIONS.work}/w-human-slow`, missionDoc('w-human-slow', 'queued', {
      created_at: '2026-10-17T09:00:00.000Z',
      source_channel: 'gchat',
      source_meta: { sender: 'alice@example.com', address: { channel: 'gchat', thread: 'th-alpha' } },
    }));
    await t.db.write(`${COLLECTIONS.work}/w-same-thread`, missionDoc('w-same-thread', 'queued', {
      created_at: '2026-10-17T09:01:00.000Z',
      source_channel: 'gchat',
      source_meta: { sender: 'alice@example.com', address: { channel: 'gchat', thread: 'th-alpha' } },
    }));
    await t.db.write(`${COLLECTIONS.work}/w-bg-1`, missionDoc('w-bg-1', 'queued', {
      created_at: '2026-10-17T09:02:00.000Z',
      source_channel: 'scheduler',
      source_meta: { responsibility_id: 'r-1', address: { channel: 'dashboard', thread: 'th-b1' } },
    }));
    await t.db.write(`${COLLECTIONS.work}/w-bg-2`, missionDoc('w-bg-2', 'queued', {
      created_at: '2026-10-17T09:03:00.000Z',
      source_channel: 'scheduler',
      source_meta: { responsibility_id: 'r-2', address: { channel: 'dashboard', thread: 'th-b2' } },
    }));
    await t.db.write(`${COLLECTIONS.work}/w-bg-3`, missionDoc('w-bg-3', 'queued', {
      created_at: '2026-10-17T09:04:00.000Z',
      source_channel: 'scheduler',
      source_meta: { responsibility_id: 'r-3', address: { channel: 'dashboard', thread: 'th-b3' } },
    }));

    // Slot 1 goes to w-human-slow; w-same-thread shares thread th-alpha so it must serialize;
    // w-bg-1 and w-bg-2 fill the remaining 2 slots, while w-bg-3 yields to interactive reservation rules once bg=2.
    const batch1 = await t.brain.parts.runner.dispatch();
    assert.deepEqual(batch1, ['w-human-slow', 'w-bg-1', 'w-bg-2']);
    assert.equal(t.brain.parts.runner.isMissionActive('w-bg-1'), true);
    assert.equal(t.brain.parts.runner.state().active_missions.length, 3);
    assert.equal(t.brain.parts.runner.state().max_concurrent, 3);

    await eventually(() => overlapped.length > 0, 5000);
    assert.ok(overlapped.length > 0, 'multiple independent missions executed simultaneously');

    // Cancel one concurrently active mission directly via runner API.
    t.brain.parts.runner.requestCancel('w-bg-2', 'stop concurrent test');

    // Release batch1 and wait for drain.
    gates.get('w-bg-1').resolve();
    gates.get('w-bg-2').resolve();
    gates.get('w-human-slow').resolve();
    await t.brain.parts.runner.drain();

    assert.equal((await t.read(`${COLLECTIONS.work}/w-human-slow`)).status, 'complete');
    assert.equal((await t.read(`${COLLECTIONS.work}/w-bg-1`)).status, 'complete');
    assert.equal((await t.read(`${COLLECTIONS.work}/w-same-thread`)).status, 'queued', 'same-thread mission waited while th-alpha was active');

    // Now the serialized same-thread mission and third background mission run in the next dispatch.
    const batch2 = await t.brain.parts.runner.dispatch();
    assert.deepEqual(batch2, ['w-same-thread', 'w-bg-3']);
    gates.get('w-same-thread').resolve();
    gates.get('w-bg-3').resolve();
    await t.brain.parts.runner.drain();
    assert.equal((await t.read(`${COLLECTIONS.work}/w-same-thread`)).status, 'complete');
    assert.equal((await t.read(`${COLLECTIONS.work}/w-bg-3`)).status, 'complete');
  } finally {
    await t.stop();
  }
});
