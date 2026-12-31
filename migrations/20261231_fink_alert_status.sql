-- Fink 警报处理状态：开启新查验后旧的未处理警报继续保留；
-- 标记为假目标时软删除（status='false_positive'），从待处理列表隐藏并保留审计记录。
ALTER TABLE fink_alerts ADD COLUMN status TEXT NOT NULL DEFAULT 'open';
ALTER TABLE fink_alerts ADD COLUMN triaged_at TEXT;
ALTER TABLE fink_alerts ADD COLUMN triaged_by INTEGER;

CREATE INDEX IF NOT EXISTS idx_fink_alerts_status ON fink_alerts(status);
