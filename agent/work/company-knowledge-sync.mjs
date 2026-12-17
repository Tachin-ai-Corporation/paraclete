// agent/work/company-knowledge-sync.mjs: syncs Google Drive folders, Google Docs, Google Sheets,
// Google Slides, and Q&A spreadsheets into company_sources and company_precedents using the agent's
// own Drive client (service account or Workspace DWD) without modifying any original Drive file.

import {
  FOLDER_MIME,
  GOOGLE_TYPES,
  SHORTCUT_MIME,
  parseDriveLink,
} from '../providers/drive.mjs';
import {
  inferCategoryFromName,
  inferKnowledgeLayer,
  listCompanySources,
  normalizeCategory,
  parseCsvRows,
  parseQaRows,
  sourceIdFromDriveId,
  upsertCompanyPrecedent,
  upsertCompanySource,
} from './company-knowledge.mjs';
import { classifyCompanyKnowledgeWithDecisions } from './company-knowledge-decisions.mjs';

const MAX_TEXT_DOWNLOAD_BYTES = 2 * 1024 * 1024;
const TEXT_MIMES = new Set(['text/plain', 'text/markdown', 'text/csv', 'application/json']);

function exportConfigForMime(mimeType, name = '') {
  if (mimeType === GOOGLE_TYPES.document) return { kind: 'drive_doc', mimeType: 'text/markdown' };
  if (mimeType === GOOGLE_TYPES.spreadsheet) return { kind: 'drive_sheet', mimeType: 'text/csv' };
  if (mimeType === GOOGLE_TYPES.presentation) return { kind: 'drive_slides', mimeType: 'text/plain' };
  const lower = String(name || '').toLowerCase();
  if (TEXT_MIMES.has(mimeType) || /\.(md|txt|csv|json)$/i.test(lower)) return { kind: 'drive_file', download: true };
  return null;
}

async function readDriveFileContent(drive, meta) {
  const cfg = exportConfigForMime(meta.mimeType, meta.name);
  if (!cfg) return null;
  if (cfg.download) {
    const dl = await drive.download(meta.id, { maxBytes: MAX_TEXT_DOWNLOAD_BYTES });
    return { kind: cfg.kind, text: dl.bytes.toString('utf8') };
  }
  const buf = await drive.export(meta.id, cfg.mimeType);
  return { kind: cfg.kind, text: buf.toString('utf8') };
}

