'use client';
// dashboard/components/agent/ModelsPanel.jsx: what the brain runs on, from `brain_config` plus
// live Vertex AI model discovery from `vertex_models`. Admins can change individual tier and
// service models (validated live against Vertex AI by `set_brain_models`, with automatic restarts);
// non-admins see the read-only state.

import { useEffect, useState } from 'react';
import { useCommand } from '@/lib/client/use-command.js';
import { formatDate, timeAgo } from '@/lib/client/format.js';
import {
  SERVICE_SLOTS,
  TIER_SLOTS,
  buildBrainModelsPatch,
  currentSlotValue,
  defaultSlotValue,
  initialDraft,
  mergeCatalogs,
  optionsForSlot,
  resetAllPatch,
} from './brain-models.js';
import styles from './Agent.module.css';

function expectedGatewayModels(tiers, claudeOn, claude) {
  if (!claudeOn) return { cortex: tiers.cortex, strong: tiers.strong, fast: tiers.fast, fallback: tiers.fallback };
  return { cortex: claude, strong: claude, fast: tiers.fast, fallback: tiers.claude_fallback };
}

function Gateway({ running }) {
  if (!running) return null;
  const providers = running.providers && typeof running.providers === 'object' ? Object.entries(running.providers) : [];
  return (
    <div className={styles.gateway}>
      <div className="row">
        <strong>Gateway</strong>
        <span className={`badge ${running.reachable ? 'badge-ok' : 'badge-danger'}`}>{running.reachable ? 'reachable' : 'not reachable'}</span>
        {running.reachable && <span className={`badge ${running.ready ? 'badge-ok' : 'badge-warn'}`}>{running.ready ? 'ready' : 'not ready'}</span>}
        {typeof running.uptime_sec === 'number' && <span className="muted">{`up ${Math.round(running.uptime_sec / 60)} min`}</span>}
        {typeof running.requests === 'number' && <span className="muted">{`${running.requests} turns served`}</span>}
        {typeof running.sessions === 'number' && <span className="muted">{`${running.sessions} open sessions`}</span>}
      </div>
      {providers.length > 0 && (
        <div className="row">
          {providers.map(([id, info]) => (
            <span key={id} className={`badge ${info?.available ? 'badge-ok' : 'badge-neutral'}`} title={info?.location ? `location ${info.location}` : ''}>
              {`${id}${info?.available ? '' : ' (unavailable)'}`}
            </span>
          ))}
        </div>
      )}
      {running.error && <p className="error-text">{running.error}</p>}
    </div>
  );
}

