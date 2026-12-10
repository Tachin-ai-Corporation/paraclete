'use client';
// dashboard/components/library/KnowledgeTab.jsx: the Company Knowledge tab on the Library page.
// Manages shared company source docs (product, security posture, playbooks, policies), Google Drive
// folder/Doc/Sheet sync via the signed `kb_sync` command, approved Q&A precedents, and multi-project
// hub pointing (`config/settings.company_knowledge_project`).

import { useState } from 'react';
import { AsyncState } from '@/components/ui/AsyncState.jsx';
import { api } from '@/lib/client/api.js';
import { useCommand } from '@/lib/client/use-command.js';
import { usePoll } from '@/lib/client/use-poll.js';
import { formatDate, timeAgo } from '@/lib/client/format.js';
import { Disclosure } from '@/components/agent/Disclosure.jsx';
import styles from './KnowledgeTab.module.css';

const CATEGORIES = ['all', 'strategy', 'product', 'security', 'privacy', 'legal', 'customer', 'finance', 'operations', 'general'];

export function KnowledgeTab({ isAdmin }) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('all');
  const [driveUrl, setDriveUrl] = useState('');
  const [driveCategory, setDriveCategory] = useState('security');
  const [qaSheet, setQaSheet] = useState(false);
  const [docTitle, setDocTitle] = useState('');
  const [docCategory, setDocCategory] = useState('product');
  const [docContent, setDocContent] = useState('');
  const [qPrompt, setQPrompt] = useState('');
  const [qAnswer, setQAnswer] = useState('');
  const [qFallback, setQFallback] = useState('');
  const [qCategory, setQCategory] = useState('security');
  const [csvImport, setCsvImport] = useState('');
  const [hubInput, setHubInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState(null);

  const kbUrl = `/api/library/knowledge?${new URLSearchParams({
    ...(query.trim() ? { q: query.trim() } : {}),
    ...(category !== 'all' ? { category } : {}),
  }).toString()}`;

  const { data, error, loading, refresh } = usePoll(kbUrl, 0);
  const { data: hubData, refresh: refreshHub } = usePoll('/api/settings/knowledge', 0);
  const kbSync = useCommand('kb_sync');

  async function postKb(payload, successText) {
    setBusy(true);
    setStatusMsg(null);
    try {
      await api('/api/library/knowledge', { method: 'POST', body: payload });
      setStatusMsg({ ok: true, text: successText });
      await refresh();
    } catch (err) {
      setStatusMsg({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function syncDriveNow(params = {}) {
    setBusy(true);
    setStatusMsg(null);
    try {
      const done = await kbSync.run(params);
      if (done?.status === 'done') {
        const r = done.result || {};
        setStatusMsg({
          ok: true,
          text: `Synced ${r.syncedSources?.length ?? 0} source(s), skipped ${r.skipped?.length ?? 0}, imported ${r.importedPrecedents ?? 0} Q&A precedent(s).`,
        });
        await refresh();
      } else if (done?.error) {
        setStatusMsg({ ok: false, text: done.error });
      }
    } finally {
      setBusy(false);
    }
  }

  async function archiveSource(id) {
    await api(`/api/library/knowledge/${encodeURIComponent(id)}`, { method: 'PATCH', body: { itemType: 'source' } });
    await refresh();
  }

  async function retirePrecedent(id) {
    await api(`/api/library/knowledge/${encodeURIComponent(id)}`, { method: 'PATCH', body: { itemType: 'precedent' } });
    await refresh();
  }

  async function saveHubProject(e) {
    e.preventDefault();
    setBusy(true);
    setStatusMsg(null);
    try {
      await api('/api/settings/knowledge', { method: 'PATCH', body: { company_knowledge_project: hubInput.trim() || null } });
      setStatusMsg({ ok: true, text: 'Updated shared Company Knowledge hub project.' });
      setHubInput('');
      await Promise.all([refreshHub(), refresh()]);
    } catch (err) {
      setStatusMsg({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  }

  const sources = data?.sources || [];
  const precedents = data?.precedents || [];
  const hits = data?.hits || [];
  const knowledgeDesk = data?.knowledgeDesk || null;
  const hubCurationManaged = Boolean(knowledgeDesk?.installed && knowledgeDesk?.url);

  return (
    <section className="stack">
      {hubCurationManaged && (
        <div className="card row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
          <div className="stack" style={{ gap: '0.2rem' }}>
            <strong>Knowledge Desk Curation Hub Active</strong>
            <span className="muted">
              Curation, PII scrubbing, quote verification, and contradiction reviews are managed by the Knowledge Curator in Knowledge Desk.
            </span>
          </div>
          <a
            href={knowledgeDesk.url}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-sm"
          >
            Open Knowledge Desk ↗
          </a>
        </div>
      )}

      <div className={styles.topBar}>
        <p className="muted">
          Authoritative company sources (product specs, security posture, playbooks, policies) and approved Q&amp;A precedents.
          Stored in root Firestore (<code>{data?.hubProject || hubData?.effective_project || 'local project'}</code>) so every Paraclete organ and connected Desk portal shares one live knowledge base.
        </p>
        {isAdmin && !hubCurationManaged && (
          <button type="button" className="btn btn-sm" disabled={busy || kbSync.running} onClick={() => syncDriveNow({})}>
            {kbSync.running ? 'Syncing Drive…' : 'Sync all Drive sources'}
          </button>
        )}
      </div>

      {statusMsg && (
        <p className={statusMsg.ok ? 'muted' : 'error-text'}>{statusMsg.text}</p>
      )}
      {kbSync.error && <p className="error-text">{`Drive sync failed: ${kbSync.error}`}</p>}

      <div className={styles.controls}>
        <input
          className="input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search company docs, security posture, or previous approved answers…"
          aria-label="Search company knowledge"
        />
        <div className={styles.pills}>
          {CATEGORIES.map((cat) => (
            <button
              key={cat}
              type="button"
              className={`btn btn-sm ${category === cat ? '' : 'btn-ghost'}`}
              onClick={() => setCategory(cat)}
            >
              {cat}
            </button>
          ))}
        </div>
      </div>

      {query.trim() && hits.length > 0 && (
        <div className="card stack">
          <h3>{`Top matches for "${query.trim()}"`}</h3>
          <ul className={styles.hitList}>
            {hits.map((h) => (
              <li key={h.id}>
                <div className="row">
                  <span className={`badge ${h.hitType === 'precedent' ? 'badge-ok' : 'badge-plain'}`}>{h.hitType}</span>
                  <span className="badge badge-plain">{h.category}</span>
                  {h.isStale && <span className="badge badge-neutral">{`Stale (${h.ageDays}d)`}</span>}
                  <strong>{h.title}</strong>
                </div>
                <p className="muted">{h.snippet}</p>
              </li>
            ))}
          </ul>
        </div>
      )}

      <AsyncState loading={loading && !data} error={error}>
        <div className={styles.columns}>
          <div className="card stack">
            <h3>{`Source documents & Drive folders (${sources.length})`}</h3>
            {sources.length === 0 ? (
              <p className="muted">No source documents indexed yet. Connect a shared Drive folder or add a reference document.</p>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>Title</th>
                    <th>Category</th>
                    <th>Status</th>
                    <th>Updated</th>
                    {isAdmin && <th aria-label="Actions" />}
                  </tr>
                </thead>
                <tbody>
                  {sources.map((s) => (
                    <tr key={s.id}>
                      <td>
                        <div>
                          {s.webViewLink || s.driveId ? (
                            <a
                              href={s.webViewLink || `https://drive.google.com/open?id=${encodeURIComponent(s.driveId)}`}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              <strong>{s.title}</strong> <span aria-hidden="true">↗</span>
                            </a>
                          ) : (
                            <strong>{s.title}</strong>
                          )}
                        </div>
                        <div className="muted">{s.driveId ? `drive:${s.driveId}` : s.id} · {(s.headings || []).slice(0, 3).join(', ') || s.kind}</div>
                      </td>
                      <td>
                        <span className="badge badge-plain">{s.category}</span>{' '}
                        <span className={`badge ${s.knowledgeLayer === 'pulse' ? 'badge-ok' : 'badge-neutral'}`}>
                          {s.knowledgeLayer || 'core'}
                        </span>
                      </td>
                      <td>
                        <span className={`badge ${s.isStale ? 'badge-neutral' : 'badge-ok'}`}>
                          {s.isStale ? `stale (${s.ageDays}d)` : 'fresh'}
                        </span>
                      </td>
                      <td>{s.syncedAt ? <span title={formatDate(s.syncedAt)}>{timeAgo(s.syncedAt)}</span> : '—'}</td>
                      {isAdmin && !hubCurationManaged && (
                        <td>
                          <button type="button" className="btn btn-sm btn-ghost" onClick={() => archiveSource(s.id)}>Archive</button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="card stack">
            <h3>{`Approved Q&A & precedents (${precedents.length})`}</h3>
            {precedents.length === 0 ? (
              <p className="muted">No approved Q&amp;A precedents yet. Import a Q&amp;A spreadsheet or save approved counsel answers.</p>
            ) : (
              <ul className={styles.hitList}>
                {precedents.map((p) => (
                  <li key={p.id}>
                    <div className="row">
                      <span className="badge badge-plain">{p.category}</span>
                      <strong>{p.question}</strong>
                    </div>
                    <p>{p.approvedAnswer}</p>
                    {p.fallbackPosition && <p className="muted">{`Fallback: ${p.fallbackPosition}`}</p>}
                    <div className="row">
                      <span className="muted">{`Approved by ${p.approvedBy || 'counsel'}${p.sourceRef ? ` · ${p.sourceRef}` : ''}`}</span>
                      {isAdmin && !hubCurationManaged && (
                        <button type="button" className="btn btn-sm btn-ghost" onClick={() => retirePrecedent(p.id)}>Retire</button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </AsyncState>

      {isAdmin && (
        <div className="stack">
          {!hubCurationManaged && (
            <>
          <Disclosure summary="Connect Drive folder / Doc / Q&A Sheet">
            <form
              className={styles.formStack}
              onSubmit={(e) => {
                e.preventDefault();
                syncDriveNow({ drive: driveUrl.trim(), category: driveCategory, qa_sheet: qaSheet, force: true });
              }}
            >
              <input
                className="input"
                value={driveUrl}
                onChange={(e) => setDriveUrl(e.target.value)}
                placeholder="Paste Google Drive folder, Doc, or Sheet link (shared with agent as Viewer)"
                required
              />
              <div className="row">
                <select className="input" value={driveCategory} onChange={(e) => setDriveCategory(e.target.value)}>
                  {CATEGORIES.filter((c) => c !== 'all').map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
                <label className="row">
                  <input type="checkbox" checked={qaSheet} onChange={(e) => setQaSheet(e.target.checked)} />
                  <span>Import Sheet rows as Q&amp;A precedents</span>
                </label>
                <button type="submit" className="btn btn-sm" disabled={busy || kbSync.running || !driveUrl.trim()}>
                  Sync Drive Target
                </button>
              </div>
            </form>
          </Disclosure>

          <Disclosure summary="Add reference document or approved Q&A precedent">
            <div className={styles.columns}>
              <form
                className={styles.formStack}
                onSubmit={(e) => {
                  e.preventDefault();
                  postKb({ title: docTitle, category: docCategory, content: docContent }, `Added source "${docTitle}".`)
                    .then(() => { setDocTitle(''); setDocContent(''); });
                }}
              >
                <h4>Add Markdown / text reference doc</h4>
                <input className="input" value={docTitle} onChange={(e) => setDocTitle(e.target.value)} placeholder="Document title (e.g. SOC 2 Architecture Summary)" required />
                <select className="input" value={docCategory} onChange={(e) => setDocCategory(e.target.value)}>
                  {CATEGORIES.filter((c) => c !== 'all').map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
                <textarea className="input" rows={4} value={docContent} onChange={(e) => setDocContent(e.target.value)} placeholder="Authoritative Markdown or plain-text facts..." required />
                <button type="submit" className="btn btn-sm" disabled={busy}>Save source doc</button>
              </form>

              <form
                className={styles.formStack}
                onSubmit={(e) => {
                  e.preventDefault();
                  postKb({
                    action: 'add_precedent',
                    category: qCategory,
                    question: qPrompt,
                    approvedAnswer: qAnswer,
                    fallbackPosition: qFallback,
                  }, 'Saved approved precedent.')
                    .then(() => { setQPrompt(''); setQAnswer(''); setQFallback(''); });
                }}
              >
                <h4>Add approved Q&amp;A answer</h4>
                <select className="input" value={qCategory} onChange={(e) => setQCategory(e.target.value)}>
                  {CATEGORIES.filter((c) => c !== 'all').map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
                <input className="input" value={qPrompt} onChange={(e) => setQPrompt(e.target.value)} placeholder="Question (e.g. Do you train AI models on customer data?)" required />
                <textarea className="input" rows={3} value={qAnswer} onChange={(e) => setQAnswer(e.target.value)} placeholder="Counsel/security-approved standard answer" required />
                <input className="input" value={qFallback} onChange={(e) => setQFallback(e.target.value)} placeholder="Optional approved fallback position" />
                <button type="submit" className="btn btn-sm" disabled={busy}>Save precedent</button>
              </form>
            </div>
            <form
              className={styles.formStack}
              onSubmit={(e) => {
                e.preventDefault();
                postKb({ action: 'import_qa_csv', category: qCategory, csv: csvImport }, 'Imported CSV Q&A precedents.')
                  .then(() => setCsvImport(''));
              }}
            >
              <h4>Bulk-import Q&amp;A CSV (columns: Question, Answer, Category, Topic, Fallback)</h4>
              <textarea className="input" rows={3} value={csvImport} onChange={(e) => setCsvImport(e.target.value)} placeholder={'Question,Answer,Category\n"Key rotation interval?","Cloud KMS keys rotate every 90 days.",security'} required />
              <button type="submit" className="btn btn-sm" disabled={busy}>Import CSV rows</button>
            </form>
          </Disclosure>
            </>
          )}

          <Disclosure summary="Multi-Paraclete shared knowledge hub (cross-project setting)">
            <form className={styles.formStack} onSubmit={saveHubProject}>
              <p className="muted">
                {`Currently reading from GCP project: ${hubData?.effective_project || 'local instance'}. Set another Paraclete hub project ID so multiple departments share one Knowledge base, or leave blank for this project.`}
              </p>
              <div className="row">
                <input className="input" value={hubInput} onChange={(e) => setHubInput(e.target.value)} placeholder="Hub GCP project id (blank clears to local project)" />
                <button type="submit" className="btn btn-sm" disabled={busy}>Save hub project</button>
              </div>
            </form>
          </Disclosure>
        </div>
      )}
    </section>
  );
}
