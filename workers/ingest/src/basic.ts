/**
 * Cloudflare WorkerEntrypoint RPC surface (`BasicStats`) for recording
 * server-side HTML requests into Basic daily statistics (v1 + v2).
 *
 * Called via Cloudflare Service Binding from a measured site's edge Worker:
 *   env.PVUV_BASIC.record({ siteId, hostname, ip })
 *   env.PVUV_BASIC.recordCoarse({ siteId, hostname, ip, browserFamily, osFamily, deviceClass })
 *
 * Deployment controls (workers/ingest/wrangler.toml [vars]):
 *   BASIC_STATS_ENABLED = "true"   (required to enable recording)
 *   BASIC_SITE_IDS      = "..."    (optional comma-separated allowlist)
 *   BASIC_HOSTNAMES     = "..."    (optional comma-separated allowlist)
 *   BASIC_TIMEZONE      = "..."    (optional expected site timezone, e.g. America/New_York)
 */

import { WorkerEntrypoint } from 'cloudflare:workers';
import {
  basicCoarseRegister,
  basicDay,
  basicRegister,
  isBasicCoarseCategories,
  normalizeBasicIP,
  parseCsvSet,
  type BasicCoarseCategories,
} from '../../../shared/basic';
import { isValidTimezone } from '../../../shared/tz';
import { addBasicRequest, addCoarseBasicRequest } from '../../basic/statistics';

export interface BasicIngestEnv {
  DB: D1Database;
  HMAC_KEY: string;
  BASIC_STATS_ENABLED?: string;
  BASIC_SITE_IDS?: string;
  BASIC_HOSTNAMES?: string;
  BASIC_TIMEZONE?: string;
}

export interface BasicRecordInput {
  siteId: string;
  hostname: string;
  ip: string;
}

export interface BasicCoarseRecordInput extends BasicRecordInput, BasicCoarseCategories {}

export interface BasicRecordResult {
  recorded: boolean;
}

interface ActiveBasicSite {
  timezone: string;
}

async function resolveAllowedBasicSite(
  env: BasicIngestEnv,
  siteId: unknown,
  hostname: unknown,
): Promise<ActiveBasicSite | null> {
  if (typeof siteId !== 'string' || !/^[A-Za-z0-9]{4,16}$/.test(siteId)) return null;
  if (typeof hostname !== 'string' || !hostname || hostname.length > 253) return null;
  const normalizedHost = hostname.toLowerCase();
  if (normalizedHost !== hostname) return null;

  const allowedSites = parseCsvSet(env.BASIC_SITE_IDS);
  if (allowedSites.size > 0 && !allowedSites.has(siteId)) return null;

  const allowedHosts = parseCsvSet(env.BASIC_HOSTNAMES, true);
  if (allowedHosts.size > 0 && !allowedHosts.has(normalizedHost)) return null;

  const site = await env.DB
    .prepare("SELECT allowed_domains, timezone FROM sites WHERE site_id = ? AND status = 'active'")
    .bind(siteId)
    .first<{ allowed_domains: string; timezone: string }>();
  if (!site || !isValidTimezone(site.timezone)) return null;

  const expectedTz = env.BASIC_TIMEZONE?.trim();
  if (expectedTz && site.timezone !== expectedTz) return null;

  const domains: unknown = JSON.parse(site.allowed_domains);
  if (
    !Array.isArray(domains)
    || !domains.some((d) => typeof d === 'string' && d.toLowerCase() === normalizedHost)
  ) {
    return null;
  }

  return { timezone: site.timezone };
}

export async function recordBasicInput(
  env: BasicIngestEnv,
  input: unknown,
  now: number,
): Promise<BasicRecordResult> {
  try {
    if (env.BASIC_STATS_ENABLED !== 'true' || !env.DB || !env.HMAC_KEY) return { recorded: false };
    if (
      !input
      || typeof input !== 'object'
      || Array.isArray(input)
      || Object.keys(input).sort().join(',') !== 'hostname,ip,siteId'
    ) {
      return { recorded: false };
    }
    const value = input as BasicRecordInput;
    const site = await resolveAllowedBasicSite(env, value.siteId, value.hostname);
    if (!site) return { recorded: false };

    const ip = normalizeBasicIP(value.ip);
    if (!ip || !Number.isSafeInteger(now) || now < 0) return { recorded: false };

    const day = basicDay(now, site.timezone);
    const sample = await basicRegister(env.HMAC_KEY, value.siteId, day, ip);
    await addBasicRequest(env.DB, value.siteId, day, sample);
    return { recorded: true };
  } catch {
    return { recorded: false };
  }
}

export async function recordCoarseBasicInput(
  env: BasicIngestEnv,
  input: unknown,
  now: number,
): Promise<BasicRecordResult> {
  try {
    if (env.BASIC_STATS_ENABLED !== 'true' || !env.DB || !env.HMAC_KEY) return { recorded: false };
    if (
      !input
      || typeof input !== 'object'
      || Array.isArray(input)
      || Object.keys(input).sort().join(',') !== 'browserFamily,deviceClass,hostname,ip,osFamily,siteId'
    ) {
      return { recorded: false };
    }
    const value = input as BasicCoarseRecordInput;
    const categories = {
      browserFamily: value.browserFamily,
      osFamily: value.osFamily,
      deviceClass: value.deviceClass,
    };
    if (!isBasicCoarseCategories(categories)) return { recorded: false };

    const site = await resolveAllowedBasicSite(env, value.siteId, value.hostname);
    if (!site) return { recorded: false };

    const ip = normalizeBasicIP(value.ip);
    if (!ip || !Number.isSafeInteger(now) || now < 0) return { recorded: false };

    const day = basicDay(now, site.timezone);
    const sample = await basicCoarseRegister(env.HMAC_KEY, value.siteId, day, ip, categories);
    await addCoarseBasicRequest(env.DB, value.siteId, day, sample, now);
    return { recorded: true };
  } catch {
    return { recorded: false };
  }
}

export class BasicStats extends WorkerEntrypoint<BasicIngestEnv> {
  async record(input: BasicRecordInput): Promise<BasicRecordResult> {
    return recordBasicInput(this.env, input, Date.now());
  }

  async recordCoarse(input: BasicCoarseRecordInput): Promise<BasicRecordResult> {
    return recordCoarseBasicInput(this.env, input, Date.now());
  }
}
