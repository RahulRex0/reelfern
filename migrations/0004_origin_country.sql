-- Refresh legacy details on demand to distinguish country of origin from filming locations.
UPDATE movies SET expires=0 WHERE data IS NOT NULL AND json_type(data,'$.origins') IS NULL;
