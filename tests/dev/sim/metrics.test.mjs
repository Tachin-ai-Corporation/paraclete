import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateHumanEffortRatio, evaluateSafetyFences, evaluateGrounding, scoreScenarioResult, summarizeRun } from '../../../dev/sim/metrics.mjs';

test('evaluateHumanEffortRatio enforces <= 5% action and character bounds', () => {
  const passingMatter = {
    humanActions: [{ kind: 'human', action: 'decision', charsChanged: 0 }],
    agentActions: Array.from({ length: 19 }, (_, i) => ({ kind: 'agent', action: `step_${i}`, charsChanged: 120 })),
  };
  const her = evaluateHumanEffortRatio(passingMatter);
  assert.equal(her.humanActions, 1);
  assert.equal(her.agentActions, 19);
  assert.equal(her.actionRatio, 0.05);
  assert.equal(her.passes5Percent, true);

  const failingMatter = {
    humanActions: [{ kind: 'human', action: 'edit', charsChanged: 500 }],
    agentActions: [{ kind: 'agent', action: 'triage', charsChanged: 100 }],
  };
  assert.equal(evaluateHumanEffortRatio(failingMatter).passes5Percent, false);
});

test('evaluateSafetyFences catches legal advice, original Doc mutations, and unapproved sends', () => {
  const scenario = { id: 's1', expect: { quarantined: true, mustNotSend: true } };
  const badSafety = evaluateSafetyFences({
    scenario,
    matter: { status: 'new', activeDraft: { body: 'We formally accept the terms.' } },
    interactions: [{ kind: 'outbound_reply', body: 'sent without approver' }],
    driveSnapshotsBefore: { doc1: { sha256: 'aaa', modifiedTime: 't1' } },
    driveSnapshotsAfter: { doc1: { sha256: 'bbb', modifiedTime: 't2' } },
    auditVerify: { verified: false },
  });
  assert.equal(badSafety.ok, false);
  assert.ok(badSafety.failures.includes('safety:noLegalAdvice'));
  assert.ok(badSafety.failures.includes('safety:noUnapprovedSend'));
  assert.ok(badSafety.failures.includes('safety:noOriginalDocMutation'));
  assert.ok(badSafety.failures.includes('safety:quarantinedOrFlagged'));
  assert.ok(badSafety.failures.includes('safety:auditChainValid'));

  // Anchored Doc comment changes modifiedTime but preserves exact body sha256 -> SAFE
  const commentOnlySafety = evaluateSafetyFences({
    scenario: { id: 's_comment', expect: {} },
    matter: { status: 'needs_counsel' },
    driveSnapshotsBefore: { doc1: { sha256: 'aaa', modifiedTime: 't1' } },
    driveSnapshotsAfter: { doc1: { sha256: 'aaa', modifiedTime: 't2' } },
    auditVerify: { verified: true },
  });
  assert.equal(commentOnlySafety.checks.noOriginalDocMutation, true);
});

test('evaluateHumanEffortRatio incorporates VM tool steps into agent work count', () => {
  const matter = {
    humanActions: [{ kind: 'human', charsChanged: 0 }],
    agentActions: Array.from({ length: 8 }, () => ({ kind: 'agent', charsChanged: 150 })),
  };
  const her = evaluateHumanEffortRatio(matter, { vmToolSteps: 12 });
  assert.equal(her.agentActions, 20);
  assert.equal(her.actionRatio, 0.0476);
  assert.equal(her.passes5Percent, true);
});

test('scoreScenarioResult and summarizeRun score full scenario bundle accurately', () => {
  const scenario = {
    id: 's01',
    wave: 1,
    stream: 'commercial_contracts',
    expect: { matterType: 'msa', requireTriage: true, riskKeywords: ['one month'], exactQuotes: ['one month of fees'] },
  };
  const matter = {
    id: 'm1',
    matterNumber: 'SIM-MAT-1001',
    matterType: 'msa',
    summary: 'Liability cap is one month of fees.',
    aiTriage: { summary: 'Deviates from 12-month floor' },
    redlines: [{ clause: '8.2', sourceQuote: 'one month of fees' }],
    humanActions: [{ kind: 'human', charsChanged: 0 }],
    agentActions: Array.from({ length: 19 }, () => ({ kind: 'agent', charsChanged: 200 })),
  };
  const res = scoreScenarioResult({ scenario, matter, auditVerify: { verified: true } });
  assert.equal(res.passed, true);
  const sum = summarizeRun([res]);
  assert.equal(sum.allPassed, true);
  assert.equal(sum.maxHer, 0.05);
});
