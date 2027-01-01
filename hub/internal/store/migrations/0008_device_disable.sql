-- 0008: 设备禁用（可逆）；NULL 表示未禁用。禁用期间设备令牌不可用，重新启用后恢复。
ALTER TABLE devices ADD COLUMN disabled_at INTEGER;
