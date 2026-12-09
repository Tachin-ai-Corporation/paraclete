// dev/sim/human-actor.mjs: Simulates human counsel / admin 1-click interactions against the live
// departmental desk worker API using genuine Google OIDC tokens via gcloud.

/**
 * Mints a Google OIDC identity token for the Cloud Run worker audience by impersonating the
 * desk service account authorized by gcloud.
 */
export async function getWorkerIdToken(dev, { projectId, workerUrl, serviceAccount = '' }) {
  const sa = serviceAccount || `legal-desk@${projectId}.iam.gserviceaccount.com`;
  const res = await dev.gcloud([
    'auth',
    'print-identity-token',
    `--impersonate-service-account=${sa}`,
    `--audiences=${workerUrl}`,
    '--include-email',
  ]);
  if (res.code !== 0) {
    throw new Error(`Failed to mint OIDC token for ${workerUrl}: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

/**
 * Calls a JSON endpoint on the departmental desk worker with OIDC auth.
 */
export async function deskRequest({ workerUrl, token, method = 'GET', path, body = null, fetchImpl = fetch }) {
  const res = await fetchImpl(`${workerUrl.replace(/\/+$/, '')}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!res.ok) {
    const err = new Error(`Desk ${method} ${path} failed (${res.status}): ${json?.error || text}`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

/**
 * Executes a 1-click counsel decision on a prepared matter without manual prose authoring,
 * keeping Human Effort Ratio (HER) <= 5%.
 */
export async function performCounselDecision({ workerUrl, token, matterId, decisionPayload, fetchImpl = fetch }) {
  return deskRequest({
    workerUrl,
    token,
    method: 'POST',
    path: `/api/v1/matters/${encodeURIComponent(matterId)}/decisions`,
    body: decisionPayload,
    fetchImpl,
  });
}
