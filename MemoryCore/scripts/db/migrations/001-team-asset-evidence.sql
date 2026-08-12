-- Topic 4: auditable team-asset lifecycle ledger.
-- Idempotent by design so it can be applied to an existing v2.0.0 SQLite DB.

CREATE TABLE IF NOT EXISTS meta_asset_sources (
  source_id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_uri TEXT NOT NULL,
  source_span TEXT,
  content_hash TEXT NOT NULL,
  observed_version TEXT,
  captured_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(asset_id, source_kind, source_uri, source_span)
);

CREATE TABLE IF NOT EXISTS meta_asset_revisions (
  revision_id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  asset_kind TEXT NOT NULL,
  claim TEXT NOT NULL,
  applicability_json TEXT NOT NULL DEFAULT '{}',
  evidence_summary TEXT,
  extraction_score_json TEXT NOT NULL DEFAULT '{}',
  evidence_state TEXT NOT NULL DEFAULT 'candidate',
  content_hash TEXT NOT NULL,
  created_by TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(asset_id, revision)
);

CREATE TABLE IF NOT EXISTS meta_asset_events (
  event_id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL,
  task_id TEXT,
  event_type TEXT NOT NULL,
  actor_type TEXT NOT NULL DEFAULT 'system',
  actor_id TEXT NOT NULL,
  trace_id TEXT,
  relevance_score REAL,
  selection_score REAL,
  token_cost INTEGER,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta_asset_action_links (
  link_id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  event_id TEXT,
  action_type TEXT NOT NULL,
  action_ref TEXT NOT NULL,
  description TEXT NOT NULL,
  evidence_ref TEXT,
  validation_status TEXT NOT NULL DEFAULT 'pending',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta_asset_eval_runs (
  eval_run_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  asset_id TEXT,
  mode TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  task_success INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  retries INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  baseline_run_id TEXT,
  result_ref TEXT,
  delta_json TEXT NOT NULL DEFAULT '{}',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_meta_asset_sources_asset_created
  ON meta_asset_sources(asset_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_meta_asset_revisions_asset_revision
  ON meta_asset_revisions(asset_id, revision DESC);
CREATE INDEX IF NOT EXISTS idx_meta_asset_revisions_kind_state
  ON meta_asset_revisions(asset_kind, evidence_state, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_meta_asset_events_asset_created
  ON meta_asset_events(asset_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_meta_asset_events_task_type_created
  ON meta_asset_events(task_id, event_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_meta_asset_action_asset_created
  ON meta_asset_action_links(asset_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_meta_asset_action_task_created
  ON meta_asset_action_links(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_meta_asset_eval_task_mode_created
  ON meta_asset_eval_runs(task_id, mode, created_at DESC);
