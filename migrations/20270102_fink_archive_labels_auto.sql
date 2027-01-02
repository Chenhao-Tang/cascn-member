-- Fink 自动查验、档案夹与候选标签人工更正
ALTER TABLE fink_scans ADD COLUMN trigger_kind TEXT NOT NULL DEFAULT 'manual';

CREATE TABLE IF NOT EXISTS fink_archive (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  object_id TEXT NOT NULL COLLATE NOCASE,
  candid TEXT NOT NULL DEFAULT '',
  pred TEXT NOT NULL DEFAULT '',
  score REAL,
  source TEXT NOT NULL DEFAULT 'manual',            -- auto | manual | manual-known
  known_kind TEXT NOT NULL DEFAULT '',              -- TNS | VSX | manual
  known_name TEXT NOT NULL DEFAULT '',
  known_type TEXT NOT NULL DEFAULT '',
  separation_arcsec REAL,
  reason TEXT NOT NULL DEFAULT '',
  scan_id INTEGER,
  alert_id INTEGER,
  payload TEXT NOT NULL DEFAULT '{}',
  image_png TEXT NOT NULL DEFAULT '',
  created_by INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_fink_archive_object ON fink_archive(object_id);
CREATE INDEX IF NOT EXISTS idx_fink_archive_updated ON fink_archive(updated_at);
