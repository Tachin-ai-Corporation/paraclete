// agent/work/company-knowledge.mjs: shared company source documents (Core Canon & Live Pulse)
// and approved Q&A precedents stored in root Firestore collections so every Paraclete role, brain
// organ, CLI skill, and co-hosted Desk add-on shares live grounded context.
// Pure helpers here handle layer/category normalization, deterministic document abstraction
// (`abstract`, `keyFacts`, `keywords`), chunking, CSV/Q&A parsing, PII sanitization, freshness,
// and hybrid ranking; Drive API fetching lives in agent/work/company-knowledge-sync.mjs.

import { createHash } from 'node:crypto';
import { COLLECTIONS } from '../storage/collections.mjs';

export const KNOWLEDGE_LAYERS = Object.freeze(['core', 'pulse']);

export const KNOWLEDGE_CATEGORIES = Object.freeze([
  'strategy',
  'product',
  'security',
  'privacy',
  'legal',
  'customer',
  'finance',
  'operations',
  'general',
]);

export const KNOWLEDGE_TAXONOMY = Object.freeze({
  strategy: Object.freeze({ id: 'strategy', label: 'Company & Strategy', coreFreshnessDays: 90, pulseFreshnessDays: 21 }),
  product: Object.freeze({ id: 'product', label: 'Product & Engineering', coreFreshnessDays: 90, pulseFreshnessDays: 21 }),
  security: Object.freeze({ id: 'security', label: 'Security & Trust', coreFreshnessDays: 60, pulseFreshnessDays: 14 }),
  privacy: Object.freeze({ id: 'privacy', label: 'Privacy & Data Governance', coreFreshnessDays: 90, pulseFreshnessDays: 30 }),
  legal: Object.freeze({ id: 'legal', label: 'Legal & Commercial', coreFreshnessDays: 90, pulseFreshnessDays: 30 }),
  customer: Object.freeze({ id: 'customer', label: 'Customer & Support', coreFreshnessDays: 60, pulseFreshnessDays: 14 }),
  finance: Object.freeze({ id: 'finance', label: 'Finance & Procurement', coreFreshnessDays: 90, pulseFreshnessDays: 30 }),
  operations: Object.freeze({ id: 'operations', label: 'Operations & People', coreFreshnessDays: 90, pulseFreshnessDays: 21 }),
  general: Object.freeze({ id: 'general', label: 'General Reference', coreFreshnessDays: 90, pulseFreshnessDays: 30 }),
});

export const SOURCE_KINDS = Object.freeze([
  'drive_folder',
  'drive_doc',
  'drive_sheet',
  'drive_slides',
  'drive_file',
  'email_thread',
  'uploaded_file',
  'agent_signal',
  'manual_doc',
  'url_ref',
]);

export const CONCEPT_KINDS = Object.freeze([
  'product',
  'company',
  'acronym',
  'term',
  'deprecated_name',
]);

export const CONCEPT_MODES = Object.freeze(['auto_normalize', 'flag_only']);

export const CONCEPT_PROTECT_SCOPES = Object.freeze([
  'urls',
  'emails',
  'code_blocks',
  'executed_contracts',
  'legal_templates',
]);

export const DEFAULT_CONCEPT_PROTECT = Object.freeze([...CONCEPT_PROTECT_SCOPES]);

export const DEFAULT_FRESHNESS_DAYS = 180;
const DAY_MS = 86_400_000;
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'are', 'was', 'were', 'have',
  'has', 'had', 'not', 'but', 'can', 'will', 'all', 'any', 'our', 'about', 'what', 'when',
  'where', 'how', 'please', 'does', 'into', 'they', 'their', 'which', 'also', 'than', 'only',
  'been', 'being', 'more', 'most', 'such', 'other', 'each', 'very', 'some', 'just', 'then',
]);

