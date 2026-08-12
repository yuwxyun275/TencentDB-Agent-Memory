-- Model-versioned embeddings used only for mechanism similarity and clustering.
-- Asset revisions remain immutable; changing a model or prompt creates a new vector space.
CREATE TABLE IF NOT EXISTS meta_asset_mechanism_embeddings (
  embedding_id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  prompt_version TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  vector_base64 TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(asset_id, revision_id, provider, model, dimensions, prompt_version)
);

CREATE INDEX IF NOT EXISTS idx_meta_asset_mechanism_embedding_space
  ON meta_asset_mechanism_embeddings(provider, model, dimensions, prompt_version, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_meta_asset_mechanism_embedding_asset
  ON meta_asset_mechanism_embeddings(asset_id, revision_id);
