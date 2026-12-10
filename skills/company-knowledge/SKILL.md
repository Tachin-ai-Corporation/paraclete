# Skill: Company Knowledge

## When to use

Whenever a request needs company-specific facts (product architecture, data retention, security posture, subprocessors, pricing/commercial policies, playbooks, or previously approved Q&A answers) — even when the inbound request includes no Drive links. Works across every Paraclete role and shares its live index with departmental Desk web apps via Firestore (`company_sources` and `company_precedents`) and optional cross-project hub (`config/settings.company_knowledge_project`).

## Rules

- **Verify freshness and cite source provenance.** Always inspect `isStale`, `ageDays`, `approvedBy`, and `sourceRef` returned by `kb-search`. When citing a Google Drive source (`driveId`), quote or verify against the live source if exact wording matters.
- **Never guess company posture or product capabilities.** If `kb-search` returns no authoritative source or a source is marked stale (`isStale: true`), flag the gap and escalate a crisp question for human owners instead of inventing an answer.
- **Never edit shared Drive files in place.** Sync reads from Drive read-only (`kb-sync`).

## Commands

- `kb-search <query> [--category <product|security|privacy|legal|finance|operations|general>] [--kind <all|sources|precedents>] [--limit <n>] [--json]`
  searches both synced company source documents and previously approved Q&A precedents by relevance and freshness.
- `kb-sources list [--category <category>] [--include-archived] [--json]`
  lists registered Drive folders, synced Drive files, and manual reference documents.
- `kb-sources get <id> [--json]`
  prints full indexed sections and metadata of one source document.
- `kb-sources add --title <title> [--category <category>] [--drive <linkOrId>] [--content <text>] [--file <path>] [--qa-sheet] [--freshness-days <n>] [--json]`
  adds a reference document (from text, local mission file, or Drive link) to Company Knowledge.
- `kb-sources archive <id> [--json]`
  archives an inactive source document or registered Drive folder.
- `kb-sync [--source <id>] [--drive <linkOrId>] [--category <category>] [--qa-sheet] [--all] [--force] [--json]`
  syncs a Google Drive folder, Doc, Sheet, Slides deck, or Q&A spreadsheet into `company_sources` and `company_precedents` (or `--all` to refresh every active registered Drive target).
- `kb-precedent list [--category <category>] [--include-retired] [--json]`
  lists approved reusable Q&A answers and sanitized fallback positions.
- `kb-precedent add --question <text> --answer <text> [--category <category>] [--topic <text>] [--fallback <text>] [--source-doc <id>] [--source-ref <ref>] [--json]`
  records a sanitized, human-approved Q&A precedent (stripping third-party emails automatically).
- `kb-precedent retire <id> [--reason <text>] [--json]`
  retires an outdated precedent without deleting audit history.
