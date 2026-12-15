-- Record the first UTC day a private manifest is fetched (add-on installed in Stremio/Nuvio).
-- Written at most once per profile. No user agents, URLs, IPs or playback stored.
ALTER TABLE profiles ADD COLUMN installed_day INTEGER;
UPDATE profiles SET installed_day = first_row_day WHERE first_row_day IS NOT NULL AND installed_day IS NULL;
