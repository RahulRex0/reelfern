CREATE TABLE profiles(
 id TEXT PRIMARY KEY, recovery TEXT UNIQUE NOT NULL, token TEXT UNIQUE,
 preferences TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, active TEXT,
 fixture INTEGER NOT NULL DEFAULT 0, feature_version INTEGER DEFAULT 0,
 mode TEXT NOT NULL DEFAULT 'discovery', favorite TEXT, last_update INTEGER,
 next_due INTEGER NOT NULL, manual_after INTEGER DEFAULT 0, error TEXT, retry_at INTEGER
);
CREATE INDEX due ON profiles(next_due,id);
CREATE TABLE sessions(
 digest TEXT PRIMARY KEY,profile TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
 expires INTEGER NOT NULL
);
CREATE INDEX sessions_owner ON sessions(profile);
CREATE TABLE ratings(
 profile TEXT REFERENCES profiles(id) ON DELETE CASCADE, id TEXT NOT NULL,
 source TEXT NOT NULL CHECK(source IN ('csv','imdb','trakt')),
 score INTEGER NOT NULL CHECK(score BETWEEN 1 AND 10), date TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('movie','series','episode','other')),
 PRIMARY KEY(profile,id,source)
);
CREATE TABLE items(
 profile TEXT REFERENCES profiles(id) ON DELETE CASCADE,id TEXT NOT NULL,
 manual INTEGER CHECK(manual BETWEEN 1 AND 10),manual_date TEXT,
 watched INTEGER NOT NULL DEFAULT 0,hidden INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(profile,id)
);
CREATE TRIGGER track_rating AFTER INSERT ON ratings BEGIN
 INSERT OR IGNORE INTO items(profile,id) VALUES(NEW.profile,NEW.id);
END;
CREATE VIEW library AS
 SELECT i.profile,i.id,i.watched,i.hidden,
 CASE WHEN i.manual IS NOT NULL THEN 'manual' ELSE coalesce(c.source,m.source,t.source) END source,
 coalesce(i.manual,c.score,m.score,t.score) score,
 CASE WHEN i.manual IS NOT NULL THEN i.manual_date ELSE coalesce(c.date,m.date,t.date) END date,
 CASE WHEN i.manual IS NOT NULL THEN 'movie' ELSE coalesce(c.kind,m.kind,t.kind,'movie') END kind
 FROM items i
 LEFT JOIN ratings c ON i.profile=c.profile AND i.id=c.id AND c.source='csv'
 LEFT JOIN ratings m ON i.profile=m.profile AND i.id=m.id AND m.source='imdb'
 LEFT JOIN ratings t ON i.profile=t.profile AND i.id=t.id AND t.source='trakt';
CREATE TABLE uploads(
 profile TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
 batch TEXT NOT NULL,total INTEGER NOT NULL,expires INTEGER NOT NULL
);
CREATE TABLE chunks(
 profile TEXT REFERENCES profiles(id) ON DELETE CASCADE,batch TEXT,idx INTEGER,total INTEGER,
 hash TEXT,result TEXT,created INTEGER,PRIMARY KEY(profile,batch,idx)
);
CREATE INDEX chunk_expiry ON chunks(created);
CREATE TABLE movies(
 id TEXT PRIMARY KEY, tmdb INTEGER UNIQUE, data TEXT, expires INTEGER NOT NULL
);
CREATE TABLE pools(key TEXT PRIMARY KEY,ids TEXT NOT NULL,expires INTEGER NOT NULL);
CREATE TABLE jobs(
 id TEXT PRIMARY KEY,profile TEXT UNIQUE REFERENCES profiles(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL,phase TEXT NOT NULL, cursor TEXT NOT NULL DEFAULT '',
 candidates TEXT NOT NULL DEFAULT '[]', lease INTEGER NOT NULL DEFAULT 0,
 owner TEXT, attempt INTEGER DEFAULT 0, steps INTEGER DEFAULT 0
);
-- Retaining the prior feature input allows an exact inverse when metadata changes.
CREATE TABLE contributions(
 profile TEXT REFERENCES profiles(id) ON DELETE CASCADE,id TEXT, score INTEGER NOT NULL,
 movie TEXT NOT NULL, PRIMARY KEY(profile,id)
);
CREATE TABLE vectors(
 profile TEXT REFERENCES profiles(id) ON DELETE CASCADE,feature TEXT,
 a REAL NOT NULL,b REAL NOT NULL,directors INTEGER NOT NULL,PRIMARY KEY(profile,feature)
) WITHOUT ROWID;
CREATE TABLE shelves(
 profile TEXT REFERENCES profiles(id) ON DELETE CASCADE, version TEXT, row TEXT, picks TEXT NOT NULL,
 PRIMARY KEY(profile,version,row)
);
CREATE TABLE counters(key TEXT PRIMARY KEY,amount INTEGER NOT NULL,expires INTEGER NOT NULL);
CREATE INDEX counter_expiry ON counters(expires);
-- A failed optimistic lease check aborts the entire D1 batch, including deltas.
CREATE TABLE guard(valid INTEGER CHECK(valid=1));
