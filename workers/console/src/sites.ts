/**
 * Site management endpoints (edit name/domains, soft-delete, restore) and
 * strict input validation shared with site creation.
 */

import { ApiError } from '../../api/src/queries';

export interface SiteManagementEnv {
  DB: D1Database;
  SITE_CONFIG: KVNamespace;
}

interface SiteRow {
  site_id: string;
  name: string;
  owner_id: string;
  allowed_domains: string;
  adguard_mode: string;
  adguard_config: string | null;
  adclient: string | null;
  settings: string | null;
  created_at: number;
  status: string;
  timezone: string;
  engaged_seconds: number;
  shadow_until: number | null;
  public_token: string | null;
}

export function siteName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 100) {
    throw new ApiError(400, 'Site name must contain 1–100 characters.');
  }
  const name = value.trim();
  if (name.startsWith('__pvuv_')) throw new ApiError(400, 'This site name is reserved.');
  return name;
}

export function siteDomains(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) {
    throw new ApiError(400, 'Provide 1–50 valid domains.');
  }
  const result: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048) {
      throw new ApiError(400, 'Provide 1–50 valid domains.');
    }
    let url: URL;
    try {
      url = new URL(raw.includes('://') ? raw.trim() : 'https://' + raw.trim());
    } catch {
      throw new ApiError(400, 'Provide 1–50 valid domains.');
    }
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (
      !['http:', 'https:'].includes(url.protocol)
      || url.username
      || url.password
      || url.port
      || host.length > 253
      || !host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    ) {
      throw new ApiError(400, 'Provide 1–50 valid domains.');
    }
    if (!result.includes(host)) result.push(host);
  }
  return result;
}

async function mutationBody(request: Request): Promise<Record<string, unknown>> {
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) {
    throw new ApiError(403, 'Cross-origin changes are not allowed.');
  }
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    throw new ApiError(415, 'Send application/json.');
  }
  if (Number(request.headers.get('content-length')) > 16384) {
    throw new ApiError(413, 'Request body is too large.');
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > 16384) {
    throw new ApiError(413, 'Request body is too large.');
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ApiError(400, 'Invalid JSON.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'Invalid JSON.');
  }
  return body as Record<string, unknown>;
}

function publicSite(site: SiteRow): Omit<SiteRow, 'owner_id'> {
  const { owner_id: _owner, ...visible } = site;
  return visible;
}

async function updateCache(env: SiteManagementEnv, id: string): Promise<boolean> {
  try {
    const latest = await env.DB
      .prepare('SELECT * FROM sites WHERE site_id = ?')
      .bind(id)
      .first<SiteRow>();
    if (!latest) {
      await env.SITE_CONFIG.delete('site:' + id);
    } else {
      await env.SITE_CONFIG.put(
        'site:' + id,
        JSON.stringify({
          site_id: latest.site_id,
          allowed_domains: JSON.parse(latest.allowed_domains),
          adguard_mode: latest.adguard_mode,
          adclient: latest.adclient,
          status: latest.status,
          shadow_until: latest.shadow_until,
        }),
        { expirationTtl: 300 },
      );
    }
    return true;
  } catch (error) {
    console.error('site configuration cache update failed', id, error);
    return false;
  }
}

export async function manageSite(
  request: Request,
  env: SiteManagementEnv,
  owner: string,
  id: string,
  action?: string,
): Promise<Response> {
  const site = await env.DB
    .prepare('SELECT * FROM sites WHERE site_id = ? AND owner_id = ?')
    .bind(id, owner)
    .first<SiteRow>();
  if (!site || site.name === '__pvuv_selftest' || !['active', 'deleted'].includes(site.status)) {
    throw new ApiError(404, 'Site not found.');
  }

  if (request.method === 'GET' && !action) {
    return Response.json(
      { site: publicSite(site) },
      { headers: { 'cache-control': 'no-store' } },
    );
  }

  if (
    !((request.method === 'PATCH' || request.method === 'DELETE') && !action)
    && !(request.method === 'POST' && action === 'restore')
  ) {
    throw new ApiError(405, 'Method not allowed.');
  }

  const body = await mutationBody(request);
  if (request.method === 'PATCH') {
    if (site.status !== 'active') throw new ApiError(409, 'Restore this site before editing it.');
    if (!Object.keys(body).length || Object.keys(body).some((key) => !['name', 'domains'].includes(key))) {
      throw new ApiError(400, 'Only the site name and domains can be edited.');
    }
    const sets: string[] = [];
    const values: unknown[] = [];
    if ('name' in body) {
      sets.push('name = ?');
      values.push(siteName(body.name));
    }
    if ('domains' in body) {
      sets.push('allowed_domains = ?');
      values.push(JSON.stringify(siteDomains(body.domains)));
    }
    const result = await env.DB
      .prepare('UPDATE sites SET ' + sets.join(', ') + " WHERE site_id = ? AND owner_id = ? AND status = 'active'")
      .bind(...values, id, owner)
      .run();
    if (!result.meta.changes) throw new ApiError(409, 'Site changed. Reload and try again.');
  } else {
    if (Object.keys(body).some((key) => key !== 'confirmation') || body.confirmation !== id) {
      throw new ApiError(400, 'Enter the exact site ID to confirm.');
    }
    if (action === 'restore') {
      await env.DB
        .prepare("UPDATE sites SET status = 'active' WHERE site_id = ? AND owner_id = ? AND status = 'deleted'")
        .bind(id, owner)
        .run();
    } else {
      await env.DB.batch([
        env.DB
          .prepare("UPDATE sites SET status = 'deleted', public_token = NULL WHERE site_id = ? AND owner_id = ?")
          .bind(id, owner),
        env.DB
          .prepare('UPDATE api_tokens SET revoked_at = ? WHERE site_id = ? AND owner_id = ? AND revoked_at IS NULL')
          .bind(Date.now(), id, owner),
      ]);
    }
  }

  const cacheUpdated = await updateCache(env, id);
  const latest = await env.DB
    .prepare('SELECT * FROM sites WHERE site_id = ? AND owner_id = ?')
    .bind(id, owner)
    .first<SiteRow>();
  if (!latest) throw new ApiError(404, 'Site not found.');
  return Response.json(
    { ok: true, site: publicSite(latest), cache_updated: cacheUpdated },
    { headers: { 'cache-control': 'no-store' } },
  );
}
