// Tests for agent/services/control/commands.mjs: the command set is closed and matches the README;
// restart_service names only allowlisted services, restarts control only after recording the command,
// and waits for a restarted gateway; set_model, run_responsibility and upgrade reach their modules with
// the command's id and requester, and set_model passes on only a Claude model the contracts list;
// claude_check tests the contracts' Claude candidates with the VM's token in the Claude region;
// drive_check runs on the Drive client it is given and reads the output folder from the settings. Run
// through the real queue against fake Firestore, systemd, gateway, Vertex AI and Drive, the way the
// service runs them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHandlers, COMMAND_TYPES } from '../../../../agent/services/control/commands.mjs';
import { createCommandQueue } from '../../../../agent/services/control/command-queue.mjs';
import { fakeDb, fakeSystemd, fakeGatewayFetch, controlRuntime, GATEWAY_TOKEN } from './fakes.mjs';

const NOW = new Date('2026-10-17T12:00:00.000Z');
const SETTINGS = { readyTimeoutMs: 3_000, upgradeMaxSeconds: 900 };

function harness({ systemd = fakeSystemd(), gateway = fakeGatewayFetch(), exists, role, createDrive } = {}) {
  const db = fakeDb();
  const runtime = controlRuntime({ db, fetch: gateway.fetch, role });
  let clock = NOW.getTime();
  const handlers = createHandlers({
    runtime, systemd, settings: SETTINGS, now: () => new Date(clock), sleep: async (ms) => { clock += ms; },
    ...(exists ? { exists } : {}), ...(createDrive ? { createDrive } : {}),
  });
  const queue = createCommandQueue({ db, collections: runtime.collections, handlers, verifyCommand: async () => ({}), now: () => NOW });
  /** Sends one command through the queue and returns its document afterwards. */
  async function send(type, params, id = `c${db.paths('commands/').length + 1}`) {
    db.set(`commands/${id}`, { type, params, status: 'pending', requested_by: 'admin@example.com', created_at: NOW.toISOString() });
    await queue.tick();
    return db.get(`commands/${id}`);
  }
  return { db, runtime, systemd, gateway, handlers, queue, send };
}

test('the command set is closed, and the README documents every command', () => {
  const { handlers } = harness();
  assert.deepEqual(Object.keys(handlers), [...COMMAND_TYPES]);
  const readme = readFileSync(new URL('../../../../agent/services/control/README.md', import.meta.url), 'utf8');
  for (const type of COMMAND_TYPES) assert.match(readme, new RegExp(`### \`${type}\``), `README.md documents ${type}`);
  for (const dropped of ['discover_models', 'run_command', 'exec', 'shell', 'deploy']) {
    assert.equal(Object.hasOwn(handlers, dropped), false, dropped);
  }
});

test('restart_service refuses anything off the allowlist without touching systemd', async () => {
  const { send, systemd } = harness();
  for (const service of ['sshd', 'brain; reboot', '../brain', 'paraclete-brain', undefined, ['brain']]) {
    const doc = await send('restart_service', { service });
    assert.equal(doc.status, 'failed');
    assert.match(doc.error, /^params\.service must be one of gateway, brain, ears, mouth, control/);
  }
  assert.deepEqual(systemd.calls, []);
});

test('restart_service restarts a service and reports its state; a unit that does not come back fails', async () => {
  const { send, systemd } = harness();
  const doc = await send('restart_service', { service: 'brain' });
  assert.equal(doc.status, 'done');
  assert.deepEqual(systemd.calls.slice(0, 2), [['restart', 'brain', {}], ['state', 'brain']]);
  assert.equal(doc.result.unit, 'paraclete-brain.service');
  assert.equal(doc.result.state.active, 'active');

  const failing = harness({ systemd: fakeSystemd({ states: { ears: { active: 'activating', sub: 'auto-restart' } } }) });
  const ears = await failing.send('restart_service', { service: 'ears' });
  assert.equal(ears.status, 'failed');
  assert.match(ears.error, /paraclete-ears\.service is activating \(auto-restart\) after the restart/);
  assert.equal(ears.result.state.sub, 'auto-restart');
});

