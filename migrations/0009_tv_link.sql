-- Store the TV add-on link token for authenticated dashboard display across tabs and recoveries.
-- The add-on endpoint still authenticates exclusively via the SHA-256 digest in profiles.token.
ALTER TABLE profiles ADD COLUMN link_token TEXT;
