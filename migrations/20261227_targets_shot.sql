-- 目标状态：新增“已拍摄”时间；自动分配使用 priority='auto' 不计入优先级
ALTER TABLE targets ADD COLUMN shot_at TEXT;
