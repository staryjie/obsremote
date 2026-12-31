-- 0006: 设备令牌有效期；NULL 表示永不过期（升级前已存在的设备）。
ALTER TABLE devices ADD COLUMN expires_at INTEGER;