function sha256(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

export function normalizeLayer(layer, fallback = 'core') {
  const raw = String(layer || '').trim().toLowerCase();
  if (raw === 'pulse' || raw === 'live' || raw === 'current' || raw === 'updates' || raw === 'stream') return 'pulse';
  if (raw === 'core' || raw === 'canon' || raw === 'internal' || raw === 'reference' || raw === 'static') return 'core';
  return fallback === 'pulse' ? 'pulse' : 'core';
}

export function inferKnowledgeLayer(input = {}) {
  if (input.knowledgeLayer) return normalizeLayer(input.knowledgeLayer, 'core');
  const origin = String(input.originApp || input.originType || '').trim().toLowerCase();
  const hay = `${input.title || ''} ${input.kind || ''} ${input.subject || ''} ${input.summary || ''}`.toLowerCase();
  if (/policy|standard|playbook|architecture|specification|sop|runbook|handbook|questionnaire|subprocessor/.test(hay)) {
    return 'core';
  }
  if (origin === 'agent_feeder' || origin === 'chat_intake') return 'pulse';
  if (/weekly|digest|update|announcement|release\s+notes?|changelog|incident|outage|briefing|status\s+report|ticket|triage|alert/.test(hay)) {
    return 'pulse';
  }
  return 'core';
}

export function normalizeCategory(category, fallback = 'general') {
  const raw = String(category || '').trim().toLowerCase();
  if (!raw) return fallback;
  if (KNOWLEDGE_CATEGORIES.includes(raw)) return raw;
  if (/strat|okr|board|vision|mission|exec|all[- ]hands|company/.test(raw)) return 'strategy';
  if (/prod|arch|spec|roadmap|feature|api|platform|eng|release|deploy/.test(raw)) return 'product';
  if (/sec|soc|iso|kms|encrypt|compliance|trust|infosec|vulnerab/.test(raw)) return 'security';
  if (/priv|gdpr|ccpa|dsar|dpa|pii|subprocessor|retention/.test(raw)) return 'privacy';
  if (/legal|contract|msa|nda|playbook|policy|corp|counsel|governance/.test(raw)) return 'legal';
  if (/cust|support|ticket|csat|account|onboard|helpdesk|escalation/.test(raw)) return 'customer';
  if (/fin|bill|invoic|tax|procure|budget|accounting|pricing/.test(raw)) return 'finance';
  if (/ops|oper|runbook|incident|devops|hr|people|it\b|vendor/.test(raw)) return 'operations';
  return fallback;
}

export function inferCategoryFromName(name, fallback = 'general') {
  return normalizeCategory(name, fallback);
}

/**
 * Splits a source document into bounded heading-aware chunks so documents stay well below
 * Firestore's 1 MiB ceiling while preserving exact quotes and section provenance.
 */
export function chunkDocumentText(text, { maxChunks = 64, maxChunkChars = 3200 } = {}) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    return { sha256: sha256(''), charCount: 0, headings: [], summary: '', chunks: [] };
  }
  const lines = normalized.split('\n');
  const sections = [];
  let currentHeading = 'Overview';
  let buffer = [];

  const flush = () => {
    const body = buffer.join('\n').trim();
    if (!body) return;
    if (body.length <= maxChunkChars) {
      sections.push({ section: currentHeading, text: body });
    } else {
      for (let i = 0; i < body.length && sections.length < maxChunks; i += maxChunkChars) {
        sections.push({ section: currentHeading, text: body.slice(i, i + maxChunkChars).trim() });
      }
    }
    buffer = [];
  };

  for (const line of lines) {
    const headingMatch = /^(?:#{1,4}\s+|(?:\d+(?:\.\d+)?)\.\s+[A-Z])(.+)$/.exec(line.trim());
    if (headingMatch && buffer.join('\n').trim().length >= 80) {
      flush();
      currentHeading = line.trim().replace(/^#+\s*/, '').slice(0, 120);
    } else if (headingMatch && buffer.length === 0) {
      currentHeading = line.trim().replace(/^#+\s*/, '').slice(0, 120);
    }
    buffer.push(line);
    if (sections.length >= maxChunks) break;
  }
  if (sections.length < maxChunks) flush();

  const chunks = sections.slice(0, maxChunks).map((s, index) => ({ index, section: s.section, text: s.text }));
  const headings = [...new Set(chunks.map((c) => c.section).filter(Boolean))];
  const summary = normalized.slice(0, 500);
  return {
    sha256: sha256(normalized),
    charCount: normalized.length,
    headings,
    summary,
    chunks,
  };
}

/**
 * Produces deterministic structured metadata (`abstract`, `keyFacts`, `keywords`) alongside
 * chunked sections for fast scannability by humans and agents alike.
 */
export function abstractDocument(text, { title = '', category = 'general', knowledgeLayer = 'core', maxFacts = 10 } = {}) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').trim();
  const chunked = chunkDocumentText(normalized);
  const lines = normalized.split('\n').map((l) => l.trim()).filter(Boolean);
  const proseLines = lines.filter((l) => !/^#{1,6}\s+/.test(l) && l.length >= 20);
  const rawAbstract = proseLines.slice(0, 4).join(' ').replace(/\s+/g, ' ').trim() || normalized.slice(0, 420);
  const abstract = rawAbstract.length > 420 ? `${rawAbstract.slice(0, 417)}...` : rawAbstract;

  const keyFacts = [];
  const seen = new Set();
  for (const l of lines) {
    if (keyFacts.length >= maxFacts) break;
    const isBullet = /^(?:[-*•]|\d+[.)])\s+/.test(l);
    const hasSignal = /\b(?:must|shall|never|always|required|within|every|days?|hours?|minutes?|sla|rotat|encrypt|approved|effective|deadline|\d+%|\$\d+)\b/i.test(l);
    if (!isBullet && !hasSignal) continue;
    if (/^#{1,6}\s+/.test(l) || /^\|[-\s|:]+\|$/.test(l)) continue;
    const fact = l.replace(/^(?:[-*•]|\d+[.)])\s+/, '').replace(/\s+/g, ' ').trim();
    if (fact.length < 18 || fact.length > 280) continue;
    const key = fact.toLowerCase().slice(0, 64);
    if (seen.has(key)) continue;
    seen.add(key);
    keyFacts.push(fact);
  }
  const freq = new Map();
  for (const tok of `${title} ${category} ${knowledgeLayer} ${normalized.slice(0, 20_000)}`.toLowerCase().split(/[^a-z0-9_-]+/)) {
    if (tok.length < 3 || STOP_WORDS.has(tok) || /^\d+$/.test(tok)) continue;
    freq.set(tok, (freq.get(tok) || 0) + 1);
  }
  const keywords = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 12).map(([k]) => k);
  return { ...chunked, abstract, keyFacts, keywords };
}

