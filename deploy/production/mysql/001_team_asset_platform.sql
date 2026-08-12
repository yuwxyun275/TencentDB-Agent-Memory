-- Production projection for Coding Agent team assets.
-- MySQL 8.0+ is required for SKIP LOCKED and FULLTEXT behavior used by workers.

CREATE TABLE IF NOT EXISTS platform_projects (
  project_id VARCHAR(128) NOT NULL,
  team_id VARCHAR(128) NOT NULL,
  name VARCHAR(255) NOT NULL,
  repository VARCHAR(512) NULL,
  status ENUM('active', 'disabled', 'deleted') NOT NULL DEFAULT 'active',
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (project_id),
  UNIQUE KEY uk_project_team (team_id, project_id),
  KEY idx_project_team_status (team_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS platform_project_members (
  team_id VARCHAR(128) NOT NULL,
  project_id VARCHAR(128) NOT NULL,
  user_id VARCHAR(128) NOT NULL,
  role ENUM('owner', 'maintainer', 'developer', 'viewer') NOT NULL DEFAULT 'developer',
  status ENUM('active', 'disabled') NOT NULL DEFAULT 'active',
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (project_id, user_id),
  KEY idx_member_tenant (team_id, project_id, user_id, status),
  CONSTRAINT fk_member_project FOREIGN KEY (team_id, project_id)
    REFERENCES platform_projects(team_id, project_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS team_asset_projection (
  asset_id VARCHAR(128) NOT NULL,
  revision_id VARCHAR(128) NOT NULL,
  team_id VARCHAR(128) NOT NULL,
  project_id VARCHAR(128) NOT NULL,
  asset_kind VARCHAR(64) NOT NULL,
  name VARCHAR(512) NOT NULL,
  search_text MEDIUMTEXT NOT NULL,
  evidence_state VARCHAR(64) NOT NULL,
  repository VARCHAR(512) NULL,
  version VARCHAR(128) NULL,
  content_hash CHAR(64) NOT NULL,
  status ENUM('active', 'disabled', 'deleted') NOT NULL DEFAULT 'active',
  expires_at TIMESTAMP(3) NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (asset_id),
  KEY idx_projection_tenant (team_id, project_id, status, updated_at),
  KEY idx_projection_hash (content_hash),
  FULLTEXT KEY ft_projection_search (search_text)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS team_asset_outbox (
  event_id CHAR(36) NOT NULL,
  aggregate_type VARCHAR(64) NOT NULL,
  aggregate_id VARCHAR(128) NOT NULL,
  event_type VARCHAR(128) NOT NULL,
  team_id VARCHAR(128) NOT NULL,
  project_id VARCHAR(128) NOT NULL,
  payload_json JSON NOT NULL,
  status ENUM('pending', 'publishing', 'published', 'dead') NOT NULL DEFAULT 'pending',
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  available_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  locked_at TIMESTAMP(3) NULL,
  published_at TIMESTAMP(3) NULL,
  last_error TEXT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (event_id),
  KEY idx_outbox_claim (status, available_at, created_at),
  KEY idx_outbox_tenant (team_id, project_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS team_asset_processed_events (
  consumer_group VARCHAR(128) NOT NULL,
  event_id CHAR(36) NOT NULL,
  result_hash CHAR(64) NULL,
  processed_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (consumer_group, event_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
