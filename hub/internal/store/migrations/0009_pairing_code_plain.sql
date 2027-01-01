-- 0009: 保存未使用配对码的明文，供管理页再次查看；消费或过期后清空。
ALTER TABLE pairing_codes ADD COLUMN code TEXT NOT NULL DEFAULT '';
