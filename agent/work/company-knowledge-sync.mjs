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
  normalizeCategory,
  parseCsvRows,
  parseQaRows,
  sourceIdFromDriveId,
  upsertCompanyPrecedent,
  upsertCompanySource,
} from './company-knowledge.mjs';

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
  freshnessDays = 180,
  importQa = false,
  actor = 'agent',
  force = false,
  isSimulation = false,
  now = Date.now,
}) {
  let meta = file;
  if (meta.mimeType === SHORTCUT_MIME && meta.shortcutDetails?.targetId) {
    meta = await drive.getMeta(meta.shortcutDetails.targetId);
  }
  const id = sourceIdFromDriveId(meta.id);
  const resolvedCategory = normalizeCategory(category || inferCategoryFromName(meta.name));
  const isQaSheet = Boolean(importQa) && meta.mimeType === GOOGLE_TYPES.spreadsheet;

  if (!force) {
    const existing = await kbDb.read(`company_sources/${id}`).catch(() => null);
    if (
      existing
      && existing.driveModifiedTime
      && existing.driveModifiedTime === meta.modifiedTime
      && existing.status === 'active'
      && (existing.chunks?.length || 0) > 0
      && (!isQaSheet || existing.syncMode === 'qa_sheet')
    ) {
      return { action: 'skipped', id, title: meta.name, precedents: 0 };
    }
  }

  const read = await readDriveFileContent(drive, meta);
  if (!read) {
    return { action: 'unsupported', id, title: meta.name, mimeType: meta.mimeType, precedents: 0 };
  }

  await upsertCompanySource(kbDb, {
    id,
    kind: read.kind,
    title: meta.name,
    category: resolvedCategory,
    driveId: meta.id,
    parentFolderId,
    webViewLink: meta.webViewLink || '',
    mimeType: meta.mimeType,
    syncMode: isQaSheet ? 'qa_sheet' : 'doc',
    freshnessDays,
    content: read.text,
    driveModifiedTime: meta.modifiedTime || '',
    syncedBy: actor,
    isSimulation,
  }, { now });

  let precedents = 0;
  if (isQaSheet) {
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

  return { action: 'synced', id, title: meta.name, precedents };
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
  now = Date.now,
}) {
  const driveId = parseDriveLink(target);
  if (!driveId) throw new Error(`Invalid Drive link or id: '${target}'`);
  const meta = await drive.getMeta(driveId);
  const synced = [];
  const skipped = [];
  const errors = [];
  let importedPrecedents = 0;

  if (meta.mimeType !== FOLDER_MIME) {
    const res = await syncSingleDriveFile({
      drive, kbDb, file: meta, category, freshnessDays, importQa, actor, force, isSimulation, now,
    });
    if (res.action === 'synced') synced.push(res.id);
    else skipped.push({ id: res.id, reason: res.action });
    importedPrecedents += res.precedents;
    return { targetId: driveId, kind: 'file', syncedSources: synced, skipped, importedPrecedents, errors };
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
        freshnessDays,
        importQa: qaMode,
        actor,
        force,
        isSimulation,
        now,
      });
      if (res.action === 'synced') synced.push(res.id);
      else skipped.push({ id: res.id, reason: res.action });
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

  return { targetId: driveId, kind: 'folder', syncedSources: synced, skipped, importedPrecedents, errors };
}

/** Re-syncs all active Drive folders and registered standalone Drive sources in `company_sources`. */
export async function syncAllRegisteredDriveSources({
  drive,
  kbDb,
  actor = 'agent',
  force = false,
  now = Date.now,
}) {
  const sources = await kbDb.query('', 'company_sources', [], { noOrderBy: true, limit: 300 });
  const targets = sources.filter((s) => s.status === 'active' && s.driveId && (s.kind === 'drive_folder' || !s.parentFolderId));
  const syncedSources = [];
  const skipped = [];
  const errors = [];
  let importedPrecedents = 0;

  for (const src of targets) {
    try {
      const res = await syncDriveTarget({
        drive,
        kbDb,
        target: src.driveId,
        category: src.category,
        freshnessDays: src.freshnessDays,
        importQa: src.syncMode === 'qa_sheet',
        actor,
        force,
        isSimulation: Boolean(src.isSimulation),
        now,
      });
      syncedSources.push(...res.syncedSources);
      skipped.push(...res.skipped);
      errors.push(...res.errors);
      importedPrecedents += res.importedPrecedents;
    } catch (err) {
      errors.push({ id: src.id, driveId: src.driveId, error: err.message });
    }
  }
  return { targetsChecked: targets.length, syncedSources: [...new Set(syncedSources)], skipped, importedPrecedents, errors };
}
