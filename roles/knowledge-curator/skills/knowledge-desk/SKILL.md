# Knowledge Desk Operations

OIDC-authenticated operations against the optional `paraclete-knowledge-desk` add-on (`config/addons.knowledge_desk`).

## Commands

- `kb-desk-inbox list [--status <pending_agent|agent_triaging|needs_curator_review|approved|merged|rejected|quarantine>] [--kind <source_doc|qa_sheet|precedent_candidate|owner_reply>] [--limit <n>] [--url <https://...>] [--json]`
- `kb-desk-inbox get <submission-id> [--url <https://...>] [--json]`
- `kb-desk-inbox status <submission-id> --to <status> [--mission-id <id>] [--prompt-injection] [--reason "<text>"] [--url <https://...>] [--json]`

- `kb-desk-stage list [--status <pending|revision_requested|decided>] [--limit <n>] [--url <https://...>] [--json]`
- `kb-desk-stage get <review-id> [--url <https://...>] [--json]`
- `kb-desk-stage create [--submission-id <id>] --action-type <publish_new_source|publish_pulse_update|publish_new_precedent|publish_concept|merge_precedent|resolve_contradiction|retire_stale|reject_submission> --title "<title>" --summary "<text>" [--category <cat>] [--layer <core|pulse>] [--proposal-json '<json>' | --proposal-file <path>] [--pii-diff-json '<json>'] [--duplicates-json '<json>'] [--quotes-json '<json>'] [--options-json '<json>'] [--recommended-option <id>] [--mission-id <id>] [--url <https://...>] [--json]`
  (`--submission-id` may be omitted when `--action-type publish_concept`, such as when learning canonical terminology directly from Copilot or Chat; pass `{"canonical":"...","aliases":[...],"kind":"product|company|acronym|term|deprecated_name","mode":"auto_normalize|flag_only","definition":"..."}` in `--proposal-json`).
- `kb-desk-stage update <review-id> [--title "<title>"] [--summary "<text>"] [--category <cat>] [--layer <core|pulse>] [--proposal-json '<json>' | --proposal-file <path>] [--pii-diff-json '<json>'] [--quotes-json '<json>'] [--options-json '<json>'] [--recommended-option <id>] [--status <pending|revision_requested>] [--note "<text>"] [--url <https://...>] [--json]`

- `kb-desk-conflict list [--status <open|resolved|dismissed>] [--limit <n>] [--url <https://...>] [--json]`
- `kb-desk-conflict report --source-id <id> --source-title "<title>" --precedent-id <id> --precedent-question "<q>" --severity <high|medium|low> --source-claim "<text>" --precedent-claim "<text>" --explanation "<text>" [--resolution <update_precedent|retire_precedent|keep_precedent>] [--mission-id <id>] [--stage-review] [--url <https://...>] [--json]`
- `kb-desk-conflict resolve <conflict-id> --resolution <update_precedent|retire_precedent|keep_precedent|dismissed> [--note "<text>"] [--url <https://...>] [--json]`

- `kb-desk-chase list [--status <pending_reply|confirmed_current|updated_doc|archived>] [--source-id <id>] [--limit <n>] [--url <https://...>] [--json]`
- `kb-desk-chase upsert --source-id <id> --owner-email <email> [--source-title "<title>"] [--channel <gmail|gchat|copilot>] [--thread-id <id>] [--status <pending_reply|confirmed_current|updated_doc|archived>] [--note "<text>"] [--chase-id <id>] [--url <https://...>] [--json]`

- `kb-desk-engage list [--status <open|responded|nothing_new|closed>] [--feeder-id <id>] [--limit <n>] [--url <https://...>] [--json]`
- `kb-desk-engage due [--url <https://...>] [--json]`
- `kb-desk-engage send [--feeder-id <id>] [--project-id <id>] [--engage-all] [--due-only] [--topic "<title>"] [--prompt "<text>"] [--url <https://...>] [--json]`
- `kb-desk-engage collect [--url <https://...>] [--json]`

- `kb-desk-audit verify [--day <YYYY-MM-DD>] [--url <https://...>] [--json]`
