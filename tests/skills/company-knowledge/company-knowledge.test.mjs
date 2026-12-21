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
import { isHoldingAckReply, main as kbFeedInboxMain } from '../../../skills/company-knowledge/kb-feed-inbox.mjs';
import { main as kbRequestsMain } from '../../../skills/company-knowledge/kb-requests.mjs';
import { main as kbConceptsMain } from '../../../skills/company-knowledge/kb-concepts.mjs';
import {
  expandQueryWithConcepts,
  normalizeTextWithConcepts,
  searchCompanyKnowledge,
  upsertCompanySource,
} from '../../../agent/work/company-knowledge.mjs';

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

    // kb-requests list and respond (plus upgraded kb-submit with --rationale & --engagement-id)
    const engagementReplies = [];
    fakeHubClient.listEngagements = async (q) => ({ engagements: [{ id: 'eng_77', status: q.status, topic: 'Product Changes', createdAt: '2026-12-10T10:00:00Z' }] });
    fakeHubClient.respondEngagement = async (id, body) => {
      engagementReplies.push({ id, body });
      return { ok: true, servedCount: body.nothingNew ? 0 : (body.items?.length || 0), submissions: [{ id: 'sub_eng_1', submissionNumber: 'KB-SUB-201' }] };
    };

    out = makeStream();
    assert.equal(await kbRequestsMain(['list', '--json'], { runtime, client: fakeHubClient, stdout: out, stderr: err }), 0);
    assert.equal(JSON.parse(out.text()).engagements[0].id, 'eng_77');

    out = makeStream();
    assert.equal(await kbRequestsMain([
      'respond', 'eng_77',
      '--title', 'SSO Rate Limit Update',
      '--text', 'Increased SSO callback burst quota to 500 req/s.',
      '--category', 'product',
      '--layer', 'pulse',
      '--rationale', 'Prevented customer timeouts.',
      '--json',
    ], { runtime, client: fakeHubClient, stdout: out, stderr: err }), 0);
    assert.equal(engagementReplies[0].id, 'eng_77');
    assert.equal(engagementReplies[0].body.items[0].rationale, 'Prevented customer timeouts.');

    out = makeStream();
    assert.equal(await kbSubmitMain([
      '--title', 'Architecture Drive Spec',
      '--drive', 'drive_spec_99',
      '--category', 'product',
      '--layer', 'core',
      '--rationale', 'Canonical v2 architecture reference.',
      '--engagement-id', 'eng_77',
      '--json',
    ], { runtime, client: fakeHubClient, stdout: out, stderr: err }), 0);
    assert.equal(ingested.at(-1).driveUrl, 'drive_spec_99');
    assert.equal(ingested.at(-1).engagementId, 'eng_77');

    // Auto-resolve Drive file title when --title is omitted on kb-submit and kb-requests respond,
    // and fall back gracefully to the raw Drive ref when metadata lookup fails.
    const fakeDrive = {
      getMeta: async (id) => {
        if (id === '1DriveFileIdAbc12345') return { id, name: 'SOC 2 Incident Response Runbook' };
        throw new Error('not found');
      },
    };
    out = makeStream();
    assert.equal(await kbSubmitMain([
      '--drive', 'https://docs.google.com/document/d/1DriveFileIdAbc12345/edit',
      '--layer', 'core',
      '--json',
    ], { runtime, client: fakeHubClient, drive: fakeDrive, stdout: out, stderr: err }), 0);
    assert.equal(ingested.at(-1).title, 'SOC 2 Incident Response Runbook');

    out = makeStream();
    assert.equal(await kbSubmitMain([
      '--drive', '1MissingDriveId99999',
      '--layer', 'core',
      '--json',
    ], { runtime, client: fakeHubClient, drive: fakeDrive, stdout: out, stderr: err }), 0);
    assert.equal(ingested.at(-1).title, '1MissingDriveId99999');

    out = makeStream();
    assert.equal(await kbRequestsMain([
      'respond', 'eng_77',
      '--drive', 'https://docs.google.com/document/d/1DriveFileIdAbc12345/edit',
      '--layer', 'core',
      '--json',
    ], { runtime, client: fakeHubClient, drive: fakeDrive, stdout: out, stderr: err }), 0);
    assert.equal(engagementReplies.at(-1).body.items[0].title, 'SOC 2 Incident Response Runbook');

    // kb-precedent resolves Hub project from config/addons even without company_knowledge_project in settings
    const hubProjectsSeen = [];
    const addonsHubDb = {
      forProject(pid) {
        hubProjectsSeen.push(pid);
        return this;
      },
      async read(p) {
        if (p === 'config/settings') return {};
        if (p === 'config/addons') return { knowledge_desk: { installed: true, hub_project: 'hub-addons-proj' } };
        return null;
      },
      async query() { return []; },
    };
    const addonsRuntime = { ...runtime, db: addonsHubDb };
    out = makeStream();
    assert.equal(await kbPrecedentMain(['list', '--json'], { runtime: addonsRuntime, stdout: out, stderr: err }), 0);
    assert.equal(hubProjectsSeen[0], 'hub-addons-proj');

    // kb-sources list/get and kb-precedent list query Knowledge Desk Hub over client when available
    fakeHubClient.listSources = async (q) => ({
      sources: q.category === 'legal'
        ? [{ id: 'src_contract_acme', title: 'Acme Corp MSA (Executed)', category: 'legal', kind: 'manual_doc', knowledgeLayer: 'core' }]
        : [],
    });
    fakeHubClient.getSource = async (id) => ({
      source: {
        id,
        title: 'Acme Corp MSA (Executed)',
        category: 'legal',
        kind: 'manual_doc',
        knowledgeLayer: 'core',
        isStale: false,
        webViewLink: 'https://kb.example.com/knowledge?id=src_contract_acme',
        gcsObjects: ['gs://kb-originals/acme-msa.pdf'],
        abstract: 'Executed MSA with Acme Corp effective Jan 2026.',
        keyFacts: ['Liability cap: 12 months fees', 'Payment terms: Net 30'],
        chunks: [{ section: 'Limitation of Liability', text: 'Aggregate liability shall not exceed fees paid in the prior 12 months.' }],
        notes: [{ authorName: 'General Counsel', text: 'Signed PDF archived under legal core.' }],
      },
    });
    fakeHubClient.listPrecedents = async () => ({
      precedents: [{ id: 'prec_legal_1', category: 'legal', question: 'Standard liability cap?', approvedAnswer: '12 months trailing fees.' }],
    });

    out = makeStream();
    assert.equal(await kbSourcesMain(['list', '--layer', 'core', '--category', 'legal', '--json'], { runtime, client: fakeHubClient, stdout: out, stderr: err }), 0);
    assert.equal(JSON.parse(out.text()).sources[0].id, 'src_contract_acme');

    out = makeStream();
    assert.equal(await kbSourcesMain(['get', 'src_contract_acme'], { runtime, client: fakeHubClient, stdout: out, stderr: err }), 0);
    assert.match(out.text(), /Originals: gs:\/\/kb-originals\/acme-msa\.pdf/);
    assert.match(out.text(), /Liability cap: 12 months fees/);
    assert.match(out.text(), /Signed PDF archived under legal core\./);

    out = makeStream();
    assert.equal(await kbPrecedentMain(['list', '--category', 'legal', '--json'], { runtime, client: fakeHubClient, stdout: out, stderr: err }), 0);
    assert.equal(JSON.parse(out.text()).precedents[0].id, 'prec_legal_1');

    // kb-sources get does not duplicate markdown headings when chunk text already starts with '#'
    fakeHubClient.getSource = async (id) => ({
      source: {
        id,
        title: 'Vanta Live Compliance Pulse',
        category: 'security',
        kind: 'vanta_pulse',
        knowledgeLayer: 'pulse',
        isStale: false,
        chunks: [{ section: 'Vanta Live Compliance Pulse', text: '# Vanta Live Compliance Pulse\n- Attention Needed: 3' }],
      },
    });
    out = makeStream();
    assert.equal(await kbSourcesMain(['get', 'src_vanta_pulse'], { runtime, client: fakeHubClient, stdout: out, stderr: err }), 0);
    assert.doesNotMatch(out.text(), /## Vanta Live Compliance Pulse\n# Vanta Live Compliance Pulse/);
    assert.match(out.text(), /# Vanta Live Compliance Pulse\n- Attention Needed: 3/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('kb-concepts CLI and concept helpers normalize text, protect scopes/contracts, and expand local searches', async () => {
  const concepts = [
    {
      id: 'con_acme',
      canonical: 'acme-cloud',
      aliases: ['AcmeCloud', 'Acme Cloud'],
      kind: 'product',
      mode: 'auto_normalize',
      category: 'product',
      definition: 'Official lowercase platform product name.',
    },
    {
      id: 'con_gate',
      canonical: 'SignalGate',
      aliases: ['LegacyGate'],
      kind: 'term',
      mode: 'flag_only',
      category: 'product',
    },
  ];

  // Normalization spares URLs, emails, code blocks, word boundaries, and executed contracts
  const sample = 'AcmeCloud runs here. Do not alter myAcmeCloud2 or https://AcmeCloud.example.com/a or AcmeCloud@example.com or `AcmeCloud` or LegacyGate.';
  const checked = normalizeTextWithConcepts(sample, concepts, { category: 'product', title: 'Architecture' });
  assert.ok(checked.text.startsWith('acme-cloud runs here.'));
  assert.ok(checked.text.includes('myAcmeCloud2'));
  assert.ok(checked.text.includes('https://AcmeCloud.example.com/a'));
  assert.ok(checked.text.includes('AcmeCloud@example.com'));
  assert.ok(checked.text.includes('`AcmeCloud`'));
  assert.ok(checked.text.includes('LegacyGate'));
  assert.equal(checked.totalReplacements, 1);
  assert.equal(checked.totalFlags, 1);

  const legalChecked = normalizeTextWithConcepts('AcmeCloud services agreement.', concepts, {
    category: 'legal',
    title: 'Executed MSA - Client Alpha',
  });
  assert.equal(legalChecked.text, 'AcmeCloud services agreement.');
  assert.equal(legalChecked.protectedDoc, true);
  assert.equal(legalChecked.totalFlags, 1);

  // Local Firestore mode + alias-expanded search
  const kbDb = makeFakeDb();
  await kbDb.write('company_concepts/con_acme', concepts[0]);
  await upsertCompanySource(kbDb, {
    title: 'acme-cloud Platform Spec',
    category: 'product',
    knowledgeLayer: 'core',
    content: 'The acme-cloud API enforces TLS 1.3.',
  });
  const expanded = expandQueryWithConcepts('AcmeCloud TLS', concepts);
  assert.ok(expanded.expandedQuery.includes('acme-cloud'));
  const searchHits = await searchCompanyKnowledge(kbDb, { query: 'AcmeCloud TLS' });
  assert.equal(searchHits.length, 1);
  assert.equal(searchHits[0].title, 'acme-cloud Platform Spec');

  const outLocal = makeStream();
  const errLocal = makeStream();
  assert.equal(await kbConceptsMain(['list', '--json'], { kbDb, stdout: outLocal, stderr: errLocal }), 0);
  const localPayload = JSON.parse(outLocal.text());
  assert.equal(localPayload.mode, 'firestore-local');
  assert.equal(localPayload.count, 1);
  assert.equal(localPayload.concepts[0].canonical, 'acme-cloud');

  // Knowledge Desk Hub client mode (list & check)
  const fakeHubClient = {
    listConcepts: async () => ({ ok: true, concepts }),
  };
  const outHub = makeStream();
  assert.equal(await kbConceptsMain(['check', '--text', 'AcmeCloud deploys LegacyGate', '--json'], {
    client: fakeHubClient,
    stdout: outHub,
    stderr: errLocal,
  }), 0);
  const hubPayload = JSON.parse(outHub.text());
  assert.equal(hubPayload.mode, 'knowledge-desk-hub');
  assert.equal(hubPayload.text, 'acme-cloud deploys LegacyGate');
  assert.equal(hubPayload.totalReplacements, 1);
  assert.equal(hubPayload.totalFlags, 1);
});

test('isHoldingAckReply skips short conversational check-in acks while preserving substantive updates', () => {
  assert.equal(isHoldingAckReply({ text: 'On it! Checking recent legal updates for eng_88d086c7-2.' }), true);
  assert.equal(isHoldingAckReply({ text: 'Diving into eng_1f31ca51-5 now. Will update you shortly.' }), true);
  assert.equal(isHoldingAckReply({ text: 'Got it, looking into that.' }), true);
  assert.equal(isHoldingAckReply({ text: 'On it! See https://docs.google.com/document/d/abc for the draft.' }), false);
  assert.equal(isHoldingAckReply({ text: 'On it!', attachments: [{ filename: 'policy.pdf' }] }), false);
  assert.equal(isHoldingAckReply({ text: 'Updated Acme Corp pricing schedule with 20% share terms and 210-day renewal notice. No active litigation holds.' }), false);
});
