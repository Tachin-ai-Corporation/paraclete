# Working Memory

## Support Configuration (set in the `support` project and here before enabling r-support-triage)

- Read-only inbox audit: use `support-inbox scan` + `support-inbox thread` (`p-support-inbox-audit`) before enabling live sends
- Shared Gmail Drafts: Google Groups have no `Drafts` folder; drafts live in the agent's mailbox (`/mail/b/<agent-account>/u/0/#drafts`) via headless **Shared mailbox access** in Settings -> Workspace + `gmail.compose`
- Support intake group address: (not set)
- Outbound From address: (not set)
- Review Google Chat space: (not set)
- Policy & Procedures Google Doc: (not set)
- SOC 2 Audit Log Google Sheet: (not set)
- Schedule: every 15 minutes (`r-support-triage`, shipped off until configured)
