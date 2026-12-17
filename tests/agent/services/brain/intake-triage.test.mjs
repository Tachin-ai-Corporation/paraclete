// Tests for agent/services/brain/intake-triage.mjs: single-pass Decision2 intake pre-routing,
// confidence gates, stakes/lookup mapping, active-mission targeting, and fail-open escalation.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  INTAKE_DECISIONS_DEFAULTS,
  buildIntakeDecisionRequest,
  evaluateIntakeDecision,
} from '../../../../agent/services/brain/intake-triage.mjs';

describe('buildIntakeDecisionRequest', () => {
  it('includes conditional questions only when relevant context exists', () => {
    const minimal = buildIntakeDecisionRequest({ inbound: { text: 'Check calendar today', source: 'dashboard' } });
    assert.ok(minimal.questions.classification);
    assert.ok(minimal.questions.self_contained);
    assert.ok(minimal.questions.stakes);
    assert.ok(minimal.questions.is_routine_lookup);
    assert.equal(minimal.questions.is_duplicate_of_recent, undefined);
    assert.equal(minimal.questions.active_target, undefined);
    assert.equal(minimal.questions.project, undefined);

    const rich = buildIntakeDecisionRequest({
      inbound: { text: 'Cancel it', source: 'dashboard', attachments: [{ name: 'nda.pdf' }] },
      conversation: 'Earlier turn',
      lastAgentReply: 'Started reviewing the NDA',
      activeEnvelopes: [{ id: 'w-1', status: 'active', instruction: 'Review NDA' }],
      recentMissions: [{ id: 'w-0', instruction: 'Old check', output: 'Done' }],
      projects: {
        general: { id: 'general', name: 'General', description: 'Default' },
        legal: { id: 'legal', name: 'Legal Ops', description: 'Contracts', required_processes: ['contract_intake'] },
      },
    });
    assert.ok(rich.questions.is_duplicate_of_recent);
    assert.ok(rich.questions.active_target.criteria.A1);
    assert.ok(rich.questions.project.criteria.legal.includes('contract_intake'));
    assert.match(rich.input, /Attachments: 1 file\(s\): nda\.pdf/);
  });
});

