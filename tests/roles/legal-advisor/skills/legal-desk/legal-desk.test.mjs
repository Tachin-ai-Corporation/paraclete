// Tests for roles/legal-advisor/skills/legal-desk/ CLI commands against a fake Legal Desk API.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as legalMatters from '../../../../../roles/legal-advisor/skills/legal-desk/legal-matters.mjs';
import * as legalTriage from '../../../../../roles/legal-advisor/skills/legal-desk/legal-triage.mjs';
import * as legalRedline from '../../../../../roles/legal-advisor/skills/legal-desk/legal-redline.mjs';
import * as legalDraft from '../../../../../roles/legal-advisor/skills/legal-desk/legal-draft.mjs';
import * as legalReply from '../../../../../roles/legal-advisor/skills/legal-desk/legal-reply.mjs';
import * as legalNote from '../../../../../roles/legal-advisor/skills/legal-desk/legal-note.mjs';
import * as legalObligations from '../../../../../roles/legal-advisor/skills/legal-desk/legal-obligations.mjs';
import * as legalPolicy from '../../../../../roles/legal-advisor/skills/legal-desk/legal-policy.mjs';
import * as legalAudit from '../../../../../roles/legal-advisor/skills/legal-desk/legal-audit.mjs';
import * as legalPreflight from '../../../../../roles/legal-advisor/skills/legal-desk/legal-preflight.mjs';

function sink() {
  const chunks = [];
  return {
    write(chunk) { chunks.push(String(chunk)); return true; },
    text() { return chunks.join(''); },
  };
}

async function run(mod, argv, deps = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await mod.main(argv, { stdout, stderr, ...deps });
  return { code, out: stdout.text(), err: stderr.text() };
}

function makeFakeClient(calls = []) {
  const rec = (method, arg) => { calls.push({ method, arg }); };
  return {
    getIntakeConfig: async () => { rec('getIntakeConfig', null); return { intakeAddress: 'legal@example.com' }; },
    listMatters: async (q) => {
      rec('listMatters', q);
      return {
        matters: [{
          id: 'mat_1',
          matterNumber: 'MAT-1001',
          status: 'needs_counsel',
          priority: 'high',
          matterType: 'msa',
          subject: 'Enterprise MSA Review',
          requester: { email: 'counsel@example.org' },
          activeDraft: { body: 'Huge draft...', revision: 2, updatedAt: '2026-12-09T10:00:00Z' },
        }],
      };
    },
    getMatter: async (id) => { rec('getMatter', id); return { matter: { id, matterNumber: 'MAT-1001', subject: 'MSA' }, messages: [] }; },
    createMatter: async (b) => { rec('createMatter', b); return { matter: { id: 'mat_2', matterNumber: 'MAT-1002' } }; },
    updateMatter: async (id, b) => { rec('updateMatter', { id, b }); return { ok: true }; },
    recordTriage: async (id, b) => { rec('recordTriage', { id, b }); return { ok: true }; },
    attachRedline: async (id, b) => { rec('attachRedline', { id, b }); return { ok: true }; },
    saveDraft: async (id, b) => { rec('saveDraft', { id, b }); return { draft: { revision: 1 } }; },
    sendReply: async (id, b) => { rec('sendReply', { id, b }); return { sentMessageId: 'msg_99' }; },
    addNote: async (id, b) => { rec('addNote', { id, b }); return { ok: true, noteId: 'note_1' }; },
    listObligations: async (q) => { rec('listObligations', q); return { obligations: [{ id: 'obl_1', kind: 'renewal', status: 'active', title: 'Auto-renewal opt-out', noticeDate: '2027-01-30' }] }; },
    upsertObligation: async (b) => { rec('upsertObligation', b); return { obligation: { id: 'obl_2', status: b.kind === 'litigation_hold' ? 'hold_active' : 'active' } }; },
    updateObligation: async (id, b) => { rec('updateObligation', { id, b }); return { ok: true }; },
    checkConflicts: async (q) => { rec('checkConflicts', q); return { conflicts: [{ id: 'obl_hold_1', title: 'Subpoena Hold acct-4419', matterId: 'mat_subp', custodians: ['rivera@example.org'] }] }; },
    listPolicies: async () => { rec('listPolicies', null); return { policies: [{ id: 'pol_commercial_redline', name: 'Commercial Redline Gate', framework: 'commercial', guardrails: { blockAutoReply: true } }] }; },
    syncPlaybookDoc: async (b) => { rec('syncPlaybookDoc', b); return { ok: true, sections: 5 }; },
    queryAuditEvents: async (q) => { rec('queryAuditEvents', q); return { events: [] }; },
    getMatterInteractions: async (id) => { rec('getMatterInteractions', id); return { events: [] }; },
    getAuditTrace: async (id) => { rec('getAuditTrace', id); return { events: [] }; },
    getAuditStats: async (q) => { rec('getAuditStats', q); return { totalEvents: 10 }; },
    verifyAuditChain: async (q) => { rec('verifyAuditChain', q); return { verified: true, count: 10 }; },
    exportAuditBundle: async (b) => { rec('exportAuditBundle', b); return { bundleUrl: 'gs://bucket/audit.json' }; },
  };
}

