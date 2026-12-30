-- [LEGACY] 旧版安装基线（org 库），仅作历史留档。
-- 统一安装请使用 apps/_shared/sql/schema.sql（由生产真实 DDL 反向生成）。
-- 组织主库（门户 + RMS 共用）：首次安装由系统自动执行
-- CREATE DATABASE 由安装程序完成，本文件只建表

CREATE TABLE IF NOT EXISTS users (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  username VARCHAR(64) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role VARCHAR(32) NOT NULL DEFAULT 'member',
  volunteer_id INT UNSIGNED NULL,
  status TINYINT NOT NULL DEFAULT 1 COMMENT '1待命 2不可用 3响应中 4到达现场 5紧急 6离线',
  current_event_id INT NULL DEFAULT NULL,
  pending_event_id INT NULL DEFAULT NULL,
  last_login DATETIME NULL,
  totp_secret VARCHAR(64) NULL,
  totp_pending VARCHAR(64) NULL,
  totp_enabled TINYINT NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  UNIQUE KEY uk_users_username (username),
  KEY idx_users_volunteer (volunteer_id),
  KEY idx_users_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS volunteers (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(128) NOT NULL,
  badge_number VARCHAR(64) NULL,
  id_card_no VARCHAR(64) NULL COMMENT '当前实体证件号；未绑定为 NULL',
  blood_type VARCHAR(16) NULL,
  phone VARCHAR(20) NULL,
  email VARCHAR(128) NULL,
  wechat VARCHAR(64) NULL,
  emergency_contact VARCHAR(64) NULL,
  emergency_phone VARCHAR(20) NULL,
  agency VARCHAR(64) NOT NULL DEFAULT '',
  avatar_url VARCHAR(255) NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  join_date DATE NULL,
  PRIMARY KEY (id),
  KEY idx_vol_badge (badge_number),
  KEY idx_vol_id_card (id_card_no),
  KEY idx_vol_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS id_cards (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  card_no VARCHAR(64) NOT NULL COMMENT '证件号，全局唯一',
  scan_token CHAR(32) NULL,
  note VARCHAR(255) NOT NULL DEFAULT '' COMMENT '卡片备注',
  volunteer_id INT UNSIGNED NULL COMMENT '绑定队员；未绑定为 NULL；挂失仍保留',
  status VARCHAR(16) NOT NULL DEFAULT 'unbound' COMMENT 'unbound未绑定 / bound已绑定 / lost挂失',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_id_cards_no (card_no),
  UNIQUE KEY uk_id_cards_token (scan_token),
  UNIQUE KEY uk_id_cards_vol (volunteer_id),
  KEY idx_id_cards_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
COMMENT='实体证件卡（扫码展示资质/未绑定/挂失）';

CREATE TABLE IF NOT EXISTS certs_internal (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  volunteer_id INT UNSIGNED NOT NULL,
  cert_name VARCHAR(255) NOT NULL,
  issue_date DATE NULL,
  expiry_date DATE NULL,
  image_url VARCHAR(255) NULL,
  show_on_dispatch TINYINT NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  KEY idx_ci_vol (volunteer_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS certs_external (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  volunteer_id INT UNSIGNED NOT NULL,
  cert_name VARCHAR(255) NOT NULL,
  issue_date DATE NULL,
  expiry_date DATE NULL,
  image_url VARCHAR(255) NULL,
  show_on_dispatch TINYINT NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  KEY idx_ce_vol (volunteer_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS events (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  title VARCHAR(255) NOT NULL,
  description TEXT NULL,
  priority TINYINT NOT NULL DEFAULT 3,
  status VARCHAR(32) NOT NULL DEFAULT '未完成',
  responder_id INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at DATETIME NULL,
  event_no VARCHAR(32) NULL COMMENT '事件编号（eCad.09）：YYYYMMDDHHMMSS-NNNNNN',
  source VARCHAR(24) NOT NULL DEFAULT 'dispatch' COMMENT 'dispatch / public / qr',
  qr_id INT UNSIGNED NULL,
  report_no VARCHAR(32) NULL COMMENT '二维码上报编号',
  location_type VARCHAR(16) NULL COMMENT 'outdoor / indoor',
  latitude DOUBLE NULL,
  longitude DOUBLE NULL,
  building_id VARCHAR(32) NULL,
  floor_id VARCHAR(32) NULL,
  floor_plan_id INT UNSIGNED NULL,
  x DOUBLE NULL,
  y DOUBLE NULL,
  zone_id VARCHAR(32) NULL,
  location_label VARCHAR(255) NULL,
  reported_at DATETIME NULL COMMENT '上报时间（二维码提交时间）',
  confirmed_at DATETIME NULL,
  confirmed_by VARCHAR(64) NULL,
  duplicate_of_event_id INT UNSIGNED NULL COMMENT '疑似重复 / 已关联的目标事件',
  merged_at DATETIME NULL,
  PRIMARY KEY (id),
  KEY idx_events_status (status),
  KEY idx_events_priority (priority),
  UNIQUE KEY uk_events_event_no (event_no),
  KEY idx_events_qr (qr_id),
  KEY idx_events_duplicate_of (duplicate_of_event_id),
  KEY idx_events_reported_at (reported_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS settings (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  category VARCHAR(64) NOT NULL COMMENT '分类，如 branding / rms',
  setting_key VARCHAR(128) NOT NULL COMMENT '键名',
  setting_value TEXT NOT NULL COMMENT '值',
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_settings_cat_key (category, setting_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='AREON 系统设置';

CREATE TABLE IF NOT EXISTS org_settings_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  action VARCHAR(64) NOT NULL DEFAULT 'update_settings',
  actor_user_id INT NULL,
  actor_username VARCHAR(64) NULL,
  category VARCHAR(64) NULL,
  summary VARCHAR(500) NOT NULL,
  before_json JSON NULL,
  after_json JSON NULL,
  detail JSON NULL,
  ip VARCHAR(64) NULL,
  device VARCHAR(255) NULL,
  user_agent VARCHAR(512) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_osl_time (created_at),
  KEY idx_osl_actor (actor_user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS org_profile_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  action VARCHAR(64) NOT NULL,
  actor_user_id INT NULL,
  actor_username VARCHAR(64) NULL,
  volunteer_id INT NOT NULL,
  volunteer_name VARCHAR(128) NULL,
  target_user_id INT NULL,
  entity_type VARCHAR(32) NULL,
  entity_id INT NULL,
  summary VARCHAR(500) NOT NULL,
  before_json JSON NULL,
  after_json JSON NULL,
  detail JSON NULL,
  ip VARCHAR(64) NULL,
  device VARCHAR(255) NULL,
  user_agent VARCHAR(512) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_opl_vol_time (volunteer_id, created_at),
  KEY idx_opl_action_time (action, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS rms_status_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  action VARCHAR(64) NOT NULL,
  from_status TINYINT NULL,
  to_status TINYINT NULL,
  actor_user_id INT NULL,
  actor_username VARCHAR(64) NULL,
  target_user_id INT NOT NULL,
  target_username VARCHAR(64) NULL,
  event_id INT NULL,
  event_title VARCHAR(255) NULL,
  summary VARCHAR(500) NOT NULL,
  detail JSON NULL,
  ip VARCHAR(64) NULL,
  device VARCHAR(255) NULL,
  user_agent VARCHAR(512) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_rsl_target_time (target_user_id, created_at),
  KEY idx_rsl_action_time (action, created_at),
  KEY idx_rsl_event (event_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS rms_event_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  action VARCHAR(64) NOT NULL,
  actor_user_id INT NULL,
  actor_username VARCHAR(64) NULL,
  target_user_id INT NULL,
  target_username VARCHAR(64) NULL,
  event_id INT NOT NULL,
  event_title VARCHAR(255) NULL,
  summary VARCHAR(500) NOT NULL,
  detail JSON NULL,
  ip VARCHAR(64) NULL,
  device VARCHAR(255) NULL,
  user_agent VARCHAR(512) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_rel_event_time (event_id, created_at),
  KEY idx_rel_action_time (action, created_at),
  KEY idx_rel_target_time (target_user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS dispatch_message_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  kind ENUM('unicast','broadcast','emergency') NOT NULL,
  channel VARCHAR(16) NOT NULL DEFAULT 'terminal',
  batch_id CHAR(36) NULL,
  actor_user_id INT NULL,
  actor_username VARCHAR(64) NULL,
  recipient_user_id INT NOT NULL,
  recipient_username VARCHAR(64) NULL,
  recipient_display_name VARCHAR(128) NULL,
  scope VARCHAR(32) NULL,
  scope_label VARCHAR(255) NULL,
  message TEXT NOT NULL,
  detail JSON NULL,
  ip VARCHAR(64) NULL,
  device VARCHAR(255) NULL,
  user_agent VARCHAR(512) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_dml_recipient_time (recipient_user_id, created_at),
  KEY idx_dml_kind_time (kind, created_at),
  KEY idx_dml_batch (batch_id),
  KEY idx_dml_actor_time (actor_user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sessions (
  session_id VARCHAR(128) NOT NULL,
  expires INT UNSIGNED NOT NULL,
  data MEDIUMTEXT,
  PRIMARY KEY (session_id),
  KEY idx_sessions_expires (expires)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS auth_refresh_tokens (
  jti VARCHAR(64) NOT NULL,
  user_id INT NOT NULL,
  username VARCHAR(64) NULL,
  role VARCHAR(32) NULL,
  member_id INT NULL,
  family_id VARCHAR(64) NOT NULL,
  exp INT UNSIGNED NOT NULL,
  revoked TINYINT NOT NULL DEFAULT 0,
  PRIMARY KEY (jti),
  KEY idx_art_user (user_id),
  KEY idx_art_exp (exp)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS auth_login_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  success TINYINT NOT NULL DEFAULT 0,
  username VARCHAR(64) NOT NULL DEFAULT '',
  user_id INT UNSIGNED NULL,
  ip VARCHAR(64) NOT NULL DEFAULT '',
  user_agent VARCHAR(512) NULL,
  device VARCHAR(255) NULL,
  reason VARCHAR(64) NULL,
  source VARCHAR(16) NOT NULL DEFAULT 'portal',
  branch_id INT UNSIGNED NULL,
  site_id INT UNSIGNED NULL,
  agency_id INT UNSIGNED NULL,
  PRIMARY KEY (id),
  KEY idx_all_time (created_at),
  KEY idx_all_user (username, created_at),
  KEY idx_all_success (success, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS auth_lockouts (
  username_key VARCHAR(64) NOT NULL,
  fail_count INT NOT NULL DEFAULT 0,
  locked_until DATETIME NULL,
  PRIMARY KEY (username_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS qr_codes (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  token VARCHAR(64) NOT NULL COMMENT '公开唯一 token，随机生成',
  name VARCHAR(128) NOT NULL,
  location_type VARCHAR(16) NOT NULL DEFAULT 'outdoor' COMMENT 'outdoor / indoor',
  latitude DOUBLE NULL,
  longitude DOUBLE NULL,
  building_id VARCHAR(32) NULL,
  building_name VARCHAR(128) NULL,
  floor_id VARCHAR(32) NULL,
  floor_name VARCHAR(64) NULL,
  floor_plan_id INT UNSIGNED NULL,
  x DOUBLE NULL COMMENT '0~1 归一化横坐标',
  y DOUBLE NULL COMMENT '0~1 归一化纵坐标',
  zone_id VARCHAR(32) NULL,
  zone_name VARCHAR(128) NULL,
  location_label VARCHAR(255) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'active' COMMENT 'active / disabled / revoked',
  expires_at DATETIME NULL,
  created_by VARCHAR(64) NULL,
  updated_by VARCHAR(64) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  revoked_at DATETIME NULL,
  revoked_by VARCHAR(64) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_qr_token (token),
  KEY idx_qr_status (status),
  KEY idx_qr_type (location_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='上报二维码';

CREATE TABLE IF NOT EXISTS qr_reports (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  qr_id INT UNSIGNED NOT NULL,
  token VARCHAR(64) NOT NULL,
  report_no VARCHAR(32) NOT NULL,
  event_id INT UNSIGNED NULL,
  report_type VARCHAR(32) NULL,
  title VARCHAR(255) NULL,
  location_type VARCHAR(16) NOT NULL DEFAULT 'outdoor',
  latitude DOUBLE NULL,
  longitude DOUBLE NULL,
  building_id VARCHAR(32) NULL,
  floor_id VARCHAR(32) NULL,
  floor_plan_id INT UNSIGNED NULL,
  x DOUBLE NULL,
  y DOUBLE NULL,
  zone_id VARCHAR(32) NULL,
  location_label VARCHAR(255) NOT NULL,
  content_hash CHAR(64) NULL,
  client_ip VARCHAR(64) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_qr_report_no (report_no),
  KEY idx_qr_report_qr (qr_id, created_at),
  KEY idx_qr_report_ip (client_ip, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='二维码上报记录';
