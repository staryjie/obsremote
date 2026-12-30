CREATE TABLE vaults (
  vault_id    TEXT PRIMARY KEY,
  created_at  INTEGER NOT NULL,
  kdf_alg     TEXT,
  kdf_ops     INTEGER,
  kdf_mem_kib INTEGER,
  kdf_salt    BLOB,
  wrapped_key BLOB,
  wrapped_ver INTEGER NOT NULL DEFAULT 1,
  key_version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE devices (
  device_id    TEXT PRIMARY KEY,
  vault_id     TEXT NOT NULL,
  token_hash   BLOB NOT NULL UNIQUE,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at   INTEGER
);

CREATE TABLE pairing_codes (
  code_hash  BLOB PRIMARY KEY,
  vault_id   TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
);

CREATE TABLE files (
  file_id   TEXT PRIMARY KEY,
  vault_id  TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE revisions (
  rev_id             TEXT PRIMARY KEY,
  vault_id           TEXT NOT NULL,
  file_id            TEXT NOT NULL,
  device_id          TEXT NOT NULL,
  created_at         INTEGER NOT NULL,
  seq                INTEGER NOT NULL,
  blob_id            TEXT,
  manifest_blob_id   TEXT NOT NULL,
  ciphertext_bytes   INTEGER NOT NULL
);

CREATE TABLE revision_parents (
  rev_id        TEXT NOT NULL,
  parent_rev_id TEXT NOT NULL,
  PRIMARY KEY (rev_id, parent_rev_id)
);

CREATE TABLE blobs (
  blob_id    TEXT PRIMARY KEY,
  vault_id   TEXT NOT NULL,
  size       INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  refcount   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE events (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  vault_id   TEXT NOT NULL,
  kind       TEXT NOT NULL,
  file_id    TEXT,
  rev_id     TEXT,
  device_id  TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_devices_vault ON devices(vault_id);
CREATE INDEX idx_pairing_vault ON pairing_codes(vault_id);
CREATE INDEX idx_revisions_vault_file ON revisions(vault_id, file_id, seq);
CREATE INDEX idx_events_vault_seq ON events(vault_id, seq);
CREATE INDEX idx_revision_parents_parent ON revision_parents(parent_rev_id);