/** Parses RFC-4180 CSV text (multiline fields and escaped quotes supported) into string rows. */
export function parseCsvRows(csvText) {
  const input = String(csvText || '').replace(/^\uFEFF/, '');
  if (!input.trim()) return [];
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\r') {
      continue;
    } else if (ch === '\n') {
      row.push(cell.trim());
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  row.push(cell.trim());
  if (row.some((v) => v !== '')) rows.push(row);
  return rows;
}

/** Extracts structured Q&A precedent records from Sheet rows (arrays or objects). */
export function parseQaRows(rows, { defaultCategory = 'security', sourceDocId = '', sourceTitle = '', sourceRef = '' } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  let records = rows;
  if (Array.isArray(rows[0])) {
    const headers = rows[0].map((h) => String(h || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_'));
    records = rows.slice(1).map((r) => {
      const obj = {};
      headers.forEach((h, idx) => { if (h) obj[h] = r[idx] ?? ''; });
      return obj;
    });
  }
  const pick = (obj, keys) => {
    for (const k of keys) {
      for (const [ok, ov] of Object.entries(obj || {})) {
        const clean = ok.toLowerCase().replace(/[^a-z0-9]+/g, '_');
        if (clean === k || clean.includes(k)) {
          const val = String(ov || '').trim();
          if (val) return val;
        }
      }
    }
    return '';
  };

  const out = [];
  for (const row of records) {
    const question = pick(row, ['question', 'prompt', 'control', 'inquiry']);
    const approvedAnswer = pick(row, ['approved_answer', 'answer', 'response', 'standard_answer', 'position']);
    if (!question || !approvedAnswer) continue;
    const rawCat = pick(row, ['category', 'domain', 'stream']);
    const topic = pick(row, ['topic', 'area', 'section', 'clause']);
    const fallbackPosition = pick(row, ['fallback', 'fallback_position', 'notes']);
    const approvedBy = pick(row, ['approved_by', 'owner', 'approver']);
    const tagsRaw = pick(row, ['tags', 'keywords']);
    out.push({
      question,
      approvedAnswer,
      category: normalizeCategory(rawCat || topic, defaultCategory),
      topic,
      fallbackPosition,
      approvedBy,
      tags: tagsRaw ? tagsRaw.split(/[,;]+/).map((t) => t.trim()).filter(Boolean) : [],
      sourceDocIds: sourceDocId ? [sourceDocId] : [],
      sourceRef: sourceRef || sourceTitle || sourceDocId || '',
    });
  }
  return out;
}

export function sanitizePrecedentText(text, { redactTerms = [] } = {}) {
  let out = String(text || '').replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]');
  for (const term of redactTerms || []) {
    const t = String(term || '').trim();
    if (t.length < 3) continue;
    const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(escaped, 'gi'), '[counterparty]');
  }
  return out.trim();
}

function resolveNowMs(now = Date.now) {
  if (typeof now === 'function') return now();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
}

export function evaluateSourceFreshness(source, nowMs = Date.now()) {
  const layer = normalizeLayer(source?.knowledgeLayer, 'core');
  const tax = KNOWLEDGE_TAXONOMY[normalizeCategory(source?.category, 'general')] || KNOWLEDGE_TAXONOMY.general;
  const fallbackDays = layer === 'pulse' ? tax.pulseFreshnessDays : DEFAULT_FRESHNESS_DAYS;
  const freshnessDays = Number(source?.freshnessDays) > 0 ? Number(source.freshnessDays) : fallbackDays;
  const stamp = source?.driveModifiedTime || source?.verifiedAt || source?.syncedAt || source?.updatedAt || source?.createdAt || '';
  const parsed = Date.parse(stamp);
  if (!Number.isFinite(parsed)) return { ageDays: null, freshnessDays, isStale: false };
  const ageDays = Math.max(0, Math.floor((nowMs - parsed) / DAY_MS));
  return { ageDays, freshnessDays, isStale: ageDays > freshnessDays };
}

/**
 * Resolves which GCP project hosts Company Knowledge `(default)` Firestore collections so multiple
 * Paraclete instances in one organization share one hub project (`config/settings.company_knowledge_project`
 * or `config/addons.knowledge_desk.hub_project`).
 */