async function syncSingleDriveFile({
  drive,
  kbDb,
  file,
  parentFolderId = '',
  category = '',
  explicitCategory = false,
  freshnessDays = 180,
  importQa = false,
  actor = 'agent',
  force = false,
  isSimulation = false,
  decisions = null,
  existingTitles = [],
  log = () => {},
  now = Date.now,
}) {
  let meta = file;
  if (meta.mimeType === SHORTCUT_MIME && meta.shortcutDetails?.targetId) {
    meta = await drive.getMeta(meta.shortcutDetails.targetId);
  }
  const id = sourceIdFromDriveId(meta.id);
  const fallbackCategory = normalizeCategory(category || inferCategoryFromName(meta.name));
  const isQaSheet = Boolean(importQa) && meta.mimeType === GOOGLE_TYPES.spreadsheet;

  if (!force) {
    const existing = await kbDb.read(`company_sources/${id}`).catch(() => null);
    if (
      existing
      && existing.driveModifiedTime
      && existing.driveModifiedTime === meta.modifiedTime
      && (existing.status === 'active' || existing.status === 'quarantined_pii')
      && (existing.chunks?.length || 0) > 0
      && (!isQaSheet || existing.syncMode === 'qa_sheet')
    ) {
      return { action: 'skipped', id, title: meta.name, precedents: 0, quarantined: false, duplicate: false };
    }
  }

  const read = await readDriveFileContent(drive, meta);
  if (!read) {
    return { action: 'unsupported', id, title: meta.name, mimeType: meta.mimeType, precedents: 0, quarantined: false, duplicate: false };
  }

  let resolvedCategory = fallbackCategory;
  let resolvedLayer = inferKnowledgeLayer({ title: meta.name, kind: read.kind, summary: read.text.slice(0, 400) });
  let piiFlagged = false;
  let duplicateFlagged = false;
  let classificationSource = 'heuristic';

  if (decisions && typeof decisions.decide === 'function') {
    const otherTitles = (existingTitles || []).filter((t) => t && t !== meta.name);
    const cls = await classifyCompanyKnowledgeWithDecisions({
      title: meta.name,
      kind: read.kind,
      summary: read.text.slice(0, 500),
      bodyPreview: read.text.slice(0, 2000),
      existingTitles: otherTitles,
      decisions,
    });
    if (cls.usedDecisions) {
      classificationSource = 'decision2';
      if (!explicitCategory) resolvedCategory = cls.category;
      resolvedLayer = cls.layer;
      piiFlagged = Boolean(cls.containsPii);
      duplicateFlagged = Boolean(cls.isDuplicate);
      if (piiFlagged) {
        log('WARN', `[kb-sync] quarantined PII document "${meta.name}" (${id})`);
      } else if (duplicateFlagged) {
        log('INFO', `[kb-sync] flagged potential duplicate "${meta.name}" (${id})`);
      }
    }
  }

  await upsertCompanySource(kbDb, {
    id,
    kind: read.kind,
    knowledgeLayer: resolvedLayer,
    title: meta.name,
    category: resolvedCategory,
    driveId: meta.id,
    parentFolderId,
    webViewLink: meta.webViewLink || '',
    mimeType: meta.mimeType,
    syncMode: isQaSheet ? 'qa_sheet' : 'doc',
    freshnessDays,
    status: piiFlagged ? 'quarantined_pii' : 'active',
    piiFlagged,
    duplicateFlagged,
    classificationSource,
    content: read.text,
    driveModifiedTime: meta.modifiedTime || '',
    syncedBy: actor,
    isSimulation,
  }, { now });

  let precedents = 0;
  if (isQaSheet && !piiFlagged) {
    const qaItems = parseQaRows(parseCsvRows(read.text), {
      defaultCategory: resolvedCategory === 'general' ? 'security' : resolvedCategory,
      sourceDocId: meta.id,
      sourceTitle: meta.name,
      sourceRef: `drive:${meta.id}`,
    });
    for (let i = 0; i < qaItems.length; i += 1) {
      await upsertCompanyPrecedent(kbDb, {
        id: `prec_sheet_${meta.id}_${i + 1}`,
        ...qaItems[i],
        sourceOrigin: 'qa_sheet',
        approvedBy: qaItems[i].approvedBy || actor,
        isSimulation,
      }, { now });
      precedents += 1;
    }
  }

  return { action: 'synced', id, title: meta.name, precedents, quarantined: piiFlagged, duplicate: duplicateFlagged };
}

/**
 * Syncs a Drive folder (recursive 1 subfolder level) or individual Doc/Sheet/Slides/text file into
 * `company_sources` and (for `--qa-sheet`) `company_precedents`.
 */