describe('legal-desk skill CLIs', () => {
  test('every legal-desk CLI answers --help', async () => {
    for (const mod of [legalMatters, legalTriage, legalRedline, legalDraft, legalReply, legalNote, legalObligations, legalPolicy, legalAudit, legalPreflight]) {
      const r = await run(mod, ['--help']);
      assert.equal(r.code, 0);
      assert.match(r.out, /^Usage: /);
    }
  });

  test('legal-matters list compacts activeDraft and prepBundle in compact JSON mode', async () => {
    const calls = [];
    const client = makeFakeClient(calls);
    const r = await run(legalMatters, ['list', '--queue', 'needs_counsel', '--json'], { client });
    assert.equal(r.code, 0);
    const out = JSON.parse(r.out);
    assert.equal(out.matters[0].activeDraft, undefined);
    assert.equal(out.matters[0].hasDraft, true);
    assert.equal(calls[0].arg.queue, 'needs_counsel');
  });

  test('legal-triage, legal-redline, legal-draft, legal-reply, and legal-note call endpoints cleanly', async () => {
    const calls = [];
    const client = makeFakeClient(calls);
    assert.equal((await run(legalTriage, [
      'mat_1', '--matter-type', 'msa', '--priority', 'high', '--risk', 'high', '--playbook-status', 'deviations_found',
      '--summary', 'Liability uncapped', '--questions-json', '[{"id":"q1","question":"Cap at 12m?"}]', '--json',
    ], { client })).code, 0);
    assert.equal((await run(legalRedline, [
      'mat_1', '--source-doc', 'https://docs.google.com/document/d/doc1/edit', '--proposed-doc', 'https://docs.google.com/document/d/doc2/edit',
      '--comments-count', '4', '--quotes-verified', '--diff-summary', 'Capped liability and fixed law', '--json',
    ], { client })).code, 0);
    assert.equal((await run(legalDraft, [
      'mat_1', '--to', 'counsel@example.org', '--stdin', '--rationale', 'Prepared for GC review', '--json',
    ], { client, stdinText: 'Attached please find proposed redlines.' })).code, 0);
    assert.equal((await run(legalReply, ['mat_1', '--use-draft', '--next-status', 'counterparty_waiting', '--json'], { client })).code, 0);
    assert.equal((await run(legalNote, ['mat_1', '--body', 'Checked exhibit A', '--json'], { client })).code, 0);

    assert.deepEqual(calls.map((c) => c.method), ['recordTriage', 'attachRedline', 'saveDraft', 'sendReply', 'addNote']);
    assert.equal(calls[1].arg.b.quotesVerified, true);
  });

  test('legal-obligations detects active litigation-hold conflicts and syncs Google Sheets', async () => {
    const calls = [];
    const appended = [];
    const client = makeFakeClient(calls);
    const sheets = {
      info: async () => ({ sheets: [{ properties: { title: 'Obligations' } }] }),
      append: async (id, range, rows) => appended.push({ id, range, rows }),
    };

    const addRes = await run(legalObligations, [
      'add', '--title', 'Renewal Opt-Out', '--kind', 'renewal', '--matter', 'mat_1',
      '--notice-date', '2027-01-30', '--sheet-id', 'sheet1234567890', '--json',
    ], { client, sheets });
    assert.equal(addRes.code, 0);
    assert.equal(JSON.parse(addRes.out).sheetSynced, true);
    assert.equal(appended.length, 1);

    const confRes = await run(legalObligations, ['conflicts', '--query', 'rivera@example.org', '--json'], { client });
    assert.equal(confRes.code, 0);
    assert.equal(JSON.parse(confRes.out).conflicts.length, 1);
  });

  test('legal-policy, legal-audit, and legal-preflight execute cleanly with mocked Workspace clients', async () => {
    const calls = [];
    const client = makeFakeClient(calls);
    const docs = {
      get: async () => ({ title: 'Company Legal Playbook', body: { content: [{ paragraph: { elements: [{ textRun: { content: 'Cap = 12m' } }] } }] } }),
    };
    const sheets = {
      account: 'legal-agent@example.com',
      create: async ({ title }) => ({ id: 'sheet_new_1234', name: title, webViewLink: 'https://docs.google.com/spreadsheets/d/sheet_new_1234' }),
      shareDomain: async (id, { domain, role }) => ({ id, domain, role }),
    };

    const polRes = await run(legalPolicy, ['sync-doc', 'doc1234567890', '--json'], { client, docs });
    assert.equal(polRes.code, 0);
    const audRes = await run(legalAudit, ['verify', '--json'], { client });
    assert.equal(audRes.code, 0);
    const preRes = await run(legalPreflight, [
      '--playbook-doc', 'doc1234567890', '--init-obligations-sheet', 'Meridian Legal Obligations', '--json',
    ], { client, docs, sheets });
    assert.equal(preRes.code, 0);
    assert.equal(JSON.parse(preRes.out).ok, true);
    assert.equal(JSON.parse(preRes.out).createdSheet.sharedWithDomain.domain, 'example.com');
  });

  test('legal-triage, legal-matters create, and legal-note support file inputs, briefs, tags, and dollar safety', async () => {
    const calls = [];
    const client = makeFakeClient(calls);
    const files = new Map([
      ['summary.txt', 'Vendor bridge amendment requires a $225,000 installment 30 days after execution.\n'],
      ['brief.md', '### Bottom Line\nSecond installment of $225,000 is triggered 30 days after signing.\n'],
      ['body.md', 'Proactive review of signed amendments in Shared Drive.\n'],
      ['note.md', '### Counsel Note\nVerified $225,000 figure against Exhibit A.\n'],
    ]);
    const readFile = (p) => {
      if (!files.has(p)) throw new Error(`missing ${p}`);
      return files.get(p);
    };

    const createRes = await run(legalMatters, [
      'create',
      '--title', 'Vendor Bridge Amendment Installment Review',
      '--matter-type', 'msa',
      '--priority', 'high',
      '--summary-file', 'summary.txt',
      '--body-file', 'body.md',
      '--tags', 'msa,renewal',
      '--drive-docs', 'doc_a_1234567890,doc_b_1234567890',
      '--channel', 'proactive',
      '--json',
    ], { client, readFile });
    assert.equal(createRes.code, 0);
    assert.equal(calls[0].method, 'createMatter');
    assert.equal(calls[0].arg.summary, 'Vendor bridge amendment requires a $225,000 installment 30 days after execution.');
    assert.equal(calls[0].arg.body, 'Proactive review of signed amendments in Shared Drive.');
    assert.deepEqual(calls[0].arg.tags, ['msa', 'renewal']);
    assert.deepEqual(calls[0].arg.driveDocIds, ['doc_a_1234567890', 'doc_b_1234567890']);
    assert.equal(calls[0].arg.intakeChannel, 'proactive');

    const triageRes = await run(legalTriage, [
      'mat_2',
      '--matter-type', 'msa',
      '--priority', 'high',
      '--risk', 'medium',
      '--summary-file', 'summary.txt',
      '--brief-file', 'brief.md',
      '--tags', 'MSA, Renewal ',
      '--json',
    ], { client, readFile });
    assert.equal(triageRes.code, 0);
    assert.equal(calls[1].method, 'recordTriage');
    assert.equal(calls[1].arg.b.summary, 'Vendor bridge amendment requires a $225,000 installment 30 days after execution.');
    assert.equal(calls[1].arg.b.executiveSummary, '### Bottom Line\nSecond installment of $225,000 is triggered 30 days after signing.');
    assert.deepEqual(calls[1].arg.b.tags, ['msa', 'renewal']);

    const badSummary = await run(legalTriage, [
      'mat_2', '--matter-type', 'msa', '--summary', 'inline', '--summary-file', 'summary.txt',
    ], { client, readFile });
    assert.equal(badSummary.code, 2);

    const badBrief = await run(legalTriage, [
      'mat_2', '--matter-type', 'msa', '--summary', 'inline', '--brief', 'inline', '--brief-file', 'brief.md',
    ], { client, readFile });
    assert.equal(badBrief.code, 2);

    const noteRes = await run(legalNote, ['mat_2', '--file', 'note.md', '--json'], { client, readFile });
    assert.equal(noteRes.code, 0);
    assert.equal(calls[2].method, 'addNote');
    assert.equal(calls[2].arg.b.body, '### Counsel Note\nVerified $225,000 figure against Exhibit A.');
  });

  test('legal-matters snapshot detects quiet vs actionable queues and supports --resolution and closed-matter obligation filters', async () => {
    const calls = [];
    let matters = [
      { id: 'm1', matterNumber: 'MAT-1001', status: 'needs_counsel', gmailThreadId: 't_existing' },
      { id: 'm2', matterNumber: 'MAT-1002', status: 'quarantine', requester: { email: 'noreply@example.com' } },
    ];
    let threads = [
      { id: 't_existing', messages: [{ from: 'partner@example.org', subject: 'Existing' }] },
      { id: 't_auto', messages: [{ from: 'mailer-daemon@example.org', autoSubmitted: 'auto-generated', subject: 'Bounce' }] },
    ];
    const client = {
      listPolicies: async () => ({ policies: [{ id: 'pol_1', name: 'Redline Gate', enabled: true }] }),
      listMatters: async (q) => {
        if (q?.status) {
          const allowed = new Set(String(q.status).split(','));
          return { matters: matters.filter((m) => allowed.has(m.status)) };
        }
        return { matters };
      },
      getIntakeConfig: async () => ({ intakeAddress: 'legal@example.org', watchedMailbox: 'legal-agent@example.org' }),
      updateMatter: async (id, b) => { calls.push({ method: 'updateMatter', id, b }); return { ok: true }; },
      listObligations: async (q) => { calls.push({ method: 'listObligations', q }); return { obligations: [{ id: 'obl_1', kind: 'renewal', status: 'active', title: 'Renewal', matterNumber: 'MAT-1001', matterStatus: 'needs_counsel', dueDate: '2027-01-31' }] }; },
    };
    const gmail = {
      account: 'legal-agent@example.org',
      listThreads: async () => ({ threads, capped: false }),
    };

    const quiet = await run(legalMatters, ['snapshot', '--json'], {
      client,
      gmail,
      runtime: { instance: { workspace: { account: 'legal-agent@example.org' } } },
    });
    assert.equal(quiet.code, 0);
    const qJson = JSON.parse(quiet.out);
    assert.equal(qJson.actionable, false);
    assert.equal(qJson.quietQueue, true);
    assert.equal(qJson.gmailChecked, true);
    assert.equal(qJson.needsCounselCount, 1);
    assert.equal(qJson.unsyncedGmailThreads.length, 0);

    threads = [...threads, { id: 't_new', messages: [{ from: 'counsel@example.org', subject: 'New MSA' }] }];
    const withMail = await run(legalMatters, ['snapshot', '--json'], { client, gmail });
    assert.equal(withMail.code, 0);
    const mJson = JSON.parse(withMail.out);
    assert.equal(mJson.actionable, true);
    assert.equal(mJson.quietQueue, false);
    assert.equal(mJson.unsyncedGmailThreads.length, 1);
    assert.equal(mJson.unsyncedGmailThreads[0].id, 't_new');

    matters = [...matters, { id: 'm3', matterNumber: 'MAT-1003', status: 'new' }];
    const withMatter = await run(legalMatters, ['snapshot', '--no-gmail', '--json'], {
      client,
      gmail,
      runtime: { instance: { workspace: { account: 'legal-agent@example.org' } } },
    });
    assert.equal(withMatter.code, 0);
    const wmJson = JSON.parse(withMatter.out);
    assert.equal(wmJson.actionable, true);
    assert.equal(wmJson.gmailChecked, false);

    const statusRes = await run(legalMatters, ['status', 'm1', '--to', 'closed', '--resolution', 'no_action_needed', '--json'], { client });
    assert.equal(statusRes.code, 0);
    assert.deepEqual(calls[0].b, { status: 'closed', resolution: 'no_action_needed' });

    const badRes = await run(legalMatters, ['status', 'm1', '--to', 'closed', '--resolution', 'invalid'], { client });
    assert.equal(badRes.code, 2);

    const oblList = await run(legalObligations, ['list', '--days', '90', '--exclude-closed-matters'], { client });
    assert.equal(oblList.code, 0);
    assert.equal(calls[1].q.excludeClosedMatters, true);
    assert.ok(oblList.out.includes('[MAT-1001:needs_counsel]'));

    const oblConflict = await run(legalObligations, ['list', '--exclude-closed-matters', '--include-closed-matters'], { client });
    assert.equal(oblConflict.code, 2);
  });
});
