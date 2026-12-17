/**
 * Storage and query helpers for Basic HTML-request daily statistics (v1 + v2).
 *
 * Schema lives in migrations/0022_basic_statistics.sql (v1) and
 * migrations/0023_coarse_basic_statistics.sql (v2). Existing historical rows
 * are always preserved and surfaced without requiring destructive migrations.
 */

import {
  BASIC_V1_METHOD,
  BASIC_V2_METHOD,
  HLL_MAX_RANK,
  HLL_PRECISION,
  HLL_REGISTERS,
  HLL_RELATIVE_STANDARD_ERROR,
  estimateBasicUV,
  parseCsvSet,
  type HllRankBucketCount,
  type HllRegisterSample,
} from '../../shared/basic';

export interface BasicPeriod {
  start: string;
  end: string;
  tz: string;
}

export interface BasicDayRow {
  day: string;
  pv: number;
  estimated_uv: number;
}

export interface BasicCoverage {
  earliestStoredDay: string | null;
  firstObservedAt: number | null;
  historyPredatesObservation: boolean;
}

export interface BasicSeries {
  kind: 'basic-html-requests';
  version: 'v1' | 'v2';
  method: string;
  label: string;
  precision: number;
  relativeStandardError: number;
  timezone: string;
  period: { start: string; end: string };
  configured: boolean;
  notes: BasicNotes;
  coverage: BasicCoverage;
  days: BasicDayRow[];
}

export interface BasicNotes {
  daily_only: true;
  includes_automation: true;
  add_to_consented_uv: false;
  calendar_days_only: true;
  zero_filled_days_do_not_prove_collection: true;
  ip_changes_and_shared_networks_affect_estimate: true;
}

export interface BasicStatisticsResponse {
  kind: 'basic-html-requests';
  method: string;
  precision: number;
  relativeStandardError: number;
  timezone: string;
  period: { start: string; end: string };
  configured: boolean;
  notes: BasicNotes;
  days: BasicDayRow[];
  series: [BasicSeries, BasicSeries];
}

export interface BasicQueryEnv {
  BASIC_SITE_IDS?: string;
  BASIC_TIMEZONE?: string;
}

export interface BasicQueryOptions {
  configuredSiteIds?: ReadonlySet<string>;
  timezone?: string;
}

export function basicQueryOptions(env: BasicQueryEnv): BasicQueryOptions {
  const configuredSiteIds = parseCsvSet(env.BASIC_SITE_IDS);
  const timezone = env.BASIC_TIMEZONE?.trim() || undefined;
  return {
    configuredSiteIds: configuredSiteIds.size > 0 ? configuredSiteIds : undefined,
    timezone,
  };
}

/** Increment v1 daily PV and merge the HyperLogLog register. */
export async function addBasicRequest(
  db: D1Database,
  siteId: string,
  day: string,
  sample: HllRegisterSample,
): Promise<void> {
  if (
    !Number.isInteger(sample.bucket)
    || sample.bucket < 0
    || sample.bucket >= HLL_REGISTERS
    || !Number.isInteger(sample.rank)
    || sample.rank < 1
    || sample.rank > HLL_MAX_RANK
  ) {
    throw new Error('Invalid aggregate register.');
  }
  await db.batch([
    db.prepare(
      `INSERT INTO basic_daily (site_id, day, pv) VALUES (?, ?, 1)
       ON CONFLICT(site_id, day) DO UPDATE SET pv = basic_daily.pv + 1`,
    ).bind(siteId, day),
    db.prepare(
      `INSERT INTO basic_hll (site_id, day, bucket, rank) VALUES (?, ?, ?, ?)
       ON CONFLICT(site_id, day, bucket) DO UPDATE SET rank = MAX(basic_hll.rank, excluded.rank)`,
    ).bind(siteId, day, sample.bucket, sample.rank),
  ]);
}

/** Increment v2 daily PV (preserving first_observed_at) and merge the HLL register. */
export async function addCoarseBasicRequest(
  db: D1Database,
  siteId: string,
  day: string,
  sample: HllRegisterSample,
  firstObservedAt: number,
): Promise<void> {
  if (
    !Number.isInteger(sample.bucket)
    || sample.bucket < 0
    || sample.bucket >= HLL_REGISTERS
    || !Number.isInteger(sample.rank)
    || sample.rank < 1
    || sample.rank > HLL_MAX_RANK
    || !Number.isSafeInteger(firstObservedAt)
    || firstObservedAt < 0
  ) {
    throw new Error('Invalid aggregate input.');
  }
  await db.batch([
    db.prepare(
      `INSERT INTO basic_daily_v2 (site_id, day, pv, first_observed_at) VALUES (?, ?, 1, ?)
       ON CONFLICT(site_id, day) DO UPDATE SET pv = basic_daily_v2.pv + 1`,
    ).bind(siteId, day, firstObservedAt),
    db.prepare(
      `INSERT INTO basic_hll_v2 (site_id, day, bucket, rank) VALUES (?, ?, ?, ?)
       ON CONFLICT(site_id, day, bucket) DO UPDATE SET rank = MAX(basic_hll_v2.rank, excluded.rank)`,
    ).bind(siteId, day, sample.bucket, sample.rank),
  ]);
}

