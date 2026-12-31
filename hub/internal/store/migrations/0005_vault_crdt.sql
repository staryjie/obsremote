-- vault 级协同编辑开关：0=关闭（默认），1=开启。
-- 升级时对已经在用协同文档（doc_updates/doc_snapshots）的 vault 回填为 1，
-- 这样各设备（含新配对设备）解锁后都会沿用同一开关，不会出现一台走协同、一台走旧通道的静默不同步。
ALTER TABLE vaults ADD COLUMN crdt_enabled INTEGER NOT NULL DEFAULT 0;
UPDATE vaults SET crdt_enabled = 1
WHERE vault_id IN (SELECT vault_id FROM doc_updates)
   OR vault_id IN (SELECT vault_id FROM doc_snapshots);
