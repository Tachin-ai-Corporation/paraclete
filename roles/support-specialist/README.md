# roles/support-specialist/

Focused specialist for shared support inbox triage on a 15-minute cadence: reads the organization's Policy & Procedures Google Doc, answers policy-authorized standard categories automatically, posts all other requests with proposed replies into a Google Chat review space for natural conversational human approval or edits, executes threaded Gmail replies from the shared support address, and logs SOC 2 requests and responses in a Google Sheet.

**Installed:** yes, on `--role support-specialist`, layered over [`roles/generic/`](../generic/).

## Contents

| File | Purpose |
|---|---|
| `role.json` | Declares `workspace: true`, the `support-triage` skill, no extra GCP roles, no extra system packages |
| `prompts/cortex.md` | Rules for auto-response boundaries, colloquial Chat review, SOC 2 logging, and untrusted mail |
| `prompts/motor.md` | Rules for ledger checks, live policy reads, `--from` alias replies, and duplicate-free SOC 2 Sheet logging |
| `prompts/cerebellum.md` | Verification checks for policy basis, Chat review before custom sends, and Sheet logging |
| `processes/p-support-inbox-audit.json` | Active playbook for read-only inbox & history auditing, unanswered detection, and `support` project self-organization |
| `processes/p-support-triage.json` | Active playbook describing the scheduled inbox pass and Chat thread review flow |
| `responsibilities.json` | `r-support-triage` (`*/15 * * * *`, `min_spacing_minutes: 15`, `singleton: true`, shipped `enabled: false` until configured) |
| `memory.md` | Starter working memory listing read-only audit guidance and the five configuration slots |
| `skills/support-triage/` | `support-inbox`, `support-ledger`, `support-propose`, `gmail-reply`, `gmail-forward`, and `support-preflight` commands plus `SKILL.md` |
| `skills/support-desk/` | `desk-tickets` (`list`, `get`, `status`, `assign`, `snapshot`), `desk-triage`, `desk-draft`, `desk-reply`, `desk-forward`, `desk-note`, `desk-policy`, and `desk-audit` (`events`, `trace`, `stats`, `edits`, `verify`, `export`) commands plus `SKILL.md` |

## Gmail scopes, shared support address, and shared mailbox Drafts

Standard Workspace roles request `gmail.readonly` only (`WORKSPACE_SCOPES` in [`agent/auth/workspace-scopes.mjs`](../../agent/auth/workspace-scopes.mjs)). The `support-specialist` role is in `MAIL_SEND_ROLES`, so the dashboard's Workspace setup wizard and `workspace_check` include `https://www.googleapis.com/auth/gmail.send`, `https://www.googleapis.com/auth/gmail.compose`, and `https://www.googleapis.com/auth/gmail.settings.sharing` (`12` scopes total), inspect verified `Send-As` aliases, and list colleagues granted **Shared mailbox access**. From **Settings -> Workspace**, an admin can provision shared group aliases (`support@example.com`) and grant support staff headless access to open the agent's Inbox & `Drafts` from their own Gmail profile switcher (`/mail/b/<agent-account>/u/0/#drafts`) without ever signing in as the agent.

- `gmail-search`, `gmail-get`, and `support-inbox` (`scan`, `status`, `thread`) all authenticate strictly with `gmail.readonly` (matching `to:`, `cc:`, and `list:` headers when scanning a shared support group), reconstructing full thread history to separate unanswered or reopened customer inquiries from threads already answered by colleagues or automated noise; `support-inbox post` queues an inbox status briefing into the Google Chat review space through the mouth service so reviewers can reply in-thread.
- `support-propose` (when not `--dry-run` or `--no-gmail-draft`) saves a real threaded RFC 2822 Gmail Draft (`gmail.compose`, `From: <outbound-from>`) in the agent's mailbox alongside the ledger entry and optional Google Chat review thread (`--no-chat` skips the separate Chat notification when replying in-mission).
- `gmail-reply` requests `gmail.send` (or `gmail.compose` `drafts/send` via `--use-draft`, preserving any human edits made directly inside Gmail `Drafts`), requires a `Message-ID` ledger check so the same inbound email is never replied to twice unless `--allow-followup` is passed, and records `auto_replied` / `approved_as_is` / `edited_before_send` / `sent_in_gmail` outcomes for `support-ledger stats`.
- `support-preflight` checks intake search, `Send-As` verification, Policy Doc readability, agent-owned SOC 2 Sheet access (with `--init-soc2-sheet` to create one owned by the agent and share read/comment access with the organization's Workspace domain), Gmail Draft (`gmail.compose`) + Shared mailbox access readiness, and Chat space reachability; `support-propose --dry-run` lets reviewers preview proposals in Chat before enabling auto-replies.
- Outbound replies stay inside the customer's Gmail thread (`In-Reply-To`, `References`, `threadId`) and use `--from "<address>"` so Google Workspace's verified **Send mail as** alias (e.g. a Google Group support address) appears as the sender.
- Review proposals and conversational status replies in Google Chat still go through the [mouth service](../../agent/services/mouth/README.md).
