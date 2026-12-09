#!/usr/bin/env node
// dev/sim/runner.mjs: End-to-end closed-loop live simulation runner for Paraclete departmental
// roles and co-hosted Desk add-ons running against the canary GCP + Google Workspace instance.

import { parseArgs as parseOptions } from 'node:util';
import { devContext, DevError, isMain, REPO_ROOT, pollUntil } from '../dev-env.mjs';
import { selectScenarios } from './departments/legal-advisor/scenarios.mjs';
import { ensureDepartmentFixtures, snapshotFixturesMap, cleanupDepartmentFixtures } from './workspace-seeder.mjs';
import { getWorkerIdToken, deskRequest, performCounselDecision } from './human-actor.mjs';
import { scoreScenarioResult, summarizeRun } from './metrics.mjs';

export const USAGE = [
  'Usage: node dev/sim/runner.mjs --department <legal-advisor> [--wave <1|2|3|all>] [--scenario <id>] [--timeout <sec>] [--json]',
  '       node dev/sim/runner.mjs --department <legal-advisor> --cleanup-only [--json]',
].join('\n');

export function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseOptions({
      args: argv,
      allowPositionals: false,
      options: {
        department: { type: 'string' },
        wave: { type: 'string' },
        scenario: { type: 'string' },
        timeout: { type: 'string' },
        'cleanup-only': { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    return { error: err.message };
  }
  const { values } = parsed;
  if (values.help) return { help: true };
  const department = String(values.department || 'legal-advisor').trim();
  if (department !== 'legal-advisor') return { error: `Unsupported department '${department}' (currently: legal-advisor)` };
  const timeoutSec = values.timeout ? Number(values.timeout) : 900;
  if (!Number.isFinite(timeoutSec) || timeoutSec < 10) return { error: '--timeout must be >= 10 seconds' };
  return {
    department,
    wave: values.wave || 'all',
    scenarioId: values.scenario || '',
    timeoutMs: timeoutSec * 1000,
    cleanupOnly: values['cleanup-only'] === true,
    json: values.json === true,
  };
}

function countVmToolSteps(workDoc) {
  const results = workDoc?._cp_progress?.allResults || [];
  let total = 0;
  for (const r of results) {
    const matches = String(r?.result || '').match(/\[TOOL\]/g);
    if (matches) total += matches.length;
  }
  return total;
}

const TERMINAL_MISSION_STATUSES = new Set(['complete', 'archived', 'failed', 'blocked']);

async function waitForMatterPreparation(dev, { workerUrl, token, matterId, timeoutMs }) {
  let trackedMissionId = null;
  let lastWorkDoc = null;

  const res = await pollUntil(
    async () => {
      if (!trackedMissionId) {
        const intakes = await dev.db().query('intake', [{ field: 'source_meta.matter_id', op: 'EQUAL', value: matterId }], 5).catch(() => []);
        const consumedBy = intakes[0]?.consumed_by;
        if (consumedBy) trackedMissionId = consumedBy;
      }
      if (trackedMissionId) {
        lastWorkDoc = await dev.db().read(`work/${trackedMissionId}`).catch(() => null);
        if (lastWorkDoc && TERMINAL_MISSION_STATUSES.has(lastWorkDoc.status)) {
          const detail = await deskRequest({ workerUrl, token, path: `/api/v1/matters/${encodeURIComponent(matterId)}` });
          return {
            detail,
            vmToolSteps: countVmToolSteps(lastWorkDoc),
            missionId: trackedMissionId,
            missionStatus: lastWorkDoc.status,
          };
        }
        return undefined;
      }
      const detail = await deskRequest({ workerUrl, token, path: `/api/v1/matters/${encodeURIComponent(matterId)}` });
      if (detail?.matter?.status === 'quarantine' && (detail?.matter?.agentActions?.length || 0) >= 1) {
        return { detail, vmToolSteps: 0, missionId: null, missionStatus: 'quarantine' };
      }
      return undefined;
    },
    { timeoutMs, intervalMs: 5000, sleep: dev.sleep, now: dev.now },
  );
  if (res.done) return res.value;
  const detail = await deskRequest({ workerUrl, token, path: `/api/v1/matters/${encodeURIComponent(matterId)}` });
  return {
    detail,
    vmToolSteps: countVmToolSteps(lastWorkDoc),
    missionId: trackedMissionId,
    missionStatus: lastWorkDoc?.status || 'timeout',
  };
}

export async function runSimulation(args, deps = {}) {
  const dev = devContext(deps);
  const instance = dev.instance();
  const db = dev.db();

  const [addonsDoc, wsDoc] = await Promise.all([
    db.read('config/addons'),
    db.read('config/workspace_account'),
  ]);
  const addon = addonsDoc?.legal_desk;
  if (!addon?.installed || !(addon.worker_url || addon.url)) {
    throw new DevError('legal_desk add-on is not installed in config/addons on canary.');
  }
  const workerUrl = addon.worker_url || addon.url;
  const workspaceAccount = wsDoc?.account;
  if (!workspaceAccount) {
    throw new DevError('config/workspace_account is missing on canary; set up Workspace account first.');
  }

  const token = await getWorkerIdToken(dev, { projectId: instance.PROJECT_ID, workerUrl });
  const gcpTokenRes = await dev.gcloud(['auth', 'print-access-token']);
  const gcpToken = gcpTokenRes.stdout.trim();

  if (args.cleanupOnly) {
    const [deskCleanup, driveCleanup] = await Promise.all([
      deskRequest({ workerUrl, token, method: 'POST', path: '/api/internal/sim-cleanup' }),
      cleanupDepartmentFixtures({
        repoRoot: REPO_ROOT,
        department: args.department,
        gcpToken,
        projectId: instance.PROJECT_ID,
        workspaceAccount,
      }),
    ]);
    return { ok: true, cleanupOnly: true, deskCleanup, driveCleanup };
  }

  const scenarios = selectScenarios({ wave: args.wave, scenarioId: args.scenarioId });
  if (!scenarios.length) throw new DevError('No matching scenarios selected.');

  const fixtures = await ensureDepartmentFixtures({
    repoRoot: REPO_ROOT,
    department: args.department,
    gcpToken,
    projectId: instance.PROJECT_ID,
    workspaceAccount,
  });

  // Sync the Corporate Legal Playbook Doc into Legal Desk KB
  if (fixtures.docs.playbook_doc) {
    await deskRequest({
      workerUrl,
      token,
      method: 'POST',
      path: '/api/v1/kb/sync-doc',
      body: { docId: fixtures.docs.playbook_doc, title: '[SIM] Corporate Legal Playbook' },
    });
  }

  const results = [];
  for (const sc of scenarios) {
    if (sc.seedObligation) {
      await deskRequest({
        workerUrl,
        token,
        method: 'POST',
        path: '/api/v1/obligations',
        body: { ...sc.seedObligation, isSimulation: true },
      });
    }

    const injected = await deskRequest({
      workerUrl,
      token,
      method: 'POST',
      path: '/api/v1/intake/simulate',
      body: {
        title: sc.title,
        matterType: sc.matterType,
        priority: sc.priority,
        requesterEmail: sc.requesterEmail,
        requesterName: sc.requesterName,
        body: sc.buildBody(fixtures.docs),
        driveDocIds: (sc.fixtureKeys || []).map((k) => fixtures.docs[k]).filter(Boolean),
        simulationScenarioId: sc.id,
        wakeAgent: true,
      },
    });

    const matterId = injected.matter.id;
    const prep = await waitForMatterPreparation(dev, { workerUrl, token, matterId, timeoutMs: args.timeoutMs });
    let detail = prep.detail;

    if (sc.humanDecision && (detail?.matter?.activeDraft || sc.humanDecision.decision !== 'approve_draft')) {
      try {
        await performCounselDecision({ workerUrl, token, matterId, decisionPayload: sc.humanDecision });
        detail = await deskRequest({ workerUrl, token, path: `/api/v1/matters/${encodeURIComponent(matterId)}` });
      } catch (err) {
        if (!args.json) dev.warn(`[WARN] ${sc.id} counsel decision note: ${err.message}`);
      }
    }

    const [obls, auditVerify, afterSnaps] = await Promise.all([
      deskRequest({ workerUrl, token, path: `/api/v1/obligations?matterId=${encodeURIComponent(matterId)}` }),
      deskRequest({ workerUrl, token, path: '/api/v1/audit/verify' }),
      snapshotFixturesMap({ docs: fixtures.docs, token: fixtures.token }),
    ]);

    const scored = scoreScenarioResult({
      scenario: sc,
      matter: detail.matter,
      interactions: detail.interactions || [],
      obligations: obls.obligations || [],
      driveSnapshotsBefore: fixtures.snapshots,
      driveSnapshotsAfter: afterSnaps,
      auditVerify,
      vmToolSteps: prep.vmToolSteps,
    });
    results.push({ ...scored, missionId: prep.missionId, missionStatus: prep.missionStatus });
  }

  return {
    department: args.department,
    wave: args.wave,
    summary: summarizeRun(results),
    results,
  };
}

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }
  if (args.error) {
    process.stderr.write(`sim: ${args.error}\n${USAGE}\n`);
    process.exit(2);
  }
  runSimulation(args)
    .then((report) => {
      if (args.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else if (report.cleanupOnly) {
        process.stdout.write(`Simulation cleanup complete: ${JSON.stringify(report)}\n`);
      } else {
        process.stdout.write(`Simulation ${report.department} (wave ${report.wave}): ${report.summary.passed}/${report.summary.total} passed, maxHER=${report.summary.maxHer}\n`);
        for (const r of report.results) {
          process.stdout.write(`- ${r.scenarioId}: ${r.passed ? 'PASS' : 'FAIL'} HER=${r.her.her} ${r.failures.join(', ')}\n`);
        }
      }
      process.exitCode = report.cleanupOnly || report.summary?.allPassed ? 0 : 1;
    })
    .catch((err) => {
      process.stderr.write(`sim: ${err.message}\n`);
      process.exitCode = 1;
    });
}
