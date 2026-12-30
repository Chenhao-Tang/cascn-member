-- Fink 查验三视图 + 非已知候选表
CREATE TABLE IF NOT EXISTS fink_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_id INTEGER NOT NULL,
  object_id TEXT NOT NULL,
  candid TEXT NOT NULL DEFAULT '',
  pred TEXT NOT NULL,
  score REAL,
  payload TEXT NOT NULL DEFAULT '{}',
  image_png TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fink_alerts_scan ON fink_alerts(scan_id);