/** Build zero-filled daily PV + estimated UV rows for a closed [start, end] range. */
export function dailyEstimates(
  counters: readonly { day: string; pv: number }[],
  registers: readonly { day: string; rank: number; n: number }[],
  period: Pick<BasicPeriod, 'start' | 'end'>,
): BasicDayRow[] {
  const counts = new Map(counters.map((r) => [r.day, r.pv]));
  const histograms = new Map<string, HllRankBucketCount[]>();
  for (const row of registers) {
    const h = histograms.get(row.day) ?? [];
    h.push({ rank: row.rank, n: row.n });
    histograms.set(row.day, h);
  }
  const days: BasicDayRow[] = [];
  const stop = Date.parse(`${period.end}T00:00:00Z`);
  for (let t = Date.parse(`${period.start}T00:00:00Z`); t <= stop; t += 864e5) {
    const day = new Date(t).toISOString().slice(0, 10);
    const pv = counts.get(day) ?? 0;
    days.push({ day, pv, estimated_uv: Math.min(pv, estimateBasicUV(histograms.get(day) ?? [])) });
  }
  return days;
}

/** Check whether a site already has retained Basic rows in D1 (table-missing safe). */
export async function hasStoredBasicData(db: D1Database, siteId: string): Promise<boolean> {
  try {
    const row = await db.prepare(
      `SELECT (
         EXISTS(SELECT 1 FROM basic_daily_v2 WHERE site_id = ?)
         OR EXISTS(SELECT 1 FROM basic_daily WHERE site_id = ?)
       ) AS has_basic`,
    ).bind(siteId, siteId).first<{ has_basic: number }>();
    return Boolean(row?.has_basic);
  } catch {
    return false;
  }
}

/** Query Basic v1 + v2 daily statistics for a site over the requested period. */
export async function basicStatistics(
  db: D1Database,
  siteId: string,
  period: BasicPeriod,
  opts: BasicQueryOptions = {},
): Promise<BasicStatisticsResponse> {
  const tzOk = !opts.timezone || period.tz === opts.timezone;
  const configured = tzOk && (
    opts.configuredSiteIds && opts.configuredSiteIds.size > 0
      ? opts.configuredSiteIds.has(siteId)
      : await hasStoredBasicData(db, siteId)
  );

  const base = {
    kind: 'basic-html-requests' as const,
    method: BASIC_V1_METHOD,
    precision: HLL_PRECISION,
    relativeStandardError: HLL_RELATIVE_STANDARD_ERROR,
    timezone: period.tz,
    period: { start: period.start, end: period.end },
    configured,
    notes: {
      daily_only: true as const,
      includes_automation: true as const,
      add_to_consented_uv: false as const,
      calendar_days_only: true as const,
      zero_filled_days_do_not_prove_collection: true as const,
      ip_changes_and_shared_networks_affect_estimate: true as const,
    },
  };
  const emptyCoverage: BasicCoverage = {
    earliestStoredDay: null,
    firstObservedAt: null,
    historyPredatesObservation: false,
  };
  const v1: BasicSeries = {
    ...base,
    version: 'v1',
    label: 'IP only (legacy)',
    coverage: { ...emptyCoverage },
    days: [],
  };
  const v2: BasicSeries = {
    ...base,
    version: 'v2',
    method: BASIC_V2_METHOD,
    label: 'IP + coarse browser / OS / device class',
    coverage: { ...emptyCoverage },
    days: [],
  };

  if (!configured) return { ...base, days: [], series: [v1, v2] };

  const results = await db.batch([
    db.prepare(
      'SELECT day, pv FROM basic_daily WHERE site_id = ? AND day BETWEEN ? AND ? ORDER BY day',
    ).bind(siteId, period.start, period.end),
    db.prepare(
      'SELECT day, rank, COUNT(*) AS n FROM basic_hll WHERE site_id = ? AND day BETWEEN ? AND ? GROUP BY day, rank',
    ).bind(siteId, period.start, period.end),
    db.prepare(
      'SELECT MIN(day) AS earliest_stored_day FROM basic_daily WHERE site_id = ?',
    ).bind(siteId),
    db.prepare(
      'SELECT day, pv FROM basic_daily_v2 WHERE site_id = ? AND day BETWEEN ? AND ? ORDER BY day',
    ).bind(siteId, period.start, period.end),
    db.prepare(
      'SELECT day, rank, COUNT(*) AS n FROM basic_hll_v2 WHERE site_id = ? AND day BETWEEN ? AND ? GROUP BY day, rank',
    ).bind(siteId, period.start, period.end),
    db.prepare(
      'SELECT MIN(day) AS earliest_stored_day, MIN(first_observed_at) AS first_observed_at FROM basic_daily_v2 WHERE site_id = ?',
    ).bind(siteId),
  ]);

  v1.days = dailyEstimates(
    results[0].results as { day: string; pv: number }[],
    results[1].results as { day: string; rank: number; n: number }[],
    period,
  );
  const v1History = results[2].results[0] as { earliest_stored_day: string | null } | undefined;
  v1.coverage.earliestStoredDay = v1History?.earliest_stored_day ?? null;
  v1.coverage.historyPredatesObservation = v1.coverage.earliestStoredDay !== null;

  v2.days = dailyEstimates(
    results[3].results as { day: string; pv: number }[],
    results[4].results as { day: string; rank: number; n: number }[],
    period,
  );
  const v2History = results[5].results[0] as {
    earliest_stored_day: string | null;
    first_observed_at: number | null;
  } | undefined;
  v2.coverage.earliestStoredDay = v2History?.earliest_stored_day ?? null;
  v2.coverage.firstObservedAt = v2History?.first_observed_at ?? null;

  return { ...base, days: v1.days, series: [v1, v2] };
}
