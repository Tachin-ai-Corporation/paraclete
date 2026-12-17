// agent/work/company-knowledge.mjs: shared company source documents (Core Canon & Live Pulse)
// and approved Q&A precedents stored in root Firestore collections so every Paraclete role, brain
// organ, CLI skill, and co-hosted Desk add-on shares live grounded context.
// Pure helpers here handle layer/category normalization, deterministic document abstraction
// (`abstract`, `keyFacts`, `keywords`), chunking, CSV/Q&A parsing, PII sanitization, freshness,
// and hybrid ranking; Drive API fetching lives in agent/work/company-knowledge-sync.mjs.

import { createHash } from 'node:crypto';
import { COLLECTIONS } from '../storage/collections.mjs';
import {
  choiceQuestion,
  noulQuestion,
  readChoiceAnswer,
  readNoulScore,
  readScoreAnswer,
  scoreQuestion,
} from '../providers/vertex-decisions.mjs';

export const KB_RERANK_DEFAULTS = Object.freeze({
  enabled: true,
  minScore: 1.6,
  maxCandidates: 40,
});

const KB_RELEVANCE_RUBRIC = Object.freeze([
  '0: Irrelevant — unrelated subject or policy',
  '1: Tangential — shares loose terminology only',
  '2: Relevant — useful company source or precedent for this topic',
  '3: Directly authoritative — exact policy, Q&A precedent, or commitment answering this request',
]);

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

export async function listCompanySources(db, { category = '', kind = '', layer = '', sinceDays = 0, includeArchived = false, now = Date.now } = {}) {
  const rows = await db.query('', COLLECTIONS.companySources, [], { noOrderBy: true, limit: 350 });
  const nowMs = resolveNowMs(now);
  const normCat = category ? normalizeCategory(category) : '';
  const normLayer = layer && layer !== 'all' ? normalizeLayer(layer, '') : '';
  const cutoffMs = Number(sinceDays) > 0 ? nowMs - Number(sinceDays) * DAY_MS : 0;
  return rows
    .filter((r) => (includeArchived || r.status !== 'archived'))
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
  decisions = null,
  decisionsSettings = {},
  log = () => {},
} = {}) {
  const qStr = String(query || '').trim();
  const terms = tokenizeQuery(qStr);
  const fullLower = qStr.toLowerCase();
  const normLayer = layer && layer !== 'all' ? normalizeLayer(layer, '') : '';
  const wantSources = kind === 'all' || kind === 'sources' || kind === 'source';
  const wantPrecedents = (kind === 'all' || kind === 'precedents' || kind === 'precedent') && normLayer !== 'pulse';
  const normCat = category ? normalizeCategory(category) : '';
  const nowMs = resolveNowMs(now);

  const [sources, precedents] = await Promise.all([
    wantSources ? listCompanySources(db, { category: normCat, layer: normLayer, sinceDays, now: nowMs }) : [],
    wantPrecedents ? listCompanyPrecedents(db, { category: normCat }) : [],
  ]);

  const hits = [];
  const semanticExtra = [];
  const wantSemanticPool = Boolean(decisions && typeof decisions.decide === 'function' && (decisionsSettings?.enabled ?? KB_RERANK_DEFAULTS.enabled) && qStr);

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
  if (wantSemanticPool) {
    const cfg = { ...KB_RERANK_DEFAULTS, ...(decisionsSettings || {}) };
    const maxCand = Number.isInteger(cfg.maxCandidates) && cfg.maxCandidates > 0 ? cfg.maxCandidates : KB_RERANK_DEFAULTS.maxCandidates;
    const pool = [...hits, ...semanticExtra].slice(0, maxCand);
    if (pool.length > 0) {
      const req = buildKnowledgeRerankRequest({ query: qStr, candidates: pool });
      const res = await decisions.decide({ stage: 'kb_rerank', input: req.input, questions: req.questions });
      if (res?.ok) {
        const reranked = evaluateKnowledgeRerank(res.answers, pool, { minScore: cfg.minScore, limit: maxLimit });
        log('INFO', `[kb-rerank] scored ${pool.length} KB items -> ${reranked.length} relevant in ${res.durationMs || 0}ms`);
        return reranked;
      }
      log('WARN', `[kb-rerank] Decision2 unavailable (${res?.error || 'unknown'}); using lexical KB hits`);
    }
  }

  return hits.slice(0, maxLimit);
}

/**
 * Builds a single-pass Decision2 request to semantically score candidate Company Knowledge items
 * against `query`.
 *
 * @param {object} p
 * @param {string}   p.query
 * @param {object[]} p.candidates
 * @returns {{input: string, questions: Record<string, object>}}
 */
export function buildKnowledgeRerankRequest({ query, candidates = [] }) {
  const lines = candidates.map((h, i) => {
    const body = String(h.snippet || h.abstract || '').replace(/\s+/g, ' ').trim().slice(0, 260);
    return `K${i + 1}: [${h.hitType}:${h.category}] ${h.title} — ${body}`;
  });
  const input = [
    '## Query',
    String(query || '').trim().slice(0, 1500),
    '',
    '## Candidate Company Knowledge Items',
    ...lines,
  ].join('\n');
  const questions = {};
  candidates.forEach((_h, i) => {
    questions[`k_${i + 1}`] = scoreQuestion(
      `Rate how relevant knowledge item K${i + 1} is to answering the Query.`,
      KB_RELEVANCE_RUBRIC,
    );
  });
  return { input, questions };
}

/**
 * Evaluates Decision2 scores for Company Knowledge candidates, filtering below `minScore` and
 * sorting best-first while preserving lexical & precedent tie-breakers.
 *
 * @param {object}   answers
 * @param {object[]} candidates
 * @param {object}   [opts]
 * @param {number}   [opts.minScore=1.6]
 * @param {number}   [opts.limit=8]
 * @returns {object[]}
 */
