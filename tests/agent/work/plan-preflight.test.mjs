// Tests for agent/work/plan-preflight.mjs: semantic approval firewall, routine motor fast-tiering,
// parallel conflict serialization, split back-reference detection, and semantic playbook matching.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAN_PREFLIGHT_DEFAULTS,
  buildPlanPreflightRequest,
  evaluatePlanPreflight,
  runPlanPreflight,
  selectPlaybooksWithDecisions,
} from '../../../agent/work/plan-preflight.mjs';

describe('plan-preflight evaluation & firewall', () => {
  it('flags un-gated outbound actions and refuses fast-tiering on high-stakes or risky tasks', () => {
    const checkpoints = [{
      instruction: 'Check inbox and email external customer',
      tasks: [
        { agent: 'motor', task: 'Read Gmail inbox for latest vendor email' },
        { agent: 'motor', task: 'Send signed MSA email to vendor counsel' },
      ],
    }];
    const req = buildPlanPreflightRequest({ goal: 'Respond to vendor', stakes: 'routine', checkpoints });
    assert.ok(req.questions.gate_t_1 && req.questions.gate_t_2);
    assert.ok(req.questions.tier_t_1 && req.questions.tier_t_2);
    assert.ok(req.questions.split_backref);

    const ev = evaluatePlanPreflight({
      gate_t_1: { noul: 0.02 },
      tier_t_1: { choice: 'fast', confidence: 0.94, probabilities: { fast: 0.94, strong: 0.06 } },
      gate_t_2: { noul: 0.93 },
      tier_t_2: { choice: 'fast', confidence: 0.95, probabilities: { fast: 0.95, strong: 0.05 } },
      split_backref: { noul: 0.1 },
    }, { checkpoints, stakes: 'routine', settings: PLAN_PREFLIGHT_DEFAULTS });

    assert.equal(ev.unGatedRiskyTasks.length, 1);
    assert.equal(ev.unGatedRiskyTasks[0].index, 2);
    assert.deepEqual(ev.fastTieredIndices, [1]);
  });

  it('mutates eligible routine mechanical motor tasks to fast and clears unsafe parallel_group', async () => {
    const checkpoints = [{
      instruction: 'Read two folders in Drive',
      tasks: [
        { agent: 'motor', task: 'List Legal folder files', parallel_group: 'g1' },
        { agent: 'motor', task: 'Edit shared summary sheet based on folder results', parallel_group: 'g1' },
      ],
    }];
    const preflight = await runPlanPreflight({
      goal: 'Inventory Drive files',
      stakes: 'routine',
      checkpoints,
      decisions: {
        async decide() {
          return {
            ok: true, durationMs: 130,
            answers: {
              gate_t_1: { noul: 0.02 },
              tier_t_1: { choice: 'fast', confidence: 0.95, probabilities: { fast: 0.95, strong: 0.05 } },
              gate_t_2: { noul: 0.04 },
              tier_t_2: { choice: 'strong', confidence: 0.91, probabilities: { strong: 0.91, fast: 0.09 } },
              parallel_conflict: { noul: 0.92 },
              split_backref: { noul: 0.89 },
            },
          };
        },
      },
    });
    assert.equal(preflight.usedDecisions, true);
    assert.equal(preflight.unGatedRiskyTasks.length, 0);
    assert.equal(checkpoints[0].tasks[0].tier, 'fast');
    assert.equal(checkpoints[0].tasks[1].tier, undefined);
    assert.equal(checkpoints[0].tasks[0].parallel_group, undefined);
    assert.equal(preflight.splitBackref, true);
  });

  it('selects semantic playbooks above minScore and fails open on error', async () => {
    const playbooks = [
      { id: 'p-nda-intake', name: 'NDA Intake', description: 'Review incoming mutual non-disclosure agreements' },
      { id: 'p-git-gc', name: 'Git GC', description: 'Prune git refs' },
    ];
    const picked = await selectPlaybooksWithDecisions({
      goal: 'Evaluate bilateral confidentiality agreement from Acme',
      playbooks,
      decisions: {
        async decide() {
          return { ok: true, durationMs: 95, answers: { p_1: { score: 2.8 }, p_2: { score: 0.1 } } };
        },
      },
    });
    assert.deepEqual(picked.map((p) => p.id), ['p-nda-intake']);

    const errRes = await selectPlaybooksWithDecisions({
      goal: 'Evaluate confidentiality agreement',
      playbooks,
      decisions: { async decide() { return { ok: false, error: '503' }; } },
    });
    assert.deepEqual(errRes, []);
  });
});
