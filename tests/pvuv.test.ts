import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
  BASIC_V1_METHOD,
  BASIC_V2_METHOD,
  HLL_MAX_RANK,
  HLL_REGISTERS,
  basicCoarseRegister,
  basicDay,
  basicRegister,
  estimateBasicUV,
  isBasicCoarseCategories,
  normalizeBasicIP,
  parseCsvSet,
  registerFromHash,
} from '../shared/basic';
import { basicQueryOptions, basicStatistics, dailyEstimates } from '../workers/basic/statistics';
import { manageSite, siteDomains, siteName } from '../workers/console/src/sites';

test('normalizeBasicIP canonicalizes IPv4, IPv6, and IPv4-mapped IPv6 and rejects invalid input', () => {
  assert.equal(normalizeBasicIP('192.000.002.001'), '192.0.2.1');
  assert.equal(normalizeBasicIP('2001:0db8:0000:0000::1'), '2001:db8::1');
  assert.equal(normalizeBasicIP('::ffff:192.0.2.1'), '192.0.2.1');
  assert.equal(normalizeBasicIP('256.0.0.1'), null);
  assert.equal(normalizeBasicIP('192.0.2.1:8080'), null);
  assert.equal(normalizeBasicIP('not-an-ip'), null);
  assert.equal(normalizeBasicIP(''), null);
  assert.equal(normalizeBasicIP(null), null);
});

test('isBasicCoarseCategories validates exact keys and allowed enums', () => {
  assert.equal(
    isBasicCoarseCategories({ browserFamily: 'chrome', osFamily: 'macos', deviceClass: 'desktop' }),
    true,
  );
  assert.equal(
    isBasicCoarseCategories({ browserFamily: 'chrome', osFamily: 'macos', deviceClass: 'desktop', extra: 1 }),
    false,
  );
  assert.equal(
    isBasicCoarseCategories({ browserFamily: 'unknown', osFamily: 'macos', deviceClass: 'desktop' }),
    false,
  );
  assert.equal(isBasicCoarseCategories(null), false);
});

test('basicDay computes local calendar day in site timezone', () => {
  // 2026-12-17T02:30:00Z is 2026-12-16 21:30 EST in America/New_York
  const instant = Date.parse('2026-12-17T02:30:00Z');
  assert.equal(basicDay(instant, 'UTC'), '2026-12-17');
  assert.equal(basicDay(instant, 'America/New_York'), '2026-12-16');
});

test('basicRegister and basicCoarseRegister produce valid bounded registers with v1/v2 separation', async () => {
  const v1 = await basicRegister('test-secret', 'Site1234', '2026-12-17', '198.51.100.10');
  const v2 = await basicCoarseRegister('test-secret', 'Site1234', '2026-12-17', '198.51.100.10', {
    browserFamily: 'chrome',
    osFamily: 'macos',
    deviceClass: 'desktop',
  });
  for (const sample of [v1, v2]) {
    assert.ok(Number.isInteger(sample.bucket) && sample.bucket >= 0 && sample.bucket < HLL_REGISTERS);
    assert.ok(Number.isInteger(sample.rank) && sample.rank >= 1 && sample.rank <= HLL_MAX_RANK);
  }
  // Exact hash check: all-zero 8-byte hash → bucket 0, rank 55 (54 zero bits + 1)
  assert.deepEqual(registerFromHash(new Uint8Array(8)), { bucket: 0, rank: 55 });
  // First bit after 10-bit bucket is 1 → rank 1
  const rank1 = new Uint8Array(8);
  rank1[1] = 0b0010_0000;
  assert.deepEqual(registerFromHash(rank1), { bucket: 0, rank: 1 });
});