test('restarting the gateway waits until it is ready again', async () => {
  const ok = harness({ gateway: fakeGatewayFetch({ readyAfter: 2, models: { cortex: 'vertex-google/gemini-4-argon' } }) });
  const doc = await ok.send('restart_service', { service: 'gateway' });
  assert.equal(doc.status, 'done');
  assert.equal(doc.result.gateway.ready, true);
  assert.deepEqual(doc.result.gateway.models, { cortex: 'vertex-google/gemini-4-argon' });

  const down = harness({ gateway: fakeGatewayFetch({ down: true }) });
  const failed = await down.send('restart_service', { service: 'gateway' });
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /the gateway restarted but is not ready \(the gateway did not answer/);
});

test('control restarts itself only after the command is recorded as done', async () => {
  const systemd = fakeSystemd();
  const h = harness({ systemd });
  let statusAtRestart;
  systemd.restart = async (service, opts) => {
    systemd.calls.push(['restart', service, opts]);
    statusAtRestart = h.db.get('commands/self').status;
  };
  const doc = await h.send('restart_service', { service: 'control' }, 'self');
  assert.equal(doc.status, 'done');
  assert.equal(doc.result.restarting, true);
  assert.equal(statusAtRestart, 'done');
  assert.deepEqual(systemd.calls, [['restart', 'control', { noBlock: true }]]);
});

test('set_model records who switched Claude on and checks the gateway with the token', async () => {
  const claude = 'vertex-anthropic/claude-opus-4-6';
  const { send, db, gateway, runtime } = harness({ gateway: fakeGatewayFetch({ models: { cortex: claude, strong: claude } }) });
  const contractsClaude = runtime.contracts.vertex.models.claude;
  assert.equal(contractsClaude, claude, 'this test assumes the contracts Claude model');
  const doc = await send('set_model', { claude_enabled: true });
  assert.equal(doc.status, 'done', doc.error);
  assert.equal(db.get('config/settings').claude_enabled, true);
  assert.equal(db.get('config/settings').claude_updated_by, 'admin@example.com');
  assert.equal('claude_model' in db.get('config/settings'), false, 'no model named, none stored');
  assert.ok(gateway.calls.some((c) => c.headers.Authorization === `Bearer ${GATEWAY_TOKEN}`));

  const refused = await send('set_model', { claude_enabled: 'yes' });
  assert.equal(refused.status, 'failed');
  assert.match(refused.error, /params\.claude_enabled must be true or false/);
});

test('set_model stores the Claude model it is given, and refuses one the contracts do not list', async () => {
  const newest = 'vertex-anthropic/claude-opus-5-5';
  const { send, db, systemd } = harness({ gateway: fakeGatewayFetch({ models: { cortex: newest, strong: newest } }) });
  const doc = await send('set_model', { claude_enabled: true, claude_model: newest });
  assert.equal(doc.status, 'done', doc.error);
  assert.equal(doc.result.claude_model, newest);
  assert.equal(db.get('config/settings').claude_model, newest);

  const restarts = systemd.calls.length;
  for (const claude_model of ['vertex-anthropic/claude-sonnet-x', null]) {
    const refused = await send('set_model', { claude_enabled: true, claude_model });
    assert.equal(refused.status, 'failed');
    assert.match(refused.error, /^params\.claude_model must be one of /);
  }
  assert.equal(systemd.calls.length, restarts, 'nothing restarted');
  assert.equal(db.get('config/settings').claude_model, newest);
});

test('claude_check tries every Claude candidate as the VM, in the Claude region, and names the newest that answered', async () => {
  const db = fakeDb();
  const asked = [];
  const fetch = async (url, init = {}) => {
    asked.push({ url, init });
    const answered = url.includes('/models/claude-opus-4-8:') || url.includes('/models/claude-opus-4-6:');
    return answered
      ? { ok: true, status: 200, text: async () => '{"content":[{"type":"text","text":"ready"}]}' }
      : { ok: false, status: 404, text: async () => '{"error":{"code":404,"message":"Publisher model not found","status":"NOT_FOUND"}}' };
  };
  const runtime = { ...controlRuntime({ db, fetch }), getAccessToken: async () => 'vm-token' };
  const handlers = createHandlers({ runtime, systemd: fakeSystemd(), settings: SETTINGS, now: () => NOW });
  const queue = createCommandQueue({ db, collections: runtime.collections, handlers, verifyCommand: async () => ({}), now: () => NOW });
  db.set('commands/cc1', { type: 'claude_check', params: {}, status: 'pending', requested_by: 'admin@example.com', created_at: NOW.toISOString() });
  await queue.tick();
  const doc = db.get('commands/cc1');

  assert.equal(doc.status, 'done', doc.error);
  const { models: candidates } = runtime.contracts.vertex;
  assert.deepEqual(doc.result.models.map((entry) => entry.model), [...candidates.claude_candidates]);
  assert.equal(doc.result.best, 'vertex-anthropic/claude-opus-4-8');
  assert.equal(doc.result.location, runtime.contracts.vertex.anthropic_location);
  assert.equal(asked.length, candidates.claude_candidates.length);
  for (const { url, init } of asked) {
    assert.ok(url.startsWith(`https://${runtime.contracts.vertex.anthropic_location}-aiplatform.googleapis.com/v1/projects/your-gcp-project/`), url);
    assert.equal(init.headers.Authorization, 'Bearer vm-token');
  }
});

