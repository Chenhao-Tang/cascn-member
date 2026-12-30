-- Fink 超新星查验（仅超级管理员）：每次点击「查验警报」生成一条记录，
-- GitHub Action 拉取 Fink 候选流并用 CNN 分类后回传 SN / variable / TDE 警报。
CREATE TABLE IF NOT EXISTS fink_scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  requested_by INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',           -- queued | processing | done | failed
  topic TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '{}',
  results TEXT NOT NULL DEFAULT '[]',
  error TEXT NOT NULL DEFAULT '',
  run_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_fink_scans_status ON fink_scans(status);
CREATE INDEX IF NOT EXISTS idx_fink_scans_created ON fink_scans(created_at);
