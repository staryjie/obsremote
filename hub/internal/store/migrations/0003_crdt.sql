CREATE TABLE doc_updates (
  seq              INTEGER PRIMARY KEY AUTOINCREMENT,
  update_id        TEXT NOT NULL UNIQUE,
  vault_id         TEXT NOT NULL,
  file_id          TEXT NOT NULL,
  device_id        TEXT NOT NULL,
  blob_id          TEXT NOT NULL,
  ciphertext_bytes INTEGER NOT NULL,
  created_at       INTEGER NOT NULL
);

CREATE INDEX idx_doc_updates_vault_file_seq ON doc_updates(vault_id, file_id, seq);
CREATE INDEX idx_doc_updates_blob ON doc_updates(blob_id);

CREATE TABLE doc_snapshots (
  snapshot_id      TEXT PRIMARY KEY,
  vault_id         TEXT NOT NULL,
  file_id          TEXT NOT NULL,
  device_id        TEXT NOT NULL,
  covered_seq      INTEGER NOT NULL,
  blob_id          TEXT NOT NULL,
  ciphertext_bytes INTEGER NOT NULL,
  created_at       INTEGER NOT NULL
);

CREATE INDEX idx_doc_snapshots_vault_file ON doc_snapshots(vault_id, file_id, covered_seq);
CREATE INDEX idx_doc_snapshots_blob ON doc_snapshots(blob_id);

ALTER TABLE events ADD COLUMN update_id TEXT;