export function resolveKnowledgeProjectId(settingsDoc, localProjectId, addonsDoc = null) {
  const hubFromSettings = String(settingsDoc?.company_knowledge_project || '').trim();
  const hubFromAddons = addonsDoc?.knowledge_desk?.installed ? String(addonsDoc.knowledge_desk.hub_project || '').trim() : '';
  const hub = hubFromSettings || hubFromAddons;
  if (hub && /^(?:[a-z0-9.-]+:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(hub)) return hub;
  return String(localProjectId || '').trim();
}

export function sourceIdFromDriveId(driveId) {
  return `src_drive_${String(driveId || '').replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

export async function upsertCompanySource(db, input = {}, { now = Date.now } = {}) {
  const title = String(input.title || '').trim();
  if (!title) throw new Error('upsertCompanySource: title is required');
  const nowMs = resolveNowMs(now);
  const nowIso = new Date(nowMs).toISOString();
  const id = String(
    input.id
    || (input.driveId ? sourceIdFromDriveId(input.driveId) : `src_${sha256(`${title}|${input.kind || 'manual_doc'}`).slice(0, 12)}`),
  ).replace(/[^A-Za-z0-9_.-]/g, '_');

  const existing = await db.read(`${COLLECTIONS.companySources}/${id}`).catch(() => null);
  const content = input.content !== undefined ? String(input.content) : (existing?.chunks?.map((c) => c.text).join('\n\n') || existing?.summary || '');
  const category = normalizeCategory(input.category || existing?.category || inferCategoryFromName(title));
  const knowledgeLayer = normalizeLayer(input.knowledgeLayer || existing?.knowledgeLayer || inferKnowledgeLayer({ ...input, title }), 'core');
  const abstracted = input.kind === 'drive_folder'
    ? { sha256: existing?.sha256 || '', charCount: 0, headings: [], summary: String(input.summary || existing?.summary || ''), abstract: String(input.abstract || input.summary || existing?.abstract || ''), keyFacts: [], keywords: [], chunks: [] }
    : abstractDocument(content, { title, category, knowledgeLayer });

  const kind = SOURCE_KINDS.includes(input.kind) ? input.kind : (existing?.kind || (input.driveId ? 'drive_doc' : 'manual_doc'));
  const tax = KNOWLEDGE_TAXONOMY[category] || KNOWLEDGE_TAXONOMY.general;
  const defaultFresh = knowledgeLayer === 'pulse' ? tax.pulseFreshnessDays : DEFAULT_FRESHNESS_DAYS;
  const record = {
    id,
    kind,
    knowledgeLayer,
    title,
    category,
    driveId: String(input.driveId ?? existing?.driveId ?? ''),
    parentFolderId: String(input.parentFolderId ?? existing?.parentFolderId ?? ''),
    webViewLink: String(input.webViewLink ?? existing?.webViewLink ?? ''),
    mimeType: String(input.mimeType ?? existing?.mimeType ?? ''),
    syncMode: String(input.syncMode ?? existing?.syncMode ?? (input.importQa ? 'qa_sheet' : 'doc')),
    originType: String(input.originType ?? existing?.originType ?? (input.driveId ? 'drive' : 'manual')),
    originAgent: String(input.originAgent ?? existing?.originAgent ?? ''),
    status: input.status || 'active',
    piiFlagged: Boolean(input.piiFlagged ?? (input.status === 'quarantined_pii')),
    duplicateFlagged: Boolean(input.duplicateFlagged ?? existing?.duplicateFlagged),
    classificationSource: String(input.classificationSource || existing?.classificationSource || 'heuristic'),
    freshnessDays: Number(input.freshnessDays) > 0 ? Number(input.freshnessDays) : (existing?.freshnessDays || defaultFresh),
    tags: Array.isArray(input.tags) ? input.tags.map(String) : (existing?.tags || []),
    notes: Array.isArray(input.notes) ? input.notes : (existing?.notes || []),
    summary: input.summary !== undefined ? String(input.summary) : abstracted.summary,
    abstract: input.abstract !== undefined ? String(input.abstract) : (abstracted.abstract || abstracted.summary),
    keyFacts: Array.isArray(input.keyFacts) && input.keyFacts.length ? input.keyFacts : abstracted.keyFacts,
    keywords: Array.isArray(input.keywords) && input.keywords.length ? input.keywords : abstracted.keywords,
    headings: abstracted.headings,
    chunks: abstracted.chunks,
    charCount: abstracted.charCount,
    sha256: abstracted.sha256,
    driveModifiedTime: String(input.driveModifiedTime ?? existing?.driveModifiedTime ?? ''),
    syncedAt: input.syncedAt || nowIso,
    verifiedAt: input.verifiedAt || existing?.verifiedAt || nowIso,
    syncedBy: String(input.syncedBy || existing?.syncedBy || 'system'),
    isSimulation: Boolean(input.isSimulation ?? existing?.isSimulation),
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };
  await db.write(`${COLLECTIONS.companySources}/${id}`, record);
  return { ...record, ...evaluateSourceFreshness(record, nowMs) };
}

export async function getCompanySource(db, id, { now = Date.now } = {}) {
  const doc = await db.read(`${COLLECTIONS.companySources}/${id}`);
  if (!doc) return null;
  const knowledgeLayer = normalizeLayer(doc.knowledgeLayer, 'core');
  return {
    ...doc,
    id: doc.id || id,
    knowledgeLayer,
    abstract: doc.abstract || doc.summary || '',
    keyFacts: Array.isArray(doc.keyFacts) ? doc.keyFacts : [],
    keywords: Array.isArray(doc.keywords) ? doc.keywords : [],
    notes: Array.isArray(doc.notes) ? doc.notes : [],
    noteCount: Array.isArray(doc.notes) ? doc.notes.length : 0,
    ...evaluateSourceFreshness({ ...doc, knowledgeLayer }, resolveNowMs(now)),
  };
}

export async function listCompanySources(db, { category = '', kind = '', layer = '', sinceDays = 0, includeArchived = false, includeQuarantined = false, now = Date.now } = {}) {
  const rows = await db.query('', COLLECTIONS.companySources, [], { noOrderBy: true, limit: 350 });
  const nowMs = resolveNowMs(now);
  const normCat = category ? normalizeCategory(category) : '';
  const normLayer = layer && layer !== 'all' ? normalizeLayer(layer, '') : '';
  const cutoffMs = Number(sinceDays) > 0 ? nowMs - Number(sinceDays) * DAY_MS : 0;
  return rows
    .filter((r) => (includeArchived || r.status !== 'archived'))
    .filter((r) => (includeQuarantined || r.status !== 'quarantined_pii'))
    .map((r) => {
      const knowledgeLayer = normalizeLayer(r.knowledgeLayer, 'core');
      return {
        ...r,
        knowledgeLayer,
        abstract: r.abstract || r.summary || '',
        keyFacts: Array.isArray(r.keyFacts) ? r.keyFacts : [],
        keywords: Array.isArray(r.keywords) ? r.keywords : [],
        notes: Array.isArray(r.notes) ? r.notes : [],
        noteCount: Array.isArray(r.notes) ? r.notes.length : 0,
        ...evaluateSourceFreshness({ ...r, knowledgeLayer }, nowMs),
      };
    })
    .filter((r) => (!normCat || r.category === normCat))
    .filter((r) => (!kind || r.kind === kind))
    .filter((r) => (!normLayer || r.knowledgeLayer === normLayer))
    .filter((r) => {
      if (!cutoffMs) return true;
      const ms = Date.parse(r.updatedAt || r.createdAt || '');
      return !Number.isFinite(ms) || ms >= cutoffMs;
    })
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

export async function archiveCompanySource(db, id, { now = Date.now } = {}) {
  const cur = await db.read(`${COLLECTIONS.companySources}/${id}`);
  if (!cur) return null;
  const updated = { ...cur, status: 'archived', updatedAt: new Date(resolveNowMs(now)).toISOString() };
  await db.write(`${COLLECTIONS.companySources}/${id}`, updated);
  return updated;
}

export async function upsertCompanyPrecedent(db, input = {}, { now = Date.now } = {}) {
  const rawQuestion = String(input.question || '').trim();
  const rawAnswer = String(input.approvedAnswer || input.answer || '').trim();
  if (!rawQuestion || !rawAnswer) {
    throw new Error('upsertCompanyPrecedent: question and approvedAnswer are required');
  }
  const redactTerms = Array.isArray(input.redactTerms) ? input.redactTerms : [];
  const question = sanitizePrecedentText(rawQuestion, { redactTerms });
  const approvedAnswer = sanitizePrecedentText(rawAnswer, { redactTerms });
  const nowIso = new Date(resolveNowMs(now)).toISOString();
  const id = String(
    input.id || `prec_${sha256(`${question}|${input.category || 'general'}`).slice(0, 12)}`,
  ).replace(/[^A-Za-z0-9_.-]/g, '_');

  const existing = await db.read(`${COLLECTIONS.companyPrecedents}/${id}`).catch(() => null);
  const record = {
    id,
    knowledgeLayer: 'core',
    category: normalizeCategory(input.category || existing?.category || inferCategoryFromName(question)),
    topic: String(input.topic ?? existing?.topic ?? ''),
    question,
    approvedAnswer,
    fallbackPosition: sanitizePrecedentText(input.fallbackPosition ?? existing?.fallbackPosition ?? '', { redactTerms }),
    sourceDocIds: Array.isArray(input.sourceDocIds) ? [...new Set(input.sourceDocIds.filter(Boolean))] : (existing?.sourceDocIds || []),
    sourceOrigin: String(input.sourceOrigin || existing?.sourceOrigin || 'manual'),
    sourceRef: String(input.sourceRef || existing?.sourceRef || ''),
    approvedBy: String(input.approvedBy || existing?.approvedBy || 'system'),
    verifiedAt: input.verifiedAt || nowIso,
    tags: Array.isArray(input.tags) ? input.tags.map(String) : (existing?.tags || []),
    notes: Array.isArray(input.notes) ? input.notes : (existing?.notes || []),
    status: input.status || 'active',
    isSimulation: Boolean(input.isSimulation ?? existing?.isSimulation),
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };
  await db.write(`${COLLECTIONS.companyPrecedents}/${id}`, record);
  return record;
}

export async function listCompanyPrecedents(db, { category = '', includeRetired = false } = {}) {
  const rows = await db.query('', COLLECTIONS.companyPrecedents, [], { noOrderBy: true, limit: 350 });
  const normCat = category ? normalizeCategory(category) : '';
  return rows
    .filter((r) => (includeRetired || r.status !== 'retired'))
    .filter((r) => (!normCat || normalizeCategory(r.category, 'general') === normCat))
    .map((r) => ({
      ...r,
      knowledgeLayer: 'core',
      notes: Array.isArray(r.notes) ? r.notes : [],
      noteCount: Array.isArray(r.notes) ? r.notes.length : 0,
    }))
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

export async function retireCompanyPrecedent(db, id, { reason = '', now = Date.now } = {}) {
  const cur = await db.read(`${COLLECTIONS.companyPrecedents}/${id}`);
  if (!cur) return null;
  const updated = {
    ...cur,
    status: 'retired',
    retiredReason: String(reason || '').trim(),
    updatedAt: new Date(resolveNowMs(now)).toISOString(),
  };
  await db.write(`${COLLECTIONS.companyPrecedents}/${id}`, updated);
  return updated;
}

function escapeConceptRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseConceptAliases(rawAliases, canonical = '') {
  const list = Array.isArray(rawAliases)
    ? rawAliases
    : String(rawAliases || '').split(/[\n,;]+/);
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item || '').trim();
    if (!clean || clean === canonical || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.slice(0, 60);
}

function normalizeConceptProtect(rawProtect) {
  if (!Array.isArray(rawProtect)) return [...DEFAULT_CONCEPT_PROTECT];
  const valid = new Set(CONCEPT_PROTECT_SCOPES);
  return [...new Set(rawProtect.map((s) => String(s || '').trim()).filter((s) => valid.has(s)))];
}

export function isProtectedDocument(docMeta = {}, protectScopes = DEFAULT_CONCEPT_PROTECT) {
  const scopes = new Set(normalizeConceptProtect(protectScopes));
  if (!scopes.has('executed_contracts') && !scopes.has('legal_templates')) return false;
  const cat = normalizeCategory(docMeta.category || '', 'general');
  const sub = String(docMeta.subcategory || '').toLowerCase();
  const title = String(docMeta.title || '');
  const tags = Array.isArray(docMeta.tags) ? docMeta.tags.map((t) => String(t || '').toLowerCase()) : [];
  const hay = `${title} ${sub} ${tags.join(' ')}`;

  if (scopes.has('executed_contracts')) {
    if (tags.includes('executed_contract') || tags.includes('signed_contract')) return true;
    if ((cat === 'legal' || sub.includes('contract') || tags.includes('contract'))
      && /\b(executed|signed|countersigned|fully[- ]executed|client\s+contract|customer\s+agreement|msa|sow|baa|dpa|order\s+form)\b/i.test(hay)) {
      return true;
    }
  }
  if (scopes.has('legal_templates')) {
    if (tags.includes('legal_template') || tags.includes('contract_template')) return true;
    if ((cat === 'legal' || sub.includes('template'))
      && /\b(template|standard\s+form|playbook\s+clause|boilerplate)\b/i.test(hay)) {
      return true;
    }
  }
  return false;
}

/**
 * Deterministically normalizes text against canonical company concepts while protecting URLs,
 * emails, code blocks, and protected legal contracts/templates.
 */
export function normalizeTextWithConcepts(text, concepts = [], docMeta = {}) {
  const raw = String(text || '');
  if (!raw || !Array.isArray(concepts) || concepts.length === 0) {
    return { text: raw, replacements: [], flags: [], totalReplacements: 0, totalFlags: 0, protectedDoc: false };
  }
  const active = concepts
    .filter((c) => c && c.status !== 'retired' && String(c.canonical || '').trim())
    .sort((a, b) => String(b.canonical).length - String(a.canonical).length || String(a.canonical).localeCompare(String(b.canonical)));
  if (active.length === 0) {
    return { text: raw, replacements: [], flags: [], totalReplacements: 0, totalFlags: 0, protectedDoc: false };
  }

  let out = raw;
  const repMap = new Map();
  const flagMap = new Map();
  let protectedDocHit = false;

  for (const concept of active) {
    const canonical = String(concept.canonical).trim();
    const caseSensitive = concept.caseSensitive === true;
    const aliases = parseConceptAliases(concept.aliases, canonical);
    const terms = [...new Set(caseSensitive ? aliases : [...aliases, canonical])]
      .filter(Boolean)
      .sort((a, b) => b.length - a.length || a.localeCompare(b));
    if (terms.length === 0) continue;

    const protect = normalizeConceptProtect(concept.protect);
    const docProtected = isProtectedDocument(docMeta, protect);
    if (docProtected) protectedDocHit = true;

    let markerPrefix = '__PC_CONCEPT_MASK_';
    while (out.includes(markerPrefix)) markerPrefix += 'X';
    const masked = [];
    const maskMatch = (m) => {
      const token = `${markerPrefix}${masked.length}__`;
      masked.push(m);
      return token;
    };

    let working = out;
    if (protect.includes('code_blocks')) {
      working = working.replace(/```[\s\S]*?```/g, maskMatch);
      working = working.replace(/`[^`\n]+`/g, maskMatch);
    }
    if (protect.includes('urls')) {
      working = working.replace(/https?:\/\/[^\s)\]>,"']+/gi, maskMatch);
    }
    if (protect.includes('emails')) {
      working = working.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, maskMatch);
    }

    const pattern = new RegExp(
      `(?<![A-Za-z0-9_])(?:${terms.map(escapeConceptRegex).join('|')})(?![A-Za-z0-9_])`,
      caseSensitive ? 'g' : 'gi',
    );
    const isFlagOnly = concept.mode === 'flag_only' || docProtected;
    const reason = docProtected ? 'protected_document' : 'flag_only';

    working = working.replace(pattern, (matched) => {
      if (matched === canonical) return matched;
      if (isFlagOnly) {
        const key = `${concept.id || canonical}|${matched}|${reason}`;
        const prev = flagMap.get(key) || { conceptId: concept.id || '', canonical, from: matched, count: 0, reason };
        prev.count += 1;
        flagMap.set(key, prev);
        return matched;
      }
      const key = `${concept.id || canonical}|${matched}|${canonical}`;
      const prev = repMap.get(key) || { conceptId: concept.id || '', canonical, from: matched, to: canonical, count: 0 };
      prev.count += 1;
      repMap.set(key, prev);
      return canonical;
    });

    if (masked.length > 0) {
      const unmaskRe = new RegExp(`${escapeConceptRegex(markerPrefix)}(\\d+)__`, 'g');
      working = working.replace(unmaskRe, (_, idx) => masked[Number(idx)] ?? _);
    }
    out = working;
  }

  const replacements = [...repMap.values()];
  const flags = [...flagMap.values()];
  return {
    text: out,
    replacements,
    flags,
    totalReplacements: replacements.reduce((s, r) => s + r.count, 0),
    totalFlags: flags.reduce((s, f) => s + f.count, 0),
    protectedDoc: protectedDocHit,
  };
}