describe('evaluateIntakeDecision', () => {
  it('fast-paths clear routine lookups and decide new_mission turns with project selection', () => {
    const lookup = evaluateIntakeDecision({
      classification: { choice: 'new_mission', probabilities: { new_mission: 0.96, respond: 0.02, continue: 0.01, attach: 0.01, cancel: 0 } },
      self_contained: { noul: 0.94 },
      stakes: { choice: 'routine', probabilities: { routine: 0.95, consequential: 0.04, irreversible: 0.01 } },
      is_routine_lookup: { noul: 0.92 },
    }, {
      inbound: { text: '[Current message]\nUser: Check my unread inbox count' },
      defaultProjectId: 'general',
    });
    assert.equal(lookup.fastPath, true);
    assert.deepEqual(lookup.decision, {
      classification: 'new_mission',
      instruction: 'Check my unread inbox count',
      stakes: 'routine',
      intent: 'lookup',
      project_id: 'general',
      reasoning: 'Decision2 confident pre-triage',
    });

    const contract = evaluateIntakeDecision({
      classification: { choice: 'new_mission', probabilities: { new_mission: 0.95, respond: 0.01, continue: 0.01, attach: 0.02, cancel: 0.01 } },
      self_contained: { noul: 0.93 },
      stakes: { choice: 'consequential', probabilities: { consequential: 0.89, routine: 0.08, irreversible: 0.03 } },
      is_routine_lookup: { noul: 0.04 },
      is_duplicate_of_recent: { noul: 0.05 },
      project: { choice: 'legal', probabilities: { legal: 0.93, default: 0.07 } },
    }, {
      inbound: { text: 'Redline the Acme Corp MSA attached here' },
      recentMissions: [{ id: 'w-0', instruction: 'Calendar check' }],
      projects: {
        general: { id: 'general', name: 'General' },
        legal: { id: 'legal', name: 'Legal' },
      },
      defaultProjectId: 'general',
    });
    assert.equal(contract.fastPath, true);
    assert.equal(contract.decision.stakes, 'consequential');
    assert.equal(contract.decision.intent, 'decide');
    assert.equal(contract.decision.project_id, 'legal');

    const recurringLive = evaluateIntakeDecision({
      classification: { choice: 'new_mission', probabilities: { new_mission: 0.94, respond: 0.01, continue: 0.01, attach: 0.04, cancel: 0 } },
      self_contained: { noul: 0.96 },
      stakes: { choice: 'routine', probabilities: { routine: 0.97, consequential: 0.02, irreversible: 0.01 } },
      is_routine_lookup: { noul: 0.95 },
      is_duplicate_of_recent: { noul: 0.72 },
      live_state_refresh: { noul: 0.94 },
    }, {
      inbound: { text: 'List the events on your own Google Calendar for today.' },
      recentMissions: [{ id: 'w-prev', instruction: 'List calendar events for today', output: 'No events' }],
      defaultProjectId: 'general',
    });
    assert.equal(recurringLive.fastPath, true);
    assert.equal(recurringLive.decision.intent, 'lookup');
  });

  it('fast-paths clear continue (needs_input/blocked) and cancel targets', () => {
    const active = [
      { id: 'w-ask', status: 'needs_input', instruction: 'Draft vendor reply' },
      { id: 'w-run', status: 'active', instruction: 'Audit expenses' },
    ];
    const cont = evaluateIntakeDecision({
      classification: { choice: 'continue', probabilities: { continue: 0.94, attach: 0.04, new_mission: 0.02, respond: 0, cancel: 0 } },
      active_target: { choice: 'A1', probabilities: { A1: 0.92, A2: 0.03, none: 0.05 } },
    }, { inbound: { text: 'Use net-30 payment terms' }, activeEnvelopes: active });
    assert.equal(cont.fastPath, true);
    assert.deepEqual(cont.decision, {
      classification: 'continue',
      continue_mission: 'w-ask',
      instruction: 'Use net-30 payment terms',
      reasoning: 'Decision2 confident continue',
    });

    const cancel = evaluateIntakeDecision({
      classification: { choice: 'cancel', probabilities: { cancel: 0.97, respond: 0.01, new_mission: 0.01, attach: 0.01, continue: 0 } },
      active_target: { choice: 'A2', probabilities: { A2: 0.95, A1: 0.02, none: 0.03 } },
    }, { inbound: { text: 'Stop the expense audit' }, activeEnvelopes: active });
    assert.equal(cancel.fastPath, true);
    assert.equal(cancel.decision.classification, 'cancel');
    assert.equal(cancel.decision.cancel_target, 'w-run');
  });

  it('escalates respond, attach, pronoun-dependent, duplicate, awaiting-input, and uncertain cases', () => {
    const cases = [
      ['respond', { classification: { choice: 'respond', probabilities: { respond: 0.98 } } }, {}],
      ['attach', { classification: { choice: 'attach', probabilities: { attach: 0.95 } } }, {}],
      ['low-cls', { classification: { choice: 'new_mission', probabilities: { new_mission: INTAKE_DECISIONS_DEFAULTS.minConfidence - 0.05 } }, self_contained: { noul: 0.95 }, stakes: { choice: 'routine', probabilities: { routine: 0.9 } } }, {}],
      ['not-self-contained', { classification: { choice: 'new_mission', probabilities: { new_mission: 0.95 } }, self_contained: { noul: 0.5 }, stakes: { choice: 'routine', probabilities: { routine: 0.9 } } }, {}],
      ['duplicate', { classification: { choice: 'new_mission', probabilities: { new_mission: 0.95 } }, self_contained: { noul: 0.95 }, stakes: { choice: 'routine', probabilities: { routine: 0.9 } }, is_duplicate_of_recent: { noul: 0.6 } }, { recentMissions: [{ id: 'r1' }] }],
      ['awaiting-input-ambig', { classification: { choice: 'new_mission', probabilities: { new_mission: 0.95 } }, self_contained: { noul: 0.95 }, stakes: { choice: 'routine', probabilities: { routine: 0.9 } }, active_target: { choice: 'none', probabilities: { none: 0.7, A1: 0.3 } } }, { lastAgentReply: 'Which region?', activeEnvelopes: [{ id: 'w-1', status: 'needs_input' }] }],
      ['bad-continue-status', { classification: { choice: 'continue', probabilities: { continue: 0.95 } }, active_target: { choice: 'A1', probabilities: { A1: 0.95 } } }, { activeEnvelopes: [{ id: 'w-1', status: 'active' }] }],
      ['ambiguous-project', { classification: { choice: 'new_mission', probabilities: { new_mission: 0.95 } }, self_contained: { noul: 0.95 }, stakes: { choice: 'routine', probabilities: { routine: 0.9 } }, project: { choice: 'legal', probabilities: { legal: 0.6, default: 0.4 } } }, { projects: { a: { id: 'a' }, legal: { id: 'legal' } } }],
    ];
    for (const [label, answers, ctx] of cases) {
      const res = evaluateIntakeDecision(answers, { inbound: { text: 'x' }, ...ctx });
      assert.equal(res.fastPath, false, `expected escalation for ${label}, got ${JSON.stringify(res)}`);
    }
  });
});
