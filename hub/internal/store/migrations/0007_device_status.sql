-- 0007: 设备展示名与设备上报的同步状态（只存计数/序号/错误码，不存文件路径或内容）。
ALTER TABLE devices ADD COLUMN name TEXT NOT NULL DEFAULT '';

CREATE TABLE device_status (
  device_id       TEXT PRIMARY KEY,
  vault_id        TEXT NOT NULL,
  cursor_seq      INTEGER NOT NULL DEFAULT 0,
  pending_uploads INTEGER NOT NULL DEFAULT 0,
  reported_at     INTEGER NOT NULL,
  last_sync_at    INTEGER,
  last_error      TEXT NOT NULL DEFAULT '',
  platform        TEXT NOT NULL DEFAULT '',
  app_version     TEXT NOT NULL DEFAULT ''
);

CREATE INDEX idx_device_status_vault ON device_status(vault_id);
