/**
 * 迁移 83：设备告警统一业务对象、告警阈值规则、SOS 事件幂等链接与 MQTT 消息幂等表。
 *
 * - device_alarms：设备管理模块内统一设备告警（低电量/故障/离线/定位异常/视频告警），
 *   活动告警由 active_dedupe 唯一约束去重，恢复/关闭后置 NULL 允许再次触发形成新告警历史；
 * - device_alarm_rules：按组织或设备配置低电量阈值、心跳周期、离线容忍、定位超时与精度上限；
 * - device_event_links：SOS 等设备触发到调度事件的幂等链接（不把 SOS 记入设备告警）；
 * - device_mqtt_dedupe：MQTT 消息幂等键（优先设备消息 ID，否则组合设备发生时间与内容指纹）；
 * - 播种全局默认告警规则与 device.alarm.triggered / device.alarm.recovered 站内通知规则；
 * - 幂等；默认 dry-run；仅允许 areon_test apply。
 *
 * 用法：
 *   node scripts/migrate/83_device_alarm_unified.js
 *   node scripts/migrate/83_device_alarm_unified.js --apply --confirm-db=areon_test
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');
const safety = require('./gb28181_safety');

const APPLY = process.argv.includes('--apply');
const arg = process.argv.find((x) => x.startsWith('--confirm-db='));
const confirmDb = arg ? arg.slice('--confirm-db='.length) : '';
const VERSION = '20261229-device-alarm-unified';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

const NEW_TABLES = [
    {
        table: 'device_alarms',
        sql: `CREATE TABLE IF NOT EXISTS \`device_alarms\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`device_id\` int unsigned DEFAULT NULL,
  \`device_no\` varchar(100) NOT NULL,
  \`device_name\` varchar(255) DEFAULT NULL,
  \`branch_id\` int unsigned DEFAULT NULL,
  \`site_id\` int unsigned DEFAULT NULL,
  \`agency_id\` int unsigned DEFAULT NULL,
  \`alarm_type\` varchar(64) NOT NULL COMMENT 'low_battery/device_fault/offline/position_invalid/position_stale/position_accuracy/video_offline/video_occlusion/video_shock/video_storage_low/video_storage_full/video_alarm',
  \`alarm_level\` varchar(16) NOT NULL DEFAULT 'warning' COMMENT 'critical/warning/info',
  \`source\` varchar(16) NOT NULL DEFAULT 'mqtt' COMMENT 'mqtt/gb28181/rs232/system',
  \`title\` varchar(255) NOT NULL,
  \`summary\` varchar(500) NOT NULL DEFAULT '',
  \`detail_json\` json DEFAULT NULL,
  \`raw_text\` text,
  \`status\` varchar(16) NOT NULL DEFAULT 'active' COMMENT 'active/acknowledged/recovered/closed',
  \`active_dedupe\` varchar(191) DEFAULT NULL COMMENT '活动告警唯一键；恢复/关闭后置 NULL',
  \`repeat_count\` int unsigned NOT NULL DEFAULT '1',
  \`first_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`last_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`recovered_at\` datetime DEFAULT NULL,
  \`acknowledged_at\` datetime DEFAULT NULL,
  \`acknowledged_by\` varchar(64) DEFAULT NULL,
  \`closed_at\` datetime DEFAULT NULL,
  \`closed_by\` varchar(64) DEFAULT NULL,
  \`close_note\` varchar(255) DEFAULT NULL,
  \`event_id\` int unsigned DEFAULT NULL COMMENT '仅 SOS 关联调度事件；设备告警本身不创建事件',
  \`gb_alarm_id\` bigint unsigned DEFAULT NULL COMMENT '关联 device_gb28181_alarms.id（视频原始报警）',
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uk_device_alarm_active\` (\`active_dedupe\`),
  KEY \`idx_da_device_time\` (\`device_no\`,\`last_at\`),
  KEY \`idx_da_org_time\` (\`branch_id\`,\`site_id\`,\`agency_id\`,\`last_at\`),
  KEY \`idx_da_status_time\` (\`status\`,\`last_at\`),
  KEY \`idx_da_type_status\` (\`alarm_type\`,\`status\`),
  KEY \`idx_da_event\` (\`event_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备告警（设备管理模块统一业务对象）'`,
        columns: [
            'id', 'device_id', 'device_no', 'device_name', 'branch_id', 'site_id', 'agency_id',
            'alarm_type', 'alarm_level', 'source', 'title', 'summary', 'detail_json', 'raw_text',
            'status', 'active_dedupe', 'repeat_count', 'first_at', 'last_at', 'recovered_at',
            'acknowledged_at', 'acknowledged_by', 'closed_at', 'closed_by', 'close_note',
            'event_id', 'gb_alarm_id', 'created_at', 'updated_at'
        ],
        indexes: ['uk_device_alarm_active', 'idx_da_device_time', 'idx_da_org_time', 'idx_da_status_time', 'idx_da_type_status', 'idx_da_event']
    },
    {
        table: 'device_alarm_rules',
        sql: `CREATE TABLE IF NOT EXISTS \`device_alarm_rules\` (
  \`id\` int unsigned NOT NULL AUTO_INCREMENT,
  \`branch_id\` int unsigned NOT NULL DEFAULT '0',
  \`site_id\` int unsigned NOT NULL DEFAULT '0',
  \`agency_id\` int unsigned NOT NULL DEFAULT '0',
  \`device_no\` varchar(100) NOT NULL DEFAULT '' COMMENT '设备级覆盖；空=组织规则',
  \`battery_low_pct\` decimal(5,2) DEFAULT NULL COMMENT '低电量阈值（%）',
  \`heartbeat_interval_sec\` int unsigned DEFAULT NULL COMMENT '设备心跳/上报周期（秒）',
  \`offline_tolerance_sec\` int unsigned DEFAULT NULL COMMENT '离线判定容忍时间（秒）',
  \`position_timeout_sec\` int unsigned DEFAULT NULL COMMENT '在线设备的定位超时（秒）',
  \`max_position_accuracy_m\` decimal(8,2) DEFAULT NULL COMMENT '定位精度上限（米）',
  \`enabled\` tinyint NOT NULL DEFAULT '1',
  \`note\` varchar(255) DEFAULT NULL,
  \`updated_by\` varchar(64) DEFAULT NULL,
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uk_device_alarm_rule\` (\`branch_id\`,\`site_id\`,\`agency_id\`,\`device_no\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备告警阈值与心跳/离线/定位参数（组织或设备级）'`,
        columns: [
            'id', 'branch_id', 'site_id', 'agency_id', 'device_no', 'battery_low_pct',
            'heartbeat_interval_sec', 'offline_tolerance_sec', 'position_timeout_sec',
            'max_position_accuracy_m', 'enabled', 'note', 'updated_by', 'created_at', 'updated_at'
        ],
        indexes: ['uk_device_alarm_rule']
    },
    {
        table: 'device_event_links',
        sql: `CREATE TABLE IF NOT EXISTS \`device_event_links\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`device_no\` varchar(100) NOT NULL,
  \`trigger_type\` varchar(32) NOT NULL COMMENT 'sos',
  \`link_key\` varchar(64) NOT NULL DEFAULT 'active',
  \`event_id\` int unsigned NOT NULL,
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uk_device_event_link\` (\`device_no\`,\`trigger_type\`,\`link_key\`),
  KEY \`idx_del_event\` (\`event_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备触发（SOS）到调度事件的幂等链接'`,
        columns: ['id', 'device_no', 'trigger_type', 'link_key', 'event_id', 'created_at', 'updated_at'],
        indexes: ['uk_device_event_link', 'idx_del_event']
    },
    {
        table: 'device_mqtt_dedupe',
        sql: `CREATE TABLE IF NOT EXISTS \`device_mqtt_dedupe\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`device_no\` varchar(100) NOT NULL,
  \`dedupe_key\` char(64) NOT NULL COMMENT 'sha256(设备身份+消息标识/发生时间+类型+内容指纹)',
  \`topic\` varchar(255) NOT NULL DEFAULT '',
  \`message_id\` varchar(128) DEFAULT NULL COMMENT '设备提供的消息 ID（如有）',
  \`source\` varchar(16) NOT NULL DEFAULT 'mqtt',
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uk_device_mqtt_dedupe\` (\`device_no\`,\`dedupe_key\`),
  KEY \`idx_dmd_time\` (\`created_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='设备消息幂等键（仅用于传输重复/同发生时间重复投递判定）'`,
        columns: ['id', 'device_no', 'dedupe_key', 'topic', 'message_id', 'source', 'created_at'],
        indexes: ['uk_device_mqtt_dedupe', 'idx_dmd_time']
    }
];

const DEFAULT_RULE = {
    branch_id: 0, site_id: 0, agency_id: 0, device_no: '',
    battery_low_pct: 20, heartbeat_interval_sec: 60, offline_tolerance_sec: 240,
    position_timeout_sec: 300, max_position_accuracy_m: 100,
    note: '系统默认：低电量 20%；心跳 60s + 容忍 240s = 300s（与既有 MQTT 5 分钟在线窗口一致）；定位超时 300s（与 position MAX_AGE 一致）；精度上限 100m'
};

const NOTIFY_RULES = [
    { module: 'device', event_key: 'device.alarm.triggered', severity_min: 'info', internal_enabled: 1, external_enabled: 0, channel_codes: '[]', recipient_rule: JSON.stringify({ permission: 'device.view' }), priority: 100, quiet_hours_respect: 1 },
    { module: 'device', event_key: 'device.alarm.recovered', severity_min: 'info', internal_enabled: 1, external_enabled: 0, channel_codes: '[]', recipient_rule: JSON.stringify({ permission: 'device.view' }), priority: 90, quiet_hours_respect: 1 }
];

function cfg() {
    const e = dotenv.parse(fs.readFileSync(path.join(__dirname, '..', '..', '.env')));
    return {
        host: process.env.AREON_DB_HOST || e.DB_HOST,
        port: Number(process.env.AREON_DB_PORT || e.DB_PORT || 3306),
        user: process.env.AREON_DB_USER || e.MIGRATE_DB_USER || e.DB_USER,
        password: process.env.AREON_DB_PASSWORD !== undefined
            ? process.env.AREON_DB_PASSWORD
            : (e.MIGRATE_DB_PASSWORD || e.DB_PASSWORD),
        database: process.env.AREON_DB_NAME || e.DB_NAME
    };
}

async function tableExists(conn, table) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? LIMIT 1`,
        [table]
    );
    return rows.length > 0;
}

async function main() {
    const c = cfg();
    const conn = await mysql.createConnection({ host: c.host, port: c.port, user: c.user, password: c.password, database: c.database });
    try {
        const [[db]] = await conn.query('SELECT DATABASE() db');
        safety.assertTarget(db.db, APPLY, confirmDb);
        await safety.assertTables(conn, ['devices', 'device_config', 'device_services', 'settings', 'notify_rules', 'schema_migrations']);

        const plan = [];
        for (const item of NEW_TABLES) {
            const existed = await tableExists(conn, item.table);
            plan.push({ table: item.table, type: 'table', action: existed ? 'EXISTS' : 'CREATE_TABLE' });
            if (APPLY && !existed) await conn.query(item.sql);
        }

        // 全局默认告警规则（幂等：仅不存在时插入，不覆盖管理员调整）
        const rulesTableReady = await tableExists(conn, 'device_alarm_rules');
        const [ruleRows] = rulesTableReady
            ? await conn.query(
                "SELECT id FROM device_alarm_rules WHERE branch_id=0 AND site_id=0 AND agency_id=0 AND device_no='' LIMIT 1"
            )
            : [[]];
        plan.push({ type: 'seed', name: 'device_alarm_rules.default', action: ruleRows.length ? 'EXISTS' : 'INSERT' });
        if (APPLY && !ruleRows.length) {
            await conn.query(
                `INSERT INTO device_alarm_rules
                    (branch_id, site_id, agency_id, device_no, battery_low_pct, heartbeat_interval_sec,
                     offline_tolerance_sec, position_timeout_sec, max_position_accuracy_m, enabled, note, updated_by)
                 VALUES (0,0,0,'',?,?,?,?,?,1,?,'migration-83')`,
                [DEFAULT_RULE.battery_low_pct, DEFAULT_RULE.heartbeat_interval_sec,
                    DEFAULT_RULE.offline_tolerance_sec, DEFAULT_RULE.position_timeout_sec,
                    DEFAULT_RULE.max_position_accuracy_m, DEFAULT_RULE.note]
            );
        }

        for (const rule of NOTIFY_RULES) {
            const [rows] = await conn.query(
                'SELECT id FROM notify_rules WHERE module=? AND event_key=? LIMIT 1',
                [rule.module, rule.event_key]
            );
            plan.push({ type: 'notify_rule', name: rule.event_key, action: rows.length ? 'EXISTS' : 'INSERT' });
            if (APPLY && !rows.length) {
                await conn.query(
                    `INSERT INTO notify_rules
                        (module, event_key, severity_min, internal_enabled, external_enabled, channel_codes,
                         template_code, recipient_rule, priority, quiet_hours_respect, enabled)
                     VALUES (?, ?, ?, ?, ?, CAST(? AS JSON), NULL, CAST(? AS JSON), ?, ?, 1)`,
                    [rule.module, rule.event_key, rule.severity_min, rule.internal_enabled,
                        rule.external_enabled, rule.channel_codes, rule.recipient_rule,
                        rule.priority, rule.quiet_hours_respect]
                );
            }
        }

        if (APPLY) {
            for (const item of NEW_TABLES) {
                await safety.assertTables(conn, [item.table]);
                await safety.assertColumns(conn, item.table, item.columns);
                await safety.assertIndexes(conn, item.table, item.indexes);
            }
            await conn.query(
                `INSERT INTO schema_migrations
                    (version,name,db_name,checksum,applied_by,status,detail,scope)
                 VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
                 ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',detail=VALUES(detail),applied_at=NOW()`,
                [VERSION, 'Device alarm unified objects, thresholds, SOS links, MQTT dedupe', db.db, SHA,
                    JSON.stringify({ plan: plan.filter((p) => p.action !== 'EXISTS') })]
            );
        }

        console.log(JSON.stringify({
            mode: APPLY ? 'APPLY' : 'DRY_RUN',
            database: db.db,
            migration: VERSION,
            plan
        }, null, 2));
    } finally {
        await conn.end();
    }
}

main().catch((err) => {
    console.error('[migrate 83] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
