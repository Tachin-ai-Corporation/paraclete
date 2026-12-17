// Tests for agent/work/task-outcome-decisions.mjs: motor recovery Decision2 arbitration & strict
// preservation of delivery-critical tasks.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MOTOR_RECOVERY_DEFAULTS,
  buildMotorRecoveryRequest,
  evaluateMotorRecovery,
  judgeMotorRecovery,
} from '../../../agent/work/task-outcome-decisions.mjs';

describe('task-outcome-decisions', () => {
  it('promotes genuine recovery to success and downgrades fake recovery to failed', async () => {
    const req = buildMotorRecoveryRequest({ taskText: 'Find vendor NDA', failureDetail: 'ENOENT tmp.txt', output: 'Found NDA' });
    assert.match(req.input, /ENOENT tmp\.txt/);
    assert.equal(evaluateMotorRecovery({ recovered_cleanly: { noul: 0.92 } }, { settings: MOTOR_RECOVERY_DEFAULTS }).verdict, 'recovered');
    assert.equal(evaluateMotorRecovery({ recovered_cleanly: { noul: 0.1 } }, { settings: MOTOR_RECOVERY_DEFAULTS }).verdict, 'failed');

    const promoted = await judgeMotorRecovery({
      rawResult: { success: true, output: 'Used drive-find fallback and read NDA-2026 terms cleanly.' },
      checked: { recoveredFrom: null, result: { success: false, error: 'Command failed: rg', output: 'Used drive-find fallback' } },
      taskText: 'Read vendor NDA',
      decisions: { async decide() { return { ok: true, durationMs: 110, answers: { recovered_cleanly: { noul: 0.94 } } }; } },
    });
    assert.equal(promoted.checked.result.success, true);
    assert.equal(promoted.verdict, 'recovered');

    const demoted = await judgeMotorRecovery({
      rawResult: { success: true, output: 'Lots of apology prose explaining permission failure.' },
      checked: { recoveredFrom: 'Permission denied', result: { success: true, output: 'Lots of apology prose' } },
      taskText: 'Read vendor NDA',
      decisions: { async decide() { return { ok: true, durationMs: 105, answers: { recovered_cleanly: { noul: 0.08 } } }; } },
    });
    assert.equal(demoted.checked.result.success, false);
  });

  it('never overrides strict checks on delivery-critical tasks', async () => {
    let called = 0;
    const base = { recoveredFrom: null, result: { success: false, error: 'deploy HTTP 500' } };
    const out = await judgeMotorRecovery({
      rawResult: { success: true, output: 'deploy failed' },
      checked: base,
      taskText: 'Deploy release to Cloud Run',
      requireActionRecovery: true,
      decisions: { async decide() { called += 1; return { ok: true, answers: { recovered_cleanly: { noul: 0.99 } } }; } },
    });
    assert.equal(called, 0);
    assert.equal(out.checked.result.success, false);
  });
});
