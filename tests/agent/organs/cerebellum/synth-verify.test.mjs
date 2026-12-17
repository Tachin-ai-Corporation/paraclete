// Tests for agent/organs/cerebellum/synth-verify.mjs and handleSynthesize Decision2 cascade.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SYNTH_DECISIONS_DEFAULTS,
  buildSynthDecisionRequest,
  evaluateSynthDecisionGate,
  trySynthDecisionFastPass,
} from '../../../../agent/organs/cerebellum/synth-verify.mjs';
import { handleSynthesize } from '../../../../agent/services/brain/actions/synthesize.mjs';

function cleanAnswers() {
  return {
    criteria_met: { noul: 0.96 },
    grounded_in_evidence: { noul: 0.95 },
    caveats_honest: { noul: 0.94 },
    redflag_unverified_claim: { noul: 0.02 },
    redflag_missing_requirement: { noul: 0.03 },
  };
}

describe('buildSynthDecisionRequest & evaluateSynthDecisionGate', () => {
  it('fast-passes clean routine synthesis when all scores clear thresholds', () => {
    const req = buildSynthDecisionRequest({
      acceptCriteria: 'List calendar events for today.',
      synthesis: 'No events scheduled today.',
      established: 'cal-list returned []',
      stakes: 'routine',
    });
    assert.match(req.input, /List calendar events/);
    assert.equal(Object.keys(req.questions).length, 5);
    const gate = evaluateSynthDecisionGate(cleanAnswers(), { stakes: 'routine', attackStakesMin: 'consequential' });
    assert.equal(gate.action, 'fast_pass');
  });

  it('never fast-passes consequential or irreversible missions (attack duty)', () => {
    for (const stakes of ['consequential', 'irreversible']) {
      const gate = evaluateSynthDecisionGate(cleanAnswers(), { stakes, attackStakesMin: 'consequential' });
      assert.equal(gate.action, 'escalate');
      assert.equal(gate.reason, 'attack-duty-stakes');
    }
  });

  it('escalates on redflag_unverified_claim or low positive confidence', () => {
    const red = evaluateSynthDecisionGate({ ...cleanAnswers(), redflag_unverified_claim: { noul: 0.72 } }, { stakes: 'routine' });
    assert.equal(red.action, 'escalate');
    const low = evaluateSynthDecisionGate({ ...cleanAnswers(), criteria_met: { noul: 0.75 } }, { stakes: 'routine' });
    assert.equal(low.action, 'escalate');
    assert.equal(low.reason, 'uncertain');
  });
});

describe('trySynthDecisionFastPass & handleSynthesize integration', () => {
  it('skips full cerebellum call on routine Decision2 fast-pass and escalates on uncertainty/error', async () => {
    const fast = await trySynthDecisionFastPass({
      missionId: 'w-1',
      acceptCriteria: 'Check calendar',
      synthesis: 'Zero events today.',
      established: 'cal-list []',
      stakes: 'routine',
      decisions: { async decide() { return { ok: true, durationMs: 140, answers: cleanAnswers() }; } },
    });
    assert.equal(fast.action, 'fast_pass');

    const failOpen = await trySynthDecisionFastPass({
      missionId: 'w-2',
      acceptCriteria: 'Check calendar',
      synthesis: 'Zero events today.',
      established: 'cal-list []',
      stakes: 'routine',
      decisions: { async decide() { return { ok: false, error: '503' }; } },
      settings: SYNTH_DECISIONS_DEFAULTS,
    });
    assert.equal(failOpen.action, 'escalate');

    let cerebellumCalls = 0;
    let completed = null;
    const baseDeps = {
      completeEnvelope: async (_env, payload) => { completed = payload; },
      store: { createCT: async () => {} },
      callAgent: async () => { cerebellumCalls += 1; return { output: 'VERDICT: PASS' }; },
      decisions: { async decide() { return { ok: true, durationMs: 120, answers: cleanAnswers() }; } },
      settings: { maxIterations: 10, synthVerifyMinChars: 5, attackStakesMin: 'consequential', synthDecisions: SYNTH_DECISIONS_DEFAULTS },
      log: () => {},
    };
    const out = await handleSynthesize({
      envelope: { id: 'm1', stakes: 'routine', accept_criteria: 'Read calendar and report events cleanly.' },
      decision: { synthesis: 'I checked your calendar and found no events today.' },
      priorResults: [{ checkpoint_step: '1.1', agent: 'motor', success: true, summary: 'cal-list returned []' }],
      iteration: 2,
    }, baseDeps);
    assert.equal(out.exit, true);
    assert.equal(cerebellumCalls, 0);
    assert.equal(completed.status, 'complete');
  });
});
