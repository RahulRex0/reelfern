-- Bound expired-row cleanup and favorite selection without scanning every profile.
CREATE INDEX session_expiry ON sessions(expires);
CREATE INDEX pool_expiry ON pools(expires);
CREATE INDEX contribution_scores ON contributions(profile,score DESC,id);