test('estimateBasicUV handles empty, small (linear counting), large (HLL), and invalid inputs', () => {
  assert.equal(estimateBasicUV([]), 0);
  // 10 occupied registers out of 1024 → ~10 distinct visitors
  assert.equal(estimateBasicUV([{ rank: 1, n: 10 }]), 10);
  // All 1024 registers occupied at rank 4 → HLL harmonic mean regime
  const large = estimateBasicUV([{ rank: 4, n: HLL_REGISTERS }]);
  assert.ok(large > 10000 && large < 15000, `unexpected large estimate: ${large}`);
  assert.throws(() => estimateBasicUV([{ rank: 0, n: 1 }]));
  assert.throws(() => estimateBasicUV([{ rank: HLL_MAX_RANK + 1, n: 1 }]));
  assert.throws(() => estimateBasicUV([{ rank: 1, n: HLL_REGISTERS + 1 }]));
});

test('dailyEstimates zero-fills period and caps estimated_uv by pv', () => {
  const days = dailyEstimates(
    [{ day: '2026-12-16', pv: 3 }],
    [{ day: '2026-12-16', rank: 1, n: 5 }],
    { start: '2026-12-15', end: '2026-12-17' },
  );
  assert.deepEqual(days, [
    { day: '2026-12-15', pv: 0, estimated_uv: 0 },
    { day: '2026-12-16', pv: 3, estimated_uv: 3 },
    { day: '2026-12-17', pv: 0, estimated_uv: 0 },
  ]);
});

function createMockBasicDb(fixture: {
  v1Counters?: { day: string; pv: number }[];
  v1Regs?: { day: string; rank: number; n: number }[];
  v1Earliest?: string | null;
  v2Counters?: { day: string; pv: number }[];
  v2Regs?: { day: string; rank: number; n: number }[];
  v2Earliest?: string | null;
  v2FirstObservedAt?: number | null;
}): D1Database {
  const makeStmt = (sql: string) => ({
    sql,
    binds: [] as unknown[],
    bind(...args: unknown[]) {
      this.binds = args;
      return this;
    },
    async first<T>() {
      if (sql.includes('EXISTS(SELECT 1 FROM basic_daily_v2')) {
        const has = Boolean(fixture.v2Earliest || fixture.v1Earliest);
        return { has_basic: has ? 1 : 0 } as T;
      }
      return null;
    },
    async all<T>() {
      return { results: [] as T[] };
    },
    async run() {
      return { meta: { changes: 0 } };
    },
  });

  return {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch(stmts: Array<{ sql: string }>) {
      return stmts.map((s) => {
        if (s.sql.includes('FROM basic_daily WHERE') && s.sql.includes('BETWEEN')) {
          return { results: fixture.v1Counters ?? [] };
        }
        if (s.sql.includes('FROM basic_hll WHERE')) {
          return { results: fixture.v1Regs ?? [] };
        }
        if (s.sql.includes('MIN(day) AS earliest_stored_day FROM basic_daily WHERE')) {
          return { results: [{ earliest_stored_day: fixture.v1Earliest ?? null }] };
        }
        if (s.sql.includes('FROM basic_daily_v2 WHERE') && s.sql.includes('BETWEEN')) {
          return { results: fixture.v2Counters ?? [] };
        }
        if (s.sql.includes('FROM basic_hll_v2 WHERE')) {
          return { results: fixture.v2Regs ?? [] };
        }
        if (s.sql.includes('MIN(day) AS earliest_stored_day, MIN(first_observed_at)')) {
          return {
            results: [{
              earliest_stored_day: fixture.v2Earliest ?? null,
              first_observed_at: fixture.v2FirstObservedAt ?? null,
            }],
          };
        }
        return { results: [] };
      });
    },
  } as unknown as D1Database;
}