function SlotControl({ slot, value, defaultValue, catalog, isAdmin, busy, onChange, note }) {
  const options = optionsForSlot(slot, catalog, { currentValue: value, defaultValue });
  const overridden = Boolean(defaultValue) && value !== defaultValue;

  if (!isAdmin) {
    return (
      <div>
        <code>{value || '—'}</code>
        {overridden && <span className="badge badge-info">custom</span>}
        {note && <div className="muted">{note}</div>}
      </div>
    );
  }

  return (
    <div>
      <div className={styles.selectRow}>
        <select
          className="select"
          aria-label={`${slot.label} model`}
          value={value}
          disabled={busy || !catalog}
          onChange={(e) => onChange(slot.id, e.target.value)}
        >
          {options.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
        {overridden && <span className="badge badge-info">custom</span>}
        {overridden && (
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={busy}
            onClick={() => onChange(slot.id, defaultValue)}
          >
            Default
          </button>
        )}
      </div>
      {note && <p className="muted">{note}</p>}
    </div>
  );
}

export function ModelsPanel({ config, isAdmin = false, vertexModels, onSaved }) {
  const {
    settings = {},
    tiers = {},
    default_tiers: defaultTiers = {},
    locations = {},
    running = null,
    organ_max_steps: maxSteps,
    service_models: services = {},
  } = config;
  const claudeOn = settings.claude_enabled === true;
  const claude = settings.claude_model || tiers.claude;
  const expected = expectedGatewayModels(tiers, claudeOn, claude);
  const runs = running?.models || null;

  const saver = useCommand('set_brain_models');
  const [catalog, setCatalog] = useState(() => vertexModels?.result || null);
  const [draft, setDraft] = useState(() => initialDraft(config));
  const [lookupInput, setLookupInput] = useState('');
  const [notice, setNotice] = useState(null);

  useEffect(() => {
    if (vertexModels?.result) setCatalog((prev) => mergeCatalogs(prev, vertexModels.result));
  }, [vertexModels?.result]);

  useEffect(() => {
    setDraft(initialDraft(config));
  }, [config]);

  const busy = saver.running;
  const patchInfo = buildBrainModelsPatch(draft, config);
  const activeOverrides = settings.brain_models && typeof settings.brain_models === 'object' ? settings.brain_models : {};
  const hasOverrides = Object.keys(activeOverrides).length > 0;
  const catalogLoading = Boolean(vertexModels?.running) && !catalog;

  function updateSlot(slotId, value) {
    setNotice(null);
    setDraft((prev) => ({ ...prev, [slotId]: value }));
  }

  async function applyPatch(patch, successLabel) {
    setNotice(null);
    const cmd = await saver.run({ models: patch });
    if (cmd?.status === 'done') {
      const restarted = Array.isArray(cmd.result?.restarted) && cmd.result.restarted.length
        ? ` Restarted: ${cmd.result.restarted.join(', ')}.`
        : '';
      setNotice({ kind: 'ok', text: `${successLabel}${restarted}` });
      if (onSaved) onSaved();
    } else if (cmd?.status === 'failed') {
      setNotice({ kind: 'error', text: cmd.error || 'Could not update Brain models.' });
    } else if (saver.error) {
      setNotice({ kind: 'error', text: saver.error });
    }
  }

  async function handleLookup(e) {
    e.preventDefault();
    const q = lookupInput.trim();
    if (!q || !vertexModels) return;
    setNotice(null);
    const cmd = await vertexModels.run({ lookup: q });
    if (cmd?.status === 'done') {
      const found = cmd.result?.lookup_result;
      if (found) {
        setLookupInput('');
        setNotice({ kind: 'ok', text: `Loaded ${found.model} from Vertex AI.` });
      } else if (cmd.result?.lookup_error) {
        setNotice({ kind: 'error', text: `Vertex AI lookup for ${q}: ${cmd.result.lookup_error}` });
      }
    }
  }

  const googleCount = catalog?.google?.length || 0;
  const anthropicCount = catalog?.anthropic?.length || 0;

  return (
    <div className="stack">
      {notice && (
        <div className={`${styles.notice} ${notice.kind === 'ok' ? styles.noticeOk : styles.noticeError}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
          <span className={notice.kind === 'error' ? 'error-text' : undefined}>{notice.text}</span>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setNotice(null)}>Dismiss</button>
        </div>
      )}

      {saver.error && !notice && !saver.running && (
        <div className={`${styles.notice} ${styles.noticeError}`} role="alert">
          <span className="error-text">{saver.error}</span>
        </div>
      )}

      <div className="card">
        <div className={styles.catalogBar}>
          <div>
            <h2 className={styles.cardTitle}>Vertex AI models</h2>
            <p className="muted">
              {catalogLoading && 'Querying available models from Vertex AI…'}
              {catalog && `Live catalog: ${googleCount} Gemini model${googleCount === 1 ? '' : 's'} and ${anthropicCount} Claude model${anthropicCount === 1 ? '' : 's'} queried ${timeAgo(catalog.checked_at)}.`}
              {!catalogLoading && !catalog && !vertexModels?.error && 'Waiting for Vertex AI model catalog…'}
            </p>
          </div>
          {vertexModels && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={vertexModels.running || busy}
              onClick={() => vertexModels.run()}
            >
              {vertexModels.running ? 'Looking up…' : 'Refresh Vertex AI models'}
            </button>
          )}
        </div>
        {vertexModels?.error && <p className="error-text">{`Vertex AI lookup failed: ${vertexModels.error}`}</p>}
        {catalog?.anthropic_error && (
          <p className="muted">{`Anthropic catalog unavailable (${catalog.anthropic_error}); Gemini models remain selectable.`}</p>
        )}
        {isAdmin && vertexModels && (
          <form className={styles.lookupForm} onSubmit={handleLookup}>
            <input
              type="text"
              className={`input ${styles.lookupInput}`}
              value={lookupInput}
              onChange={(e) => setLookupInput(e.target.value)}
              placeholder="Look up unlisted Vertex AI model ID"
              aria-label="Look up unlisted Vertex AI model ID"
              disabled={vertexModels.running || busy}
            />
            <button
              type="submit"
              className="btn btn-sm"
              disabled={vertexModels.running || busy || !lookupInput.trim()}
            >
              Look up
            </button>
          </form>
        )}
      </div>

      <div className="card">
        <div className="row">
          <h2 className={styles.cardTitle}>Claude</h2>
          <span className={`badge ${claudeOn ? 'badge-info' : 'badge-neutral'}`}>{claudeOn ? 'on' : 'off'}</span>
        </div>
        <p className="muted">
          {claudeOn
            ? `The cortex and the strong tier run on ${claude}, falling back to ${tiers.claude_fallback}.`
            : `Gemini runs every organ unless customized below. Turned on in Settings, Claude (${claude}) overrides the cortex and the strong tier.`}
          {settings.claude_updated_by && ` Last switched by ${settings.claude_updated_by}, ${formatDate(settings.claude_updated_at)}.`}
        </p>
      </div>

      <div className="card">
        <h2 className={styles.cardTitle}>Model tiers</h2>
        <div className={styles.tableWrap}>
          <table className="table">
            <thead>
              <tr>
                <th>Tier</th>
                <th>Serves</th>
                <th>Gateway runs</th>
                <th>{isAdmin ? 'Selected model' : (claudeOn ? 'Expected with Claude on' : 'Configured')}</th>
              </tr>
            </thead>
            <tbody>
              {TIER_SLOTS.map((slot) => {
                const isClaudeFallback = slot.id === 'claude_fallback';
                const actual = isClaudeFallback ? (claudeOn ? runs?.fallback : null) : runs?.[slot.id];
                const expectedModel = isClaudeFallback ? tiers.claude_fallback : expected[slot.id];
                const differs = Boolean(actual) && actual !== expectedModel;
                const value = draft[slot.id] ?? currentSlotValue(config, slot);
                const def = defaultSlotValue(config, slot);
                const claudeOverrideNote = claudeOn && (slot.id === 'cortex' || slot.id === 'strong')
                  ? `Currently overridden by Claude (${claude}); takes effect when Claude is off.`
                  : null;
                return (
                  <tr key={slot.id}>
                    <td><strong>{slot.label}</strong></td>
                    <td className="muted">{slot.serves}</td>
                    <td>
                      {actual
                        ? <code>{actual}</code>
                        : <span className="muted">{isClaudeFallback && !claudeOn ? 'on standby (Claude off)' : 'not reported'}</span>}
                      {differs && <span className="badge badge-warn" title="The gateway reads the settings when it starts">differs</span>}
                    </td>
                    <td>
                      {isAdmin ? (
                        <SlotControl
                          slot={slot}
                          value={value}
                          defaultValue={def}
                          catalog={catalog}
                          isAdmin
                          busy={busy}
                          onChange={updateSlot}
                          note={claudeOverrideNote}
                        />
                      ) : (
                        <div>
                          <code>{expectedModel || '—'}</code>
                          {def && value !== def && <span className="badge badge-info">custom</span>}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {runs && ['cortex', 'strong', 'fast', 'fallback'].some((id) => runs[id] && runs[id] !== expected[id]) && (
          <p className="error-text">The gateway runs models other than the settings imply: it has not restarted since they changed.</p>
        )}
        <Gateway running={running} />
      </div>

      <div className="card">
        <h2 className={styles.cardTitle}>Serving</h2>
        <dl className={styles.facts}>
          <dt>Gemini location</dt>
          <dd><code>{locations.google || '—'}</code></dd>
          <dt>Claude location</dt>
          <dd><code>{locations.anthropic || '—'}</code></dd>
          <dt>Organ turn budget</dt>
          <dd>{typeof maxSteps === 'number' ? `Up to ${maxSteps} model calls per organ turn, tool steps included` : '—'}</dd>
          {SERVICE_SLOTS.map((slot) => (
            <div key={slot.id} style={{ display: 'contents' }}>
              <dt>{slot.label}</dt>
              <dd>
                <SlotControl
                  slot={slot}
                  value={draft[slot.id] ?? (services[slot.id] || '')}
                  defaultValue={defaultSlotValue(config, slot)}
                  catalog={catalog}
                  isAdmin={isAdmin}
                  busy={busy}
                  onChange={updateSlot}
                  note={slot.serves}
                />
              </dd>
            </div>
          ))}
        </dl>

        {settings.brain_models_updated_by && (
          <p className="muted" style={{ marginTop: 'var(--space-3)' }}>
            {`Brain models last saved by ${settings.brain_models_updated_by}, ${formatDate(settings.brain_models_updated_at)}.`}
          </p>
        )}

        {isAdmin && (patchInfo.changed || hasOverrides || busy) && (
          <div className={styles.saveBar}>
            <span className="muted">
              {busy
                ? 'Probing Vertex AI & restarting affected services…'
                : patchInfo.changed
                  ? `${patchInfo.count} unsaved model change${patchInfo.count === 1 ? '' : 's'}. Saving probes Vertex AI and restarts affected services.`
                  : 'Custom model overrides are active.'}
            </span>
            <div className="row">
              {hasOverrides && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  disabled={busy}
                  onClick={() => applyPatch(resetAllPatch(config), 'Reverted all Brain models to defaults.')}
                >
                  Reset all to defaults
                </button>
              )}
              {patchInfo.changed && (
                <>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() => { setNotice(null); setDraft(initialDraft(config)); }}
                  >
                    Discard
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={busy}
                    onClick={() => applyPatch(patchInfo.patch, 'Saved Brain models.')}
                  >
                    {busy ? 'Saving…' : 'Save & apply'}
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
