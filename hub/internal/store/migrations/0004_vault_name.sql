-- vault 名称：仅用于管理界面识别本地 Obsidian 库，协议与插件仍只用 vault_id。
-- 老库上的 vault 名称为空串，界面回退显示 shortId。
ALTER TABLE vaults ADD COLUMN name TEXT NOT NULL DEFAULT '';
