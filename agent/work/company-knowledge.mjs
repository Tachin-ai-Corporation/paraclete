// agent/work/company-knowledge.mjs: shared company source documents (product, security posture,
// playbooks, policies) and approved Q&A precedents stored in root Firestore collections so every
// Paraclete role, brain organ, CLI skill, and co-hosted Desk add-on shares live grounded context.
// Pure helpers here handle chunking, CSV/Q&A parsing, PII sanitization, freshness, and hybrid
// ranking; Drive API fetching lives in agent/work/company-knowledge-sync.mjs.

import { createHash } from 'node:crypto';
import { COLLECTIONS } from '../storage/collections.mjs';

export const KNOWLEDGE_CATEGORIES = Object.freeze([
  'product',
  'security',
  'privacy',
  'legal',
  'finance',
  'operations',
  'general',
]);

export const SOURCE_KINDS = Object.freeze([
  'drive_folder',
  'drive_doc',
  'drive_sheet',
  'drive_slides',
  'drive_file',
  'manual_doc',
]);

export const DEFAULT_FRESHNESS_DAYS = 180;
const DAY_MS = 86_400_000;
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'are', 'was', 'were', 'have',
  'has', 'had', 'not', 'but', 'can', 'will', 'all', 'any', 'our', 'about', 'what', 'when',
  'where', 'how', 'please', 'does', 'into', 'they', 'their', 'which', 'also', 'than',
]);