export function expandQueryWithConcepts(query, concepts = []) {
  const qStr = String(query || '').trim();
  if (!qStr || !Array.isArray(concepts) || concepts.length === 0) {
    return { expandedQuery: qStr, matchedConcepts: [] };
  }
  const additions = [];
  const matchedConcepts = [];
  for (const concept of concepts) {
    if (!concept || concept.status === 'retired' || !concept.canonical) continue;
    const canonical = String(concept.canonical).trim();
    const aliases = parseConceptAliases(concept.aliases, canonical);
    const terms = [canonical, ...aliases].filter(Boolean).sort((a, b) => b.length - a.length);
    if (terms.length === 0) continue;
    const re = new RegExp(`(?<![A-Za-z0-9_])(?:${terms.map(escapeConceptRegex).join('|')})(?![A-Za-z0-9_])`, 'i');
    const match = re.exec(qStr);
    if (!match) continue;
    matchedConcepts.push({ id: concept.id || '', canonical, matchedTerm: match[0] });
    additions.push(canonical);
    for (const alias of aliases.slice(0, 4)) additions.push(alias);
  }
  const expandedQuery = additions.length ? `${qStr} ${additions.join(' ')}` : qStr;
  return { expandedQuery, matchedConcepts };
}

export async function listCompanyConcepts(db, { kind = '', includeRetired = false, limit = 250 } = {}) {
  const rows = await db.query('', COLLECTIONS.companyConcepts, [], { noOrderBy: true, limit }).catch(() => []);
  const normKind = kind ? String(kind).trim().toLowerCase() : '';
  return rows
    .filter((r) => (includeRetired || r.status !== 'retired'))
    .filter((r) => (!normKind || String(r.kind || '').toLowerCase() === normKind))
    .sort((a, b) => String(a.canonical || '').localeCompare(String(b.canonical || '')));
}

