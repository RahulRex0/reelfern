-- One UTC-day ledger shared by both models and all profiles in this database.
-- No request bodies, credentials, identifiers, prompts or model outputs.
CREATE TABLE ai_usage (
  utc_day INTEGER PRIMARY KEY,
  charged_micro INTEGER NOT NULL DEFAULT 0 CHECK(charged_micro >= 0),
  estimated_input INTEGER NOT NULL DEFAULT 0,
  estimated_output INTEGER NOT NULL DEFAULT 0,
  reported_input INTEGER NOT NULL DEFAULT 0,
  reported_output INTEGER NOT NULL DEFAULT 0,
  reconciled INTEGER NOT NULL DEFAULT 0,
  embed_requests INTEGER NOT NULL DEFAULT 0,
  explain_requests INTEGER NOT NULL DEFAULT 0,
  embed_hits INTEGER NOT NULL DEFAULT 0,
  embed_misses INTEGER NOT NULL DEFAULT 0,
  explain_hits INTEGER NOT NULL DEFAULT 0,
  explain_misses INTEGER NOT NULL DEFAULT 0,
  embed_fallbacks INTEGER NOT NULL DEFAULT 0,
  explain_fallbacks INTEGER NOT NULL DEFAULT 0,
  embed_pause INTEGER NOT NULL DEFAULT 0,
  explain_pause INTEGER NOT NULL DEFAULT 0
);