function sha256(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

export function normalizeCategory(category, fallback = 'general') {
  const raw = String(category || '').trim().toLowerCase();
  if (!raw) return fallback;
  if (KNOWLEDGE_CATEGORIES.includes(raw)) return raw;
  if (/prod|arch|spec|roadmap|feature|api|platform/.test(raw)) return 'product';
  if (/sec|soc|iso|kms|encrypt|compliance|trust|infosec/.test(raw)) return 'security';
  if (/priv|gdpr|ccpa|dsar|dpa|pii|subprocessor/.test(raw)) return 'privacy';
  if (/legal|contract|msa|nda|playbook|policy|corp|counsel|governance/.test(raw)) return 'legal';
  if (/fin|bill|invoic|tax|procure|budget|accounting/.test(raw)) return 'finance';
  if (/ops|oper|runbook|incident|devops|support|hr|people/.test(raw)) return 'operations';
  return fallback;
}

export function inferCategoryFromName(name, fallback = 'general') {
  return normalizeCategory(name, fallback);
}

/**
 * Splits a source document into bounded heading-aware chunks so documents stay well below
 * Firestore's 1 MiB ceiling while preserving exact quotes and section provenance.
 */
export function chunkDocumentText(text, { maxChunks = 24, maxChunkChars = 3200 } = {}) {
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
  const freshnessDays = Number(source?.freshnessDays) > 0 ? Number(source.freshnessDays) : DEFAULT_FRESHNESS_DAYS;
  const stamp = source?.driveModifiedTime || source?.verifiedAt || source?.syncedAt || source?.updatedAt || source?.createdAt || '';
  const parsed = Date.parse(stamp);
  if (!Number.isFinite(parsed)) return { ageDays: null, freshnessDays, isStale: false };
  const ageDays = Math.max(0, Math.floor((nowMs - parsed) / DAY_MS));
  return { ageDays, freshnessDays, isStale: ageDays > freshnessDays };
}

/**
 * Resolves which GCP project hosts Company Knowledge `(default)` Firestore collections so multiple
 * Paraclete instances in one organization can point at one shared hub project.
 */
export function resolveKnowledgeProjectId(settingsDoc, localProjectId) {
  const hub = String(settingsDoc?.company_knowledge_project || '').trim();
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
  const content = input.content !== undefined ? String(input.content) : (existing?.content || '');
  const chunked = input.kind === 'drive_folder'
    ? { sha256: existing?.sha256 || '', charCount: 0, headings: [], summary: String(input.summary || existing?.summary || ''), chunks: [] }
    : chunkDocumentText(content);

  const kind = SOURCE_KINDS.includes(input.kind) ? input.kind : (existing?.kind || (input.driveId ? 'drive_doc' : 'manual_doc'));
  const category = normalizeCategory(input.category || existing?.category || inferCategoryFromName(title));
  const record = {
    id,
    kind,
    title,
    category,
    driveId: String(input.driveId ?? existing?.driveId ?? ''),
    parentFolderId: String(input.parentFolderId ?? existing?.parentFolderId ?? ''),
    webViewLink: String(input.webViewLink ?? existing?.webViewLink ?? ''),
    mimeType: String(input.mimeType ?? existing?.mimeType ?? ''),
    syncMode: String(input.syncMode ?? existing?.syncMode ?? (input.importQa ? 'qa_sheet' : 'doc')),
    status: input.status || 'active',
    freshnessDays: Number(input.freshnessDays) > 0 ? Number(input.freshnessDays) : (existing?.freshnessDays || DEFAULT_FRESHNESS_DAYS),
    tags: Array.isArray(input.tags) ? input.tags.map(String) : (existing?.tags || []),
    summary: input.summary !== undefined ? String(input.summary) : chunked.summary,
    headings: chunked.headings,
    chunks: chunked.chunks,
    charCount: chunked.charCount,
    sha256: chunked.sha256,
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
  return { ...doc, id: doc.id || id, ...evaluateSourceFreshness(doc, resolveNowMs(now)) };
}

export async function listCompanySources(db, { category = '', kind = '', includeArchived = false, now = Date.now } = {}) {
  const rows = await db.query('', COLLECTIONS.companySources, [], { noOrderBy: true, limit: 300 });
  const nowMs = resolveNowMs(now);
  const normCat = category ? normalizeCategory(category) : '';
  return rows
    .filter((r) => (includeArchived || r.status !== 'archived'))
    .filter((r) => (!normCat || r.category === normCat))
    .filter((r) => (!kind || r.kind === kind))
    .map((r) => ({ ...r, ...evaluateSourceFreshness(r, nowMs) }))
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
    status: input.status || 'active',
    isSimulation: Boolean(input.isSimulation ?? existing?.isSimulation),
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };
  await db.write(`${COLLECTIONS.companyPrecedents}/${id}`, record);
  return record;
}

export async function listCompanyPrecedents(db, { category = '', includeRetired = false } = {}) {
  const rows = await db.query('', COLLECTIONS.companyPrecedents, [], { noOrderBy: true, limit: 300 });
  const normCat = category ? normalizeCategory(category) : '';
  return rows
    .filter((r) => (includeRetired || r.status !== 'retired'))
    .filter((r) => (!normCat || r.category === normCat))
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
 * Searches company sources and approved precedents with hybrid lexical, heading, tag, and freshness
 * ranking. Works identically across Paraclete CLI/brain and Desk web applications.
 */
export async function searchCompanyKnowledge(db, {
  query = '',
  category = '',
  kind = 'all',
  limit = 8,
  now = Date.now,
} = {}) {
  const qStr = String(query || '').trim();
  const terms = tokenizeQuery(qStr);
  const fullLower = qStr.toLowerCase();
  const wantSources = kind === 'all' || kind === 'sources' || kind === 'source';
  const wantPrecedents = kind === 'all' || kind === 'precedents' || kind === 'precedent';
  const normCat = category ? normalizeCategory(category) : '';
  const nowMs = resolveNowMs(now);

  const [sources, precedents] = await Promise.all([
    wantSources ? listCompanySources(db, { category: normCat, now: nowMs }) : [],
    wantPrecedents ? listCompanyPrecedents(db, { category: normCat }) : [],
  ]);

  const hits = [];

  for (const p of precedents) {
    const titleScore = scoreTextOverlap(`${p.topic} ${p.question} ${(p.tags || []).join(' ')}`, terms, fullLower) * 1.5;
    const answerScore = scoreTextOverlap(`${p.approvedAnswer} ${p.fallbackPosition}`, terms, fullLower);
    const total = terms.length === 0 ? 1 : titleScore + answerScore;
    if (terms.length > 0 && total <= 0) continue;
    hits.push({
      hitType: 'precedent',
      id: p.id,
      driveId: '',
      webViewLink: '',
      title: p.question,
      category: p.category,
      section: p.topic || p.category,
      snippet: `${p.approvedAnswer}${p.fallbackPosition ? ` | Fallback: ${p.fallbackPosition}` : ''}`.slice(0, 600),
      score: Number((total + 1.5).toFixed(2)),
      isStale: false,
      ageDays: 0,
      approvedBy: p.approvedBy || '',
      verifiedAt: p.verifiedAt || '',
      fallbackPosition: p.fallbackPosition || '',
      sourceDocIds: p.sourceDocIds || [],
      sourceRef: p.sourceRef || '',
    });
  }

  for (const s of sources) {
    if (s.kind === 'drive_folder') continue;
    const metaScore = scoreTextOverlap(`${s.title} ${(s.headings || []).join(' ')} ${(s.tags || []).join(' ')} ${s.summary}`, terms, fullLower) * 1.3;
    let bestChunk = { section: s.headings?.[0] || 'Summary', text: s.summary || '' };
    let bestChunkScore = 0;
    for (const chunk of s.chunks || []) {
      const sc = scoreTextOverlap(`${chunk.section} ${chunk.text}`, terms, fullLower);
      if (sc > bestChunkScore) {
        bestChunkScore = sc;
        bestChunk = chunk;
      }
    }
    const total = terms.length === 0 ? 1 : metaScore + bestChunkScore;
    if (terms.length > 0 && total <= 0) continue;
    const adjusted = s.isStale ? total * 0.85 : total;
    hits.push({
      hitType: 'source',
      id: s.id,
      driveId: s.driveId || '',
      webViewLink: s.webViewLink || '',
      title: s.title,
      category: s.category,
      section: bestChunk.section || 'Overview',
      snippet: String(bestChunk.text || s.summary || '').slice(0, 650),
      score: Number(adjusted.toFixed(2)),
      isStale: Boolean(s.isStale),
      ageDays: s.ageDays ?? null,
      approvedBy: '',
      verifiedAt: s.verifiedAt || s.syncedAt || '',
      fallbackPosition: '',
      sourceDocIds: s.driveId ? [s.driveId] : [],
      sourceRef: s.driveId ? `drive:${s.driveId}` : s.id,
    });
  }

  return hits
    .sort((a, b) => b.score - a.score || (a.hitType === 'precedent' ? -1 : 1))
    .slice(0, Math.max(1, Math.min(Number(limit) || 8, 50)));
}

/** Renders a bounded context block for brain recall without leaking full raw documents. */
export function renderKnowledgeRecallBlock(hits, { maxChars = 1800 } = {}) {
  if (!Array.isArray(hits) || hits.length === 0) return '';
  const lines = ['## Company Knowledge (authoritative sources & approved precedents)'];
  let len = lines[0].length;
  for (const h of hits) {
    const badge = h.hitType === 'precedent'
      ? `PRECEDENT(${h.category}, approved=${h.approvedBy || 'counsel'}${h.sourceRef ? `, ref=${h.sourceRef}` : ''})`
      : `SOURCE(${h.category}${h.driveId ? `, drive=${h.driveId}` : ''}${h.isStale ? `, STALE ${h.ageDays}d` : ''})`;
    const line = `- [${badge}] ${h.title}${h.section && h.hitType === 'source' ? ` (${h.section})` : ''}: ${String(h.snippet || '').replace(/\s+/g, ' ').slice(0, 320)}`;
    if (len + line.length + 1 > maxChars) break;
    lines.push(line);
    len += line.length + 1;
  }
  return lines.length > 1 ? lines.join('\n') : '';
}
