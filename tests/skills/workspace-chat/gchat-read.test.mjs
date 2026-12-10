// Tests for agent/providers/workspace-chat.mjs and skills/workspace-chat/gchat-read.mjs.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeSpace, normalizeThread, buildMessageFilter, createChatClient,
} from '../../../agent/providers/workspace-chat.mjs';
import * as gchatRead from '../../../skills/workspace-chat/gchat-read.mjs';

const instance = {
  project: 'your-gcp-project',
  workspace: { account: 'agent@example.com', signer: 'signer@your-gcp-project.iam.gserviceaccount.com' },
  endpoints: { chat: 'https://chat.test.invalid', iam: 'https://iam.test.invalid', oauth: 'https://oauth.test.invalid' },
};

function fakeFetch(routes) {
  const seen = [];
  const fn = async (url, init = {}) => {
    seen.push({ url, method: init.method || 'GET', headers: init.headers || {} });
    if (url.includes('signJwt')) {
      return new Response(JSON.stringify({ signedJwt: 'fake.jwt.sig' }), { status: 200 });
    }
    if (url.includes('oauth2.googleapis.com')) {
      return new Response(JSON.stringify({ access_token: 'dwd-tok', expires_in: 3600 }), { status: 200 });
    }
    for (const [match, body] of routes) {
      if (url.includes(match)) {
        const res = typeof body === 'function' ? body(url) : body;
        return new Response(JSON.stringify(res), { status: 200 });
      }
    }
    return new Response(JSON.stringify({ error: { message: `unexpected ${url}` } }), { status: 404 });
  };
  fn.seen = seen;
  return fn;
}

describe('workspace-chat provider', () => {
  it('normalizes spaces, threads, and message filters', () => {
    assert.equal(normalizeSpace('AAQA123'), 'spaces/AAQA123');
    assert.equal(normalizeSpace('spaces/AAQA123'), 'spaces/AAQA123');
    assert.equal(normalizeThread('AAQA123', 'thr1'), 'spaces/AAQA123/threads/thr1');
    assert.equal(normalizeThread('spaces/AAQA123', 'threads/thr1'), 'spaces/AAQA123/threads/thr1');
    assert.equal(
      buildMessageFilter({ space: 'AAQA123', since: '2026-12-04T15:00:00Z', thread: 'thr1' }),
      'createTime > "2026-12-04T15:00:00Z" AND thread.name = "spaces/AAQA123/threads/thr1"',
    );
    assert.throws(() => buildMessageFilter({ since: 'not-a-date' }), /ISO-8601/);
  });

  it('paginates spaces and messages using CHAT_READ scopes', async () => {
    const fetch = fakeFetch([
      ['v1/spaces/AAQA1/messages', (url) => (url.includes('pageToken=p2')
        ? { messages: [{ name: 'spaces/AAQA1/messages/m2', thread: { name: 'spaces/AAQA1/threads/t1' }, threadReply: true, sender: { name: 'users/2', displayName: 'Pat' }, createTime: '2026-12-04T16:05:00Z', text: 'Second', formattedText: '*Second*' }] }
        : { messages: [{ name: 'spaces/AAQA1/messages/m1', thread: { name: 'spaces/AAQA1/threads/t1' }, threadReply: false, sender: { name: 'users/1', displayName: 'Sam' }, createTime: '2026-12-04T16:00:00Z', text: 'First' }], nextPageToken: 'p2' })],
      ['v1/spaces/AAQA1', { name: 'spaces/AAQA1', displayName: 'Support', spaceType: 'SPACE', lastActiveTime: '2026-12-04T16:05:00Z' }],
      ['v1/spaces', { spaces: [{ name: 'spaces/AAQA1', displayName: 'Support', spaceType: 'SPACE' }] }],
    ]);
    const chat = createChatClient({ instance, getAccessToken: async () => 'vm-tok', fetch });

    const spList = await chat.listSpaces();
    assert.equal(spList.spaces.length, 1);
    assert.equal(spList.spaces[0].displayName, 'Support');

    const sp = await chat.getSpace('AAQA1');
    assert.equal(sp.lastActiveTime, '2026-12-04T16:05:00Z');

    const msgs = await chat.listMessages({ space: 'AAQA1', since: '2026-12-04T15:00:00Z', includeDeleted: true, limit: 10 });
    assert.equal(msgs.messages.length, 2);
    assert.equal(msgs.messages[0].text, 'First');
    assert.equal(msgs.messages[0].formattedText, undefined);
    assert.equal(msgs.messages[1].formattedText, '*Second*');
    assert.equal(msgs.messages[1].threadReply, true);
    const msgCalls = fetch.seen.filter((s) => s.url.includes('/messages'));
    assert.equal(msgCalls.length, 2);
    assert.match(msgCalls[0].url, /showDeleted=true/);
    assert.match(msgCalls[0].url, /orderBy=createTime\+asc/);
  });
});

describe('gchat-read CLI', () => {
  it('parses subcommands and rejects invalid flags', () => {
    assert.equal(gchatRead.parseArgs(['spaces', '--json']).sub, 'spaces');
    assert.equal(gchatRead.parseArgs(['messages', 'AAQA1', '--since', '2026-12-04T15:00:00Z', '--order', 'desc']).order, 'desc');
    assert.match(gchatRead.parseArgs(['messages']).error, /requires a <space-id>/);
    assert.match(gchatRead.parseArgs(['messages', 'AAQA1', '--order', 'sideways']).error, /--order/);
    assert.match(gchatRead.parseArgs(['post', 'AAQA1']).error, /unknown subcommand/);
  });

  it('prints human-readable and JSON output for spaces and messages', async () => {
    let out = '';
    let err = '';
    const chat = {
      account: 'agent@example.com',
      listSpaces: async () => ({ spaces: [{ name: 'spaces/AAQA1', displayName: 'Support', spaceType: 'SPACE', lastActiveTime: '2026-12-04T16:00:00Z' }], capped: false }),
      getSpace: async () => ({ name: 'spaces/AAQA1', displayName: 'Support', spaceType: 'SPACE', lastActiveTime: '2026-12-04T16:00:00Z', externalUserAllowed: false }),
      listMessages: async () => ({
        space: 'spaces/AAQA1',
        filter: 'createTime > "2026-12-04T15:00:00Z"',
        order: 'asc',
        capped: false,
        messages: [{ name: 'spaces/AAQA1/messages/m1', thread: 'spaces/AAQA1/threads/t1', threadReply: false, sender: { name: 'users/1', displayName: 'Carly' }, createTime: '2026-12-04T22:55:34Z', text: 'Hello team' }],
      }),
    };
    const code1 = await gchatRead.main(['spaces'], { chat, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    assert.equal(code1, 0);
    assert.equal(err, '');
    assert.match(out, /spaces\/AAQA1.*Support/);

    out = '';
    const code2 = await gchatRead.main(['messages', 'spaces/AAQA1', '--since', '2026-12-04T15:00:00Z'], { chat, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    assert.equal(code2, 0);
    assert.match(out, /Carly[\s\S]*Hello team/);
  });
});
