-- Daily aggregate crash and error telemetry for operator diagnostics.
-- Only coarse component, phase, error code and sanitized message are stored.
-- Never stores profile IDs, tokens, emails, IP addresses, URLs or movie titles.
CREATE TABLE error_events (
  utc_day INTEGER NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('http','workflow','cron','history')),
  phase TEXT NOT NULL,
  code TEXT NOT NULL,
  reason TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  last_at INTEGER NOT NULL,
  PRIMARY KEY(utc_day,source,phase,code,reason)
) WITHOUT ROWID;
CREATE INDEX error_events_day ON error_events(utc_day);
