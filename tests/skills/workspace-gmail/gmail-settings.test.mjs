// Tests for skills/workspace-gmail/gmail-settings.mjs and the Gmail settings read methods in
// agent/providers/workspace-gmail.mjs.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { main, parseArgs, USAGE } from '../../../skills/workspace-gmail/gmail-settings.mjs';
import { createGmailClient } from '../../../agent/providers/workspace-gmail.mjs';
import { INSTANCE, fakeTokens } from '../../agent/providers/workspace-fakes.mjs';

function capture() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
    get out() { return out; },
    get err() { return err; },
  };
}

describe('gmail-settings CLI: parseArgs', () => {
  it('defaults to all and accepts every declared section', () => {
    assert.deepEqual(parseArgs([]), { section: 'all', json: false });
    assert.deepEqual(parseArgs(['forwarding', '--json']), { section: 'forwarding', json: true });
    assert.deepEqual(parseArgs(['--help']), { help: true });
    assert.match(parseArgs(['bogus']).error, /unknown section/);
    assert.match(parseArgs(['filters', 'extra']).error, /unexpected extra arguments/);
  });
});

describe('gmail-settings CLI: main', () => {
  const stubGmail = (overrides = {}) => ({
    account: 'agent@example.com',
    listSendAs: async () => ({
      aliases: [{ sendAsEmail: 'agent@example.com', displayName: 'Agent', replyToAddress: '', isPrimary: true, isDefault: true, treatAsAlias: false, verificationStatus: 'accepted' }],
    }),
    getAutoForwarding: async () => ({ enabled: true, emailAddress: 'support@example.com', disposition: 'leaveInInbox' }),
    listForwardingAddresses: async () => ({ addresses: [{ forwardingEmail: 'support@example.com', verificationStatus: 'accepted' }] }),
    listFilters: async () => ({ filters: [{ id: 'f1', criteria: { from: 'news@example.com' }, action: { removeLabelIds: ['INBOX'] } }] }),
    listMailboxAccess: async () => ({ users: [{ email: 'teammate@example.com', verificationStatus: 'accepted' }] }),
    ...overrides,
  });

  it('prints --help and exits 0', async () => {
    const io = capture();
    assert.equal(await main(['--help'], io), 0);
    assert.equal(io.out, `${USAGE}\n`);
  });

  it('prints all sections in text and JSON, preserving accessible sections when shared-access lacks scope', async () => {
    const gmail = stubGmail({
      listMailboxAccess: async () => { throw new Error('the domain-wide delegation grant does not include gmail.settings.sharing'); },
    });

    const textIo = capture();
    assert.equal(await main([], { ...textIo, gmail }), 0);
    assert.match(textIo.out, /Gmail settings for agent@example\.com:/);
    assert.match(textIo.out, /agent@example\.com "Agent" \(primary, default, status=accepted\)/);
    assert.match(textIo.out, /enabled=true target=support@example\.com disposition=leaveInInbox/);
    assert.match(textIo.out, /id=f1 criteria=/);
    assert.match(textIo.out, /unavailable: the domain-wide delegation grant does not include gmail\.settings\.sharing/);

    const jsonIo = capture();
    assert.equal(await main(['all', '--json'], { ...jsonIo, gmail }), 0);
    const data = JSON.parse(jsonIo.out);
    assert.equal(data.mailbox, 'agent@example.com');
    assert.equal(data.sendAs.aliases.length, 1);
    assert.equal(data.forwarding.autoForwarding.enabled, true);
    assert.equal(data.filters.filters.length, 1);
    assert.match(data.sharedAccess.error, /gmail\.settings\.sharing/);
  });

  it('exits 1 when a specifically requested section is refused', async () => {
    const io = capture();
    const gmail = stubGmail({ listMailboxAccess: async () => { throw new Error('HTTP 403 insufficient scope'); } });
    assert.equal(await main(['shared-access'], { ...io, gmail }), 1);
    assert.match(io.err, /HTTP 403 insufficient scope/);
  });
});

describe('workspace-gmail provider: read-only settings methods', () => {
  it('calls autoForwarding, forwardingAddresses, and filters endpoints cleanly', async () => {
    const calls = [];
    const responses = {
      '/gmail/v1/users/me/settings/autoForwarding': { enabled: false, emailAddress: '', disposition: 'leaveInInbox' },
      '/gmail/v1/users/me/settings/forwardingAddresses': { forwardingAddresses: [{ forwardingEmail: 'Team@Example.com', verificationStatus: 'accepted' }] },
      '/gmail/v1/users/me/settings/filters': { filter: [{ id: 'flt-1', criteria: { to: 'alerts@example.com' }, action: { addLabelIds: ['Label_1'] } }] },
    };
    const gmail = createGmailClient({
      instance: INSTANCE,
      getDwdToken: fakeTokens(),
      fetch: async (url) => {
        const u = new URL(url);
        calls.push(u.pathname);
        return new Response(JSON.stringify(responses[u.pathname] || {}), { status: 200 });
      },
    });
    assert.deepEqual(await gmail.getAutoForwarding(), { enabled: false, emailAddress: '', disposition: 'leaveInInbox' });
    assert.deepEqual(await gmail.listForwardingAddresses(), { addresses: [{ forwardingEmail: 'team@example.com', verificationStatus: 'accepted' }] });
    assert.deepEqual(await gmail.listFilters(), { filters: [{ id: 'flt-1', criteria: { to: 'alerts@example.com' }, action: { addLabelIds: ['Label_1'] } }] });
    assert.deepEqual(calls, [
      '/gmail/v1/users/me/settings/autoForwarding',
      '/gmail/v1/users/me/settings/forwardingAddresses',
      '/gmail/v1/users/me/settings/filters',
    ]);
  });
});
