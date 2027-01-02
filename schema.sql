-- CASCN 成员中心 D1 schema

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'member',            -- system | admin | researcher | member
  title TEXT NOT NULL DEFAULT '',                  -- 自定义头衔
  perms TEXT NOT NULL DEFAULT '[]',                -- 额外权限 JSON 数组
  agreed_version TEXT NOT NULL DEFAULT '',         -- 已同意的共识声明版本（注册必选）
  agreed_at TEXT,                                  -- 同意时间
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  telescope TEXT NOT NULL DEFAULT '',
  aperture TEXT NOT NULL DEFAULT '',
  camera TEXT NOT NULL DEFAULT '',
  mount TEXT NOT NULL DEFAULT '',
  filters TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  bortle TEXT NOT NULL DEFAULT '',
  availability TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  aperture_mm REAL,                    -- 目标分配器 v2.7.3：口径 mm
  f_ratio REAL,                        -- 焦比
  sensor_w_mm REAL,                    -- 传感器宽 mm
  sensor_h_mm REAL,                    -- 传感器高 mm
  pixel_um REAL,                       -- 像元尺寸 μm
  read_noise REAL,                     -- 读出噪声 e-
  qe REAL,                             -- 量子效率 0-1
  dark_current REAL,                   -- 暗电流 e-/s/px
  lat REAL,                            -- 观测点纬度
  lon REAL,                            -- 观测点经度
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS targets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  ra TEXT NOT NULL DEFAULT '',
  dec TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'low',           -- low | urgent | high_urgent（手动）；auto（自动分配，不计入优先级）
  description TEXT NOT NULL DEFAULT '',
  assigned_to INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',         -- pending | assigned | done（done = 已拍摄）
  created_by INTEGER,
  created_at TEXT NOT NULL,
  shot_at TEXT                                    -- 标记“已拍摄”的时间
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_id INTEGER NOT NULL,
  recipient_id INTEGER,                            -- NULL = 群发全体成员
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL DEFAULT 'low',              -- low | high
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_by INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,                             -- high_target | high_notice | keep_upload
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL DEFAULT '{}',
  requested_by INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',         -- pending | approved | rejected
  decided_by INTEGER,
  decision_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  decided_at TEXT,
  ref_id INTEGER                                  -- keep_upload 关联的 uploads.id
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS uploads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  object_key TEXT NOT NULL,
  filename TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  content_type TEXT NOT NULL DEFAULT '',
  chunks INTEGER NOT NULL DEFAULT 1,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  storage TEXT NOT NULL DEFAULT 'kv',
  remote_id TEXT,
  keep INTEGER NOT NULL DEFAULT 0,                -- 1 = 已批准长期保存，不参与 15 天自动清理
  ra TEXT NOT NULL DEFAULT '',                    -- 上传时填写的中心坐标（无 WCS 时使用）
  dec TEXT NOT NULL DEFAULT '',
  band TEXT NOT NULL DEFAULT ''                   -- 自动 | g | r | i
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);
CREATE INDEX IF NOT EXISTS idx_messages_recipient ON messages(recipient_id);
CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status);
CREATE INDEX IF NOT EXISTS idx_uploads_user ON uploads(user_id);

-- 在线查验：上传数据的自动差分任务与人工审核结果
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
  ra TEXT NOT NULL DEFAULT '',
  dec TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',           -- queued | processing | ready | failed | cleared | flagged
  error TEXT NOT NULL DEFAULT '',
  result_key TEXT,
  result_meta TEXT NOT NULL DEFAULT '{}',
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

CREATE TABLE IF NOT EXISTS news (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,                       -- 页面地址，如 news-202601
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  content_md TEXT NOT NULL DEFAULT '',             -- Markdown 正文（图片 URL 指向 /api/news/media/...）
  attachments TEXT NOT NULL DEFAULT '[]',          -- JSON: [{key,name,size,type}]
  author TEXT NOT NULL DEFAULT 'CASCN',
  published_at TEXT NOT NULL,                      -- YYYY-MM-DD
  is_published INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_news_published ON news(is_published, published_at);

-- Fink 超新星查验（仅超级管理员）：Fink 候选流 -> CNN -> SN / variable / TDE
CREATE TABLE IF NOT EXISTS fink_scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  requested_by INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',           -- queued | processing | done | failed
  topic TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '{}',
  results TEXT NOT NULL DEFAULT '[]',
  error TEXT NOT NULL DEFAULT '',
  run_id TEXT NOT NULL DEFAULT '',
  trigger_kind TEXT NOT NULL DEFAULT 'manual',     -- manual | auto
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_fink_scans_status ON fink_scans(status);
CREATE INDEX IF NOT EXISTS idx_fink_scans_created ON fink_scans(created_at);

-- Fink 查验回传的非已知候选（含三视图 PNG，仅供 superadmin 通过 API 查看）
CREATE TABLE IF NOT EXISTS fink_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_id INTEGER NOT NULL,
  object_id TEXT NOT NULL,
  candid TEXT NOT NULL DEFAULT '',
  pred TEXT NOT NULL,
  score REAL,
  payload TEXT NOT NULL DEFAULT '{}',
  image_png TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  triaged_at TEXT,
  triaged_by INTEGER
);
CREATE INDEX IF NOT EXISTS idx_fink_alerts_scan ON fink_alerts(scan_id);
CREATE INDEX IF NOT EXISTS idx_fink_alerts_status ON fink_alerts(status);

-- Fink 档案夹：自动归档的 TNS / VSX 已知目标，以及超级管理员手动加入的目标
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
