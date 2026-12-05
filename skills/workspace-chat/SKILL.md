# Skill: Google Chat (read only)

## When to use

When you need to list Google Chat spaces your Workspace account belongs to, check space metadata (`lastActiveTime`, `displayName`, type), or read messages and thread replies in a space—without relying on `workspace-mcp`.

This skill uses Google Chat REST API v1 directly via your existing read-only domain-wide delegation scopes (`chat.spaces.readonly` and `chat.messages.readonly`). It is **strictly read-only**: it cannot post, edit, or delete Chat messages. Outbound replies to people always go through the mouth service.

Note: User-authenticated Google Chat REST API responses identify senders by resource name (`users/<id>`). Checking space memberships (`GET /spaces/<id>/members`) requires an additional `chat.memberships.readonly` scope that standard Workspace grants do not include.

## Commands

- `gchat-read spaces [--limit <n>] [--json]` — lists Google Chat spaces visible to your Workspace account (`spaces/<id>`, display name, type, `lastActiveTime`).
- `gchat-read space <space-id> [--json]` — fetches metadata for one space (including `lastActiveTime` and `spaceThreadingState`).
- `gchat-read messages <space-id> [--since <iso>] [--thread <thread-id>] [--order <asc|desc>] [--include-deleted] [--limit <n>] [--json]` — reads messages in `<space-id>` with automatic pagination up to `--limit` (default `100`, max `1000`).
  - `--since <iso>`: filters to messages with `createTime > "<iso>"` (for example `--since 2026-12-04T15:00:00Z`).
  - `--thread <thread-id>`: filters to a single thread (`threads/<id>` or full `spaces/<space>/threads/<id>`).
  - `--order asc|desc`: sorts by `createTime asc` (default) or `createTime desc`.
  - `--include-deleted`: passes `showDeleted=true` so deleted-message tombstones appear when auditing completeness.
  - `--json`: prints structured JSON for programmatic filtering or verification.

## Tips

- Prefer `gchat-read` over writing ad-hoc scripts to call `chat.googleapis.com` directly.
- To verify completeness since a cutoff message, run `gchat-read messages <space-id> --since <cutoff-iso> --order asc --include-deleted --json` and compare `lastActiveTime` from `gchat-read space <space-id> --json`.
