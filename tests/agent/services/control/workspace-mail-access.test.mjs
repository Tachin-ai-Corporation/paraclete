// Tests for agent/services/control/workspace-mail-access.mjs and the workspace_mail_access
// command: granting and revoking shared Gmail mailbox access through Domain-Wide Delegation without
// interactive sign-in, handling 409 conflicts, missing scopes, and non-mail roles.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { manageWorkspaceMailAccess } from '../../../../agent/services/control/workspace-mail-access.mjs';
import { createHandlers } from '../../../../agent/services/control/commands.mjs';
import { createCommandQueue } from '../../../../agent/services/control/command-queue.mjs';
import { GMAIL_SETTINGS_SHARING, workspaceScopesFor } from '../../../../agent/auth/workspace-scopes.mjs';
import { fakeGoogle, ACCOUNT, PROJECT, SIGNER, VM_TOKEN } from './workspace-fakes.mjs';
import { fakeDb, fakeSystemd, fakeGatewayFetch, controlRuntime } from './fakes.mjs';

const SUPPORT_INSTANCE = {
  project: PROJECT,
  role: 'support-specialist',
  workspace: { account: ACCOUNT, signer: SIGNER },
};

describe('manageWorkspaceMailAccess', () => {
  test('grants accepted shared mailbox access without interactive login and revokes cleanly', async () => {
    const google = fakeGoogle({
      granted: workspaceScopesFor('support-specialist'),
      apis: {
        gmailDelegates: (call) => {
          if (call.method === 'POST') {
            assert.deepEqual(JSON.parse(call.body), { delegateEmail: 'staff@example.com' });
            return new Response(JSON.stringify({ delegateEmail: 'staff@example.com', verificationStatus: 'accepted' }), { status: 200 });
          }
          if (call.method === 'DELETE') {
            assert.ok(call.url.endsWith('/settings/delegates/staff%40example.com'));
            return new Response(null, { status: 204 });
          }
          throw new Error(`unexpected ${call.method} ${call.url}`);
        },
      },
    });
    const granted = await manageWorkspaceMailAccess({
      action: 'grant',
      email: ' Staff@Example.com ',
      instance: SUPPORT_INSTANCE,
      fetch: google.fetch,
      getVmAccessToken: async () => VM_TOKEN,
    });
    assert.equal(granted.accepted, true);
    assert.equal(granted.email, 'staff@example.com');
    assert.equal(granted.mailbox_url, 'https://mail.google.com/mail/b/agent%40example.com/u/0/#drafts');
    assert.match(granted.message, /profile icon in the top-right corner/);

    const revoked = await manageWorkspaceMailAccess({
      action: 'revoke',
      email: 'staff@example.com',
      instance: SUPPORT_INSTANCE,
      fetch: google.fetch,
      getVmAccessToken: async () => VM_TOKEN,
    });
    assert.equal(revoked.removed, true);
  });

  test('handles 409 existing entries, missing scope, non-mail role, and self email', async () => {
    const conflictGoogle = fakeGoogle({
      granted: workspaceScopesFor('support-specialist'),
      apis: {
        gmailDelegates: (call) => {
          if (call.method === 'POST') return new Response(JSON.stringify({ error: { code: 409, message: 'Exists' } }), { status: 409 });
          if (call.method === 'GET') return new Response(JSON.stringify({ delegateEmail: 'staff@example.com', verificationStatus: 'accepted' }), { status: 200 });
          throw new Error(`unexpected ${call.method}`);
        },
      },
    });
    const out = await manageWorkspaceMailAccess({
      action: 'grant',
      email: 'staff@example.com',
      instance: SUPPORT_INSTANCE,
      fetch: conflictGoogle.fetch,
      getVmAccessToken: async () => VM_TOKEN,
    });
    assert.equal(out.accepted, true);

    const missingScope = fakeGoogle({
      granted: workspaceScopesFor('support-specialist').filter((s) => !GMAIL_SETTINGS_SHARING.includes(s)),
    });
    await assert.rejects(
      manageWorkspaceMailAccess({ email: 'staff@example.com', instance: SUPPORT_INSTANCE, fetch: missingScope.fetch, getVmAccessToken: async () => VM_TOKEN }),
      /does not yet include gmail\.settings\.sharing/,
    );
    await assert.rejects(
      manageWorkspaceMailAccess({ email: 'staff@example.com', instance: { ...SUPPORT_INSTANCE, role: 'generic' }, fetch: missingScope.fetch, getVmAccessToken: async () => VM_TOKEN }),
      /does not manage a shared Gmail support mailbox/,
    );
    await assert.rejects(
      manageWorkspaceMailAccess({ email: ACCOUNT, instance: SUPPORT_INSTANCE, fetch: missingScope.fetch, getVmAccessToken: async () => VM_TOKEN }),
      /already the agent's own mailbox/,
    );
  });
});

describe('workspace_mail_access control command', () => {
  test('grants access, refreshes workspace_check, and stores mail_access on config/workspace_account', async () => {
    const db = fakeDb();
    const google = fakeGoogle({
      granted: workspaceScopesFor('support-specialist'),
      apis: {
        gmailDelegates: (call) => {
          if (call.method === 'POST') {
            return new Response(JSON.stringify({ delegateEmail: 'staff@example.com', verificationStatus: 'accepted' }), { status: 200 });
          }
          return new Response(JSON.stringify({
            delegates: [{ delegateEmail: 'staff@example.com', verificationStatus: 'accepted' }],
          }), { status: 200 });
        },
      },
    });
    const base = controlRuntime({ db, fetch: fakeGatewayFetch().fetch, role: 'support-specialist' });
    const runtime = {
      ...base,
      fetch: google.fetch,
      getAccessToken: async () => VM_TOKEN,
      instance: { ...base.instance, workspace: { account: ACCOUNT, signer: SIGNER } },
    };
    const handlers = createHandlers({ runtime, systemd: fakeSystemd(), settings: { readyTimeoutMs: 1000, upgradeMaxSeconds: 60 }, now: () => new Date('2026-11-30T23:00:00Z') });
    const queue = createCommandQueue({ db, collections: runtime.collections, handlers, verifyCommand: async () => ({}) });
    db.set('commands/ma1', {
      type: 'workspace_mail_access',
      params: { action: 'grant', email: 'staff@example.com' },
      status: 'pending',
      requested_by: 'admin@example.com',
      created_at: '2026-11-30T23:00:00.000Z',
    });
    await queue.tick();
    const doc = db.get('commands/ma1');
    assert.equal(doc.status, 'done', doc.error);
    assert.equal(doc.result.accepted, true);
    assert.deepEqual(
      db.get('config/workspace_account').last_check.apis.find((a) => a.api === 'gmail').mail_access,
      [{ email: 'staff@example.com', verification_status: 'accepted' }],
    );
  });
});
