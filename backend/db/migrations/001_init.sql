-- Sentree durable archive. Redis stays the hot store; every important write is copied here.
-- Each table has typed columns for what we filter and sort on, plus the full record as jsonb,
-- so the API shapes never change. All writes are upserts (Kafka delivers at least once).

CREATE TABLE watches (
  aoi_id      text PRIMARY KEY,
  user_id     text,
  name        text,
  state       text,
  lat         double precision,
  lng         double precision,
  priority    text,
  simulation  boolean NOT NULL DEFAULT false,
  removed_at  timestamptz,                 -- soft delete: the history of a removed watch is kept
  created_at  timestamptz,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  data        jsonb NOT NULL
);
CREATE INDEX watches_state_idx ON watches (state);

-- latest scan result per area (the big "AreaRecord")
CREATE TABLE area_records (
  aoi_id      text PRIMARY KEY,
  status      text,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  data        jsonb NOT NULL
);

-- every finished scan, never trimmed (Redis keeps the last 50)
CREATE TABLE scans (
  aoi_id      text NOT NULL,
  at          timestamptz NOT NULL,
  trend       text,
  priority    text,
  lost_sq_km  double precision,
  data        jsonb NOT NULL,
  PRIMARY KEY (aoi_id, at)
);
CREATE INDEX scans_at_idx ON scans (at DESC);

CREATE TABLE alerts (
  id          text PRIMARY KEY,
  aoi_id      text,
  type        text,
  severity    text,
  title       text,
  lat         double precision,
  lng         double precision,
  simulation  boolean NOT NULL DEFAULT false,
  test        boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL,
  data        jsonb NOT NULL
);
CREATE INDEX alerts_created_idx ON alerts (created_at DESC);
CREATE INDEX alerts_aoi_idx ON alerts (aoi_id, created_at DESC);
CREATE INDEX alerts_severity_idx ON alerts (severity, created_at DESC);

CREATE TABLE verifications (
  target_id   text PRIMARY KEY,
  kind        text NOT NULL,
  verdict     text NOT NULL,
  at          timestamptz NOT NULL,
  data        jsonb NOT NULL
);
CREATE INDEX verifications_verdict_idx ON verifications (verdict);

CREATE TABLE acks (
  alert_id    text PRIMARY KEY,
  at          timestamptz NOT NULL,
  data        jsonb NOT NULL
);

CREATE TABLE escalations (
  alert_id    text PRIMARY KEY,
  at          timestamptz NOT NULL,
  data        jsonb NOT NULL
);

CREATE TABLE reports (
  id          text PRIMARY KEY,
  category    text,
  lat         double precision,
  lng         double precision,
  user_id     text,
  created_at  timestamptz NOT NULL,
  data        jsonb NOT NULL
);
CREATE INDEX reports_created_idx ON reports (created_at DESC);

CREATE TABLE report_photos (
  report_id   text PRIMARY KEY,
  mime        text NOT NULL,
  photo       bytea NOT NULL
);

CREATE TABLE users (
  id          text PRIMARY KEY,
  login       text NOT NULL UNIQUE,
  created_at  timestamptz,
  data        jsonb NOT NULL
);

CREATE TABLE evidence (
  ref         text PRIMARY KEY,
  kind        text,
  target_id   text,
  issued_at   timestamptz,
  data        jsonb NOT NULL
);

CREATE TABLE regions (
  id          text PRIMARY KEY,
  name        text,
  kind        text,
  created_at  timestamptz,
  data        jsonb NOT NULL
);

CREATE TABLE boundaries (
  id          text PRIMARY KEY,
  name        text,
  kind        text,
  source      text,
  data        jsonb NOT NULL
);

CREATE TABLE devices (
  id          text PRIMARY KEY,
  label       text,
  registered_at timestamptz,
  data        jsonb NOT NULL
);

CREATE TABLE transfer_rejections (
  transfer_id text NOT NULL,
  at          timestamptz NOT NULL,
  alert_id    text,
  reason      text,
  data        jsonb NOT NULL,
  PRIMARY KEY (transfer_id, at)
);

CREATE TABLE scan_metrics (
  aoi_id      text NOT NULL,
  at          timestamptz NOT NULL,
  status      text,
  ms          integer,
  data        jsonb NOT NULL,
  PRIMARY KEY (aoi_id, at)
);
CREATE INDEX scan_metrics_at_idx ON scan_metrics (at DESC);

-- the baseline the >5% growth alert compares against (Redis key user:<id>:area:<aoi>:sq_km)
CREATE TABLE latest_areas (
  user_id     text NOT NULL,
  aoi_id      text NOT NULL,
  sq_km       double precision NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, aoi_id)
);
