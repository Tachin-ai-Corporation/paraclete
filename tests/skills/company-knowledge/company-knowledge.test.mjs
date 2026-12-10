import test from 'node:test';
import assert from 'node:assert/strict';
import { main as kbSearchMain } from '../../../skills/company-knowledge/kb-search.mjs';
import { main as kbSourcesMain } from '../../../skills/company-knowledge/kb-sources.mjs';
import { main as kbPrecedentMain } from '../../../skills/company-knowledge/kb-precedent.mjs';
import { main as kbSyncMain } from '../../../skills/company-knowledge/kb-sync.mjs';

function makeStream() {
  let out = '';
  return { write: (s) => { out += s; }, text: () => out };
}

function makeFakeDb() {
  const store = new Map();
  return {
    projectId: 'your-gcp-project',
    forProject() { return this; },
    async read(p) { return store.get(p) ? structuredClone(store.get(p)) : null; },
    async write(p, d) { store.set(p, { ...structuredClone(d), id: p.split('/').pop() }); return store.get(p); },
    async query(_p, c) {
      return [...store.entries()].filter(([k]) => k.startsWith(`${c}/`)).map(([, v]) => structuredClone(v));
    },
  };
}

test('company-knowledge CLIs add, search, list, sync, and retire cleanly', async () => {
  const kbDb = makeFakeDb();
  const runtime = {
    instance: { project: 'your-gcp-project' },
    collections: { config: 'config' },
    identity: { email: 'agent@example.com' },
    db: kbDb,
  };

  let out = makeStream();
  let err = makeStream();
  assert.equal(await kbSourcesMain(
    ['add', '--title', 'KMS Posture', '--category', 'security', '--content', 'Cloud KMS rotates keys every 90 days.', '--json'],
    { runtime, kbDb, stdout: out, stderr: err },
  ), 0);
  assert.equal(JSON.parse(out.text()).ok, true);

  out = makeStream();
  assert.equal(await kbPrecedentMain(
    ['add', '--question', 'Key rotation window?', '--answer', 'Every 90 days via Cloud KMS.', '--category', 'security', '--json'],
    { runtime, kbDb, stdout: out, stderr: err },
  ), 0);
  const precId = JSON.parse(out.text()).precedent.id;

  out = makeStream();
  assert.equal(await kbSearchMain(
    ['KMS 90 days', '--json'],
    { runtime, kbDb, stdout: out, stderr: err },
  ), 0);
  const searched = JSON.parse(out.text());
  assert.equal(searched.count, 2);

  out = makeStream();
  assert.equal(await kbPrecedentMain(['retire', precId, '--reason', 'superseded', '--json'], { runtime, kbDb, stdout: out, stderr: err }), 0);
  assert.equal(JSON.parse(out.text()).precedent.status, 'retired');

  out = makeStream();
  assert.equal(await kbSyncMain(['--help'], { stdout: out, stderr: err }), 0);
  assert.match(out.text(), /kb-sync/);
});
