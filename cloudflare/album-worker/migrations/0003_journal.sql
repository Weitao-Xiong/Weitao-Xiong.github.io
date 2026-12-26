ALTER TABLE places ADD COLUMN planned INTEGER NOT NULL DEFAULT 0 CHECK (planned IN (0, 1));
ALTER TABLE places ADD COLUMN note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 500);
ALTER TABLE places ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;

CREATE TABLE coffee_visits (
    id TEXT PRIMARY KEY NOT NULL,
    revision TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    date TEXT NOT NULL,
    location TEXT NOT NULL,
    place_id TEXT REFERENCES places(id) ON DELETE SET NULL,
    drink TEXT NOT NULL,
    seat TEXT NOT NULL,
    note TEXT NOT NULL,
    revisit TEXT NOT NULL CHECK (revisit IN ('', 'yes', 'no', 'maybe')),
    motif TEXT NOT NULL
);

CREATE INDEX coffee_visits_place ON coffee_visits(place_id);

CREATE TABLE records (
    id TEXT PRIMARY KEY NOT NULL,
    revision TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    date TEXT NOT NULL,
    location TEXT NOT NULL,
    place_id TEXT REFERENCES places(id) ON DELETE SET NULL,
    note TEXT NOT NULL,
    url TEXT NOT NULL
);

CREATE INDEX records_place ON records(place_id);

CREATE TABLE record_photos (
    record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
    photo_id TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    PRIMARY KEY (record_id, photo_id)
);

CREATE INDEX record_photos_photo ON record_photos(photo_id);
