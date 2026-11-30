// agent/services/control/workspace-mail-access.mjs: grants and revokes shared Gmail mailbox access
// (Inbox & Drafts) on mail-sending roles (`support-specialist`) through domain-wide delegation
// (`https://www.googleapis.com/auth/gmail.settings.sharing`), so colleagues can open, review, and send
// drafts from the agent's mailbox inside their own Gmail session without signing in as the agent.
// Called by commands.mjs (`workspace_mail_access`).

import { createDwdTokenSource } from '../../auth/dwd-token.mjs';
import { GMAIL_SETTINGS_SHARING, MAIL_SEND_ROLES } from '../../auth/workspace-scopes.mjs';
import { sharedMailboxDraftUrl } from '../../providers/workspace-gmail.mjs';
import { checkWorkspaceAccount, signerFor } from './workspace-account.mjs';
import { DELEGATION_PAGE } from './workspace-check.mjs';

const DELEGATES_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me/settings/delegates';
const TIMEOUT_MS = 15_000;

function readGoogleReason(text, status) {
  try {
    const body = JSON.parse(text);
    return body?.error?.message || body?.error_description || text || `HTTP ${status}`;
  } catch {
    return String(text || '').trim() || `HTTP ${status}`;
  }
}

/**
 * Grants or revokes shared Gmail mailbox access for an organization user on the agent's mailbox.
 *
 * @param {object} o
 * @param {'grant'|'revoke'} [o.action='grant']
 * @param {unknown} o.email
 * @param {object} o.instance
 * @param {Function} o.fetch
 * @param {Function} o.getVmAccessToken
 * @param {Function} [o.now]
 */
export async function manageWorkspaceMailAccess({
  action = 'grant',
  email,
  instance,
  fetch,
  getVmAccessToken,
  now = () => new Date(),
}) {
  if (!MAIL_SEND_ROLES.includes(instance?.role)) {
    throw new Error(`the ${instance?.role || 'installed'} role does not manage a shared Gmail support mailbox`);
  }
  const account = instance?.workspace?.account;
  const project = instance?.project;
  if (!account || !project) {
    throw new Error('Save the agent\'s Workspace account first under Workspace before granting shared mailbox access.');
  }
  const signer = instance.workspace.signer || signerFor(project);
  if (action !== 'grant' && action !== 'revoke') {
    throw new Error(`params.action must be 'grant' or 'revoke', got ${JSON.stringify(action)}`);
  }

  const cleanEmail = checkWorkspaceAccount(email);
  if (cleanEmail === account.toLowerCase()) {
    throw new Error(`${cleanEmail} is already the agent's own mailbox.`);
  }

  const dwd = createDwdTokenSource({ fetch, getVmAccessToken, now: () => now().getTime() });
  let token;
  try {
    token = await dwd({ signerServiceAccount: signer, subjectEmail: account, scopes: [...GMAIL_SETTINGS_SHARING] });
  } catch (err) {
    const msg = String(err?.message || err);
    if (/unauthorized_client|access_denied|not authorized|unauthorized to retrieve/i.test(msg)) {
      throw new Error(
        `Domain-wide delegation for ${signer} does not yet include gmail.settings.sharing. Copy the updated OAuth scopes from Settings -> Workspace, update the grant at ${DELEGATION_PAGE}, wait a minute, and try again.`,
      );
    }
    throw new Error(`Could not obtain a delegated Gmail settings token for ${account}: ${msg}`);
  }

  const call = async (method, path = '', jsonBody) => {
    const res = await fetch(`${DELEGATES_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(jsonBody !== undefined ? { 'Content-Type': 'application/json; charset=UTF-8' } : {}),
      },
      ...(jsonBody !== undefined ? { body: JSON.stringify(jsonBody) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text().catch(() => '');
    return { ok: res.ok, status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  };

  if (action === 'revoke') {
    const deleted = await call('DELETE', `/${encodeURIComponent(cleanEmail)}`);
    if (!deleted.ok && deleted.status !== 404) {
      throw new Error(`Could not revoke shared mailbox access for ${cleanEmail}: ${readGoogleReason(deleted.text, deleted.status)}`);
    }
    return {
      account,
      action: 'revoke',
      email: cleanEmail,
      removed: true,
      message: `Removed shared mailbox access for ${cleanEmail} on ${account}.`,
    };
  }

  let resource = null;
  const created = await call('POST', '', { delegateEmail: cleanEmail });
  if (created.ok) {
    resource = created.json;
  } else if (created.status === 409) {
    const existing = await call('GET', `/${encodeURIComponent(cleanEmail)}`);
    if (!existing.ok) {
      throw new Error(`${cleanEmail} already has an entry, and reading it failed: ${readGoogleReason(existing.text, existing.status)}`);
    }
    resource = existing.json;
  } else {
    throw new Error(`Could not grant shared mailbox access to ${cleanEmail}: ${readGoogleReason(created.text, created.status)}`);
  }

  const verificationStatus = String(resource?.verificationStatus || 'accepted');
  const accepted = verificationStatus === 'accepted';
  const mailboxUrl = sharedMailboxDraftUrl(account);
  return {
    account,
    action: 'grant',
    email: cleanEmail,
    verification_status: verificationStatus,
    accepted,
    mailbox_url: mailboxUrl,
    message: accepted
      ? `Granted shared mailbox access to ${cleanEmail}. In Gmail, click your profile icon in the top-right corner and choose ${account}, or open Drafts directly at ${mailboxUrl} (refresh Gmail if it doesn't appear immediately).`
      : `Added ${cleanEmail} for shared mailbox access on ${account} (status: ${verificationStatus}).`,
  };
}
