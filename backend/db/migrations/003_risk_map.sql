-- Poaching risk map (officers only): the forests officers added and the
-- night-fire / radar triggers found near the riskiest spots. The 30 m grids
-- and rankings are not kept here: they live in Redis and are recomputed from
-- satellite data.
--
-- Night Watch (ranger signs, drone flights) was removed before it was ever
-- committed; drop its tables where a development database had them.

DROP TABLE IF EXISTS poaching_signs;
DROP TABLE IF EXISTS drone_flights;

CREATE TABLE risk_forests (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  created_at  timestamptz NOT NULL,
  removed_at  timestamptz,                   -- soft delete: the record stays
  data        jsonb NOT NULL
);

CREATE TABLE risk_triggers (
  id          text PRIMARY KEY,
  forest_id   text NOT NULL,
  kind        text NOT NULL,                 -- night_fire | radar_drop
  at          timestamptz NOT NULL,          -- when the satellite saw it
  data        jsonb NOT NULL
);
CREATE INDEX risk_triggers_at_idx ON risk_triggers (at DESC);
CREATE INDEX risk_triggers_forest_idx ON risk_triggers (forest_id);
