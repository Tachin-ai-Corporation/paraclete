// dashboard/lib/server/company-knowledge.mjs: server-side Company Knowledge service for the
// Paraclete dashboard. Resolves the configured Knowledge hub project (`config/settings`), reads and
// writes `company_sources` and `company_precedents`, supports search, manual Docs, Drive link
// registration (sync triggered via signed `kb_sync`), and Q&A table bulk import.

import {
  archiveCompanySource,
  getCompanySource,
  listCompanyPrecedents,
  listCompanySources,
  parseCsvRows,
  parseQaRows,
  resolveKnowledgeProjectId,
  retireCompanyPrecedent,
  searchCompanyKnowledge,
  sourceIdFromDriveId,
  upsertCompanyPrecedent,
  upsertCompanySource,
} from '../../../agent/work/company-knowledge.mjs';
import { HttpError } from './errors.mjs';

const DOC_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

function extractDriveId(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^[A-Za-z0-9_-]{19,128}$/.test(s)) return s;
  const m = /\/(?:d|folders)\/([A-Za-z0-9_-]{10,128})|[?&]id=([A-Za-z0-9_-]{10,128})/.exec(s);
  return m ? (m[1] || m[2]) : null;
}

export async function resolveKnowledgeStore(runtime) {
  const [settingsDoc, addonsDoc] = await Promise.all([
    runtime.db.read(`${runtime.collections.config}/settings`, { strict: true }).catch(() => null),
    runtime.db.read(`${runtime.collections.config}/addons`).catch(() => null),
  ]);
  const project = resolveKnowledgeProjectId(settingsDoc || {}, runtime.settings.project, addonsDoc);
  const db = typeof runtime.db.forProject === 'function' ? runtime.db.forProject(project) : runtime.db;
  return { db, project };
}

export async function readCompanyKnowledge(runtime, { query = '', category = '', layer = '' } = {}) {
  const { db, project } = await resolveKnowledgeStore(runtime);
  const readAddons = (targetDb) => targetDb.read(`${runtime.collections.config}/addons`).catch(() => null);
  const [sources, precedents, hits, localAddons, hubAddons] = await Promise.all([
    listCompanySources(db, { category, layer }),
    listCompanyPrecedents(db, { category }),
    query ? searchCompanyKnowledge(db, { query, category, layer: layer || 'all', limit: 12 }) : [],
    readAddons(runtime.db),
    project !== runtime.settings.project ? readAddons(db) : null,
  ]);
  const kd = (hubAddons?.knowledge_desk?.installed ? hubAddons.knowledge_desk : null)
    || (localAddons?.knowledge_desk?.installed ? localAddons.knowledge_desk : null);
  const knowledgeDesk = kd ? {
    installed: true,
    url: kd.url || kd.default_url || null,
    workerUrl: kd.worker_url || kd.api_url || null,
    hubProject: kd.hub_project || project,
  } : null;

  return {
    hubProject: project,
    localProject: runtime.settings.project,
    knowledgeDesk,
    sources: sources.map(({ chunks: _c, ...meta }) => meta),
    precedents,
    hits,
  };
}

export async function readCompanySourceDetail(runtime, id) {
  if (!DOC_ID.test(String(id || ''))) throw new HttpError(400, 'Invalid source id');
  const { db } = await resolveKnowledgeStore(runtime);
  const src = await getCompanySource(db, id);
  if (!src) throw new HttpError(404, 'Company source not found');
  return src;
}

export async function createCompanyKnowledgeItem(runtime, body = {}, user) {
  if (user?.role !== 'admin') throw new HttpError(403, 'Only a dashboard admin can modify company knowledge');
  const { db } = await resolveKnowledgeStore(runtime);
  const action = String(body.action || '').trim();

  if (action === 'register_drive') {
    const driveId = extractDriveId(body.drive);
    if (!driveId) throw new HttpError(400, 'Provide a valid Google Drive folder, Doc, or Sheet link or id');
    const isFolder = String(body.drive || '').includes('/folders/') || body.kind === 'drive_folder';
    const kind = isFolder ? 'drive_folder' : (body.qaSheet ? 'drive_sheet' : 'drive_doc');
    const source = await upsertCompanySource(db, {
      id: sourceIdFromDriveId(driveId),
      kind,
      title: String(body.title || `Drive ${isFolder ? 'Folder' : 'Source'} (${driveId.slice(0, 8)})`).trim(),
      category: body.category || 'general',
      driveId,
      webViewLink: /^https?:\/\//i.test(String(body.drive || '')) ? String(body.drive).trim() : '',
      syncMode: body.qaSheet ? 'qa_sheet' : (isFolder ? 'folder' : 'doc'),
      freshnessDays: Number(body.freshnessDays) > 0 ? Number(body.freshnessDays) : 180,
      summary: String(body.summary || 'Registered via Dashboard — run Sync from Drive to pull latest content.'),
      syncedBy: user.email,
    });
    return { ok: true, kind: 'source', source };
  }

  if (action === 'add_precedent') {
    if (!body.question || !body.approvedAnswer) throw new HttpError(400, 'question and approvedAnswer are required');
    const precedent = await upsertCompanyPrecedent(db, {
      question: body.question,
      approvedAnswer: body.approvedAnswer,
      category: body.category || 'general',
      topic: body.topic || '',
      fallbackPosition: body.fallbackPosition || '',
      sourceDocIds: Array.isArray(body.sourceDocIds) ? body.sourceDocIds : [],
      sourceRef: body.sourceRef || 'dashboard',
      sourceOrigin: 'dashboard_approved',
      approvedBy: user.email,
    });
    return { ok: true, kind: 'precedent', precedent };
  }

  if (action === 'import_qa_csv') {
    const rawCsv = String(body.csv || '').trim();
    if (!rawCsv) throw new HttpError(400, 'csv text is required');
    const qaItems = parseQaRows(parseCsvRows(rawCsv), {
      defaultCategory: body.category || 'security',
      sourceRef: String(body.sourceRef || 'dashboard_csv_import'),
    });
    if (qaItems.length === 0) throw new HttpError(400, 'No valid Question + Answer columns found in CSV');
    const imported = [];
    for (const item of qaItems) {
      imported.push(await upsertCompanyPrecedent(db, {
        ...item,
        sourceOrigin: 'csv_import',
        approvedBy: item.approvedBy || user.email,
      }));
    }
    return { ok: true, kind: 'qa_import', importedCount: imported.length, precedents: imported };
  }

  if (!body.title || !body.content) throw new HttpError(400, 'title and content are required');
  const source = await upsertCompanySource(db, {
    kind: 'manual_doc',
    title: body.title,
    category: body.category || 'general',
    freshnessDays: Number(body.freshnessDays) > 0 ? Number(body.freshnessDays) : 180,
    content: body.content,
    syncedBy: user.email,
  });
  return { ok: true, kind: 'source', source };
}

export async function updateCompanyKnowledgeItem(runtime, id, body = {}, user) {
  if (user?.role !== 'admin') throw new HttpError(403, 'Only a dashboard admin can update company knowledge');
  if (!DOC_ID.test(String(id || ''))) throw new HttpError(400, 'Invalid item id');
  const { db } = await resolveKnowledgeStore(runtime);
  if (body.itemType === 'precedent') {
    const retired = await retireCompanyPrecedent(db, id, { reason: body.reason || `Retired by ${user.email}` });
    if (!retired) throw new HttpError(404, 'Precedent not found');
    return { ok: true, precedent: retired };
  }
  const archived = await archiveCompanySource(db, id);
  if (!archived) throw new HttpError(404, 'Source not found');
  return { ok: true, source: archived };
}
