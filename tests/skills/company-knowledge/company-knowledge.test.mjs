import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main as kbSearchMain } from '../../../skills/company-knowledge/kb-search.mjs';
import { main as kbSourcesMain } from '../../../skills/company-knowledge/kb-sources.mjs';
import { main as kbPrecedentMain } from '../../../skills/company-knowledge/kb-precedent.mjs';
import { main as kbSyncMain } from '../../../skills/company-knowledge/kb-sync.mjs';
import { main as kbStatusMain } from '../../../skills/company-knowledge/kb-status.mjs';
import { main as kbBrowseMain } from '../../../skills/company-knowledge/kb-browse.mjs';
import { main as kbSubmitMain } from '../../../skills/company-knowledge/kb-submit.mjs';
import { main as kbFeedInboxMain } from '../../../skills/company-knowledge/kb-feed-inbox.mjs';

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

test('kb-status, kb-browse, kb-submit, and kb-feed-inbox route cleanly to Hub and local fallback', async () => {
  const kbDb = makeFakeDb();
  const dir = mkdtempSync(join(tmpdir(), 'kb-skill-'));
  try {
    const runtime = {
      instance: { project: 'your-gcp-project', agent_name: 'SupportAgent', role: 'support-specialist' },
      collections: { config: 'config' },
      identity: { email: 'support@example.com' },
      paths: { data: { root: dir } },
      db: kbDb,
    };

    const ingested = [];
    const fakeHubClient = {
      getOverview: async () => ({ org: { projectId: 'your-gcp-project' }, counts: { coreSources: 1, pulseUpdates: 2, activePrecedents: 1 } }),
      getCategories: async () => ({ categories: [{ id: 'customer', label: 'Customer', counts: { coreSources: 1, pulseUpdates: 2, precedents: 1, stale: 0 } }] }),
      searchKnowledge: async () => ({ hits: [{ hitType: 'source', knowledgeLayer: 'pulse', id: 's1', category: 'customer', title: 'SSO Launch', abstract: 'EU SSO live' }] }),
      ingestFeederItem: async (item) => {
        ingested.push(item);
        return { submission: { id: 'sub_1', submissionNumber: 'KB-SUB-1', status: 'pending_agent' } };
      },
    };

    // Standalone Firestore fallback for kb-submit and kb-browse
    let out = makeStream();
    let err = makeStream();
    assert.equal(await kbSubmitMain(
      ['--title', 'Weekly Support Pulse', '--text', 'Escalations dropped 20% this week.', '--category', 'customer', '--layer', 'pulse', '--json'],
      { runtime, kbDb, stdout: out, stderr: err },
    ), 0);
    assert.equal(JSON.parse(out.text()).mode, 'firestore-local');

    out = makeStream();
    assert.equal(await kbBrowseMain(['--layer', 'pulse', '--category', 'customer', '--json'], { runtime, kbDb, stdout: out, stderr: err }), 0);
    assert.equal(JSON.parse(out.text()).count, 1);

    // Hub mode via fakeClient
    await kbDb.write('config/addons', {
      knowledge_desk: { installed: true, worker_url: 'https://kb-worker.example.com', url: 'https://kb.example.com' },
    });
    out = makeStream();
    assert.equal(await kbStatusMain(['--json'], { runtime, client: fakeHubClient, stdout: out, stderr: err }), 0);
    assert.equal(JSON.parse(out.text()).mode, 'knowledge-desk-hub');

    const fakeGmail = {
      account: 'support@example.com',
      search: async () => ({ messages: [{ id: 'm1' }] }),
      getMessage: async () => ({
        id: 'm1',
        from: 'partner@example.com',
        subject: 'SOC 2 Renewal Update',
        date: '2026-12-10T10:00:00Z',
        text: 'Renewal completed cleanly.',
        attachments: [{ index: 1, filename: 'notes.txt', mimeType: 'text/plain', size: 24 }],
      }),
      getAttachment: async () => Buffer.from('Attachment detail: Valid through Dec 2027.', 'utf8'),
    };
    out = makeStream();
    assert.equal(await kbFeedInboxMain(
      ['--days', '7', '--category', 'security', '--layer', 'pulse', '--include-attachments', '--json'],
      { runtime, gmail: fakeGmail, client: fakeHubClient, stdout: out, stderr: err },
    ), 0);
    const feedRes = JSON.parse(out.text());
    assert.equal(feedRes.fedCount, 1);
    assert.equal(ingested.length, 1);
    assert.match(ingested[0].content, /Valid through Dec 2027/);

    // Second run deduplicates m1
    out = makeStream();
    assert.equal(await kbFeedInboxMain(
      ['--days', '7', '--category', 'security', '--json'],
      { runtime, gmail: fakeGmail, client: fakeHubClient, stdout: out, stderr: err },
    ), 0);
    assert.equal(JSON.parse(out.text()).fedCount, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