test('run_responsibility queues a trigger keyed by the command id', async () => {
  const { send, db, runtime } = harness();
  writeFileSync(join(runtime.paths.genericRole, 'responsibilities.json'), JSON.stringify([{
    id: 'r-weekly-digest', name: 'Weekly digest', schedule: '0 9 * * 1', enabled: true,
    instruction: 'Write the weekly digest of finished work.', success_criteria: 'A digest was delivered to the owner.',
  }]));
  const doc = await send('run_responsibility', { id: 'r-weekly-digest' }, 'cmdrun');
  assert.equal(doc.status, 'done', doc.error);
  assert.equal(doc.result.trigger_id, 'cmdrun');
  assert.equal(db.get('responsibility_triggers/cmdrun').requested_by, 'admin@example.com');
});

test('upgrade records its unit, starts the installed script, and finishes when the unit does', async () => {
  const systemd = fakeSystemd({ upgradeStates: [{ active: 'active', sub: 'running' }, { active: 'active', sub: 'exited', exit_status: 0, result: 'success' }] });
  const h = harness({ systemd, exists: () => true });
  const running = await h.send('upgrade', { ref: 'v2026.10.17.1.1' }, 'up1');
  assert.equal(running.status, 'running');
  assert.deepEqual(running.detached, { unit: 'paraclete-upgrade-up1.service', ref: 'v2026.10.17.1.1', kind: 'release', started_at: NOW.toISOString() });
  const start = systemd.calls.find((c) => c[0] === 'startUpgrade');
  assert.equal(start[2][0].replace(/\\/g, '/'), `${h.runtime.paths.installRoot.replace(/\\/g, '/')}/install/upgrade.sh`);
  assert.deepEqual(start[2].slice(1), ['--ref', 'v2026.10.17.1.1']);
  assert.equal(start[3].maxSeconds, SETTINGS.upgradeMaxSeconds);

  await h.queue.tick();
  assert.equal(h.db.get('commands/up1').status, 'running');
  await h.queue.tick();
  const done = h.db.get('commands/up1');
  assert.equal(done.status, 'done');
  assert.equal(done.result.exit_status, 0);
  assert.equal(done.result.output, 'step 1\nstep 2\n');
});

test('upgrade fails clearly while the upgrade script is not installed, and refuses a bad ref', async () => {
  const h = harness();
  const missing = await h.send('upgrade', { ref: 'v2026.10.17.1.1' });
  assert.equal(missing.status, 'failed');
  assert.match(missing.error, /upgrade\.sh is not installed, so this instance cannot upgrade itself/);

  mkdirSync(join(h.runtime.paths.installRoot, 'install'), { recursive: true });
  writeFileSync(join(h.runtime.paths.installRoot, 'install', 'upgrade.sh'), '#!/usr/bin/env bash\n');
  const branch = await h.send('upgrade', { ref: 'main' });
  assert.equal(branch.status, 'failed');
  assert.match(branch.error, /'main' is not a release tag/);
  assert.equal(h.systemd.calls.length, 0);
});

test('the read-only views answer through the queue', async () => {
  const { send, runtime } = harness({ gateway: fakeGatewayFetch({ models: { cortex: 'vertex-google/gemini-4-argon' } }) });
  writeFileSync(join(runtime.paths.installRoot, 'release.json'), JSON.stringify({ version: 'v2026.10.17.1.1' }));

  const status = await send('status', {});
  assert.equal(status.status, 'done');
  assert.deepEqual(Object.keys(status.result.services), ['gateway', 'brain', 'ears', 'mouth', 'control']);
  assert.deepEqual(status.result.gateway.models, { cortex: 'vertex-google/gemini-4-argon' });
  assert.deepEqual(status.result.release, { version: 'v2026.10.17.1.1' });

  const config = await send('config', {});
  assert.equal(config.result.settings.claude_enabled, false);
  assert.equal(config.result.release.version, 'v2026.10.17.1.1');

  for (const type of ['skills', 'workspace', 'brain_config', 'responsibilities']) {
    const doc = await send(type, {});
    assert.equal(doc.status, 'done', `${type}: ${doc.error}`);
  }
});

