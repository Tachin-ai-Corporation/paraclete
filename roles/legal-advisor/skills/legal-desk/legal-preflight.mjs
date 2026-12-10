#!/usr/bin/env node
// roles/legal-advisor/skills/legal-desk/legal-preflight.mjs: checks Legal Desk OIDC connectivity,
// single @legal intake readiness, Legal Playbook Google Doc access, and agent-owned Obligations
// Google Sheet setup before enabling scheduled legal triage or deadline sweeps.

import { pathToFileURL } from 'node:url';
import { parseArgs as parseOptions } from 'node:util';
import { createCliRuntime } from '../../../../agent/cli/cli-runtime.mjs';
import { parseDriveLink } from '../../../../agent/providers/drive.mjs';
import { createDocsClient, renderDocument } from '../../../../agent/providers/workspace-docs.mjs';
import { createSheetsClient, tabRange } from '../../../../agent/providers/workspace-sheets.mjs';
import { createLegalDeskClient } from '../../../../agent/providers/legal-desk.mjs';

export const USAGE = 'Usage: legal-preflight [--playbook-doc <id-or-url>] [--obligations-sheet <id-or-url> | --init-obligations-sheet "<title>"] [--share-domain <domain> | --no-share-domain] [--share-role <reader|commenter>] [--url <https://...>] [--json]';

const BARE_ID = /^[A-Za-z0-9_-]{10,}$/;
const DOMAIN_NAME = /^[a-z0-9.-]+\.[a-z]{2,}$/;
const CONSUMER_DOMAINS = new Set(['gmail.com', 'googlemail.com']);
const OBLIGATIONS_HEADERS_CSV = 'Matter ID,Party,Obligation,Section,Due or Notice Date,Kind,Quote,Status\n';

function resolveId(value) {
  const s = String(value ?? '').trim();
  if (!s) return null;
  return parseDriveLink(s) || (BARE_ID.test(s) ? s : null);
}

function accountDomain(email) {
  const s = String(email || '').trim().toLowerCase();
  const idx = s.lastIndexOf('@');
  return idx >= 0 ? s.slice(idx + 1) : '';
}

