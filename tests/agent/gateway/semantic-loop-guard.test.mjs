// Tests for agent/gateway/semantic-loop-guard.mjs: cadence checks, nudge-before-terminate
// escalation, goal drift & sufficient-evidence signals, and fail-open behavior on errors.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SEMANTIC_GUARD,
  buildSemanticLoopRequest,
  createSemanticLoopGuard,
  evaluateSemanticLoop,
} from '../../../agent/gateway/semantic-loop-guard.mjs';

describe('buildSemanticLoopRequest & evaluateSemanticLoop', () => {
  it('formats rolling tool window and distinguishes ok, nudge, and terminate states', () => {
    const req = buildSemanticLoopRequest({
      goal: 'Find the Q4 NDA PDF link in Drive',
      toolCalls: Array.from({ length: 10 }, (_, i) => ({ toolName: 'driveFind', args: { q: `query_${i}` }, result: 'Found 0 files' })),
      step: 8,
    });
    assert.match(req.input, /Task Goal \(at step 8\)/);
    assert.match(req.input, /last 8 of 10/);
    assert.ok(req.questions.making_forward_progress);
    assert.ok(req.questions.repeating_failed_strategy);
    assert.ok(req.questions.has_sufficient_evidence);
    assert.ok(req.questions.drifted_off_task);

    const ok = evaluateSemanticLoop({
      making_forward_progress: { noul: 0.91 },
      repeating_failed_strategy: { noul: 0.05 },
      has_sufficient_evidence: { noul: 0.1 },
      drifted_off_task: { noul: 0.02 },
    });
    assert.equal(ok.action, 'ok');

    const nudgeRepeat = evaluateSemanticLoop({
      making_forward_progress: { noul: 0.12 },
      repeating_failed_strategy: { noul: 0.92 },
      has_sufficient_evidence: { noul: 0.05 },
      drifted_off_task: { noul: 0.05 },
    }, { alreadyNudged: false });
    assert.equal(nudgeRepeat.action, 'nudge');
    assert.equal(nudgeRepeat.reason, 'repeating-failed-strategy');
    assert.match(nudgeRepeat.message, /\[SEMANTIC LOOP WARNING\]/);

    const nudgeSufficient = evaluateSemanticLoop({
      making_forward_progress: { noul: 0.25 },
      repeating_failed_strategy: { noul: 0.2 },
      has_sufficient_evidence: { noul: 0.95 },
      drifted_off_task: { noul: 0.03 },
    }, { alreadyNudged: false });
    assert.equal(nudgeSufficient.action, 'nudge');
    assert.equal(nudgeSufficient.reason, 'sufficient-evidence');
    assert.match(nudgeSufficient.message, /\[SYNTHESIZE NOW\]/);

    const term = evaluateSemanticLoop({
      making_forward_progress: { noul: 0.04 },
      repeating_failed_strategy: { noul: 0.97 },
      has_sufficient_evidence: { noul: 0.05 },
      drifted_off_task: { noul: 0.05 },
    }, { alreadyNudged: true });
    assert.equal(term.action, 'terminate');
    assert.match(term.message, /\[SEMANTIC LOOP DETECTED\]/);
  });
});

describe('createSemanticLoopGuard', () => {
  it('checks only every checkEvery steps, nudges once, terminates on sustained stall, and fails open', async () => {
    let calls = 0;
    let mode = 'stall';
    const guard = createSemanticLoopGuard({
      settings: DEFAULT_SEMANTIC_GUARD,
      logger: () => {},
      decisions: {
        async decide() {
          calls += 1;
          if (mode === 'error') return { ok: false, error: 'timeout' };
          return {
            ok: true, durationMs: 120,
            answers: {
              making_forward_progress: { noul: 0.05 },
              repeating_failed_strategy: { noul: 0.97 },
              has_sufficient_evidence: { noul: 0.05 },
              drifted_off_task: { noul: 0.05 },
            },
          };
        },
      },
    });
    const tc = [{ toolName: 'grep', args: {}, result: 'no match' }];
    assert.equal((await guard.check({ goal: 'x', toolCalls: tc, step: 2 })).action, 'ok');
    assert.equal(calls, 0);

    const v4 = await guard.check({ goal: 'x', toolCalls: tc, step: 4 });
    assert.equal(calls, 1);
    assert.equal(v4.action, 'nudge');
    assert.equal(guard.terminated, false);

    const v8 = await guard.check({ goal: 'x', toolCalls: tc, step: 8 });
    assert.equal(calls, 2);
    assert.equal(v8.action, 'terminate');
    assert.equal(guard.terminated, true);

    mode = 'error';
    const errGuard = createSemanticLoopGuard({ decisions: { async decide() { throw new Error('boom'); } }, logger: () => {} });
    assert.equal((await errGuard.check({ goal: 'x', toolCalls: tc, step: 4 })).action, 'ok');
  });
});
