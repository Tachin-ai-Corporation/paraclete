#!/usr/bin/env node
// skills/workspace-gmail/gmail-settings.mjs: the gmail-settings command. Reads the agent's own
// Gmail mailbox routing and filter settings (send-as aliases, auto-forwarding, forwarding
// addresses, filters, and optionally shared mailbox access). Read only. The Gmail calls are
// agent/providers/workspace-gmail.mjs. Documented in skills/workspace-gmail/SKILL.md.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../agent/cli/cli-runtime.mjs';
import { createGmailClient } from '../../agent/providers/workspace-gmail.mjs';

export const SECTIONS = Object.freeze(['all', 'send-as', 'forwarding', 'filters', 'shared-access']);
export const USAGE = 'Usage: gmail-settings [all|send-as|forwarding|filters|shared-access] [--json]';

/**
 * @param {string[]} argv
 * @returns {object} { help } | { error } | { section, json }
 */
export function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseOptions({
      args: argv,
      allowPositionals: true,
      options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    });
  } catch (err) {
    return { error: err.message };
  }
  const { values, positionals } = parsed;
  if (values.help) return { help: true };
  if (positionals.length > 1) return { error: `unexpected extra arguments: ${positionals.slice(1).join(' ')}` };
  const section = (positionals[0] || 'all').toLowerCase();
  if (!SECTIONS.includes(section)) {
    return { error: `unknown section '${section}'; expected one of: ${SECTIONS.join(', ')}` };
  }
  return { section, json: values.json === true };
}

async function safeSection(fn) {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

function formatText(account, out) {
  const lines = [`Gmail settings for ${account}:`];

  if (out.sendAs) {
    lines.push('', 'Send-As Aliases:');
    if (out.sendAs.error) {
      lines.push(`  (unavailable: ${out.sendAs.error})`);
    } else if (!out.sendAs.aliases.length) {
      lines.push('  (none)');
    } else {
      for (const a of out.sendAs.aliases) {
        const flags = [
          a.isPrimary ? 'primary' : null,
          a.isDefault ? 'default' : null,
          a.treatAsAlias ? 'alias' : null,
          a.verificationStatus ? `status=${a.verificationStatus}` : null,
        ].filter(Boolean);
        const name = a.displayName ? ` "${a.displayName}"` : '';
        const replyTo = a.replyToAddress ? ` replyTo=${a.replyToAddress}` : '';
        lines.push(`  - ${a.sendAsEmail}${name}${replyTo} (${flags.join(', ')})`);
      }
    }
  }

  if (out.forwarding) {
    lines.push('', 'Auto-Forwarding:');
    if (out.forwarding.autoError) {
      lines.push(`  (unavailable: ${out.forwarding.autoError})`);
    } else {
      const af = out.forwarding.autoForwarding;
      lines.push(`  enabled=${af.enabled}${af.emailAddress ? ` target=${af.emailAddress}` : ''}${af.disposition ? ` disposition=${af.disposition}` : ''}`);
    }
    lines.push('Forwarding Addresses:');
    if (out.forwarding.addressesError) {
      lines.push(`  (unavailable: ${out.forwarding.addressesError})`);
    } else if (!out.forwarding.addresses.length) {
      lines.push('  (none)');
    } else {
      for (const a of out.forwarding.addresses) {
        lines.push(`  - ${a.forwardingEmail} (status=${a.verificationStatus})`);
      }
    }
  }

  if (out.filters) {
    lines.push('', 'Filters:');
    if (out.filters.error) {
      lines.push(`  (unavailable: ${out.filters.error})`);
    } else if (!out.filters.filters.length) {
      lines.push('  (none)');
    } else {
      for (const f of out.filters.filters) {
        lines.push(`  - id=${f.id} criteria=${JSON.stringify(f.criteria)} action=${JSON.stringify(f.action)}`);
      }
    }
  }

  if (out.sharedAccess) {
    lines.push('', 'Shared Mailbox Access:');
    if (out.sharedAccess.error) {
      lines.push(`  (unavailable: ${out.sharedAccess.error})`);
    } else if (!out.sharedAccess.users.length) {
      lines.push('  (none)');
    } else {
      for (const u of out.sharedAccess.users) {
        lines.push(`  - ${u.email} (status=${u.verificationStatus})`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

/**
 * @param {string[]} argv
 * @param {object} [deps]
 * @param {{write: Function}} [deps.stdout]
 * @param {{write: Function}} [deps.stderr]
 * @param {object} [deps.runtime] from createCliRuntime()
 * @param {object} [deps.gmail]   from createGmailClient()
 * @returns {Promise<number>} 0, 1 when Gmail refused, 2 for a usage error
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (message, code = 1) => { stderr.write(`gmail-settings: ${message}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const gmail = deps.gmail || (() => {
      const runtime = deps.runtime || createCliRuntime({ stderr });
      return createGmailClient({ instance: runtime.instance, getAccessToken: runtime.getAccessToken, fetch: runtime.fetch });
    })();

    const wantAll = args.section === 'all';
    const out = { mailbox: gmail.account };

    if (wantAll || args.section === 'send-as') {
      const r = await safeSection(() => gmail.listSendAs());
      if (!r.ok && !wantAll) return fail(r.error);
      out.sendAs = r.ok ? { aliases: r.data.aliases } : { aliases: [], error: r.error };
    }

    if (wantAll || args.section === 'forwarding') {
      const [af, fa] = await Promise.all([
        safeSection(() => gmail.getAutoForwarding()),
        safeSection(() => gmail.listForwardingAddresses()),
      ]);
      if (!af.ok && !fa.ok && !wantAll) return fail(af.error);
      out.forwarding = {
        autoForwarding: af.ok ? af.data : null,
        ...(af.ok ? {} : { autoError: af.error }),
        addresses: fa.ok ? fa.data.addresses : [],
        ...(fa.ok ? {} : { addressesError: fa.error }),
      };
    }

    if (wantAll || args.section === 'filters') {
      const r = await safeSection(() => gmail.listFilters());
      if (!r.ok && !wantAll) return fail(r.error);
      out.filters = r.ok ? { filters: r.data.filters } : { filters: [], error: r.error };
    }

    if (wantAll || args.section === 'shared-access') {
      const r = await safeSection(() => gmail.listMailboxAccess());
      if (!r.ok && !wantAll) return fail(r.error);
      out.sharedAccess = r.ok ? { users: r.data.users } : { users: [], error: r.error };
    }

    if (args.json) {
      stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return 0;
    }
    stdout.write(formatText(gmail.account, out));
    return 0;
  } catch (err) {
    return fail(err?.message || String(err));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
