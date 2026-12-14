CREATE TABLE photos (
    id TEXT PRIMARY KEY NOT NULL,
    request_id TEXT UNIQUE,
    caption TEXT NOT NULL DEFAULT '' CHECK (length(caption) <= 500),
    date TEXT NOT NULL DEFAULT '',
    wide INTEGER NOT NULL DEFAULT 0 CHECK (wide IN (0, 1)),
    position INTEGER NOT NULL CHECK (position >= 0),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX photos_position ON photos(position);