test('basicStatistics supports explicit BASIC_SITE_IDS and automatic legacy D1 compatibility', async () => {
  const db = createMockBasicDb({
    v1Counters: [{ day: '2026-11-19', pv: 5 }],
    v1Regs: [{ day: '2026-11-19', rank: 1, n: 4 }],
    v1Earliest: '2026-11-19',
    v2Counters: [{ day: '2026-12-16', pv: 10 }, { day: '2026-12-17', pv: 4 }],
    v2Regs: [{ day: '2026-12-16', rank: 1, n: 8 }, { day: '2026-12-17', rank: 1, n: 3 }],
    v2Earliest: '2026-11-19',
    v2FirstObservedAt: 1795100000000,
  });

  // 1. Auto-detect via existing historical rows when BASIC_SITE_IDS is unset
  const auto = await basicStatistics(
    db,
    'TestSite1',
    { start: '2026-12-16', end: '2026-12-17', tz: 'America/New_York' },
    basicQueryOptions({}),
  );
  assert.equal(auto.configured, true);
  assert.equal(auto.kind, 'basic-html-requests');
  assert.equal(auto.series.length, 2);
  assert.equal(auto.series[0].version, 'v1');
  assert.equal(auto.series[0].method, BASIC_V1_METHOD);
  assert.equal(auto.series[0].coverage.firstObservedAt, null);
  assert.equal(auto.series[0].coverage.historyPredatesObservation, true);
  assert.equal(auto.series[1].version, 'v2');
  assert.equal(auto.series[1].method, BASIC_V2_METHOD);
  assert.equal(auto.series[1].coverage.earliestStoredDay, '2026-11-19');
  assert.equal(auto.series[1].coverage.firstObservedAt, 1795100000000);
  assert.deepEqual(auto.series[1].days, [
    { day: '2026-12-16', pv: 10, estimated_uv: 8 },
    { day: '2026-12-17', pv: 4, estimated_uv: 3 },
  ]);

  // 2. Explicit BASIC_SITE_IDS excludes non-listed sites
  const other = await basicStatistics(
    db,
    'OtherSite',
    { start: '2026-12-16', end: '2026-12-17', tz: 'America/New_York' },
    basicQueryOptions({ BASIC_SITE_IDS: 'TestSite1', BASIC_TIMEZONE: 'America/New_York' }),
  );
  assert.equal(other.configured, false);
  assert.deepEqual(other.days, []);
  assert.deepEqual(other.series[0].days, []);
  assert.deepEqual(other.series[1].days, []);

  // 3. Timezone mismatch yields configured: false
  const wrongTz = await basicStatistics(
    db,
    'TestSite1',
    { start: '2026-12-16', end: '2026-12-17', tz: 'UTC' },
    basicQueryOptions({ BASIC_SITE_IDS: 'TestSite1', BASIC_TIMEZONE: 'America/New_York' }),
  );
  assert.equal(wrongTz.configured, false);
});

test('siteName, siteDomains, and parseCsvSet validate edge cases strictly', () => {
  assert.equal(siteName('  My Site  '), 'My Site');
  assert.throws(() => siteName(''));
  assert.throws(() => siteName('__pvuv_selftest'));
  assert.throws(() => siteName('x'.repeat(101)));

  assert.deepEqual(siteDomains(['https://Example.COM/path', 'example.com.', 'sub.example.com']), [
    'example.com',
    'sub.example.com',
  ]);
  assert.throws(() => siteDomains([]));
  assert.throws(() => siteDomains(['example.com:8080']));
  assert.throws(() => siteDomains(['user:pass@example.com']));
  assert.throws(() => siteDomains(['ftp://example.com']));

  assert.deepEqual([...parseCsvSet(' a, b , ,c ')], ['a', 'b', 'c']);
});

