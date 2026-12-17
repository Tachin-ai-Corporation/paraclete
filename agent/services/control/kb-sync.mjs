// agent/services/control/kb-sync.mjs: runs the dashboard-signed `kb_sync` control command on the VM,
// syncing a Drive folder, Doc, Sheet, Slides deck, or all active registered Drive sources into
// `company_sources` and `company_precedents` without editing original Drive files.

import { COLLECTIONS } from '../../storage/collections.mjs';
import { getCompanySource, resolveKnowledgeProjectId } from '../../work/company-knowledge.mjs';
import { syncAllRegisteredDriveSources, syncDriveTarget } from '../../work/company-knowledge-sync.mjs';

/**
 * Resolves the target Knowledge Firestore client and syncs one Drive target or all registered
 * Drive sources.
 */
export async function runKbSync({ drive, db, params = {}, decisions = null, log = () => {}, now = () => new Date(), actor = 'admin' }) {
  const settingsDoc = await db.read(`${COLLECTIONS.config}/settings`).catch(() => null);
  const targetProject = resolveKnowledgeProjectId(settingsDoc, db.projectId || null);
  const kbDb = targetProject && typeof db.forProject === 'function' ? db.forProject(targetProject) : db;
  const clockMs = () => now().getTime();
  const force = params?.force === true;

  let summary;
  if (params?.drive) {
    summary = await syncDriveTarget({
      drive,
      kbDb,
      target: String(params.drive),
      category: params.category ? String(params.category) : '',
      freshnessDays: Number(params.freshness_days) > 0 ? Number(params.freshness_days) : 180,
      importQa: params.qa_sheet === true,
      actor,
      force,
      decisions,
      log,
      now: clockMs,
    });
  } else if (params?.source_id) {
    const src = await getCompanySource(kbDb, String(params.source_id), { now: clockMs });
    if (!src || !src.driveId) {
      throw new Error(`Company source '${params.source_id}' not found or has no Drive id`);
    }
    summary = await syncDriveTarget({
      drive,
      kbDb,
      target: src.driveId,
      category: params.category ? String(params.category) : src.category,
      freshnessDays: src.freshnessDays,
      importQa: params.qa_sheet === true || src.syncMode === 'qa_sheet',
      actor,
      force,
      decisions,
      log,
      now: clockMs,
    });
  } else {
    summary = await syncAllRegisteredDriveSources({
      drive,
      kbDb,
      actor,
      force,
      decisions,
      log,
      now: clockMs,
    });
  }

  return {
    checked_at: now().toISOString(),
    project: targetProject || null,
    ...summary,
  };
}
