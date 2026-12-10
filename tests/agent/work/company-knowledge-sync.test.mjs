import test from 'node:test';
import assert from 'node:assert/strict';
import { FOLDER_MIME, GOOGLE_TYPES } from '../../../agent/providers/drive.mjs';
import { syncAllRegisteredDriveSources, syncDriveTarget } from '../../../agent/work/company-knowledge-sync.mjs';
import { listCompanyPrecedents, listCompanySources } from '../../../agent/work/company-knowledge.mjs';

function makeFakeDb() {
  const store = new Map();
  return {
    async read(path) {
      const v = store.get(path);
      return v ? structuredClone(v) : null;
    },
    async write(path, data) {
      store.set(path, { ...structuredClone(data), id: path.split('/').pop() });
      return store.get(path);
    },
    async query(_parent, col) {
      const prefix = `${col}/`;
      return [...store.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => structuredClone(v));
    },
  };
}

function makeFakeDrive() {
  const files = {
    folder_root_1234567890: { id: 'folder_root_1234567890', name: '01-Product and Security', mimeType: FOLDER_MIME, modifiedTime: '2026-12-10T01:00:00Z' },
    doc_prod_1234567890123: { id: 'doc_prod_1234567890123', name: 'Product Architecture Spec', mimeType: GOOGLE_TYPES.document, modifiedTime: '2026-12-10T01:00:00Z', webViewLink: 'https://docs.google.com/document/d/doc_prod_1234567890123/edit' },
    sheet_qa_1234567890123: { id: 'sheet_qa_1234567890123', name: 'Security Q&A Master', mimeType: GOOGLE_TYPES.spreadsheet, modifiedTime: '2026-12-10T01:00:00Z' },
  };
  const exports = {
    doc_prod_1234567890123: '# Product Retention\nBackups purge automatically after 30 days.',
    sheet_qa_1234567890123: 'Question,Answer,Category\n"Do you encrypt at rest?","Yes, AES-256.",security',
  };
  return {
    async getMeta(id) { return files[id]; },
    async find({ folderId }) {
      if (folderId === 'folder_root_1234567890') {
        return { files: [files.doc_prod_1234567890123, files.sheet_qa_1234567890123] };
      }
      return { files: [] };
    },
    async export(id) { return Buffer.from(exports[id], 'utf8'); },
  };
}

test('syncDriveTarget indexes folder Docs, Q&A Sheets, and skips unchanged files on second pass', async () => {
  const db = makeFakeDb();
  const drive = makeFakeDrive();

  const first = await syncDriveTarget({
    drive,
    kbDb: db,
    target: 'https://drive.google.com/drive/folders/folder_root_1234567890',
    actor: 'admin@example.com',
  });
  assert.equal(first.syncedSources.length, 2);
  assert.equal(first.importedPrecedents, 1);

  const sources = await listCompanySources(db);
  assert.equal(sources.length, 3);
  const precedents = await listCompanyPrecedents(db);
  assert.equal(precedents.length, 1);
  assert.match(precedents[0].approvedAnswer, /AES-256/);

  const second = await syncAllRegisteredDriveSources({ drive, kbDb: db });
  assert.equal(second.syncedSources.length, 0);
  assert.ok(second.skipped.length >= 2);
});
