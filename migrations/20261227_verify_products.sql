-- 在线查验：保存科学图 / 模板图 / 差分图三份带 WCS FITS 的对象 key（JSON）
ALTER TABLE data_checks ADD COLUMN result_products TEXT NOT NULL DEFAULT '{}';