export async function syncDriveTarget({
  drive,
  kbDb,
  target,
  category = '',
  freshnessDays = 180,
  importQa = false,
  actor = 'agent',
  force = false,
  isSimulation = false,
  decisions = null,
  existingTitles = null,
  log = () => {},
  now = Date.now,
}) {
  const driveId = parseDriveLink(target);
  if (!driveId) throw new Error(`Invalid Drive link or id: '${target}'`);
  const meta = await drive.getMeta(driveId);
  const synced = [];
  const skipped = [];
  const quarantined = [];
  const duplicates = [];
  const errors = [];
  let importedPrecedents = 0;

  let knownTitles = Array.isArray(existingTitles) ? [...existingTitles] : null;
  if (knownTitles === null && decisions && typeof decisions.decide === 'function') {
    try {
      const existingRows = await listCompanySources(kbDb, { now });
      knownTitles = existingRows.filter((r) => r.kind !== 'drive_folder' && r.title).map((r) => r.title);
    } catch { knownTitles = []; }
  }
  const titlePool = knownTitles || [];

  if (meta.mimeType !== FOLDER_MIME) {
    const res = await syncSingleDriveFile({
      drive, kbDb, file: meta, category, explicitCategory: Boolean(category), freshnessDays,
      importQa, actor, force, isSimulation, decisions, existingTitles: titlePool, log, now,
    });
    if (res.action === 'synced') synced.push(res.id);
    else skipped.push({ id: res.id, reason: res.action });
    if (res.quarantined) quarantined.push({ id: res.id, title: res.title });
    if (res.duplicate) duplicates.push({ id: res.id, title: res.title });
    importedPrecedents += res.precedents;
    return { targetId: driveId, kind: 'file', syncedSources: synced, skipped, quarantined, duplicates, importedPrecedents, errors };
  }

  const rootCategory = category ? normalizeCategory(category) : inferCategoryFromName(meta.name);
  await upsertCompanySource(kbDb, {
    id: sourceIdFromDriveId(driveId),
    kind: 'drive_folder',
    title: meta.name,
    category: rootCategory,
    driveId,
    webViewLink: meta.webViewLink || '',
    mimeType: FOLDER_MIME,
    syncMode: importQa ? 'qa_sheet' : 'folder',
    freshnessDays,
    summary: `Registered Drive reference folder (${meta.name})`,
    driveModifiedTime: meta.modifiedTime || '',
    syncedBy: actor,
    isSimulation,
  }, { now });

  const children = (await drive.find({ folderId: driveId, limit: 200 })).files || [];
  const visitFile = async (child, parentId, inheritedCat) => {
    try {
      const qaMode = importQa || /\b(q&a|qa|questionnaire)\b/i.test(child.name || '');
      const res = await syncSingleDriveFile({
        drive,
        kbDb,
        file: child,
        parentFolderId: parentId,
        category: inheritedCat,
        explicitCategory: Boolean(category),
        freshnessDays,
        importQa: qaMode,
        actor,
        force,
        isSimulation,
        decisions,
        existingTitles: titlePool,
        log,
        now,
      });
      if (res.action === 'synced') {
        synced.push(res.id);
        if (res.title && !res.quarantined && !titlePool.includes(res.title)) titlePool.push(res.title);
      } else {
        skipped.push({ id: res.id, reason: res.action });
      }
      if (res.quarantined) quarantined.push({ id: res.id, title: res.title });
      if (res.duplicate) duplicates.push({ id: res.id, title: res.title });
      importedPrecedents += res.precedents;
    } catch (err) {
      errors.push({ id: child.id, name: child.name, error: err.message });
    }
  };

  for (const child of children) {
    if (child.mimeType === FOLDER_MIME) {
      const subCat = inferCategoryFromName(child.name, rootCategory);
      const subFiles = (await drive.find({ folderId: child.id, limit: 200 })).files || [];
      for (const sf of subFiles) {
        if (sf.mimeType !== FOLDER_MIME) await visitFile(sf, child.id, subCat);
      }
      continue;
    }
    await visitFile(child, driveId, category ? rootCategory : inferCategoryFromName(child.name, rootCategory));
  }

  return { targetId: driveId, kind: 'folder', syncedSources: synced, skipped, quarantined, duplicates, importedPrecedents, errors };
}

/** Re-syncs all active Drive folders and registered standalone Drive sources in `company_sources`. */
export async function syncAllRegisteredDriveSources({
  drive,
  kbDb,
  actor = 'agent',
  force = false,
  decisions = null,
  log = () => {},
  now = Date.now,
}) {
  const sources = await kbDb.query('', 'company_sources', [], { noOrderBy: true, limit: 300 });
  const targets = sources.filter((s) => s.status === 'active' && s.driveId && (s.kind === 'drive_folder' || !s.parentFolderId));
  const titlePool = sources.filter((s) => s.status === 'active' && s.kind !== 'drive_folder' && s.title).map((s) => s.title);
  const syncedSources = [];
  const skipped = [];
  const quarantined = [];
  const duplicates = [];
  const errors = [];
  let importedPrecedents = 0;

  for (const src of targets) {
    try {
      const res = await syncDriveTarget({
        drive,
        kbDb,
        target: src.driveId,
        category: src.kind === 'drive_folder' ? '' : src.category,
        freshnessDays: src.freshnessDays,
        importQa: src.syncMode === 'qa_sheet',
        actor,
        force,
        isSimulation: Boolean(src.isSimulation),
        decisions,
        existingTitles: titlePool,
        log,
        now,
      });
      syncedSources.push(...res.syncedSources);
      skipped.push(...res.skipped);
      quarantined.push(...(res.quarantined || []));
      duplicates.push(...(res.duplicates || []));
      errors.push(...res.errors);
      importedPrecedents += res.importedPrecedents;
    } catch (err) {
      errors.push({ id: src.id, driveId: src.driveId, error: err.message });
    }
  }
  return { targetsChecked: targets.length, syncedSources: [...new Set(syncedSources)], skipped, quarantined, duplicates, importedPrecedents, errors };
}
