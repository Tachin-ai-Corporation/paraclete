// agent/work/company-knowledge-hub.mjs: resolves the active Company Knowledge Hub GCP project for
// VM organs and skill CLIs, combining explicit settings/addons config with Cloud Resource Manager
// auto-discovery from agent/providers/addon-client.mjs without pulling providers/ into dashboard/.

import { discoverKnowledgeHubProject } from '../providers/addon-client.mjs';
import { resolveKnowledgeProjectId } from './company-knowledge.mjs';

/**
 * Resolves the active Company Knowledge Hub project, falling back to automatic CRM discovery of an
 * accessible `labels.paraclete:knowledge-curator` instance when no explicit setting exists locally.
 */
export async function resolveKnowledgeHub({
  db = null,
  settingsDoc = null,
  addonsDoc = null,
  localProject = '',
  getAccessToken = null,
  fetch = globalThis.fetch,
  now = Date.now,
} = {}) {
  const explicit = resolveKnowledgeProjectId(settingsDoc, localProject, addonsDoc);
  if ((explicit && explicit !== localProject) || addonsDoc?.knowledge_desk?.installed === true) {
    return { projectId: explicit, addonsDoc };
  }
  const discovered = await discoverKnowledgeHubProject({
    db,
    getAccessToken,
    fetch,
    localProject,
    now,
  }).catch(() => null);
  if (discovered?.projectId) {
    return { projectId: discovered.projectId, addonsDoc: discovered.addons };
  }
  return { projectId: explicit, addonsDoc };
}