test('drive_check runs as the Drive client it is given and records the check on the command', async () => {
  const used = [];
  const drive = {
    identity: () => ({ kind: 'service_account', email: 'paraclete-agent@your-gcp-project.iam.gserviceaccount.com' }),
    about: async () => { used.push('about'); return {}; },
    find: async (o) => { used.push(['find', o]); return { files: [], capped: false, incomplete: false }; },
    listSharedDrives: async () => { used.push('drives'); return [{ id: '0AExampleSharedDrv9PVA', name: 'Team', canAddChildren: true }]; },
  };
  const { send, db } = harness({ createDrive: () => drive });
  db.set('config/settings', { claude_enabled: false });
  const doc = await send('drive_check', {});
  assert.equal(doc.status, 'done', doc.error);
  assert.deepEqual(used, ['about', ['find', { sharedWithMe: true, limit: 100 }], 'drives']);
  assert.equal(doc.result.reachable, true);
  assert.deepEqual(doc.result.shared_drives, [{ id: '0AExampleSharedDrv9PVA', name: 'Team', can_add_files: true }]);
  assert.equal(doc.result.output_folder, null);
  assert.ok(doc.result.advice.length > 0);
});

test('vertex_models and set_brain_models query Vertex AI and persist overrides through the queue', async () => {
  const db = fakeDb();
  const systemd = fakeSystemd();
  const fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1:18789')) {
      return fakeGatewayFetch({
        models: {
          cortex: 'vertex-google/gemini-4-carbon',
          strong: 'vertex-google/gemini-4-carbon',
          fast: 'vertex-google/gemini-3.8-flash',
          fallback: 'vertex-google/gemini-3.8-flash',
        },
      }).fetch(url, init);
    }
    if (u.includes('/v1beta1/publishers/google/models?')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ publisherModels: [{ name: 'publishers/google/models/gemini-4-neon', launchStage: 'GA' }] }) };
    }
    if (u.includes('/v1beta1/publishers/google/models/gemini-4-carbon')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ name: 'publishers/google/models/gemini-4-carbon', launchStage: 'PREVIEW' }) };
    }
    if (u.includes('/v1beta1/publishers/anthropic/models?')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ publisherModels: [] }) };
    }
    if (u.includes('/models/gemini-4-carbon:generateContent')) {
      return { ok: true, status: 200, text: async () => '{"candidates":[{"content":{"parts":[{"text":"ready"}]}}]}' };
    }
    throw new Error(`unexpected url ${u}`);
  };
  const runtime = { ...controlRuntime({ db, fetch }), getAccessToken: async () => 'vm-token' };
  const handlers = createHandlers({ runtime, systemd, settings: SETTINGS, now: () => NOW });
  const queue = createCommandQueue({ db, collections: runtime.collections, handlers, verifyCommand: async () => ({}), now: () => NOW });

  db.set('commands/vm1', { type: 'vertex_models', params: { lookup: 'gemini-4-carbon' }, status: 'pending', requested_by: 'admin@example.com', created_at: NOW.toISOString() });
  db.set('commands/bm1', {
    type: 'set_brain_models',
    params: { models: { cortex: 'vertex-google/gemini-4-carbon', strong: 'vertex-google/gemini-4-carbon', claude_fallback: 'vertex-google/gemini-4-carbon' } },
    status: 'pending',
    requested_by: 'admin@example.com',
    created_at: NOW.toISOString(),
  });
  await queue.tick();

  const vm = db.get('commands/vm1');
  assert.equal(vm.status, 'done', vm.error);
  assert.deepEqual(vm.result.google.map((m) => m.id), ['gemini-4-carbon', 'gemini-4-neon']);

  const bm = db.get('commands/bm1');
  assert.equal(bm.status, 'done', bm.error);
  assert.deepEqual(bm.result.brain_models, {
    cortex: 'vertex-google/gemini-4-carbon',
    strong: 'vertex-google/gemini-4-carbon',
    claude_fallback: 'vertex-google/gemini-4-carbon',
  });
});
