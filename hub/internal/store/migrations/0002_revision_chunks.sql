CREATE TABLE revision_chunks (
  rev_id  TEXT NOT NULL,
  blob_id TEXT NOT NULL,
  PRIMARY KEY (rev_id, blob_id)
);

CREATE INDEX idx_revision_chunks_blob ON revision_chunks(blob_id);
