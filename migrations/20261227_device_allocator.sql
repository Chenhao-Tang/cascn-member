-- 目标分配器 v2.7.3：设备结构化光学/相机/观测点参数
ALTER TABLE devices ADD COLUMN aperture_mm REAL;
ALTER TABLE devices ADD COLUMN f_ratio REAL;
ALTER TABLE devices ADD COLUMN sensor_w_mm REAL;
ALTER TABLE devices ADD COLUMN sensor_h_mm REAL;
ALTER TABLE devices ADD COLUMN pixel_um REAL;
ALTER TABLE devices ADD COLUMN read_noise REAL;
ALTER TABLE devices ADD COLUMN qe REAL;
ALTER TABLE devices ADD COLUMN dark_current REAL;
ALTER TABLE devices ADD COLUMN lat REAL;
ALTER TABLE devices ADD COLUMN lon REAL;