function tokenizeQuery(query) {
  const raw = String(query || '').toLowerCase().split(/[^a-z0-9_.-]+/).filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
  return [...new Set(raw)];
}

function scoreTextOverlap(text, terms, fullLower) {
  if (!text) return 0;
  const hay = text.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (hay.includes(term)) score += term.length >= 5 ? 3 : 2;
  }
  if (fullLower.length >= 6 && hay.includes(fullLower)) score += 6;
  return score;
}

/**
 * Searches company sources (Core & Pulse) and approved precedents with hybrid lexical, heading,
 * abstract/keyFacts, tag, and freshness/recency ranking.
 */
export async function searchCompanyKnowledge(db, {
  query = '',
  category = '',
  layer = 'all',
  kind = 'all',
  freshOnly = false,
  sinceDays = 0,
  limit = 8,
  now = Date.now,
  includeZeroOverlap = false,
} = {}) {
  const qStr = String(query || '').trim();
  const normLayer = layer && layer !== 'all' ? normalizeLayer(layer, '') : '';
  const wantSources = kind === 'all' || kind === 'sources' || kind === 'source';
  const wantPrecedents = (kind === 'all' || kind === 'precedents' || kind === 'precedent') && normLayer !== 'pulse';
  const normCat = category ? normalizeCategory(category) : '';
  const nowMs = resolveNowMs(now);

  const [concepts, sources, precedents] = await Promise.all([
    qStr ? listCompanyConcepts(db).catch(() => []) : [],
    wantSources ? listCompanySources(db, { category: normCat, layer: normLayer, sinceDays, now: nowMs }) : [],
    wantPrecedents ? listCompanyPrecedents(db, { category: normCat }) : [],
  ]);
  const { expandedQuery } = expandQueryWithConcepts(qStr, concepts);
  const terms = tokenizeQuery(expandedQuery);
  const fullLower = qStr.toLowerCase();

  const hits = [];
  const semanticExtra = [];
  const wantSemanticPool = Boolean(includeZeroOverlap && qStr);

  for (const p of precedents) {
    const pNotesText = (p.notes || []).map((n) => n.text).join(' ');
    const titleScore = scoreTextOverlap(`${p.topic} ${p.question} ${(p.tags || []).join(' ')}`, terms, fullLower) * 2.0;
    const answerScore = scoreTextOverlap(`${p.approvedAnswer} ${p.fallbackPosition} ${pNotesText}`, terms, fullLower);
    const total = terms.length === 0 ? 1 : titleScore + answerScore;
    const item = {
      hitType: 'precedent',
      knowledgeLayer: 'core',
      id: p.id,
      driveId: '',
      webViewLink: '',
      title: p.question,
      category: normalizeCategory(p.category, 'general'),
      section: p.topic || p.category,
      abstract: String(p.approvedAnswer || '').slice(0, 320),
      keyFacts: p.fallbackPosition ? [p.approvedAnswer, `Fallback: ${p.fallbackPosition}`] : [p.approvedAnswer],
      snippet: `${p.approvedAnswer}${p.fallbackPosition ? ` | Fallback: ${p.fallbackPosition}` : ''}`.slice(0, 600),
      score: Number((total + 3.0).toFixed(2)),
      isStale: false,
      ageDays: 0,
      approvedBy: p.approvedBy || '',
      verifiedAt: p.verifiedAt || '',
      updatedAt: p.updatedAt || '',
      fallbackPosition: p.fallbackPosition || '',
      sourceDocIds: p.sourceDocIds || [],
      sourceRef: p.sourceRef || '',
      notes: Array.isArray(p.notes) ? p.notes : [],
      noteCount: Array.isArray(p.notes) ? p.notes.length : 0,
    };
    if (terms.length > 0 && total <= 0) {
      if (wantSemanticPool) semanticExtra.push({ ...item, score: 0 });
      continue;
    }
    hits.push(item);
  }

  for (const s of sources) {
    if (s.kind === 'drive_folder') continue;
    if (freshOnly && s.isStale) continue;
    const titleWeight = scoreTextOverlap(s.title, terms, fullLower) * 2.0;
    const metaWeight = scoreTextOverlap(`${(s.tags || []).join(' ')} ${(s.keywords || []).join(' ')} ${(s.headings || []).join(' ')}`, terms, fullLower) * 1.2;
    const sNotesText = (s.notes || []).map((n) => n.text).join(' ');
    const abstractWeight = scoreTextOverlap(`${s.abstract || s.summary} ${(s.keyFacts || []).join(' ')} ${sNotesText}`, terms, fullLower) * 1.1;
    let bestChunk = { section: s.headings?.[0] || 'Summary', text: s.abstract || s.summary || '' };
    let bestChunkScore = 0;
    for (const chunk of s.chunks || []) {
      const sc = scoreTextOverlap(`${chunk.section} ${chunk.text}`, terms, fullLower);
      if (sc > bestChunkScore) {
        bestChunkScore = sc;
        bestChunk = chunk;
      }
    }
    const base = terms.length === 0 ? 1 : titleWeight + metaWeight + Math.max(abstractWeight, bestChunkScore);
    let adjusted = s.isStale ? base * 0.8 : base;
    if (s.knowledgeLayer === 'pulse') {
      const updatedMs = Date.parse(s.updatedAt || s.syncedAt || '');
      const ageDays = Number.isFinite(updatedMs) ? Math.max(0, (nowMs - updatedMs) / DAY_MS) : 99;
      if (ageDays <= 7) adjusted += 2.5;
      else if (ageDays <= 30) adjusted += 1.0;
    } else if (!s.isStale) {
      adjusted += 0.8;
    }

    const item = {
      hitType: 'source',
      knowledgeLayer: normalizeLayer(s.knowledgeLayer, 'core'),
      id: s.id,
      driveId: s.driveId || '',
      webViewLink: s.webViewLink || '',
      title: s.title,
      category: s.category,
      section: bestChunk.section || 'Overview',
      abstract: s.abstract || s.summary || '',
      keyFacts: Array.isArray(s.keyFacts) ? s.keyFacts : [],
      snippet: String(bestChunk.text || s.abstract || s.summary || '').slice(0, 650),
      score: Number(adjusted.toFixed(2)),
      isStale: Boolean(s.isStale),
      ageDays: s.ageDays ?? null,
      approvedBy: '',
      verifiedAt: s.verifiedAt || s.syncedAt || '',
      updatedAt: s.updatedAt || '',
      fallbackPosition: '',
      sourceDocIds: s.driveId ? [s.driveId] : [],
      sourceRef: s.driveId ? `drive:${s.driveId}` : s.id,
      notes: Array.isArray(s.notes) ? s.notes : [],
      noteCount: Array.isArray(s.notes) ? s.notes.length : 0,
    };
    if (terms.length > 0 && base <= 0) {
      if (wantSemanticPool) semanticExtra.push({ ...item, score: 0 });
      continue;
    }
    hits.push(item);
  }

  const maxLimit = Math.max(1, Math.min(Number(limit) || 8, 50));
  hits.sort((a, b) => b.score - a.score || (a.hitType === 'precedent' ? -1 : 1));
  if (wantSemanticPool) return [...hits, ...semanticExtra];

  return hits.slice(0, maxLimit);
}

