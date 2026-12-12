# Knowledge Curation Verification

Deterministic local checks that run before staging any 1-click curation card or approving a source-backed answer.

## Commands

- `kb-check-pii (--text "<text>" | --file <path>) [--mode <precedent|source>] [--redact-term <term> ...] [--redact-terms "<a,b>"] [--allow-org <term> ...] [--allow-domain <domain> ...] [--scrub] [--strict] [--json]`
  Detects prompt-injection overrides, SSNs, and (in `precedent` mode, default) email addresses (including RFC 5545/MIME folded lines), phone numbers, EINs, and counterparty entity suffixes (`Corp`, `Inc.`, `LLC`, `Ltd.`). Use `--mode source` for `company_sources` (such as signed client contracts, vendor agreements, and internal templates) so party names and commercial contacts stay intact and searchable while SSNs and prompt-injection checks still run. Outputs `{ ok, unredactedCount, findings, piiDiff, sanitizedText, promptInjectionHit, injectionMatches }`. When `--strict` is set, exits non-zero if unredacted PII or prompt-injection patterns remain.

- `kb-verify-quotes --source <path> (--quote "<text>" | --quotes-json <path|json>) [--doc-id <id>] [--json]`
  Verifies that every cited quote appears word-for-word inside the authoritative `--source` file (plain text/Markdown or an exported `company_sources` JSON object with `chunks[]`). Outputs `{ ok, verified, totalQuotes, matches }` and exits `1` if any quote is missing or paraphrased.

- `kb-diff-sources --old <path> --new <path> [--precedents-json <path>] [--json]`
  Compares an earlier and updated source document to detect added/removed headings, changed numeric SLAs, retention windows, or percentages (such as `48 hours` vs `24 hours`, `30 days` vs `14 days`), and lists any published `company_precedents` referencing the prior values.
