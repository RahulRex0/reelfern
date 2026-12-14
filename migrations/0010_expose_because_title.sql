-- Show the recent watch title in the Stremio/Nuvio "Because You Watched <Title>" row label by default.
UPDATE profiles SET preferences=json_set(preferences,'$.exposeFavorite',json('true'));