/** Renders a bounded context block for brain recall without leaking full raw documents. */
export function renderKnowledgeRecallBlock(hits, { maxChars = 1800 } = {}) {
  if (!Array.isArray(hits) || hits.length === 0) return '';
  const lines = ['## Company Knowledge (authoritative sources & approved precedents)'];
  let len = lines[0].length;
  for (const h of hits) {
    const layerTag = String(h.knowledgeLayer || 'core').toUpperCase();
    const badge = h.hitType === 'precedent'
      ? `CORE·PRECEDENT(${h.category}, approved=${h.approvedBy || 'curator'}${h.sourceRef ? `, ref=${h.sourceRef}` : ''})`
      : `${layerTag}·SOURCE(${h.category}${h.driveId ? `, drive=${h.driveId}` : ''}${h.isStale ? `, STALE ${h.ageDays}d` : ''})`;
    const noteText = Array.isArray(h.notes) && h.notes.length > 0 ? ` | Note: ${String(h.notes[h.notes.length - 1].text || '').replace(/\s+/g, ' ').slice(0, 100)}` : '';
    const line = `- [${badge}] ${h.title}${h.section && h.hitType === 'source' ? ` (${h.section})` : ''}: ${String(h.hitType === 'precedent' ? (h.snippet || h.abstract) : (h.abstract || h.snippet) || '').replace(/\s+/g, ' ').slice(0, 320)}${noteText}`;
    if (len + line.length + 1 > maxChars) break;
    lines.push(line);
    len += line.length + 1;
  }
  return lines.length > 1 ? lines.join('\n') : '';
}