/**
 * Parses CLI arguments for `legal-preflight`.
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
        'playbook-doc': { type: 'string' },
        'obligations-sheet': { type: 'string' },
        'init-obligations-sheet': { type: 'string' },
        'share-domain': { type: 'string' },
        'no-share-domain': { type: 'boolean' },
        'share-role': { type: 'string' },
        url: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    return { error: err.message };
  }
  const { values, positionals } = parsed;
  if (values.help) return { help: true };
  if (positionals.length) return { error: 'legal-preflight takes flags only' };
  if (values['obligations-sheet'] && values['init-obligations-sheet']) {
    return { error: 'use either --obligations-sheet or --init-obligations-sheet, not both' };
  }
  const playbookDoc = values['playbook-doc'] ? resolveId(values['playbook-doc']) : null;
  if (values['playbook-doc'] && !playbookDoc) return { error: '--playbook-doc must be a valid Google Doc URL or id' };
  const obligationsSheet = values['obligations-sheet'] ? resolveId(values['obligations-sheet']) : null;
  if (values['obligations-sheet'] && !obligationsSheet) return { error: '--obligations-sheet must be a valid Google Sheets URL or id' };
  const initTitle = values['init-obligations-sheet'] ? String(values['init-obligations-sheet']).trim() : null;
  if (values['init-obligations-sheet'] !== undefined && !initTitle) return { error: '--init-obligations-sheet requires a title' };
  if (values['share-domain'] !== undefined && values['no-share-domain']) {
    return { error: 'use either --share-domain or --no-share-domain, not both' };
  }
  const shareDomain = values['share-domain'] !== undefined
    ? String(values['share-domain']).trim().toLowerCase().replace(/^@/, '')
    : null;
  if (values['share-domain'] !== undefined && (!shareDomain || !DOMAIN_NAME.test(shareDomain))) {
    return { error: '--share-domain must be a valid Workspace domain name' };
  }
  const shareRole = values['share-role'] !== undefined ? String(values['share-role']).trim().toLowerCase() : 'commenter';
  if (shareRole !== 'reader' && shareRole !== 'commenter') return { error: '--share-role must be reader or commenter' };

  return {
    playbookDoc,
    obligationsSheet,
    initTitle,
    shareDomain,
    noShareDomain: values['no-share-domain'] === true,
    shareRole,
    url: values.url || '',
    json: values.json === true,
  };
}

/**
 * Entry point for `legal-preflight`.
 *
 * @param {string[]} argv
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fail = (msg, code = 1) => { stderr.write(`legal-preflight: ${msg}\n`); return code; };

  const args = parseArgs(argv);
  if (args.help) { stdout.write(`${USAGE}\n`); return 0; }
  if (args.error) return fail(`${args.error}\n${USAGE}`, 2);

  try {
    const needsRuntime = (!deps.client && !args.url) || (args.playbookDoc && !deps.docs) || ((args.obligationsSheet || args.initTitle) && !deps.sheets);
    const runtime = deps.runtime || (needsRuntime ? createCliRuntime({ stderr }) : null);
    const client = deps.client || createLegalDeskClient({ runtime, url: args.url, fetch: deps.fetch, getIdToken: deps.getIdToken });
    const checks = [];

    // 1. Legal Desk API & single @legal intake configuration
    try {
      const [intake, pols] = await Promise.all([client.getIntakeConfig(), client.listPolicies()]);
      checks.push({
        check: 'legal_desk_api',
        ok: true,
        intakeAddress: intake?.intakeAddress || intake?.watchedMailbox || null,
        policyCount: (pols?.policies || []).length,
        detail: `Legal Desk reachable (intake=${intake?.intakeAddress || intake?.watchedMailbox || 'configured'}, policies=${(pols?.policies || []).length}).`,
      });
    } catch (err) {
      checks.push({ check: 'legal_desk_api', ok: false, error: err.message });
    }

    // 2. Playbook Doc check (if supplied)
    if (args.playbookDoc) {
      try {
        const docs = deps.docs || createDocsClient({ instance: runtime.instance, getAccessToken: runtime.getAccessToken, fetch: runtime.fetch });
        const doc = await docs.get(args.playbookDoc);
        const md = renderDocument(doc, { format: 'md' }).trim();
        checks.push({
          check: 'playbook_doc',
          ok: Boolean(md),
          detail: md ? `Readable Playbook Doc "${doc?.title || args.playbookDoc}" (${md.length} chars).` : 'Playbook Doc has no readable text.',
          ...(md ? {} : { error: 'Playbook Doc has no readable text.' }),
        });
      } catch (err) {
        checks.push({ check: 'playbook_doc', ok: false, error: err.message });
      }
    }

    // 3. Obligations Google Sheet check / initialization
    let createdSheet = null;
    if (args.initTitle || args.obligationsSheet) {
      try {
        const sheets = deps.sheets || createSheetsClient({ instance: runtime.instance, getAccessToken: runtime.getAccessToken, fetch: runtime.fetch });
        if (args.initTitle) {
          createdSheet = await sheets.create({ title: args.initTitle, csv: OBLIGATIONS_HEADERS_CSV });
          const ownDomain = accountDomain(sheets.account);
          const targetDomain = args.noShareDomain
            ? null
            : (args.shareDomain || (!CONSUMER_DOMAINS.has(ownDomain) && DOMAIN_NAME.test(ownDomain) ? ownDomain : null));
          if (targetDomain && typeof sheets.shareDomain === 'function') {
            const shared = await sheets.shareDomain(createdSheet.id, { domain: targetDomain, role: args.shareRole });
            createdSheet = { ...createdSheet, sharedWithDomain: { domain: shared.domain, role: shared.role } };
          }
          checks.push({
            check: 'obligations_sheet',
            ok: true,
            spreadsheetId: createdSheet.id,
            webViewLink: createdSheet.webViewLink || null,
            detail: `Created agent-owned Obligations Sheet "${createdSheet.name}" (${createdSheet.id}).`,
          });
        } else {
          const file = await sheets.file(args.obligationsSheet);
          if (!sheets.owns(file)) {
            checks.push({
              check: 'obligations_sheet',
              ok: false,
              error: `Sheet "${file?.name || args.obligationsSheet}" is not owned by ${sheets.account}; run with --init-obligations-sheet instead.`,
            });
          } else {
            const info = await sheets.info(args.obligationsSheet);
            const tab = info?.sheets?.[0]?.properties?.title || 'Sheet1';
            await sheets.values(args.obligationsSheet, tabRange(tab, '1:5'));
            checks.push({
              check: 'obligations_sheet',
              ok: true,
              spreadsheetId: args.obligationsSheet,
              detail: `Agent owns Obligations Sheet "${info?.properties?.title || args.obligationsSheet}" (tab "${tab}").`,
            });
          }
        }
      } catch (err) {
        checks.push({ check: 'obligations_sheet', ok: false, error: err.message });
      }
    }

    const ok = checks.every((c) => c.ok);
    const out = { ok, createdSheet, checks };
    if (args.json) stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    else {
      stdout.write(`Legal preflight: ${ok ? 'PASS' : 'FAIL'}\n`);
      for (const c of checks) stdout.write(`- ${c.check}: ${c.ok ? 'PASS' : 'FAIL'} — ${c.ok ? c.detail : c.error}\n`);
    }
    return ok ? 0 : 1;
  } catch (err) {
    return fail(err.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