test('manageSite supports PATCH, DELETE (with token revocation), and POST /restore', async () => {
  let row = {
    site_id: 'Ab12Cd34',
    name: 'Example',
    owner_id: 'admin',
    allowed_domains: JSON.stringify(['example.com']),
    adguard_mode: 'off',
    adguard_config: null,
    adclient: null,
    settings: null,
    created_at: 1000,
    status: 'active',
    timezone: 'UTC',
    engaged_seconds: 15,
    shadow_until: null,
    public_token: 'tok_123456789012',
  };
  let revokedTokens = 0;
  const kvWrites: Array<{ key: string; value: string }> = [];

  const db = {
    prepare(sql: string) {
      return {
        sql,
        binds: [] as unknown[],
        bind(...args: unknown[]) {
          this.binds = args;
          return this;
        },
        async first() {
          if (sql.includes('FROM sites WHERE site_id = ?')) {
            return this.binds[0] === row.site_id ? { ...row } : null;
          }
          return null;
        },
        async run() {
          if (sql.startsWith('UPDATE sites SET name = ?, allowed_domains = ?')) {
            row = { ...row, name: String(this.binds[0]), allowed_domains: String(this.binds[1]) };
            return { meta: { changes: 1 } };
          }
          if (sql.includes("status = 'active' WHERE site_id = ? AND owner_id = ? AND status = 'deleted'")) {
            if (row.status === 'deleted') {
              row = { ...row, status: 'active' };
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          }
          if (sql.includes("status = 'deleted', public_token = NULL")) {
            row = { ...row, status: 'deleted', public_token: null };
            return { meta: { changes: 1 } };
          }
          if (sql.startsWith('UPDATE api_tokens SET revoked_at')) {
            revokedTokens += 1;
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        },
      };
    },
    async batch(stmts: Array<{ run(): Promise<unknown> }>) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  } as unknown as D1Database;

  const kv = {
    async put(key: string, value: string) {
      kvWrites.push({ key, value });
    },
    async delete() {},
  } as unknown as KVNamespace;

  const env = { DB: db, SITE_CONFIG: kv };

  // PATCH name + domains
  const patchReq = new Request('https://console.example.com/api/sites/Ab12Cd34', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', origin: 'https://console.example.com' },
    body: JSON.stringify({ name: 'Renamed', domains: ['www.example.com'] }),
  });
  const patchRes = await manageSite(patchReq, env, 'admin', 'Ab12Cd34');
  assert.equal(patchRes.status, 200);
  const patchData = (await patchRes.json()) as { ok: boolean; site: { name: string; allowed_domains: string }; cache_updated: boolean };
  assert.equal(patchData.ok, true);
  assert.equal(patchData.cache_updated, true);
  assert.equal(patchData.site.name, 'Renamed');
  assert.equal(patchData.site.allowed_domains, '["www.example.com"]');

  // DELETE soft-deletes, disables public_token, revokes tokens
  const delReq = new Request('https://console.example.com/api/sites/Ab12Cd34', {
    method: 'DELETE',
    headers: { 'content-type': 'application/json', origin: 'https://console.example.com' },
    body: JSON.stringify({ confirmation: 'Ab12Cd34' }),
  });
  const delRes = await manageSite(delReq, env, 'admin', 'Ab12Cd34');
  assert.equal(delRes.status, 200);
  assert.equal(row.status, 'deleted');
  assert.equal(row.public_token, null);
  assert.equal(revokedTokens, 1);

  // RESTORE reactivates without re-enabling public_token
  const restoreReq = new Request('https://console.example.com/api/sites/Ab12Cd34/restore', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://console.example.com' },
    body: JSON.stringify({ confirmation: 'Ab12Cd34' }),
  });
  const restoreRes = await manageSite(restoreReq, env, 'admin', 'Ab12Cd34', 'restore');
  assert.equal(restoreRes.status, 200);
  assert.equal(row.status, 'active');
  assert.equal(row.public_token, null);
  assert.equal(kvWrites.length, 3);
});

