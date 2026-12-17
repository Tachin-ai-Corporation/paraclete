import test from 'node:test';
import assert from 'node:assert/strict';
import { FOLDER_MIME, GOOGLE_TYPES } from '../../../agent/providers/drive.mjs';
import { syncAllRegisteredDriveSources, syncDriveTarget } from '../../../agent/work/company-knowledge-sync.mjs';
import { listCompanyPrecedents, listCompanySources, searchCompanyKnowledge } from '../../../agent/work/company-knowledge.mjs';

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

test('syncDriveTarget quarantines PII documents and flags duplicates when Decision2 is wired', async () => {
  const db = makeFakeDb();
  const baseDrive = makeFakeDrive();
  const drive = {
    async getMeta(id) {
      if (id === 'doc_pii_1234567890123') {
        return { id, name: 'Miscellaneous Spreadsheet Notes', mimeType: GOOGLE_TYPES.document, modifiedTime: '2026-12-12T00:00:00Z' };
      }
      if (id === 'doc_dup_1234567890123') {
        return { id, name: 'Product Architecture Spec (Copy)', mimeType: GOOGLE_TYPES.document, modifiedTime: '2026-12-12T00:00:00Z' };
      }
      return baseDrive.getMeta(id);
    },
    async find({ folderId }) {
      const res = await baseDrive.find({ folderId });
      return {
        files: [
          ...res.files,
          { id: 'doc_pii_1234567890123', name: 'Miscellaneous Spreadsheet Notes', mimeType: GOOGLE_TYPES.document, modifiedTime: '2026-12-12T00:00:00Z' },
          { id: 'doc_dup_1234567890123', name: 'Product Architecture Spec (Copy)', mimeType: GOOGLE_TYPES.document, modifiedTime: '2026-12-12T00:00:00Z' },
        ],
      };
    },
    async export(id) {
      if (id === 'doc_pii_1234567890123') return Buffer.from('Employee Jane Doe SSN 123-45-6789 home address 742 Evergreen Terrace', 'utf8');
      if (id === 'doc_dup_1234567890123') return Buffer.from('Backups purge automatically after 30 days.', 'utf8');
      return baseDrive.export(id);
    },
  };

  const out = await syncDriveTarget({
    drive,
    kbDb: db,
    target: 'folder_root_1234567890',
    decisions: {
      async decide(req) {
        if (req.input.includes('Miscellaneous Spreadsheet Notes')) {
          return {
            ok: true, durationMs: 110,
            answers: {
              category: { choice: 'operations', confidence: 0.91, probabilities: { operations: 0.91 } },
              layer: { choice: 'core', confidence: 0.9, probabilities: { core: 0.9 } },
              contains_pii: { noul: 0.98 },
              is_duplicate: { noul: 0.02 },
            },
          };
        }
        if (req.input.includes('Product Architecture Spec (Copy)')) {
          return {
            ok: true, durationMs: 105,
            answers: {
              category: { choice: 'product', confidence: 0.94, probabilities: { product: 0.94 } },
              layer: { choice: 'core', confidence: 0.92, probabilities: { core: 0.92 } },
              contains_pii: { noul: 0.01 },
              is_duplicate: { noul: 0.93 },
            },
          };
        }
        return {
          ok: true, durationMs: 100,
          answers: {
            category: { choice: 'product', confidence: 0.92, probabilities: { product: 0.92 } },
            layer: { choice: 'core', confidence: 0.95, probabilities: { core: 0.95 } },
            contains_pii: { noul: 0.01 },
            is_duplicate: { noul: 0.01 },
          },
        };
      },
    },
  });

  assert.equal(out.quarantined.length, 1);
  assert.equal(out.duplicates.length, 1);
  const active = await listCompanySources(db);
  assert.ok(!active.some((s) => s.title === 'Miscellaneous Spreadsheet Notes'));
  const all = await listCompanySources(db, { includeQuarantined: true });
  assert.ok(all.some((s) => s.title === 'Miscellaneous Spreadsheet Notes' && s.status === 'quarantined_pii' && s.piiFlagged === true));
  const search = await searchCompanyKnowledge(db, { query: 'Evergreen Terrace' });
  assert.equal(search.length, 0);
});
