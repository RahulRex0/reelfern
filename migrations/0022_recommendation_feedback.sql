-- New signups have full coverage. Do not backdate earlier profiles from imported dates.
ALTER TABLE profiles ADD COLUMN picks_tracked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE profiles ADD COLUMN first_rating_at INTEGER;
ALTER TABLE profiles ADD COLUMN five_ratings_at INTEGER;
ALTER TABLE profiles ADD COLUMN first_build_at INTEGER;
ALTER TABLE profiles ADD COLUMN left_build_at INTEGER;
ALTER TABLE profiles ADD COLUMN first_preview_at INTEGER;
ALTER TABLE profiles ADD COLUMN preview_before_install INTEGER;
-- Fixed set of counters. No titles, individual impressions or click history.
ALTER TABLE profiles ADD COLUMN picks_counts TEXT NOT NULL DEFAULT '{}';
