-- 在线查验（在线审核上传数据）：上传元数据 + 查验任务表
ALTER TABLE uploads ADD COLUMN ra TEXT NOT NULL DEFAULT '';
ALTER TABLE uploads ADD COLUMN dec TEXT NOT NULL DEFAULT '';
ALTER TABLE uploads ADD COLUMN band TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS data_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  upload_id INTEGER,
  object_key TEXT NOT NULL,
  filename TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  content_type TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  owner_id INTEGER,
  band TEXT NOT NULL DEFAULT '',                   -- 自动 | g | r | i
  ra TEXT NOT NULL DEFAULT '',                     -- 无 WCS 时的中心坐标
  dec TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',           -- queued | processing | ready | failed | cleared | flagged
  error TEXT NOT NULL DEFAULT '',
  result_key TEXT,                                 -- B2 中的三联图对象 key
  result_meta TEXT NOT NULL DEFAULT '{}',          -- 处理元数据（对齐、FWHM、Gaia 星、候选）
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  reviewed_by INTEGER,
  reviewed_at TEXT,
  review_note TEXT NOT NULL DEFAULT '',
  report_request_id INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_data_checks_object_key ON data_checks(object_key);
CREATE INDEX IF NOT EXISTS idx_data_checks_status ON data_checks(status);
CREATE INDEX IF NOT EXISTS idx_data_checks_upload ON data_checks(upload_id);