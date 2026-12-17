-- Basic HTML request daily counters and HyperLogLog (p=10, 1024 registers)
-- v2: IP + coarse browser family / OS family / device class, recording first_observed_at.

CREATE TABLE IF NOT EXISTS basic_daily_v2 (
  site_id TEXT NOT NULL,
  day TEXT NOT NULL,
  pv INTEGER NOT NULL CHECK (pv >= 0),
  first_observed_at INTEGER NOT NULL CHECK (first_observed_at >= 0),
  PRIMARY KEY (site_id, day),
  FOREIGN KEY (site_id) REFERENCES sites(site_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS basic_hll_v2 (
  site_id TEXT NOT NULL,
  day TEXT NOT NULL,
  bucket INTEGER NOT NULL CHECK (bucket >= 0 AND bucket < 1024),
  rank INTEGER NOT NULL CHECK (rank >= 1 AND rank <= 55),
  PRIMARY KEY (site_id, day, bucket),
  FOREIGN KEY (site_id, day) REFERENCES basic_daily_v2(site_id, day) ON DELETE CASCADE
);