test('built sdk/dist/f.js disables hidden honeypot injection by default and honors data-honeypot="on"', () => {
  const sdkCode = readFileSync(path.resolve(process.cwd(), 'sdk/dist/f.js'), 'utf8');

  function runSdk(attrs: Record<string, string>, search = '') {
    const appended: Array<{ tag: string; href?: string; rel?: string }> = [];
    const sentPayloads: string[] = [];
    let cookieJar = '';

    const scriptEl = {
      getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
    };
    const doc = {
      currentScript: scriptEl,
      readyState: 'complete',
      visibilityState: 'visible',
      referrer: '',
      documentElement: { scrollHeight: 1000, scrollTop: 0 },
      body: {
        appendChild(el: { tag: string; href?: string; rel?: string }) {
          appended.push(el);
        },
      },
      head: { appendChild() {} },
      get cookie() {
        return cookieJar;
      },
      set cookie(v: string) {
        const pair = v.split(';')[0];
        if (!pair) return;
        const [k] = pair.split('=');
        const parts = cookieJar ? cookieJar.split('; ').filter((p) => !p.startsWith(`${k}=`)) : [];
        if (!v.includes('Max-Age=0')) parts.push(pair);
        cookieJar = parts.join('; ');
      },
      createElement(tag: string) {
        return {
          tag,
          style: {},
          setAttribute() {},
          getContext: () => null,
        };
      },
      addEventListener() {},
    };
    const win: Record<string, unknown> = {
      innerWidth: 1280,
      innerHeight: 800,
      outerWidth: 1280,
      outerHeight: 860,
      scrollY: 0,
      addEventListener() {},
      PerformanceObserver: undefined,
    };
    const ctx = vm.createContext({
      window: win,
      document: doc,
      navigator: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
        language: 'en-US',
        languages: ['en-US'],
        platform: 'MacIntel',
        hardwareConcurrency: 8,
        maxTouchPoints: 0,
        plugins: [1],
        sendBeacon(_url: string, body: string) {
          sentPayloads.push(body);
          return true;
        },
      },
      location: {
        href: `https://example.com/page${search}`,
        pathname: '/page',
        hostname: 'example.com',
        protocol: 'https:',
        search,
      },
      screen: { width: 1440, height: 900, colorDepth: 24 },
      history: { pushState() {}, replaceState() {} },
      performance: { getEntriesByType: () => [] },
      localStorage: {
        store: new Map<string, string>(),
        getItem(k: string) { return this.store.get(k) ?? null; },
        setItem(k: string, v: string) { this.store.set(k, v); },
      },
      fetch: async (_url: string, init?: { body?: string }) => {
        if (init?.body) sentPayloads.push(init.body);
        return { json: async () => ({}) };
      },
      setTimeout: (fn: () => void, ms: number) => {
        // Trigger the 3s batch flush synchronously only when called manually below
        if (ms === 3000) flushFns.push(fn);
        return 1;
      },
      clearTimeout() {},
      crypto,
      URL,
      URLSearchParams,
      Intl,
      Date,
      Math,
      JSON,
      RegExp,
      Object,
      Array,
      String,
      Number,
      Boolean,
      Error,
      TextEncoder,
      encodeURIComponent,
      decodeURIComponent,
      parseInt,
      atob,
    });
    const flushFns: Array<() => void> = [];
    vm.runInContext(sdkCode, ctx);
    for (const fn of flushFns) fn();
    return { appended, sentPayloads };
  }

  // Default: NO hidden honeypot link injected
  const defaultRun = runSdk({ 'data-site': 'Ab12Cd34', 'data-api': 'https://in.example.com' });
  assert.equal(defaultRun.appended.length, 0, 'default SDK must not inject ?__pvhp=1 anchor');

  // Explicit opt-in: data-honeypot="on" injects hidden anchor
  const optInRun = runSdk({ 'data-site': 'Ab12Cd34', 'data-api': 'https://in.example.com', 'data-honeypot': 'on' });
  assert.equal(optInRun.appended.length, 1);
  assert.equal(optInRun.appended[0].href, '/page?__pvhp=1');

  // Visiting a ?__pvhp=1 URL still reports x8 = 1 for server-side scoring compatibility
  const hitRun = runSdk({ 'data-site': 'Ab12Cd34', 'data-api': 'https://in.example.com' }, '?__pvhp=1');
  assert.equal(hitRun.appended.length, 0);
  assert.ok(hitRun.sentPayloads.length >= 1);
  const parsed = JSON.parse(hitRun.sentPayloads[0]);
  assert.equal(parsed.x.x8, 1);
});