export function evaluateKnowledgeRerank(answers, candidates = [], {
  minScore = KB_RERANK_DEFAULTS.minScore,
  limit = 8,
} = {}) {
  if (!answers || typeof answers !== 'object') return [];
  const scored = [];
  candidates.forEach((item, i) => {
    const parsed = readScoreAnswer(answers[`k_${i + 1}`]);
    if (parsed.score === null || parsed.score < minScore) return;
    scored.push({ ...item, semanticScore: Number(parsed.score.toFixed(3)) });
  });
  return scored
    .sort((a, b) => (b.semanticScore - a.semanticScore) || (b.score - a.score) || (a.hitType === 'precedent' ? -1 : 1))
    .slice(0, Math.max(1, limit));
}

/**
 * Classifies a Company Knowledge document (9 categories, core vs. pulse layer, PII presence, and
 * duplicate check) via one Decision2 pass, failing open to deterministic heuristics when disabled
 * or unavailable.
 *
 * @param {object} p
 * @param {string}        [p.title]
 * @param {string}        [p.kind]
 * @param {string}        [p.subject]
 * @param {string}        [p.summary]
 * @param {string}        [p.bodyPreview]
 * @param {string[]}      [p.existingTitles]
 * @param {object|null}   [p.decisions]
 * @returns {Promise<{category: string, layer: string, containsPii: boolean, isDuplicate: boolean, usedDecisions: boolean, confidence?: object}>}
 */
export async function classifyCompanyKnowledgeWithDecisions({
  title = '',
  kind = '',
  subject = '',
  summary = '',
  bodyPreview = '',
  existingTitles = [],
  decisions = null,
} = {}) {
  const fallbackCategory = normalizeCategory(`${title} ${kind} ${subject} ${summary}`, 'general');
  const fallbackLayer = inferKnowledgeLayer({ title, kind, subject, summary });
  if (!decisions || typeof decisions.decide !== 'function') {
    return { category: fallbackCategory, layer: fallbackLayer, containsPii: false, isDuplicate: false, usedDecisions: false };
  }

  const input = [
    `Title: ${String(title || '').trim()}`,
    ...(kind ? [`Kind: ${String(kind).trim()}`] : []),
    ...(subject ? [`Subject: ${String(subject).trim()}`] : []),
    ...(summary ? [`Summary: ${String(summary).trim().slice(0, 600)}`] : []),
    ...(bodyPreview ? [`Body Excerpt:\n${String(bodyPreview).trim().slice(0, 2000)}`] : []),
    ...(existingTitles.length ? [`Existing Indexed Titles:\n- ${existingTitles.slice(0, 25).join('\n- ')}`] : []),
  ].join('\n');

  const categoryCriteria = Object.fromEntries(
    KNOWLEDGE_CATEGORIES.map((id) => [id, KNOWLEDGE_TAXONOMY[id]?.label || id]),
  );
  const questions = {
    category: choiceQuestion('Which knowledge category best fits this document?', categoryCriteria),
    layer: choiceQuestion('Should this document live in Core Canon or Live Pulse?', {
      core: 'Durable company canon: policies, standards, playbooks, architectures, SOPs, handbooks, legal/security specs',
      pulse: 'Point-in-time live operational update: weekly digest, announcement, release notes, incident update, ticket triage, chat note',
    }),
    contains_pii: noulQuestion(
      'Does the document excerpt contain unredacted personal identifiers (private emails, phone numbers, SSNs, home addresses, or confidential personal employee/customer records)?',
      {
        trueDescription: 'Unredacted sensitive personal identifiers or private HR/customer data present.',
        falseDescription: 'Corporate product/policy/security content without unredacted sensitive personal data (corporate contact placeholders excluded).',
      },
    ),
  };
  if (existingTitles.length > 0) {
    questions.is_duplicate = noulQuestion(
      'Does this document duplicate one of the Existing Indexed Titles?',
      {
        trueDescription: 'Covers the exact same document, version, or update already listed in Existing Indexed Titles.',
        falseDescription: 'New or substantially distinct document not covered by Existing Indexed Titles.',
      },
    );
  }

  const res = await decisions.decide({ stage: 'kb_classify', input, questions });
  if (!res?.ok) {
    return { category: fallbackCategory, layer: fallbackLayer, containsPii: false, isDuplicate: false, usedDecisions: false };
  }

  const catAns = readChoiceAnswer(res.answers?.category);
  const layerAns = readChoiceAnswer(res.answers?.layer);
  const piiScore = readNoulScore(res.answers?.contains_pii) ?? 0;
  const dupScore = existingTitles.length > 0 ? (readNoulScore(res.answers?.is_duplicate) ?? 0) : 0;

  const catConf = catAns.choice ? (catAns.probabilities[catAns.choice] ?? catAns.confidence ?? 0) : 0;
  const layerConf = layerAns.choice ? (layerAns.probabilities[layerAns.choice] ?? layerAns.confidence ?? 0) : 0;

  return {
    category: catConf >= 0.6 && KNOWLEDGE_CATEGORIES.includes(catAns.choice) ? catAns.choice : fallbackCategory,
    layer: layerConf >= 0.6 && KNOWLEDGE_LAYERS.includes(layerAns.choice) ? layerAns.choice : fallbackLayer,
    containsPii: piiScore >= 0.85,
    isDuplicate: dupScore >= 0.85,
    usedDecisions: true,
    confidence: { category: catConf, layer: layerConf, containsPii: piiScore, isDuplicate: dupScore },
  };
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
