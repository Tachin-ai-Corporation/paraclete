#!/usr/bin/env node
// skills/workspace-chat/gchat-read.mjs: read-only CLI for listing Google Chat spaces and reading
// messages/threads via Google Chat REST API v1 (`chat.spaces.readonly` + `chat.messages.readonly`).
// Posting messages belongs exclusively to the mouth service, never here.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../agent/cli/cli-runtime.mjs';
import { createChatClient } from '../../agent/providers/workspace-chat.mjs';

export const USAGE = [
  'Usage: gchat-read spaces [--limit <n>] [--json]',
  '       gchat-read space <space-id> [--json]',
  '       gchat-read messages <space-id> [--since <iso>] [--thread <thread-id>] [--order <asc|desc>] [--include-deleted] [--limit <n>] [--json]',
].join('\n');

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

/** Formats an ISO timestamp cleanly in UTC. */
export function formatTime(iso) {
  if (!iso) return 'time unknown';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso);
  return `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

/**
 * Parses CLI arguments for `gchat-read`.
 *
 * @param {string[]} argv
 * @returns {object}
 */
export function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseOptions({
      args: argv,
      allowPositionals: true,
      options: {
        since: { type: 'string' },
        thread: { type: 'string' },
        order: { type: 'string' },
        'include-deleted': { type: 'boolean' },
        limit: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    return { error: err.message };
  }
  const { values, positionals } = parsed;
  if (values.help) return { help: true };
  const [sub, ...rest] = positionals;
  if (!sub || !['spaces', 'space', 'messages'].includes(sub)) {
    return { error: sub ? `unknown subcommand '${sub}' (expected spaces, space, or messages)` : 'subcommand required (spaces, space, or messages)' };
  }

  let limit = DEFAULT_LIMIT;
  if (values.limit !== undefined) {
    limit = Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      return { error: `--limit must be a whole number from 1 to ${MAX_LIMIT}` };
    }
  }

  const order = values.order ? values.order.trim().toLowerCase() : 'asc';
  if (!['asc', 'desc'].includes(order)) {
    return { error: "--order must be 'asc' or 'desc'" };
  }

  if (sub === 'spaces') {
    if (rest.length) return { error: 'spaces takes flags only, no positional arguments' };
    return { sub, limit, json: values.json === true };
  }

  const space = rest[0]?.trim() || '';
  if (!space) return { error: `${sub} requires a <space-id> (for example spaces/AAQA...)` };
  if (rest.length > 1) return { error: `unexpected extra arguments: ${rest.slice(1).join(' ')}` };

  if (sub === 'space') {
    return { sub, space, json: values.json === true };
  }

  return {
    sub,
    space,
    since: values.since?.trim() || '',
    thread: values.thread?.trim() || '',
    order,
    includeDeleted: values['include-deleted'] === true,
    limit,
    json: values.json === true,
  };
}

/**
 * Executes `gchat-read`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (message, code = 1) => { stderr.write(`gchat-read: ${message}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const chat = deps.chat || (() => {
      const runtime = deps.runtime || createCliRuntime({ stderr });
      return createChatClient({ instance: runtime.instance, getAccessToken: runtime.getAccessToken, fetch: runtime.fetch });
    })();

    if (args.sub === 'spaces') {
      const res = await chat.listSpaces({ limit: args.limit });
      if (args.json) {
        stdout.write(`${JSON.stringify({ account: chat.account, ...res }, null, 2)}\n`);
        return 0;
      }
      if (res.spaces.length === 0) {
        stdout.write(`No Google Chat spaces visible for ${chat.account}.\n`);
        return 0;
      }
      const lines = [`${res.spaces.length} Google Chat space${res.spaces.length === 1 ? '' : 's'} for ${chat.account}:`];
      res.spaces.forEach((sp, i) => {
        const label = sp.displayName ? `"${sp.displayName}"` : '(unnamed)';
        lines.push(`${i + 1}. ${sp.name} | ${label} | ${sp.spaceType || 'UNKNOWN'}${sp.lastActiveTime ? ` | active ${formatTime(sp.lastActiveTime)}` : ''}`);
      });
      if (res.capped) lines.push(`More spaces exist: raise --limit (up to ${MAX_LIMIT}).`);
      stdout.write(`${lines.join('\n')}\n`);
      return 0;
    }

    if (args.sub === 'space') {
      const sp = await chat.getSpace(args.space);
      if (args.json) {
        stdout.write(`${JSON.stringify({ account: chat.account, space: sp }, null, 2)}\n`);
        return 0;
      }
      stdout.write(`${sp.name} | ${sp.displayName || '(unnamed)'} | type=${sp.spaceType || 'UNKNOWN'} | active=${formatTime(sp.lastActiveTime)} | external=${sp.externalUserAllowed}\n`);
      return 0;
    }

    const res = await chat.listMessages({
      space: args.space,
      since: args.since,
      thread: args.thread,
      order: args.order,
      includeDeleted: args.includeDeleted,
      limit: args.limit,
    });
    if (args.json) {
      stdout.write(`${JSON.stringify({ account: chat.account, ...res }, null, 2)}\n`);
      return 0;
    }
    const n = res.messages.length;
    const lines = [
      `${n} message${n === 1 ? '' : 's'} in ${res.space}${res.filter ? ` (filter: ${res.filter})` : ''} [${res.order}]:`,
    ];
    res.messages.forEach((m, i) => {
      const who = m.sender?.displayName
        ? `${m.sender.displayName} (${m.sender.name})`
        : (m.sender?.name || '(unknown sender)');
      const flags = [
        m.threadReply ? 'reply' : 'top-level',
        m.deleteTime ? `deleted ${formatTime(m.deleteTime)}` : null,
        m.lastUpdateTime && m.lastUpdateTime !== m.createTime ? `edited ${formatTime(m.lastUpdateTime)}` : null,
      ].filter(Boolean);
      lines.push(`${i + 1}. ${formatTime(m.createTime)} | ${who} | ${m.name} | thread ${m.thread || '(none)'} [${flags.join(', ')}]`);
      if (m.text) lines.push(`   ${m.text.replace(/\r?\n/g, '\n   ')}`);
    });
    if (res.capped) lines.push(`More messages exist: narrow with --since / --thread or raise --limit (up to ${MAX_LIMIT}).`);
    stdout.write(`${lines.join('\n')}\n`);
    return 0;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
