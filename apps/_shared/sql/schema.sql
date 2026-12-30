-- 统一数据库（dispatch）权威 DDL —— MySQL
--
-- 说明：
--   1) 本文件是 MySQL 唯一权威结构来源，替代旧的 org.sql / rtls.sql；
--      新环境初始化（apps/_shared/setup.js）与结构校验均以本文件为准。
--   2) 手工维护，随代码版本管理；结构变更必须先改本文件再配套版本化迁移，
--      禁止用生产库反向导出结果直接覆盖本文件。
--   3) 字符集 utf8mb4，排序规则 utf8mb4_0900_ai_ci（需 MySQL 8.0+；
--      排序规则统一方案待第二阶段 C 步核实生产版本后确定）。
--   4) 基线包含全部业务表：core（org 源）/ RTLS（mqttgps 源）/ inventory / unified / forms。
--      `-- source:` 仅标注历史归属，供追溯，不代表可由脚本自动复现。
--   5) 不含造数；schema_migrations 为统一迁移台账（含 scope 列）。
--   6) 历史文件 org.sql / rtls.sql 仅作留档，不参与安装。

SET NAMES utf8mb4;
SET FOREIGN_KEY_CHECKS = 1;

CREATE TABLE IF NOT EXISTS `schema_migrations` (
  `version` varchar(64) NOT NULL,
  `name` varchar(191) NOT NULL,
  `db_name` varchar(64) NOT NULL,
  `checksum` char(64) DEFAULT NULL,
  `applied_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `applied_by` varchar(64) DEFAULT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'applied',
  `detail` json DEFAULT NULL,
  `scope` varchar(16) NOT NULL DEFAULT 'core' COMMENT 'core/rtls/inventory/unified',
  PRIMARY KEY (`version`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='统一迁移台账';

-- source: org
CREATE TABLE IF NOT EXISTS `organizations` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `name` varchar(128) NOT NULL,
  `status` enum('active','disabled') NOT NULL DEFAULT 'active',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_organization_name` (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='组织主体（单一 Organization）';

-- source: org
CREATE TABLE IF NOT EXISTS `branches` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `organization_id` int unsigned NOT NULL COMMENT '所属组织 organizations.id',
  `name` varchar(64) NOT NULL,
  `sort_order` int NOT NULL DEFAULT '10',
  `enabled` tinyint NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_branch_name` (`name`),
  KEY `idx_branch_org` (`organization_id`),
  CONSTRAINT `fk_branch_org` FOREIGN KEY (`organization_id`) REFERENCES `organizations` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='分局';

-- source: org
CREATE TABLE IF NOT EXISTS `sites` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `organization_id` int unsigned NOT NULL,
  `branch_id` int unsigned NOT NULL COMMENT '所属分局 branches.id',
  `name` varchar(64) NOT NULL,
  `sort_order` int NOT NULL DEFAULT '0',
  `enabled` tinyint NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_site_branch_name` (`branch_id`,`name`),
  KEY `idx_site_org` (`organization_id`),
  KEY `idx_site_branch` (`branch_id`),
  CONSTRAINT `fk_site_org` FOREIGN KEY (`organization_id`) REFERENCES `organizations` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `fk_site_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='站点';

-- source: org
CREATE TABLE IF NOT EXISTS `agencies` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `name` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `sort_order` int NOT NULL DEFAULT '0',
  `enabled` tinyint NOT NULL DEFAULT '1',
  `site_id` int unsigned NOT NULL COMMENT '所属站点 sites.id',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_agency_name` (`name`),
  KEY `idx_agency_site` (`site_id`),
  CONSTRAINT `fk_agency_site` FOREIGN KEY (`site_id`) REFERENCES `sites` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='单位 / Unit（上级为站点）';

-- source: org
CREATE TABLE IF NOT EXISTS `auth_lockouts` (
  `username_key` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `fail_count` int NOT NULL DEFAULT '0',
  `locked_until` datetime DEFAULT NULL,
  PRIMARY KEY (`username_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- source: org
CREATE TABLE IF NOT EXISTS `auth_login_logs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `success` tinyint NOT NULL DEFAULT '0',
  `username` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT '',
  `user_id` int unsigned DEFAULT NULL,
  `ip` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT '',
  `user_agent` varchar(512) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `device` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `reason` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `source` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'portal',
  `branch_id` int unsigned DEFAULT NULL,
  `site_id` int unsigned DEFAULT NULL,
  `agency_id` int unsigned DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_all_time` (`created_at`),
  KEY `idx_all_user` (`username`,`created_at`),
  KEY `idx_all_success` (`success`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- source: org
CREATE TABLE IF NOT EXISTS `members` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(50) NOT NULL,
  `agency` varchar(64) NOT NULL DEFAULT '' COMMENT '兼容旧页面的单位名称镜像；权威归属见 agency_id',
  `agency_id` int unsigned DEFAULT NULL COMMENT '单位归属 agencies.id（与 site_id/branch_id 互斥）',
  `site_id` int unsigned DEFAULT NULL COMMENT '直属站点 sites.id（与 agency_id/branch_id 互斥）',
  `branch_id` int unsigned DEFAULT NULL COMMENT '直属分局 branches.id（与 agency_id/site_id 互斥）',
  `personnel_type` varchar(16) NOT NULL DEFAULT 'formal' COMMENT '人员类型：formal 正式 / temporary 临时活动 / volunteer 志愿者 / other 其他',
  `badge_number` varchar(20) NOT NULL,
  `id_card_no` varchar(64) DEFAULT NULL COMMENT '当前实体证件号；未绑定为 NULL',
  `cert_type` varchar(100) DEFAULT NULL,
  `issue_date` date DEFAULT NULL,
  `expiry_date` date DEFAULT NULL,
  `cert_image_url` varchar(255) DEFAULT NULL,
  `status` enum('active','inactive') DEFAULT 'active',
  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  `blood_type` varchar(5) DEFAULT NULL,
  `phone` varchar(20) DEFAULT NULL COMMENT '企业微信绑定手机号',
  `join_date` date DEFAULT NULL,
  `avatar_url` varchar(255) DEFAULT NULL,
  `email` varchar(128) DEFAULT NULL,
  `wechat` varchar(64) DEFAULT NULL,
  `emergency_contact` varchar(64) DEFAULT NULL,
  `emergency_phone` varchar(20) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `badge_number` (`badge_number`),
  KEY `idx_member_id_card` (`id_card_no`),
  KEY `idx_member_personnel_type` (`personnel_type`,`status`),
  KEY `idx_member_agency` (`agency_id`),
  KEY `idx_member_site` (`site_id`),
  KEY `idx_member_branch` (`branch_id`),
  CONSTRAINT `fk_member_agency` FOREIGN KEY (`agency_id`) REFERENCES `agencies` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `fk_member_site` FOREIGN KEY (`site_id`) REFERENCES `sites` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `fk_member_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `chk_member_org_scope` CHECK (
    ((`agency_id` is not null) and (`site_id` is null) and (`branch_id` is null)) or
    ((`agency_id` is null) and (`site_id` is not null) and (`branch_id` is null)) or
    ((`agency_id` is null) and (`site_id` is null) and (`branch_id` is not null))
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- source: org
CREATE TABLE IF NOT EXISTS `member_org_changes` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `member_id` int NOT NULL COMMENT 'members.id',
  `change_type` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'transfer' COMMENT 'transfer/correction/baseline',
  `from_branch_id` int unsigned DEFAULT NULL,
  `from_site_id` int unsigned DEFAULT NULL,
  `from_agency_id` int unsigned DEFAULT NULL,
  `from_agency_name` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `to_branch_id` int unsigned DEFAULT NULL,
  `to_site_id` int unsigned DEFAULT NULL,
  `to_agency_id` int unsigned DEFAULT NULL,
  `to_agency_name` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `reason` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `actor_user_id` int DEFAULT NULL,
  `actor_username` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_moc_member_time` (`member_id`,`created_at`),
  KEY `idx_moc_to_org` (`to_branch_id`,`to_site_id`,`to_agency_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='成员组织归属变更历史';

-- source: org
CREATE TABLE IF NOT EXISTS `certs_external` (
  `id` int NOT NULL AUTO_INCREMENT,
  `member_id` int NOT NULL,
  `cert_name` varchar(100) DEFAULT NULL,
  `issue_date` date DEFAULT NULL,
  `expiry_date` date DEFAULT NULL,
  `image_url` varchar(255) DEFAULT NULL,
  `show_on_dispatch` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1=在调度大屏人员资质弹窗显示',
  `cert_status` varchar(16) NOT NULL DEFAULT 'active',
  PRIMARY KEY (`id`),
  KEY `member_id` (`member_id`),
  CONSTRAINT `fk_certs_external_member` FOREIGN KEY (`member_id`) REFERENCES `members` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- source: org
CREATE TABLE IF NOT EXISTS `certs_internal` (
  `id` int NOT NULL AUTO_INCREMENT,
  `member_id` int NOT NULL,
  `cert_name` varchar(100) DEFAULT NULL,
  `issue_date` date DEFAULT NULL,
  `expiry_date` date DEFAULT NULL,
  `image_url` varchar(255) DEFAULT NULL,
  `show_on_dispatch` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1=在调度大屏人员资质弹窗显示',
  `cert_status` varchar(16) NOT NULL DEFAULT 'active',
  PRIMARY KEY (`id`),
  KEY `member_id` (`member_id`),
  CONSTRAINT `fk_certs_internal_member` FOREIGN KEY (`member_id`) REFERENCES `members` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- source: org
CREATE TABLE IF NOT EXISTS `device_bindings` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `branch_id` int unsigned DEFAULT NULL COMMENT '所属分局；NULL=共享基础设施或历史归属未知',
  `device_id` varchar(100) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT 'rtls.device_config.device_id（跨库，无外键）',
  `subject_type` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT 'member/unit',
  `subject_id` int unsigned DEFAULT NULL,
  `subject_label` varchar(128) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `valid_from` datetime DEFAULT NULL,
  `valid_to` datetime DEFAULT NULL,
  `is_active` tinyint NOT NULL DEFAULT '1',
  `created_by` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `reason` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `released_by` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `released_at` datetime DEFAULT NULL,
  `active_device_no` varchar(100) COLLATE utf8mb4_0900_ai_ci GENERATED ALWAYS AS ((case when ((`is_active` = 1) and (`valid_to` is null)) then `device_id` else NULL end)) STORED COMMENT '仅当前有效绑定有值，用于唯一约束',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_bind_one_active` (`active_device_no`),
  KEY `idx_bind_device` (`device_id`,`is_active`),
  KEY `idx_bind_subject` (`subject_type`,`subject_id`),
  KEY `idx_bind_open` (`device_id`,`is_active`,`valid_to`),
  KEY `idx_device_bindings_branch` (`branch_id`),
  CONSTRAINT `fk_device_bindings_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`) ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT `chk_binding_subject_type` CHECK (`subject_type` IN ('member','unit'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备与人员/单位绑定';

-- source: org
CREATE TABLE IF NOT EXISTS `devices` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `device_no` varchar(100) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '设备统一编号（GPS 沿用 device_config.device_id）',
  `name` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `device_type` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'gps' COMMENT 'gps/camera/bodycam/sensor/other',
  `access_protocol` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT '' COMMENT 'mqtt/gb28181/rs232',
  `vendor` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `model` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `status` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'enabled' COMMENT 'enabled/disabled/retired',
  `remark` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_device_no` (`device_no`),
  KEY `idx_device_type_status` (`device_type`,`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='统一设备基础身份';

-- source: org
CREATE TABLE IF NOT EXISTS `device_services` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `device_id` int unsigned NOT NULL COMMENT 'devices.id',
  `service_type` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT 'gps_mqtt/mqtt/rtsp/http/websocket/vendor',
  `endpoint` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `config_json` json DEFAULT NULL,
  `enabled` tinyint NOT NULL DEFAULT '1',
  `status` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'unknown' COMMENT 'unknown/online/offline',
  `last_seen_at` datetime DEFAULT NULL,
  `last_error` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_service_device_type` (`device_id`,`service_type`),
  KEY `idx_service_status` (`status`,`last_seen_at`),
  CONSTRAINT `fk_service_device` FOREIGN KEY (`device_id`) REFERENCES `devices` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备接入服务（连接配置与状态，独立于设备身份）';

-- source: org
CREATE TABLE IF NOT EXISTS `dispatch_message_logs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `kind` enum('unicast','broadcast','emergency') COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT 'unicast=单呼 broadcast=广播 emergency=紧急报警',
  `channel` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'terminal' COMMENT 'terminal|wecom|all',
  `batch_id` char(36) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL COMMENT '同一次广播共用 UUID；单呼为空',
  `actor_user_id` int DEFAULT NULL COMMENT '发送人 users.id',
  `actor_username` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `recipient_user_id` int NOT NULL COMMENT '接收人 users.id',
  `recipient_username` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `recipient_display_name` varchar(128) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL COMMENT '展示名（志愿者姓名优先）',
  `scope` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL COMMENT '广播范围：all|agency|pick|unassigned 等',
  `scope_label` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL COMMENT '范围文案，如 全体/某分区/自选',
  `message` text COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '正文',
  `detail` json DEFAULT NULL COMMENT '扩展：wecom结果、排除规则等',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `ip` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `device` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `user_agent` varchar(512) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `branch_id` int unsigned DEFAULT NULL,
  `site_id` int unsigned DEFAULT NULL,
  `agency_id` int unsigned DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_dml_recipient_time` (`recipient_user_id`,`created_at`),
  KEY `idx_dml_kind_time` (`kind`,`created_at`),
  KEY `idx_dml_batch` (`batch_id`),
  KEY `idx_dml_actor_time` (`actor_user_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='RMS 单呼/广播专用日志';

-- source: org
CREATE TABLE IF NOT EXISTS `qr_codes` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `token` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '公开唯一 token，随机生成',
  `name` varchar(128) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `remark` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL COMMENT '二维码备注',
  `location_type` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'outdoor' COMMENT 'outdoor / indoor',
  `latitude` double DEFAULT NULL,
  `longitude` double DEFAULT NULL,
  `building_id` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `building_name` varchar(128) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `floor_id` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `floor_name` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `floor_plan_id` int unsigned DEFAULT NULL,
  `x` double DEFAULT NULL COMMENT '0~1 归一化横坐标',
  `y` double DEFAULT NULL COMMENT '0~1 归一化纵坐标',
  `zone_id` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `zone_name` varchar(128) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `location_label` varchar(255) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `status` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'active' COMMENT 'active / disabled / revoked',
  `expires_at` datetime DEFAULT NULL,
  `created_by` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `updated_by` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `revoked_at` datetime DEFAULT NULL,
  `revoked_by` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_qr_token` (`token`),
  KEY `idx_qr_status` (`status`),
  KEY `idx_qr_type` (`location_type`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='上报二维码';

-- source: org
CREATE TABLE IF NOT EXISTS `events` (
  `id` int NOT NULL AUTO_INCREMENT,
  `title` varchar(100) NOT NULL COMMENT '事件名称或地点',
  `description` text NOT NULL COMMENT '事件详细情况',
  `priority` tinyint NOT NULL DEFAULT '3' COMMENT '优先级：1-红(高), 2-黄(中), 3-绿(低)',
  `responder_id` int DEFAULT NULL COMMENT '当前响应事件的人员ID（关联users表id）',
  `status` enum('未完成','已完成') NOT NULL DEFAULT '未完成' COMMENT '事件状态',
  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `completed_at` timestamp NULL DEFAULT NULL COMMENT '完结时间',
  `event_no` varchar(32) DEFAULT NULL COMMENT '事件编号（eCad.09）：YYYYMMDDHHMMSS-NNNNNN',
  `source` varchar(24) NOT NULL DEFAULT 'dispatch' COMMENT 'dispatch / public / qr',
  `qr_id` int unsigned DEFAULT NULL,
  `report_no` varchar(32) DEFAULT NULL COMMENT '二维码上报编号',
  `location_type` varchar(16) DEFAULT NULL COMMENT 'outdoor / indoor',
  `latitude` double DEFAULT NULL,
  `longitude` double DEFAULT NULL,
  `building_id` varchar(32) DEFAULT NULL,
  `floor_id` varchar(32) DEFAULT NULL,
  `floor_plan_id` int unsigned DEFAULT NULL,
  `x` double DEFAULT NULL,
  `y` double DEFAULT NULL,
  `zone_id` varchar(32) DEFAULT NULL,
  `location_label` varchar(255) DEFAULT NULL,
  `reported_at` datetime DEFAULT NULL COMMENT '上报时间（二维码提交时间）',
  `confirmed_at` datetime DEFAULT NULL,
  `confirmed_by` varchar(64) DEFAULT NULL,
  `duplicate_of_event_id` int unsigned DEFAULT NULL COMMENT '疑似重复 / 已关联的目标事件',
  `merged_at` datetime DEFAULT NULL,
  `lifecycle` varchar(24) NOT NULL DEFAULT 'pending' COMMENT 'pending/accepted/dispatched/responded/arrived/handling/completed/closed',
  `accepted_at` datetime DEFAULT NULL,
  `handling_at` datetime DEFAULT NULL,
  `closed_at` datetime DEFAULT NULL,
  `closed_by_user_id` int DEFAULT NULL,
  `close_reason` varchar(255) DEFAULT NULL,
  `archived_at` datetime DEFAULT NULL,
  `branch_id` int unsigned DEFAULT NULL COMMENT '所属分局 branches.id',
  `site_id` int unsigned DEFAULT NULL COMMENT '所属站点 sites.id',
  `agency_id` int unsigned DEFAULT NULL COMMENT '所属单位 agencies.id',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_events_event_no` (`event_no`),
  KEY `idx_events_qr` (`qr_id`),
  KEY `idx_events_duplicate_of` (`duplicate_of_event_id`),
  KEY `idx_events_reported_at` (`reported_at`),
  KEY `idx_events_status_priority_created` (`status`,`priority`,`created_at`),
  KEY `idx_events_created` (`created_at`),
  KEY `idx_events_lifecycle_time` (`lifecycle`,`created_at`),
  KEY `idx_events_branch` (`branch_id`,`created_at`),
  KEY `idx_events_site` (`site_id`),
  KEY `idx_events_agency` (`agency_id`),
  CONSTRAINT `fk_events_qr` FOREIGN KEY (`qr_id`) REFERENCES `qr_codes` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `fk_events_branch_id` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `fk_events_site_id` FOREIGN KEY (`site_id`) REFERENCES `sites` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `fk_events_agency_id` FOREIGN KEY (`agency_id`) REFERENCES `agencies` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `chk_event_location_type` CHECK (`location_type` IS NULL OR `location_type` IN ('outdoor','indoor'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='应急事件表';

-- source: org
CREATE TABLE IF NOT EXISTS `users` (
  `id` int NOT NULL AUTO_INCREMENT,
  `username` varchar(50) NOT NULL,
  `password_hash` varchar(255) NOT NULL,
  `role` varchar(32) DEFAULT 'member',
  `last_login` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  `member_id` int DEFAULT NULL COMMENT '关联 members.id；纯系统账号允许为 NULL',
  `current_event_id` int DEFAULT NULL COMMENT '当前响应的事件ID',
  `pending_event_id` int DEFAULT NULL COMMENT '调度指派待接受事件',
  `status` int DEFAULT '6',
  `totp_secret` varchar(255) DEFAULT NULL,
  `totp_pending` varchar(255) DEFAULT NULL,
  `totp_enabled` tinyint NOT NULL DEFAULT '0',
  `totp_last_step` bigint DEFAULT NULL,
  `token_version` int NOT NULL DEFAULT '0',
  `disabled` tinyint NOT NULL DEFAULT '0' COMMENT '1=登录禁用（与人员档案状态独立）',
  `disabled_admin` tinyint NOT NULL DEFAULT '0' COMMENT '1=管理员主动禁用（成员恢复不解除）',
  `disabled_member` tinyint NOT NULL DEFAULT '0' COMMENT '1=成员停用联动禁用（成员恢复自动解除）',
  `password_pending` tinyint NOT NULL DEFAULT '0' COMMENT '1=待初始化，尚未设置密码',
  `is_owner` tinyint NOT NULL DEFAULT '0' COMMENT '1=System Owner（唯一主控账户）',
  PRIMARY KEY (`id`),
  UNIQUE KEY `username` (`username`),
  UNIQUE KEY `uk_users_member` (`member_id`),
  CONSTRAINT `fk_users_member` FOREIGN KEY (`member_id`) REFERENCES `members` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `chk_user_disabled_reason` CHECK (`disabled` IN (0,1) AND `disabled_admin` IN (0,1) AND `disabled_member` IN (0,1) AND `disabled` = IF(`disabled_admin`=1 OR `disabled_member`=1,1,0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- source: org
CREATE TABLE IF NOT EXISTS `auth_refresh_tokens` (
  `jti` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `user_id` int NOT NULL,
  `username` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `role` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `member_id` int DEFAULT NULL,
  `family_id` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `exp` int unsigned NOT NULL,
  `revoked` tinyint NOT NULL DEFAULT '0',
  PRIMARY KEY (`jti`),
  KEY `idx_art_user` (`user_id`),
  KEY `idx_art_exp` (`exp`),
  CONSTRAINT `fk_auth_refresh_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT,
  CONSTRAINT `chk_refresh_revoked` CHECK (`revoked` IN (0,1))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- source: org
CREATE TABLE IF NOT EXISTS `user_init_tokens` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `user_id` int NOT NULL COMMENT 'users.id',
  `token_hash` char(64) NOT NULL COMMENT '一次性凭证 SHA-256',
  `expires_at` datetime NOT NULL,
  `used_at` datetime DEFAULT NULL,
  `revoked_at` datetime DEFAULT NULL,
  `created_by_user_id` int DEFAULT NULL,
  `created_by_username` varchar(64) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_init_token_hash` (`token_hash`),
  KEY `idx_init_user` (`user_id`,`created_at`),
  CONSTRAINT `fk_init_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='账号一次性初始化凭证';

-- source: org
CREATE TABLE IF NOT EXISTS `user_notifications` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `user_id` int NOT NULL COMMENT '接收人 users.id',
  `kind` varchar(32) NOT NULL COMMENT 'event/emergency/arrival/accept/reject/assign/unassign/broadcast/unicast',
  `level` varchar(16) NOT NULL DEFAULT 'info' COMMENT 'info/success/warning/error',
  `category` varchar(32) NOT NULL DEFAULT '' COMMENT '铃铛分类',
  `title` varchar(255) NOT NULL,
  `message` varchar(500) NOT NULL DEFAULT '',
  `event_id` int DEFAULT NULL,
  `ref_type` varchar(24) DEFAULT NULL,
  `ref_id` bigint DEFAULT NULL,
  `dedupe_key` varchar(160) DEFAULT NULL,
  `actor_user_id` int DEFAULT NULL,
  `read_at` datetime DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_un_user_dedupe` (`user_id`,`dedupe_key`),
  KEY `idx_un_user_time` (`user_id`,`id`),
  KEY `idx_un_user_read` (`user_id`,`read_at`),
  KEY `idx_un_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='站内通知箱（按接收人持久化）';

-- source: org
CREATE TABLE IF NOT EXISTS `event_unit_dispatches` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `event_id` int NOT NULL COMMENT 'events.id',
  `branch_id` int unsigned DEFAULT NULL COMMENT '派遣时分局快照 branches.id',
  `site_id` int unsigned DEFAULT NULL COMMENT '派遣时站点快照 sites.id',
  `site_name` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL COMMENT '派遣时站点名称快照',
  `agency_id` int unsigned NOT NULL COMMENT '单位 agencies.id',
  `agency_name` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '派遣时单位名称快照',
  `status` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'dispatched' COMMENT 'dispatched/responded/en_route/arrived',
  `dispatched_by_user_id` int DEFAULT NULL,
  `dispatched_by_username` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `dispatched_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `released_at` datetime DEFAULT NULL COMMENT '撤销单位派遣的时间；成员响应历史保留',
  `release_reason` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_eud_event` (`event_id`,`id`),
  KEY `idx_eud_agency` (`agency_id`,`dispatched_at`),
  KEY `idx_eud_site` (`site_id`),
  CONSTRAINT `fk_eud_event` FOREIGN KEY (`event_id`) REFERENCES `events` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_event_unit_dispatches_branch_id` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `fk_event_unit_dispatches_site_id` FOREIGN KEY (`site_id`) REFERENCES `sites` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `fk_event_unit_dispatches_agency_id` FOREIGN KEY (`agency_id`) REFERENCES `agencies` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='事件单位派遣记录（与成员响应记录分离）';

-- source: org
CREATE TABLE IF NOT EXISTS `event_assignments` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `event_id` int NOT NULL COMMENT 'events.id',
  `user_id` int DEFAULT NULL,
  `assign_role` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'primary' COMMENT 'primary/support',
  `status` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'offered' COMMENT 'offered(已派遣)/accepted(已响应)/en_route(已出发)/arrived(已到场)/declined/completed/cancelled',
  `assigned_by_user_id` int DEFAULT NULL,
  `assigned_at` datetime DEFAULT NULL COMMENT '未知时不猜测，保持 NULL',
  `responded_at` datetime DEFAULT NULL,
  `en_route_at` datetime DEFAULT NULL,
  `arrived_at` datetime DEFAULT NULL,
  `note` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `source` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'live' COMMENT 'live/backfill',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `task_id` bigint unsigned DEFAULT NULL COMMENT 'event_tasks.id；NULL 表示事件级直接指派（旧流程）',
  `subject_type` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'user' COMMENT 'user/member',
  `subject_id` int DEFAULT NULL,
  `reason` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL COMMENT '改派/解除原因',
  `completed_at` datetime DEFAULT NULL,
  `member_id` int DEFAULT NULL COMMENT '成员档案 members.id（快照关联）',
  `member_name` varchar(128) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL COMMENT '派遣时成员姓名快照',
  `branch_id` int unsigned DEFAULT NULL COMMENT '派遣时分局快照',
  `site_id` int unsigned DEFAULT NULL COMMENT '派遣时站点快照',
  `site_name` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL COMMENT '派遣时站点名称快照',
  `agency_id` int unsigned DEFAULT NULL COMMENT '派遣时单位快照',
  `agency_name` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL COMMENT '派遣时单位名称快照',
  `unit_dispatch_id` bigint unsigned DEFAULT NULL COMMENT 'event_unit_dispatches.id；NULL 表示个人直接指派',
  `is_active` tinyint NOT NULL DEFAULT '1' COMMENT '1=当前有效参与成员',
  `removed_at` datetime DEFAULT NULL,
  `removed_by_user_id` int DEFAULT NULL,
  `remove_reason` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_assign_task_subject` (`task_id`,`subject_type`,`subject_id`),
  KEY `idx_assign_user_status` (`user_id`,`status`),
  KEY `idx_assign_event_status` (`event_id`,`status`),
  KEY `idx_assign_task_status` (`task_id`,`status`),
  KEY `idx_assign_event_active` (`event_id`,`is_active`,`status`),
  KEY `idx_assign_unit` (`unit_dispatch_id`),
  KEY `idx_assign_member` (`member_id`),
  KEY `idx_assign_site` (`site_id`),
  CONSTRAINT `fk_assign_event` FOREIGN KEY (`event_id`) REFERENCES `events` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_assign_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_assign_unit_dispatch` FOREIGN KEY (`unit_dispatch_id`) REFERENCES `event_unit_dispatches` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_event_assignments_branch_id` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `fk_event_assignments_site_id` FOREIGN KEY (`site_id`) REFERENCES `sites` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `fk_event_assignments_agency_id` FOREIGN KEY (`agency_id`) REFERENCES `agencies` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `chk_assignment_subject_type` CHECK (`subject_type` IN ('user','member'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='事件指派（任务 / 单位成员 / 个人直接指派）';

-- source: org
CREATE TABLE IF NOT EXISTS `event_tasks` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `event_id` int NOT NULL COMMENT 'events.id',
  `task_no` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '任务编号（事件内序号）',
  `title` varchar(128) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `task_type` varchar(24) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'rescue' COMMENT 'rescue/medical/security/support/other',
  `description` varchar(1000) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `priority` tinyint NOT NULL DEFAULT '3',
  `status` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'pending' COMMENT 'pending/dispatched/accepted/arrived/handling/completed/cancelled',
  `target_type` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'user' COMMENT 'user/team',
  `target_id` int DEFAULT NULL,
  `target_label` varchar(128) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_by_user_id` int DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `dispatched_at` datetime DEFAULT NULL,
  `accepted_at` datetime DEFAULT NULL,
  `arrived_at` datetime DEFAULT NULL,
  `handling_at` datetime DEFAULT NULL,
  `completed_at` datetime DEFAULT NULL,
  `cancel_reason` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_event_task_no` (`event_id`,`task_no`),
  KEY `idx_task_event_status` (`event_id`,`status`),
  KEY `idx_task_target` (`target_type`,`target_id`),
  KEY `idx_task_status_time` (`status`,`created_at`),
  CONSTRAINT `fk_event_tasks_event` FOREIGN KEY (`event_id`) REFERENCES `events` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='事件任务';

-- source: org
CREATE TABLE IF NOT EXISTS `event_types` (
  `code` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '事件类型编码',
  `label` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '中文名称',
  `category` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'other',
  `glyph` varchar(8) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `color` varchar(16) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `sort_order` int NOT NULL DEFAULT '0',
  `enabled` tinyint NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='事件类型字典';

-- source: org
CREATE TABLE IF NOT EXISTS `id_cards` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `card_no` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '证件号，全局唯一',
  `scan_token` char(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `note` varchar(255) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT '' COMMENT '卡片备注',
  `member_id` int DEFAULT NULL COMMENT '绑定队员；未绑定为 NULL；挂失仍保留',
  `status` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'unbound' COMMENT 'unbound未绑定 / bound已绑定 / lost挂失',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_id_cards_no` (`card_no`),
  UNIQUE KEY `uk_id_cards_member` (`member_id`),
  UNIQUE KEY `uk_id_cards_token` (`scan_token`),
  KEY `idx_id_cards_status` (`status`),
  CONSTRAINT `fk_id_cards_member` FOREIGN KEY (`member_id`) REFERENCES `members` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='实体证件卡（扫码展示资质/未绑定/挂失）';

-- source: inventory
CREATE TABLE IF NOT EXISTS `inv_kits` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `name` varchar(128) NOT NULL,
  `code` varchar(64) DEFAULT NULL,
  `holder_type` enum('branch','site','agency','member') NOT NULL,
  `holder_id` int unsigned NOT NULL,
  `note` varchar(255) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `category_id` int unsigned DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_kit_code` (`code`),
  KEY `idx_kit_holder` (`holder_type`,`holder_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='装备包';

-- source: inventory
CREATE TABLE IF NOT EXISTS `inv_stock` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `holder_type` enum('branch','site','agency','member','kit') NOT NULL,
  `holder_id` int unsigned NOT NULL,
  `material_id` int unsigned DEFAULT NULL,
  `name` varchar(128) NOT NULL,
  `unit` varchar(32) NOT NULL DEFAULT '个',
  `required_qty` int NOT NULL DEFAULT '0',
  `actual_qty` int NOT NULL DEFAULT '0',
  `expiry_date` date DEFAULT NULL,
  `note` varchar(255) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `category_id` int unsigned DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_inv_stock_holder_item` (`holder_type`,`holder_id`,`name`,`unit`),
  KEY `idx_stock_holder` (`holder_type`,`holder_id`),
  KEY `idx_stock_expiry` (`expiry_date`),
  KEY `idx_stock_material` (`material_id`),
  CONSTRAINT `chk_inv_stock_nonnegative` CHECK (`required_qty`>=0 AND `actual_qty`>=0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='耗材：应备/实备/有效期';

-- source: inventory
CREATE TABLE IF NOT EXISTS `inv_assets` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `holder_type` enum('branch','site','agency','member','kit') NOT NULL,
  `holder_id` int unsigned NOT NULL,
  `name` varchar(128) NOT NULL,
  `serial_no` varchar(128) DEFAULT NULL,
  `status` enum('normal','damaged','repair') NOT NULL DEFAULT 'normal',
  `note` varchar(255) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `category_id` int unsigned DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_asset_serial` (`serial_no`),
  KEY `idx_asset_holder` (`holder_type`,`holder_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='固定装备：名称/序列号/状态';

-- source: inventory
CREATE TABLE IF NOT EXISTS `inv_materials` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `name` varchar(128) NOT NULL,
  `spec` varchar(128) DEFAULT NULL,
  `unit` varchar(32) NOT NULL DEFAULT '个',
  `category` varchar(64) DEFAULT NULL,
  `enabled` tinyint NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_material_name_spec` (`name`,`spec`),
  KEY `idx_material_enabled` (`enabled`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='物资主数据';

-- source: inventory
CREATE TABLE IF NOT EXISTS `inv_movements` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `kind` enum('consume','return','adjust','move') NOT NULL,
  `material_id` int unsigned DEFAULT NULL,
  `stock_id` int unsigned DEFAULT NULL,
  `holder_type` enum('branch','site','agency','member','kit') NOT NULL,
  `holder_id` int unsigned NOT NULL,
  `name` varchar(128) NOT NULL,
  `unit` varchar(32) NOT NULL DEFAULT '个',
  `qty` int NOT NULL,
  `before_qty` int NOT NULL,
  `after_qty` int NOT NULL,
  `source_type` varchar(32) DEFAULT NULL,
  `source_id` bigint DEFAULT NULL,
  `reason` varchar(255) DEFAULT NULL,
  `actor_user_id` int DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_move_holder` (`holder_type`,`holder_id`,`id`),
  KEY `idx_move_source` (`source_type`,`source_id`),
  KEY `idx_move_material` (`material_id`),
  CONSTRAINT `chk_inv_movement_math` CHECK (`after_qty`=`before_qty`+`qty`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='库存流水：表单消耗/返还/纠正';

-- source: inventory
CREATE TABLE IF NOT EXISTS `inv_categories` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `holder_type` enum('branch','site','agency','member','kit') NOT NULL,
  `holder_id` int unsigned NOT NULL,
  `kind` enum('stock','asset','kit') NOT NULL,
  `name` varchar(64) NOT NULL,
  `sort_order` int NOT NULL DEFAULT '0',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_category` (`holder_type`,`holder_id`,`kind`,`name`),
  KEY `idx_category_holder` (`holder_type`,`holder_id`,`kind`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='库存分类（按归属与物资类型）';

-- source: org
CREATE TABLE IF NOT EXISTS `operation_commanders` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `user_id` int NOT NULL,
  `sort_order` int NOT NULL DEFAULT '0',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_cmd_user` (`user_id`),
  CONSTRAINT `fk_cmd_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='本次指挥官';

-- source: org
CREATE TABLE IF NOT EXISTS `org_profile_logs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `action` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT 'update_member|add_cert|update_cert|delete_cert|update_account|upload_avatar 等',
  `actor_user_id` int DEFAULT NULL COMMENT '操作管理员',
  `actor_username` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `member_id` int NOT NULL,
  `member_name` varchar(128) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `target_user_id` int DEFAULT NULL COMMENT '若关联 users.id',
  `entity_type` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL COMMENT 'member|cert_internal|cert_external|user',
  `entity_id` int DEFAULT NULL COMMENT '资质 id 等',
  `summary` varchar(500) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `before_json` json DEFAULT NULL,
  `after_json` json DEFAULT NULL,
  `detail` json DEFAULT NULL,
  `ip` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `device` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `user_agent` varchar(512) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `branch_id` int unsigned DEFAULT NULL,
  `site_id` int unsigned DEFAULT NULL,
  `agency_id` int unsigned DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_opl_member_time` (`member_id`,`created_at`),
  KEY `idx_opl_action_time` (`action`,`created_at`),
  KEY `idx_opl_actor` (`actor_user_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='队员档案与资质变更日志';

-- source: org
CREATE TABLE IF NOT EXISTS `org_settings_logs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `action` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'update_settings' COMMENT 'update_settings|reset_settings 等',
  `actor_user_id` int DEFAULT NULL,
  `actor_username` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `category` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL COMMENT 'branding|rms 等；整页保存可空',
  `summary` varchar(500) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `before_json` json DEFAULT NULL COMMENT '变更前（可只存差异相关）',
  `after_json` json DEFAULT NULL COMMENT '变更后',
  `detail` json DEFAULT NULL COMMENT '变更字段列表等',
  `ip` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `device` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `user_agent` varchar(512) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `branch_id` int unsigned DEFAULT NULL,
  `site_id` int unsigned DEFAULT NULL,
  `agency_id` int unsigned DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_osl_time` (`created_at`),
  KEY `idx_osl_actor` (`actor_user_id`,`created_at`),
  KEY `idx_osl_category` (`category`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='系统设置变更日志';

-- source: org
CREATE TABLE IF NOT EXISTS `perm_roles` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `name` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `description` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `status` enum('active','disabled') COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'active',
  `is_system` tinyint NOT NULL DEFAULT '0',
  `created_by` int DEFAULT NULL,
  `updated_by` int DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_perm_role_name` (`name`),
  KEY `idx_perm_role_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='权限角色';

-- source: org
CREATE TABLE IF NOT EXISTS `perm_role_grants` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `role_id` int unsigned NOT NULL,
  `branch_id` int unsigned NOT NULL DEFAULT '0' COMMENT '0=全部分局',
  `site_id` int unsigned NOT NULL DEFAULT '0' COMMENT '0=整个分局',
  `agency_id` int unsigned NOT NULL DEFAULT '0' COMMENT '0=整个站点',
  `permission_code` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `created_by` int DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_perm_grant` (`role_id`,`branch_id`,`site_id`,`agency_id`,`permission_code`),
  KEY `idx_perm_grant_role` (`role_id`),
  KEY `idx_perm_grant_scope` (`branch_id`,`site_id`,`agency_id`),
  KEY `idx_perm_grant_code` (`permission_code`),
  CONSTRAINT `fk_perm_grant_role` FOREIGN KEY (`role_id`) REFERENCES `perm_roles` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='角色授权（组织范围）';

-- source: org
CREATE TABLE IF NOT EXISTS `org_admin_scopes` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `user_id` int NOT NULL,
  `scope_type` enum('branch','site','agency') NOT NULL,
  `branch_id` int unsigned DEFAULT NULL,
  `site_id` int unsigned DEFAULT NULL,
  `agency_id` int unsigned DEFAULT NULL,
  `created_by` int DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_admin_scope` (`user_id`,`scope_type`,`branch_id`,`site_id`,`agency_id`),
  KEY `idx_admin_scope_user` (`user_id`),
  KEY `idx_admin_scope_org` (`branch_id`,`site_id`,`agency_id`),
  CONSTRAINT `fk_admin_scope_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `chk_admin_scope` CHECK (
    ((`scope_type`='branch') and (`branch_id` is not null) and (`site_id` is null) and (`agency_id` is null)) or
    ((`scope_type`='site') and (`branch_id` is not null) and (`site_id` is not null) and (`agency_id` is null)) or
    ((`scope_type`='agency') and (`branch_id` is not null) and (`site_id` is not null) and (`agency_id` is not null))
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='组织管理范围（独立于模块权限）';

-- source: org
CREATE TABLE IF NOT EXISTS `perm_user_roles` (
  `user_id` int NOT NULL,
  `role_id` int unsigned NOT NULL,
  `assigned_by` int DEFAULT NULL,
  `assigned_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `expires_at` datetime DEFAULT NULL COMMENT '临时授权到期时间；NULL=永久',
  PRIMARY KEY (`user_id`,`role_id`),
  KEY `idx_pur_role` (`role_id`),
  KEY `idx_pur_expiry` (`expires_at`),
  CONSTRAINT `fk_pur_role` FOREIGN KEY (`role_id`) REFERENCES `perm_roles` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_pur_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='用户权限角色';

-- source: org
CREATE TABLE IF NOT EXISTS `perm_audit_logs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `action` varchar(48) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `actor_user_id` int DEFAULT NULL,
  `actor_username` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `target_type` varchar(24) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `target_id` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `target_label` varchar(191) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `branch_id` int unsigned DEFAULT NULL,
  `site_id` int unsigned DEFAULT NULL,
  `agency_id` int unsigned DEFAULT NULL,
  `before_json` json DEFAULT NULL,
  `after_json` json DEFAULT NULL,
  `result` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'ok',
  `detail` json DEFAULT NULL,
  `ip` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `user_agent` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_pal_time` (`created_at`),
  KEY `idx_pal_actor` (`actor_user_id`,`created_at`),
  KEY `idx_pal_target` (`target_type`,`target_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='权限审计';

-- source: org
CREATE TABLE IF NOT EXISTS `qr_admin_logs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `qr_id` int unsigned DEFAULT NULL COMMENT '来源二维码；二维码删除后保留上报并将此列置 NULL',
  `action` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `actor_user_id` int DEFAULT NULL,
  `actor_username` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `before_json` json DEFAULT NULL,
  `after_json` json DEFAULT NULL,
  `detail` json DEFAULT NULL,
  `ip` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `device` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `user_agent` varchar(512) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_qal_qr_time` (`qr_id`,`created_at`),
  KEY `idx_qal_action_time` (`action`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='二维码管理审计';

-- source: org
CREATE TABLE IF NOT EXISTS `qr_reports` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `qr_id` int unsigned DEFAULT NULL,
  `token` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `report_no` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `event_id` int unsigned DEFAULT NULL,
  `report_type` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `title` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `location_type` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'outdoor',
  `latitude` double DEFAULT NULL,
  `longitude` double DEFAULT NULL,
  `building_id` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `floor_id` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `floor_plan_id` int unsigned DEFAULT NULL,
  `x` double DEFAULT NULL,
  `y` double DEFAULT NULL,
  `zone_id` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `location_label` varchar(255) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `content_hash` char(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `client_ip` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_qr_report_no` (`report_no`),
  KEY `idx_qr_report_qr` (`qr_id`,`created_at`),
  KEY `idx_qr_report_ip` (`client_ip`,`created_at`),
  KEY `idx_qr_report_event` (`event_id`),
  CONSTRAINT `fk_qr_reports_code` FOREIGN KEY (`qr_id`) REFERENCES `qr_codes` (`id`) ON DELETE SET NULL ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='二维码上报记录';

-- source: org
CREATE TABLE IF NOT EXISTS `rms_event_logs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `action` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT 'add_event|public_report|update_event|complete_event|reopen_event|assign_event|batch_assign_event|unassign_event|accept_assign|reject_assign|arrive_scene|sla_warn|sla_timeout 等',
  `actor_user_id` int DEFAULT NULL,
  `actor_username` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `target_user_id` int DEFAULT NULL COMMENT '被指派/接受/拒绝/到达现场的队员',
  `target_username` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `event_id` int NOT NULL,
  `event_title` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `summary` varchar(500) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `detail` json DEFAULT NULL,
  `ip` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `device` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `user_agent` varchar(512) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `branch_id` int unsigned DEFAULT NULL,
  `site_id` int unsigned DEFAULT NULL,
  `agency_id` int unsigned DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_rel_event_time` (`event_id`,`created_at`),
  KEY `idx_rel_action_time` (`action`,`created_at`),
  KEY `idx_rel_target_time` (`target_user_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='事件日志：供事件时间线；含添加完成指派SLA接受拒绝到达现场等';

-- source: org
CREATE TABLE IF NOT EXISTS `rms_status_logs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `action` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT 'change_status|trigger_emergency|cancel_emergency|stop_responding 等',
  `from_status` tinyint DEFAULT NULL COMMENT '1待命 2不可用 3响应中 4到达现场 5紧急 6离线',
  `to_status` tinyint DEFAULT NULL,
  `actor_user_id` int DEFAULT NULL COMMENT '操作者；自己改状态时=本人',
  `actor_username` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `target_user_id` int NOT NULL COMMENT '被改状态的人',
  `target_username` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `event_id` int DEFAULT NULL COMMENT '若与事件相关则带上',
  `event_title` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `summary` varchar(500) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `detail` json DEFAULT NULL,
  `ip` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `device` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `user_agent` varchar(512) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `branch_id` int unsigned DEFAULT NULL,
  `site_id` int unsigned DEFAULT NULL,
  `agency_id` int unsigned DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_rsl_target_time` (`target_user_id`,`created_at`),
  KEY `idx_rsl_action_time` (`action`,`created_at`),
  KEY `idx_rsl_event` (`event_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='人员状态日志：待命/不可用/响应中/到达现场/紧急激活取消等';

-- source: org
CREATE TABLE IF NOT EXISTS `sessions` (
  `session_id` varchar(128) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `expires` int unsigned NOT NULL,
  `data` mediumtext COLLATE utf8mb4_0900_ai_ci,
  PRIMARY KEY (`session_id`),
  KEY `idx_sessions_expires` (`expires`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- source: org
CREATE TABLE IF NOT EXISTS `settings` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `category` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '分类，如 branding',
  `setting_key` varchar(128) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '键名',
  `setting_value` text COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '值',
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_settings_cat_key` (`category`,`setting_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='AREON 系统设置';

-- source: org
CREATE TABLE IF NOT EXISTS `space_refs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `space_code` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `space_kind` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT 'building/floor/floor_plan/zone',
  `parent_code` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `display_name` varchar(128) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `rtls_id` bigint unsigned DEFAULT NULL,
  `synced_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_space_kind_code` (`space_kind`,`space_code`),
  KEY `idx_space_parent` (`parent_code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='RTLS 空间引用镜像（跨库校验用）';

-- source: mqttgps
CREATE TABLE IF NOT EXISTS `device_admin_logs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `device_id` varchar(100) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `action` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `actor_user_id` int DEFAULT NULL,
  `actor_username` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `before_json` json DEFAULT NULL,
  `after_json` json DEFAULT NULL,
  `ip` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `device` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `user_agent` varchar(512) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_dal_device_time` (`device_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备配置审计';

-- source: mqttgps
CREATE TABLE IF NOT EXISTS `device_config` (
  `id` int NOT NULL AUTO_INCREMENT,
  `branch_id` int unsigned DEFAULT NULL COMMENT '所属分局；NULL=共享基础设施或历史归属未知',
  `device_id` varchar(100) NOT NULL,
  `nickname` varchar(255) DEFAULT NULL,
  `role` varchar(50) DEFAULT 'default',
  `is_enabled` tinyint(1) DEFAULT '1',
  `icon_type` varchar(50) DEFAULT 'default',
  `remark` text,
  `last_update` bigint DEFAULT NULL,
  `lat` double DEFAULT NULL,
  `lon` double DEFAULT NULL,
  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  `health_state` varchar(16) NOT NULL DEFAULT 'ok' COMMENT 'ok/fault',
  `health_note` varchar(255) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `device_id` (`device_id`),
  KEY `idx_device_config_branch` (`branch_id`),
  CONSTRAINT `fk_device_config_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`) ON DELETE SET NULL ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- source: mqttgps
CREATE TABLE IF NOT EXISTS `event_config_meta` (
  `id` int NOT NULL DEFAULT '1',
  `event_name` varchar(255) DEFAULT '指挥大屏',
  `kml_data` longtext,
  `marker_data` longtext,
  `updated_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- source: mqttgps
CREATE TABLE IF NOT EXISTS `indoor_buildings` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `branch_id` int unsigned DEFAULT NULL COMMENT '所属分局；NULL=共享基础设施或历史归属未知',
  `code` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '建筑业务编号，如 BLD-0001',
  `name` varchar(128) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `address` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `lat` double DEFAULT NULL,
  `lng` double DEFAULT NULL,
  `enabled` tinyint NOT NULL DEFAULT '1',
  `sort_order` int NOT NULL DEFAULT '0',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `description` varchar(500) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `entrance_lat` double DEFAULT NULL,
  `entrance_lng` double DEFAULT NULL,
  `boundary_json` text COLLATE utf8mb4_0900_ai_ci,
  `icon` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'building',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_indoor_building_code` (`code`),
  KEY `idx_indoor_buildings_branch` (`branch_id`),
  CONSTRAINT `fk_indoor_buildings_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`) ON DELETE SET NULL ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='室内建筑';

-- source: mqttgps
CREATE TABLE IF NOT EXISTS `indoor_floor_plans` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `branch_id` int unsigned DEFAULT NULL COMMENT '所属分局；NULL=共享基础设施或历史归属未知',
  `floor_id` int unsigned NOT NULL,
  `name` varchar(128) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT '默认平面图',
  `image_path` varchar(255) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '仅存文件名，目录固定',
  `width` int NOT NULL,
  `height` int NOT NULL,
  `is_active` tinyint NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `file_type` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'image',
  `version` int NOT NULL DEFAULT '1',
  `uploaded_by` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `is_default` tinyint NOT NULL DEFAULT '0',
  PRIMARY KEY (`id`),
  KEY `idx_indoor_plan_floor` (`floor_id`),
  KEY `idx_indoor_floor_plans_branch` (`branch_id`),
  CONSTRAINT `fk_indoor_floor_plans_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`) ON DELETE SET NULL ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='室内楼层平面图';

-- source: mqttgps
CREATE TABLE IF NOT EXISTS `indoor_floors` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `branch_id` int unsigned DEFAULT NULL COMMENT '所属分局；NULL=共享基础设施或历史归属未知',
  `building_id` int unsigned NOT NULL,
  `code` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '楼层编号，如 F1 / B1',
  `name` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `level` int NOT NULL DEFAULT '1',
  `sort_order` int NOT NULL DEFAULT '0',
  `enabled` tinyint NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_indoor_floor_code` (`building_id`,`code`),
  KEY `idx_indoor_floor_building` (`building_id`),
  KEY `idx_indoor_floors_branch` (`branch_id`),
  CONSTRAINT `fk_indoor_floors_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`) ON DELETE SET NULL ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='室内楼层';

-- source: mqttgps
CREATE TABLE IF NOT EXISTS `indoor_kml_files` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `branch_id` int unsigned DEFAULT NULL COMMENT '所属分局；NULL=共享基础设施或历史归属未知',
  `name` varchar(128) NOT NULL,
  `file_name` varchar(128) NOT NULL,
  `size_bytes` int unsigned NOT NULL DEFAULT '0',
  `point_count` int unsigned NOT NULL DEFAULT '0',
  `is_enabled` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1=在地图上显示（可多条同时启用）',
  `created_by` varchar(64) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_kml_file` (`file_name`),
  KEY `idx_kml_enabled` (`is_enabled`),
  KEY `idx_indoor_kml_files_branch` (`branch_id`),
  CONSTRAINT `fk_indoor_kml_files_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`) ON DELETE SET NULL ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- source: mqttgps
CREATE TABLE IF NOT EXISTS `indoor_zones` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `branch_id` int unsigned DEFAULT NULL COMMENT '所属分局；NULL=共享基础设施或历史归属未知',
  `zone_id` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '区域业务编号，如 ZONE-0001',
  `floor_id` int unsigned NOT NULL,
  `floor_plan_id` int unsigned DEFAULT NULL,
  `name` varchar(128) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `zone_type` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'custom',
  `polygon_json` text COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT '归一化坐标 [[x,y],...]，0~1',
  `centroid_x` double DEFAULT NULL,
  `centroid_y` double DEFAULT NULL,
  `description` varchar(255) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `enabled` tinyint NOT NULL DEFAULT '1',
  `created_by` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `updated_by` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_zone_code` (`zone_id`),
  KEY `idx_zone_floor` (`floor_id`),
  KEY `idx_zone_plan` (`floor_plan_id`),
  KEY `idx_indoor_zones_branch` (`branch_id`),
  CONSTRAINT `fk_indoor_zones_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`) ON DELETE SET NULL ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='室内区域（房间/走廊/医疗室等）';

-- source: mqttgps
CREATE TABLE IF NOT EXISTS `map_marker_logs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `marker_id` int unsigned NOT NULL,
  `action` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `actor_user_id` int DEFAULT NULL,
  `actor_username` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `before_json` mediumtext COLLATE utf8mb4_0900_ai_ci,
  `after_json` mediumtext COLLATE utf8mb4_0900_ai_ci,
  `ip` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_mml_marker` (`marker_id`),
  KEY `idx_mml_time` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='地图标记操作日志';

-- source: mqttgps
CREATE TABLE IF NOT EXISTS `map_markers` (
  `id` int NOT NULL AUTO_INCREMENT,
  `branch_id` int unsigned DEFAULT NULL COMMENT '所属分局；NULL=共享基础设施或历史归属未知',
  `name` varchar(100) NOT NULL COMMENT '标点名称',
  `type` varchar(64) NOT NULL DEFAULT 'custom',
  `lat` double DEFAULT NULL,
  `lng` double DEFAULT NULL,
  `remark` text COMMENT '指挥中心调度备注',
  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `location_type` varchar(16) NOT NULL DEFAULT 'outdoor',
  `building_id` varchar(32) DEFAULT NULL,
  `floor_id` varchar(32) DEFAULT NULL,
  `floor_plan_id` int unsigned DEFAULT NULL,
  `x` double DEFAULT NULL,
  `y` double DEFAULT NULL,
  `category` varchar(32) NOT NULL DEFAULT 'custom',
  `icon` varchar(32) NOT NULL DEFAULT 'pin',
  `description` varchar(255) DEFAULT NULL,
  `enabled` tinyint NOT NULL DEFAULT '1',
  `sort_order` int NOT NULL DEFAULT '0',
  `zone_id` varchar(32) DEFAULT NULL,
  `created_by` varchar(64) DEFAULT NULL,
  `updated_by` varchar(64) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_mm_location_type` (`location_type`),
  KEY `idx_mm_building_floor` (`building_id`,`floor_id`),
  KEY `idx_mm_category` (`category`),
  KEY `idx_mm_enabled` (`enabled`),
  KEY `idx_mm_zone` (`zone_id`),
  KEY `idx_map_markers_branch` (`branch_id`),
  CONSTRAINT `fk_map_markers_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`) ON DELETE SET NULL ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- source: mqttgps
CREATE TABLE IF NOT EXISTS `marker_categories` (
  `category_key` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `label` varchar(64) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `icon` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'pin',
  `color` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT '#0056b3',
  `sort_order` int NOT NULL DEFAULT '0',
  `is_system` tinyint NOT NULL DEFAULT '1',
  `enabled` tinyint NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`category_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='地图标记分类';

-- source: mqttgps
CREATE TABLE IF NOT EXISTS `positions_latest` (
  `device_id` varchar(100) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `branch_id` int unsigned DEFAULT NULL COMMENT '所属分局；NULL=共享基础设施或历史归属未知',
  `lat` double NOT NULL,
  `lon` double NOT NULL,
  `batt` int DEFAULT NULL,
  `speed` double DEFAULT NULL,
  `heading` double DEFAULT NULL,
  `source` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'mqtt',
  `captured_at` datetime(3) NOT NULL,
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `building_code` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `floor_code` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `zone_code` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `origin` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'gps' COMMENT 'gps/beacon/manual',
  `accuracy` double DEFAULT NULL COMMENT '定位精度',
  `altitude` double DEFAULT NULL COMMENT '海拔',
  `positioning_source` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'mqtt' COMMENT '定位来源：mqtt/rs232/gb28181/client',
  `received_at` datetime(3) DEFAULT NULL COMMENT 'AREON 接收时间',
  `raw_json` text COMMENT '最近一次原始定位数据快照',
  `is_valid` tinyint NOT NULL DEFAULT '1' COMMENT '0=最近一次上报无效/异常，不作为有效位置',
  PRIMARY KEY (`device_id`),
  KEY `idx_pos_space` (`building_code`,`floor_code`),
  KEY `idx_positions_latest_branch` (`branch_id`),
  KEY `idx_positions_latest_source_time` (`positioning_source`,`updated_at`),
  CONSTRAINT `fk_positions_latest_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`) ON DELETE SET NULL ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备最新位置';

-- source: mqttgps
CREATE TABLE IF NOT EXISTS `positions_samples` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `branch_id` int unsigned DEFAULT NULL COMMENT '所属分局；NULL=共享基础设施或历史归属未知',
  `device_id` varchar(100) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `lat` double NOT NULL,
  `lon` double NOT NULL,
  `batt` int DEFAULT NULL,
  `speed` double DEFAULT NULL,
  `heading` double DEFAULT NULL,
  `captured_at` datetime(3) NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `building_code` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `floor_code` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `zone_code` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `origin` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'gps' COMMENT 'gps/beacon/manual',
  `accuracy` double DEFAULT NULL COMMENT '定位精度',
  `altitude` double DEFAULT NULL COMMENT '海拔',
  `positioning_source` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'mqtt' COMMENT '定位来源：mqtt/rs232/gb28181/client',
  `received_at` datetime(3) DEFAULT NULL COMMENT 'AREON 接收时间',
  `raw_json` text COMMENT '原始定位数据快照',
  PRIMARY KEY (`id`),
  KEY `idx_pos_device_time` (`device_id`,`captured_at`),
  KEY `idx_pos_space` (`building_code`,`floor_code`),
  KEY `idx_positions_samples_branch` (`branch_id`),
  KEY `idx_pos_device_source_time` (`device_id`,`positioning_source`,`captured_at`),
  KEY `idx_pos_sample_branch_time` (`branch_id`,`captured_at`),
  CONSTRAINT `fk_positions_samples_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`) ON DELETE SET NULL ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备位置历史';

-- source: mqttgps
CREATE TABLE IF NOT EXISTS `schedule_alerts` (
  `id` int NOT NULL AUTO_INCREMENT,
  `al_date` date NOT NULL,
  `al_time` time NOT NULL,
  `al_name` varchar(255) NOT NULL,
  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- source: mqttgps
CREATE TABLE IF NOT EXISTS `space_admin_logs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `entity_type` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL COMMENT 'building/floor/floor_plan/zone/activity',
  `entity_id` bigint unsigned DEFAULT NULL,
  `entity_code` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `action` varchar(32) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `actor_user_id` int DEFAULT NULL,
  `actor_username` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `before_json` json DEFAULT NULL,
  `after_json` json DEFAULT NULL,
  `ip` varchar(64) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_sal_entity` (`entity_type`,`entity_id`),
  KEY `idx_sal_time` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='空间结构审计';

-- device management（与迁移 68/69/70 保持一致）
CREATE TABLE IF NOT EXISTS `device_tombstones` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `device_no` varchar(100) NOT NULL,
  `name` varchar(255) DEFAULT NULL,
  `device_type` varchar(32) DEFAULT NULL,
  `branch_id` int unsigned DEFAULT NULL,
  `site_id` int unsigned DEFAULT NULL,
  `agency_id` int unsigned DEFAULT NULL,
  `deleted_by` varchar(64) DEFAULT NULL,
  `deleted_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `reason` varchar(255) DEFAULT NULL,
  `snapshot_json` json DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_dt_no_time` (`device_no`,`deleted_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备档案物理删除来源快照';

CREATE TABLE IF NOT EXISTS `device_external_revocations` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `device_no` varchar(100) NOT NULL,
  `provider` varchar(16) NOT NULL,
  `credential_ref` varchar(255) DEFAULT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'pending',
  `attempts` int NOT NULL DEFAULT '0',
  `last_error` varchar(500) DEFAULT NULL,
  `next_retry_at` datetime DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `resolved_by` varchar(64) DEFAULT NULL,
  `resolved_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_der_status` (`status`,`next_retry_at`),
  KEY `idx_der_device` (`device_no`,`provider`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='外部接入凭据撤销任务';

CREATE TABLE IF NOT EXISTS `device_credentials` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `device_id` int unsigned NOT NULL,
  `credential_type` varchar(32) NOT NULL,
  `username` varchar(64) DEFAULT NULL,
  `secret_ciphertext` text NOT NULL,
  `version` int NOT NULL DEFAULT '1',
  `is_active` tinyint NOT NULL DEFAULT '1',
  `active_key` varchar(140) DEFAULT NULL COMMENT '生效唯一键：device_id:credential_type；撤销时置 NULL',
  `created_by` varchar(64) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `rotated_at` datetime DEFAULT NULL,
  `revoked_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_cred_active` (`active_key`),
  KEY `idx_cred_device` (`device_id`,`credential_type`),
  KEY `idx_cred_username` (`username`),
  CONSTRAINT `fk_cred_device` FOREIGN KEY (`device_id`) REFERENCES `devices` (`id`)
    ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备接入凭据（密文，仅一条生效）';

CREATE TABLE IF NOT EXISTS `device_gb28181` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `device_id` int unsigned NOT NULL,
  `sip_device_id` varchar(20) NOT NULL COMMENT '20 位国标设备编号',
  `sip_realm` varchar(64) DEFAULT NULL,
  `sip_username` varchar(64) DEFAULT NULL,
  `transport` varchar(8) NOT NULL DEFAULT 'UDP',
  `register_status` varchar(16) NOT NULL DEFAULT 'unknown' COMMENT 'unknown/registered/offline/rejected',
  `last_register_at` datetime DEFAULT NULL,
  `last_heartbeat_at` datetime DEFAULT NULL,
  `channel_count` int NOT NULL DEFAULT '0',
  `online_channel_count` int NOT NULL DEFAULT '0' COMMENT '最近一次同步中的在线通道数',
  `catalog_sum` int NOT NULL DEFAULT '0' COMMENT '目录同步声明的通道总数',
  `last_catalog_at` datetime DEFAULT NULL COMMENT '最近一次目录同步成功时间',
  `last_catalog_error` varchar(255) DEFAULT NULL COMMENT '最近一次目录同步失败原因',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_gb_device` (`device_id`),
  UNIQUE KEY `uk_gb_sip` (`sip_device_id`),
  KEY `idx_gb_status` (`register_status`,`last_heartbeat_at`),
  CONSTRAINT `fk_gb_device` FOREIGN KEY (`device_id`) REFERENCES `devices` (`id`)
    ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='GB28181 设备扩展（SIP 身份与注册状态）';

CREATE TABLE IF NOT EXISTS `device_gb28181_channels` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `device_id` int unsigned NOT NULL,
  `channel_id` varchar(64) NOT NULL,
  `name` varchar(128) DEFAULT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'unknown',
  `ptz_type` varchar(32) DEFAULT NULL,
  `manufacturer` varchar(128) DEFAULT NULL,
  `model` varchar(128) DEFAULT NULL,
  `parent_id` varchar(64) DEFAULT NULL,
  `parental` tinyint NOT NULL DEFAULT '0',
  `secrecy` tinyint NOT NULL DEFAULT '0',
  `register_way` tinyint NOT NULL DEFAULT '0',
  `ip_address` varchar(64) DEFAULT NULL,
  `port` int DEFAULT NULL,
  `is_online` tinyint NOT NULL DEFAULT '0',
  `is_stale` tinyint NOT NULL DEFAULT '0' COMMENT '1=最近一次目录中已不存在',
  `extra_json` text COMMENT '未映射的扩展字段 JSON',
  `last_seen_at` datetime DEFAULT NULL,
  `last_sync_at` datetime DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_gb_channel` (`device_id`,`channel_id`),
  KEY `idx_gb_channel_status` (`status`),
  CONSTRAINT `fk_gb_channel_device` FOREIGN KEY (`device_id`) REFERENCES `devices` (`id`)
    ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='GB28181 通道目录';

CREATE TABLE IF NOT EXISTS `device_positions` (
  `device_id` int unsigned NOT NULL,
  `latitude` double NOT NULL,
  `longitude` double NOT NULL,
  `accuracy` double DEFAULT NULL,
  `speed` double DEFAULT NULL,
  `direction` double DEFAULT NULL,
  `altitude` double DEFAULT NULL,
  `source` varchar(32) NOT NULL DEFAULT 'gb28181',
  `located_at` datetime NOT NULL,
  `received_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `is_valid` tinyint NOT NULL DEFAULT '1' COMMENT '0=最近上报无效/过期，不参与地图展示',
  `raw_json` text COMMENT '最近一次原始上报字段',
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`device_id`),
  KEY `idx_device_positions_located` (`located_at`),
  CONSTRAINT `fk_device_positions_device` FOREIGN KEY (`device_id`) REFERENCES `devices` (`id`)
    ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备实时定位（最新一条；来源/定位时间/有效性）';

-- device management stage 3（与迁移 76 保持一致）
CREATE TABLE IF NOT EXISTS `device_parsers` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `branch_id` int unsigned NOT NULL DEFAULT '0' COMMENT '组织范围：0=全局',
  `site_id` int unsigned NOT NULL DEFAULT '0',
  `agency_id` int unsigned NOT NULL DEFAULT '0',
  `parser_key` varchar(64) NOT NULL,
  `version` int unsigned NOT NULL DEFAULT '1',
  `name` varchar(128) NOT NULL,
  `description` varchar(255) DEFAULT NULL,
  `format` varchar(16) NOT NULL DEFAULT 'json',
  `schema_json` json NOT NULL,
  `mapping_json` json NOT NULL,
  `checksum` char(64) NOT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'draft' COMMENT 'draft/active/disabled',
  `created_by` varchar(64) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `published_at` datetime DEFAULT NULL,
  `disabled_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_parser_scope_key_version` (`branch_id`,`site_id`,`agency_id`,`parser_key`,`version`),
  KEY `idx_parser_key_status` (`parser_key`,`status`),
  KEY `idx_parser_scope` (`branch_id`,`site_id`,`agency_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备 JSON 解析模板（组织级、版本化）';

CREATE TABLE IF NOT EXISTS `device_parser_bindings` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `device_id` int unsigned NOT NULL,
  `parser_id` int unsigned NOT NULL,
  `enabled` tinyint NOT NULL DEFAULT '1',
  `created_by` varchar(64) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_parser_binding_device` (`device_id`),
  KEY `idx_parser_binding_parser` (`parser_id`),
  CONSTRAINT `fk_parser_binding_device` FOREIGN KEY (`device_id`) REFERENCES `devices` (`id`)
    ON DELETE CASCADE ON UPDATE RESTRICT,
  CONSTRAINT `fk_parser_binding_parser` FOREIGN KEY (`parser_id`) REFERENCES `device_parsers` (`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备解析模板绑定（一台设备一个生效版本）';

CREATE TABLE IF NOT EXISTS `device_data_points` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `device_id` int unsigned DEFAULT NULL COMMENT '设备档案删除后置空，历史保留',
  `device_no` varchar(100) NOT NULL COMMENT '设备编号快照',
  `device_name` varchar(255) DEFAULT NULL COMMENT '设备名称快照',
  `metric_code` varchar(64) NOT NULL,
  `value_num` double DEFAULT NULL,
  `value_text` varchar(512) DEFAULT NULL,
  `unit` varchar(32) DEFAULT NULL,
  `captured_at` datetime NOT NULL,
  `captured_at_source` varchar(16) NOT NULL DEFAULT 'received' COMMENT 'device/received',
  `source` varchar(16) NOT NULL COMMENT 'mqtt/gb28181/rs232',
  `parser_id` int unsigned DEFAULT NULL,
  `raw_json` longtext NOT NULL COMMENT '原始消息快照（用于追溯）',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_ddp_device_time` (`device_no`,`captured_at`),
  KEY `idx_ddp_metric_time` (`metric_code`,`captured_at`),
  KEY `idx_ddp_device_id` (`device_id`,`captured_at`),
  KEY `idx_ddp_parser` (`parser_id`),
  CONSTRAINT `fk_ddp_device` FOREIGN KEY (`device_id`) REFERENCES `devices` (`id`)
    ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT `fk_ddp_parser` FOREIGN KEY (`parser_id`) REFERENCES `device_parsers` (`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备标准化数据点（保留原始消息与模板版本快照）';

-- device management stage 5（与迁移 79 保持一致）
CREATE TABLE IF NOT EXISTS `device_serial_links` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `device_id` int unsigned NOT NULL,
  `client_id` bigint unsigned DEFAULT NULL COMMENT '现场客户端 ID（NULL=服务端原生串口）',
  `instance_id` varchar(64) DEFAULT NULL COMMENT '客户端本地串口实例 ID',
  `port_name` varchar(128) NOT NULL,
  `serial_params_json` json NOT NULL,
  `enabled` tinyint NOT NULL DEFAULT '1',
  `last_status` varchar(32) NOT NULL DEFAULT 'unknown',
  `last_error` varchar(255) DEFAULT NULL,
  `last_connected_at` datetime DEFAULT NULL,
  `last_seen_at` datetime DEFAULT NULL,
  `last_data_at` datetime DEFAULT NULL COMMENT '最近数据时间',
  `runtime_json` json DEFAULT NULL COMMENT '客户端上报的非敏感运行态',
  `scene` varchar(64) NOT NULL DEFAULT '' COMMENT '绑定场景（热应激规则匹配）',
  `job_type` varchar(64) NOT NULL DEFAULT '' COMMENT '作业类型（热应激规则匹配）',
  `created_by` varchar(64) DEFAULT NULL,
  `updated_by` varchar(64) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_serial_link_device` (`device_id`),
  UNIQUE KEY `uk_serial_link_client_instance` (`client_id`,`instance_id`),
  KEY `idx_serial_link_port` (`port_name`),
  CONSTRAINT `fk_serial_link_device` FOREIGN KEY (`device_id`) REFERENCES `devices` (`id`)
    ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='RS232 设备级串口配置（一台设备一条）';

CREATE TABLE IF NOT EXISTS `device_serial_logs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `device_id` int unsigned DEFAULT NULL,
  `device_no` varchar(100) NOT NULL,
  `client_id` bigint unsigned DEFAULT NULL COMMENT '现场客户端 ID（日志保留快照，不建外键）',
  `instance_id` varchar(64) DEFAULT NULL,
  `port_name` varchar(128) NOT NULL,
  `sequence_id` varchar(64) DEFAULT NULL COMMENT '客户端帧序列号（去重/补传确认）',
  `direction` varchar(8) NOT NULL DEFAULT 'rx' COMMENT 'rx/tx',
  `protocol_type` varchar(16) DEFAULT NULL COMMENT 'json/text/nmea/binary',
  `raw_hex` longtext,
  `raw_text` text,
  `byte_length` int unsigned NOT NULL DEFAULT '0',
  `raw_truncated` tinyint NOT NULL DEFAULT '0',
  `status` varchar(32) NOT NULL DEFAULT 'received',
  `reason` varchar(64) DEFAULT NULL,
  `parser_id` int unsigned DEFAULT NULL,
  `points_inserted` int unsigned NOT NULL DEFAULT '0',
  `measurement_at` datetime DEFAULT NULL COMMENT '设备测量时间（上报值）',
  `collected_at` datetime DEFAULT NULL COMMENT '客户端采集时间（上报值）',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_serial_log_device_time` (`device_no`,`created_at`),
  KEY `idx_serial_log_port_time` (`port_name`,`created_at`),
  KEY `idx_serial_log_created` (`created_at`),
  KEY `idx_serial_log_client_time` (`client_id`,`created_at`),
  KEY `idx_serial_log_dedup` (`client_id`,`instance_id`,`sequence_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='RS232 串口收发原始日志（保留十六进制原文）';

-- device management stage 6（与迁移 82 保持一致）
CREATE TABLE IF NOT EXISTS `device_clients` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `client_no` varchar(64) NOT NULL COMMENT '客户端编号（独立身份，非设备编号）',
  `name` varchar(128) NOT NULL,
  `os` varchar(16) NOT NULL DEFAULT '' COMMENT 'windows/linux',
  `client_version` varchar(64) NOT NULL DEFAULT '',
  `hostname` varchar(128) NOT NULL DEFAULT '',
  `machine_id` varchar(128) NOT NULL DEFAULT '',
  `branch_id` int unsigned DEFAULT NULL COMMENT '所属组织（审核授权时分配）',
  `site_id` int unsigned DEFAULT NULL,
  `agency_id` int unsigned DEFAULT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'pending' COMMENT 'pending/enabled/disabled',
  `last_seen_at` datetime DEFAULT NULL,
  `last_ip` varchar(64) DEFAULT NULL,
  `last_error` varchar(255) DEFAULT NULL,
  `approved_by` varchar(64) DEFAULT NULL,
  `approved_at` datetime DEFAULT NULL,
  `disabled_at` datetime DEFAULT NULL,
  `created_by` varchar(64) DEFAULT NULL,
  `updated_by` varchar(64) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_device_client_no` (`client_no`),
  KEY `idx_device_client_org` (`branch_id`,`site_id`,`agency_id`),
  KEY `idx_device_client_status` (`status`,`last_seen_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='RS232 现场客户端（独立于正式设备档案）';

CREATE TABLE IF NOT EXISTS `device_client_credentials` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `client_id` bigint unsigned NOT NULL,
  `credential_type` varchar(32) NOT NULL DEFAULT 'token',
  `secret_ciphertext` text NOT NULL COMMENT 'secretBox 加密的客户端 token',
  `version` int unsigned NOT NULL DEFAULT '1',
  `is_active` tinyint NOT NULL DEFAULT '1',
  `created_by` varchar(64) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `rotated_at` datetime DEFAULT NULL,
  `revoked_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_dcc_client_active` (`client_id`,`credential_type`,`is_active`),
  CONSTRAINT `fk_dcc_client` FOREIGN KEY (`client_id`) REFERENCES `device_clients` (`id`)
    ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='RS232 现场客户端登录凭据（密文）';

CREATE TABLE IF NOT EXISTS `device_client_serial_instances` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `client_id` bigint unsigned NOT NULL,
  `instance_id` varchar(64) NOT NULL COMMENT '客户端本地串口实例标识',
  `port_name` varchar(128) NOT NULL,
  `serial_params_json` json NOT NULL,
  `enabled` tinyint NOT NULL DEFAULT '1',
  `local_status` varchar(32) NOT NULL DEFAULT 'unknown',
  `last_error` varchar(255) DEFAULT NULL,
  `connected_at` datetime DEFAULT NULL,
  `reconnects` int unsigned NOT NULL DEFAULT '0',
  `frames_received` bigint unsigned NOT NULL DEFAULT '0',
  `bytes_received` bigint unsigned NOT NULL DEFAULT '0',
  `buffer_count` int unsigned NOT NULL DEFAULT '0',
  `last_data_at` datetime DEFAULT NULL,
  `last_reported_at` datetime DEFAULT NULL,
  `runtime_json` json DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_client_instance` (`client_id`,`instance_id`),
  KEY `idx_client_instance_port` (`client_id`,`port_name`),
  CONSTRAINT `fk_csi_client` FOREIGN KEY (`client_id`) REFERENCES `device_clients` (`id`)
    ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='客户端上报的本地串口实例（库存与最近运行态）';

CREATE TABLE IF NOT EXISTS `wbgt_risk_rules` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `branch_id` int unsigned NOT NULL DEFAULT '0',
  `site_id` int unsigned NOT NULL DEFAULT '0',
  `agency_id` int unsigned NOT NULL DEFAULT '0',
  `scene` varchar(64) NOT NULL DEFAULT '' COMMENT '场景（空=不限）',
  `job_type` varchar(64) NOT NULL DEFAULT '' COMMENT '作业类型（空=不限）',
  `low_max` double NOT NULL,
  `medium_max` double NOT NULL,
  `high_max` double NOT NULL,
  `very_high_max` double NOT NULL,
  `enabled` tinyint NOT NULL DEFAULT '1',
  `note` varchar(255) DEFAULT NULL COMMENT '阈值依据说明',
  `created_by` varchar(64) DEFAULT NULL,
  `updated_by` varchar(64) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_wbgt_rule_scope` (`branch_id`,`site_id`,`agency_id`,`scene`,`job_type`,`enabled`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='WBGT 热应激风险阈值规则（按组织/场景/作业类型）';

CREATE TABLE IF NOT EXISTS `device_mqtt_logs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `device_id` int unsigned DEFAULT NULL,
  `device_no` varchar(100) NOT NULL,
  `topic` varchar(255) NOT NULL,
  `direction` varchar(8) NOT NULL DEFAULT 'up' COMMENT 'up/down',
  `qos` tinyint unsigned NOT NULL DEFAULT '1',
  `raw_text` text,
  `raw_truncated` tinyint NOT NULL DEFAULT '0',
  `byte_length` int unsigned NOT NULL DEFAULT '0',
  `status` varchar(32) NOT NULL DEFAULT 'received',
  `reason` varchar(64) DEFAULT NULL,
  `parser_id` int unsigned DEFAULT NULL,
  `points_inserted` int unsigned NOT NULL DEFAULT '0',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_mqtt_log_device_time` (`device_no`,`created_at`),
  KEY `idx_mqtt_log_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='MQTT 原始收发日志（保留原文与解析结果）';

-- source: mqttgps
CREATE TABLE IF NOT EXISTS `space_outbox` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `entity_type` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `entity_id` bigint unsigned DEFAULT NULL,
  `entity_code` varchar(32) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `action` varchar(16) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `payload_json` json DEFAULT NULL,
  `attempts` int NOT NULL DEFAULT '0',
  `processed_at` datetime DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_outbox_pending` (`processed_at`,`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='空间变更 outbox（同步到 org.space_refs）';

-- source: org
CREATE TABLE IF NOT EXISTS `user_notifications` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `user_id` int NOT NULL COMMENT '接收人 users.id',
  `kind` varchar(32) NOT NULL COMMENT 'event/emergency/arrival/accept/reject/assign/unassign/broadcast/unicast',
  `level` varchar(16) NOT NULL DEFAULT 'info' COMMENT 'info/success/warning/error',
  `category` varchar(32) NOT NULL DEFAULT '' COMMENT '铃铛分类',
  `title` varchar(255) NOT NULL,
  `message` varchar(500) NOT NULL DEFAULT '',
  `event_id` int DEFAULT NULL,
  `ref_type` varchar(24) DEFAULT NULL,
  `ref_id` bigint DEFAULT NULL,
  `dedupe_key` varchar(160) DEFAULT NULL,
  `actor_user_id` int DEFAULT NULL,
  `read_at` datetime DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_un_user_dedupe` (`user_id`,`dedupe_key`),
  KEY `idx_un_user_time` (`user_id`,`id`),
  KEY `idx_un_user_read` (`user_id`,`read_at`),
  KEY `idx_un_created` (`created_at`),
  CONSTRAINT `fk_notification_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='站内通知';

-- source: forms
CREATE TABLE IF NOT EXISTS `forms_templates` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `code` varchar(48) NOT NULL,
  `name` varchar(128) NOT NULL,
  `category` varchar(64) DEFAULT NULL,
  `description` varchar(500) DEFAULT NULL,
  `intro` text,
  `submit_tip` varchar(255) DEFAULT NULL,
  `status` enum('draft','published','disabled') NOT NULL DEFAULT 'draft',
  `current_version` int NOT NULL DEFAULT '0',
  `schema_json` longtext,
  `settings_json` longtext,
  `created_by` int DEFAULT NULL,
  `updated_by` int DEFAULT NULL,
  `branch_id` int unsigned NOT NULL DEFAULT '0',
  `site_id` int unsigned NOT NULL DEFAULT '0',
  `agency_id` int unsigned NOT NULL DEFAULT '0',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_forms_code` (`code`),
  KEY `idx_forms_status` (`status`,`updated_at`),
  KEY `idx_forms_template_org` (`branch_id`,`site_id`,`agency_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='表单模板（当前编辑态）';

-- source: forms
CREATE TABLE IF NOT EXISTS `forms_template_versions` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `template_id` int unsigned NOT NULL,
  `version` int NOT NULL,
  `schema_json` longtext NOT NULL,
  `settings_json` longtext NOT NULL,
  `published_by` int DEFAULT NULL,
  `published_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_forms_version` (`template_id`,`version`),
  KEY `idx_forms_version_time` (`template_id`,`published_at`),
  CONSTRAINT `fk_forms_version_template` FOREIGN KEY (`template_id`) REFERENCES `forms_templates` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='表单版本快照';

-- source: forms
CREATE TABLE IF NOT EXISTS `forms_submissions` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `no` varchar(40) NOT NULL,
  `template_id` int unsigned NOT NULL,
  `template_version` int NOT NULL,
  `status` enum('submitted','void') NOT NULL DEFAULT 'submitted',
  `event_id` int DEFAULT NULL,
  `user_id` int NOT NULL,
  `member_id` int DEFAULT NULL,
  `branch_id` int unsigned NOT NULL DEFAULT '0',
  `site_id` int unsigned NOT NULL DEFAULT '0',
  `agency_id` int unsigned NOT NULL DEFAULT '0',
  `holder_type` varchar(16) NOT NULL DEFAULT 'agency',
  `holder_id` int unsigned NOT NULL DEFAULT '0',
  `location_json` text,
  `current_version` int NOT NULL DEFAULT '1',
  `submitted_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `void_by` int DEFAULT NULL,
  `void_at` datetime DEFAULT NULL,
  `void_reason` varchar(255) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_forms_no` (`no`),
  KEY `idx_forms_sub_template` (`template_id`,`submitted_at`),
  KEY `idx_forms_sub_event` (`event_id`,`submitted_at`),
  KEY `idx_forms_sub_user` (`user_id`,`submitted_at`),
  KEY `idx_forms_site` (`site_id`),
  KEY `idx_forms_sub_org` (`branch_id`,`site_id`,`agency_id`,`submitted_at`),
  CONSTRAINT `fk_forms_submission_template` FOREIGN KEY (`template_id`) REFERENCES `forms_templates` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='表单提交记录';

-- source: forms
CREATE TABLE IF NOT EXISTS `forms_submission_versions` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `submission_id` bigint unsigned NOT NULL,
  `version` int NOT NULL,
  `snapshot_json` longtext NOT NULL,
  `values_json` longtext NOT NULL,
  `editor_user_id` int DEFAULT NULL,
  `reason` varchar(255) DEFAULT NULL,
  `diff_json` longtext,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_forms_sub_version` (`submission_id`,`version`),
  KEY `idx_forms_subv_time` (`submission_id`,`created_at`),
  CONSTRAINT `fk_forms_subversion_submission` FOREIGN KEY (`submission_id`) REFERENCES `forms_submissions` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='提交版本（原始提交 + 每次修改）';

-- source: forms
CREATE TABLE IF NOT EXISTS `forms_files` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `submission_id` bigint unsigned DEFAULT NULL,
  `version` int NOT NULL DEFAULT '1',
  `field_key` varchar(64) NOT NULL,
  `file_name` varchar(255) NOT NULL,
  `stored_name` varchar(255) NOT NULL,
  `mime` varchar(128) NOT NULL,
  `size` int unsigned NOT NULL DEFAULT '0',
  `sha256` char(64) DEFAULT NULL,
  `created_by` int DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_forms_file_sub` (`submission_id`,`version`),
  KEY `idx_forms_file_hash` (`sha256`),
  CONSTRAINT `fk_forms_file_submission` FOREIGN KEY (`submission_id`) REFERENCES `forms_submissions` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='表单附件';

-- source: forms
CREATE TABLE IF NOT EXISTS `forms_stock_items` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `submission_id` bigint unsigned NOT NULL,
  `version` int NOT NULL DEFAULT '1',
  `stock_id` int unsigned NOT NULL,
  `material_id` int unsigned DEFAULT NULL,
  `holder_type` varchar(16) NOT NULL,
  `holder_id` int unsigned NOT NULL,
  `name` varchar(128) NOT NULL,
  `unit` varchar(32) NOT NULL DEFAULT '个',
  `qty` int NOT NULL DEFAULT '0',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_forms_stock_sub` (`submission_id`,`version`),
  KEY `idx_forms_stock_item` (`stock_id`),
  CONSTRAINT `fk_forms_stock_submission` FOREIGN KEY (`submission_id`) REFERENCES `forms_submissions` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT,
  CONSTRAINT `fk_forms_stock_material` FOREIGN KEY (`material_id`) REFERENCES `inv_materials` (`id`) ON DELETE SET NULL ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='表单库存消耗项';

-- source: forms
CREATE TABLE IF NOT EXISTS `forms_audit_logs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `submission_id` bigint unsigned DEFAULT NULL,
  `template_id` int unsigned DEFAULT NULL,
  `action` varchar(32) NOT NULL,
  `actor_user_id` int DEFAULT NULL,
  `actor_name` varchar(128) DEFAULT NULL,
  `detail_json` longtext,
  `ip` varchar(64) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_forms_audit_sub` (`submission_id`,`id`),
  KEY `idx_forms_audit_time` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='表单审计日志';
