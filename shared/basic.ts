/**
 * Shared primitives for Basic HTML-request statistics (daily PV + HyperLogLog
 * estimated daily UV).
 *
 * Designed to stay strictly separate from cookie/consent-based browser
 * analytics:
 *   - No raw IPs, raw User-Agent strings, or visitor identifiers are stored.
 *   - Daily registers use p=10 (1024 buckets, rank 1..55) keyed by HMAC-SHA256
 *     with distinct domain separators for v1 (IP-only) and v2 (IP + coarse
 *     browser family / OS family / device class).
 *   - Site and hostname allowlists are supplied via deployment configuration
 *     (never hardcoded into the repository).
 */

import { localYMD, dayStr } from './tz';

export const DEFAULT_BASIC_TIMEZONE = 'America/New_York';
export const HLL_PRECISION = 10;
export const HLL_REGISTERS = 1 << HLL_PRECISION;
export const HLL_MAX_RANK = 64 - HLL_PRECISION + 1;
export const HLL_RELATIVE_STANDARD_ERROR = 1.04 / Math.sqrt(HLL_REGISTERS);

export const BASIC_V1_METHOD = 'hll-ip-daily';
export const BASIC_V2_METHOD = 'hll-ip-coarse-ua-daily-v2';

export const BASIC_BROWSER_FAMILIES = [
  'edge',
  'opera',
  'samsung-internet',
  'firefox',
  'chrome',
  'safari',
  'other',
] as const;

export const BASIC_OS_FAMILIES = [
  'android',
  'ios',
  'chromeos',
  'windows',
  'macos',
  'linux',
  'other',
] as const;

export const BASIC_DEVICE_CLASSES = [
  'mobile',
  'desktop',
  'unknown',
] as const;

export type BasicBrowserFamily = (typeof BASIC_BROWSER_FAMILIES)[number];
export type BasicOsFamily = (typeof BASIC_OS_FAMILIES)[number];
export type BasicDeviceClass = (typeof BASIC_DEVICE_CLASSES)[number];

export interface BasicCoarseCategories {
  browserFamily: BasicBrowserFamily;
  osFamily: BasicOsFamily;
  deviceClass: BasicDeviceClass;
}

export interface HllRegisterSample {
  bucket: number;
  rank: number;
}

export interface HllRankBucketCount {
  rank: number;
  n: number;
}

/** Parse a comma-separated list from deployment vars into a trimmed Set. */
export function parseCsvSet(raw: string | undefined, lowercase = false): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((s) => (lowercase ? s.trim().toLowerCase() : s.trim()))
      .filter(Boolean),
  );
}

/** Validate coarse browser/OS/device categories strictly (no extra keys). */
export function isBasicCoarseCategories(value: unknown): value is BasicCoarseCategories {
  if (
    !value
    || typeof value !== 'object'
    || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'browserFamily,deviceClass,osFamily'
  ) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    (BASIC_BROWSER_FAMILIES as readonly string[]).includes(String(v.browserFamily))
    && (BASIC_OS_FAMILIES as readonly string[]).includes(String(v.osFamily))
    && (BASIC_DEVICE_CLASSES as readonly string[]).includes(String(v.deviceClass))
  );
}

/** Canonicalize IPv4, IPv6, and IPv4-mapped IPv6 addresses; null on invalid input. */
export function normalizeBasicIP(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 45 || !/^[0-9a-fA-F:.]+$/.test(value)) {
    return null;
  }
  if (!value.includes(':')) {
    const parts = value.split('.');
    if (parts.length !== 4 || parts.some((v) => !/^\d{1,3}$/.test(v) || +v > 255)) return null;
    return parts.map((v) => String(+v)).join('.');
  }
  try {
    const host = new URL('http://[' + value + ']/').hostname.slice(1, -1);
    const mapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mapped) {
      const n = parseInt(mapped[1], 16) * 65536 + parseInt(mapped[2], 16);
      return [Math.floor(n / 16777216), (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
    }
    return host;
  } catch {
    return null;
  }
}

/** Local calendar day YYYY-MM-DD in the configured timezone. */
export function basicDay(now: number, tz: string = DEFAULT_BASIC_TIMEZONE): string {
  const d = localYMD(now, tz);
  return dayStr(d.y, d.m0, d.d);
}

/** Extract HyperLogLog (bucket, rank) from the first 64 bits of a digest. */
export function registerFromHash(bytes: Uint8Array): HllRegisterSample {
  if (bytes.length < 8) throw new Error('Invalid aggregate hash.');
  const bucket = (bytes[0] << 2) | (bytes[1] >>> 6);
  let rank = 1;
  for (let bit = HLL_PRECISION; bit < 64; bit++) {
    if ((bytes[bit >>> 3] & (1 << (7 - (bit & 7)))) !== 0) break;
    rank++;
  }
  return { bucket, rank };
}

/** Compute a v1 (IP-only) HyperLogLog register sample via keyed HMAC-SHA256. */
export async function basicRegister(
  secret: string,
  siteId: string,
  day: string,
  ip: string,
): Promise<HllRegisterSample> {
  if (!secret || !ip) throw new Error('Basic statistics unavailable.');
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const bytes = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, encoder.encode(`basic-pvuv-v1|${siteId}|${day}|${ip}`)),
  );
  const result = registerFromHash(bytes);
  bytes.fill(0);
  return result;
}

/** Compute a v2 (IP + coarse UA categories) HyperLogLog register sample. */
export async function basicCoarseRegister(
  secret: string,
  siteId: string,
  day: string,
  ip: string,
  categories: BasicCoarseCategories,
): Promise<HllRegisterSample> {
  if (!secret || !ip || !isBasicCoarseCategories(categories)) {
    throw new Error('Basic statistics unavailable.');
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const material = `basic-pvuv-v2|${siteId}|${day}|${ip}|${categories.browserFamily}|${categories.osFamily}|${categories.deviceClass}`;
  const bytes = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, encoder.encode(material)),
  );
  const result = registerFromHash(bytes);
  bytes.fill(0);
  return result;
}

/** Estimate daily UV from a rank histogram over the 1024 HyperLogLog registers. */
export function estimateBasicUV(histogram: readonly HllRankBucketCount[]): number {
  let used = 0;
  let occupiedSum = 0;
  for (const { rank, n } of histogram) {
    if (
      !Number.isInteger(rank)
      || rank < 1
      || rank > HLL_MAX_RANK
      || !Number.isInteger(n)
      || n < 0
    ) {
      throw new Error('Invalid aggregate register.');
    }
    used += n;
    occupiedSum += n * (2 ** -rank);
  }
  if (used > HLL_REGISTERS) throw new Error('Invalid aggregate register count.');
  if (!used) return 0;
  const zeros = HLL_REGISTERS - used;
  const sum = zeros + occupiedSum;
  const alpha = 0.7213 / (1 + 1.079 / HLL_REGISTERS);
  let estimate = (alpha * HLL_REGISTERS * HLL_REGISTERS) / sum;
  if (zeros && estimate <= 2.5 * HLL_REGISTERS) {
    estimate = HLL_REGISTERS * Math.log(HLL_REGISTERS / zeros);
  }
  return Math.round(estimate);
}
