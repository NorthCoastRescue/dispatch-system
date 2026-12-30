-- [LEGACY] 旧版安装基线（mqttgps 库），仅作历史留档。
-- 统一安装请使用 apps/_shared/sql/schema.sql（由生产真实 DDL 反向生成）。
-- RTLS 库：首次安装由系统自动执行

CREATE TABLE IF NOT EXISTS device_config (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  device_id VARCHAR(128) NOT NULL,
  nickname VARCHAR(128) NULL,
  role VARCHAR(64) NULL,
  remark VARCHAR(255) NULL,
  icon_type VARCHAR(64) NULL,
  is_enabled TINYINT NOT NULL DEFAULT 1,
  last_update BIGINT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_device_id (device_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS event_config_meta (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  event_name VARCHAR(255) NOT NULL DEFAULT '指挥大屏',
  kml_data LONGTEXT NULL,
  marker_data LONGTEXT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO event_config_meta (id, event_name, kml_data, marker_data)
VALUES (1, '指挥大屏', '[]', '[]');

CREATE TABLE IF NOT EXISTS schedule_alerts (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  al_date DATE NULL,
  al_time TIME NULL,
  al_name VARCHAR(255) NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS map_markers (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(128) NOT NULL,
  type VARCHAR(64) NULL COMMENT '旧字段，与 category 同步',
  lat DOUBLE NULL COMMENT '仅室外使用（WGS84）',
  lng DOUBLE NULL COMMENT '仅室外使用（WGS84）',
  remark VARCHAR(255) NULL,
  location_type VARCHAR(16) NOT NULL DEFAULT 'outdoor' COMMENT 'outdoor / indoor',
  building_id VARCHAR(32) NULL COMMENT '室内：建筑编号',
  floor_id VARCHAR(32) NULL COMMENT '室内：楼层编号',
  floor_plan_id INT UNSIGNED NULL COMMENT '室内：平面图 ID',
  x DOUBLE NULL COMMENT '室内：0~1 归一化横坐标',
  y DOUBLE NULL COMMENT '室内：0~1 归一化纵坐标',
  category VARCHAR(32) NOT NULL DEFAULT 'custom',
  icon VARCHAR(32) NOT NULL DEFAULT 'pin',
  description VARCHAR(255) NULL,
  enabled TINYINT NOT NULL DEFAULT 1,
  sort_order INT NOT NULL DEFAULT 0,
  zone_id VARCHAR(32) NULL,
  created_by VARCHAR(64) NULL,
  updated_by VARCHAR(64) NULL,
  created_at DATETIME NULL,
  updated_at DATETIME NULL,
  PRIMARY KEY (id),
  KEY idx_mm_location_type (location_type),
  KEY idx_mm_building_floor (building_id, floor_id),
  KEY idx_mm_category (category),
  KEY idx_mm_enabled (enabled),
  KEY idx_mm_zone (zone_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS marker_categories (
  category_key VARCHAR(32) NOT NULL,
  label VARCHAR(64) NOT NULL,
  icon VARCHAR(32) NOT NULL DEFAULT 'pin',
  color VARCHAR(16) NOT NULL DEFAULT '#0056b3',
  sort_order INT NOT NULL DEFAULT 0,
  is_system TINYINT NOT NULL DEFAULT 1,
  enabled TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (category_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS indoor_buildings (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  code VARCHAR(32) NOT NULL COMMENT '建筑业务编号，如 BLD-0001',
  name VARCHAR(128) NOT NULL,
  address VARCHAR(255) NULL,
  lat DOUBLE NULL,
  lng DOUBLE NULL,
  description VARCHAR(500) NULL,
  entrance_lat DOUBLE NULL,
  entrance_lng DOUBLE NULL,
  boundary_json TEXT NULL COMMENT '建筑轮廓 [[lat,lng],...]',
  icon VARCHAR(32) NOT NULL DEFAULT 'building',
  enabled TINYINT NOT NULL DEFAULT 1,
  sort_order INT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_indoor_building_code (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS indoor_floors (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  building_id INT UNSIGNED NOT NULL,
  code VARCHAR(32) NOT NULL COMMENT '楼层编号，如 F1 / B1',
  name VARCHAR(64) NOT NULL,
  level INT NOT NULL DEFAULT 1,
  sort_order INT NOT NULL DEFAULT 0,
  enabled TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_indoor_floor_code (building_id, code),
  KEY idx_indoor_floor_building (building_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS indoor_floor_plans (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  floor_id INT UNSIGNED NOT NULL,
  name VARCHAR(128) NOT NULL DEFAULT '默认平面图',
  image_path VARCHAR(255) NOT NULL COMMENT '仅存文件名，目录固定',
  width INT NOT NULL,
  height INT NOT NULL,
  file_type VARCHAR(16) NOT NULL DEFAULT 'image' COMMENT 'image / pdf',
  version INT NOT NULL DEFAULT 1,
  uploaded_by VARCHAR(64) NULL,
  is_default TINYINT NOT NULL DEFAULT 0,
  is_active TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_indoor_plan_floor (floor_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS indoor_zones (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  zone_id VARCHAR(32) NOT NULL COMMENT '区域业务编号，如 ZONE-0001',
  floor_id INT UNSIGNED NOT NULL,
  floor_plan_id INT UNSIGNED NULL,
  name VARCHAR(128) NOT NULL,
  zone_type VARCHAR(32) NOT NULL DEFAULT 'custom',
  polygon_json TEXT NOT NULL COMMENT '归一化坐标 [[x,y],...]，0~1',
  centroid_x DOUBLE NULL,
  centroid_y DOUBLE NULL,
  description VARCHAR(255) NULL,
  enabled TINYINT NOT NULL DEFAULT 1,
  created_by VARCHAR(64) NULL,
  updated_by VARCHAR(64) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_zone_code (zone_id),
  KEY idx_zone_floor (floor_id),
  KEY idx_zone_plan (floor_plan_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS map_marker_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  marker_id INT UNSIGNED NOT NULL,
  action VARCHAR(32) NOT NULL,
  actor_user_id INT NULL,
  actor_username VARCHAR(64) NULL,
  before_json MEDIUMTEXT NULL,
  after_json MEDIUMTEXT NULL,
  ip VARCHAR(64) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_mml_marker (marker_id),
  KEY idx_mml_time (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
