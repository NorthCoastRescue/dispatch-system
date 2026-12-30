/**
 * 迁移 82：RS232 现场客户端接入（独立客户端身份 + 串口实例 + 设备绑定）。
 *
 * - 新增 device_clients（客户端身份，独立于 devices 正式设备档案）；
 * - 新增 device_client_credentials（客户端 token 密文，复用 secretBox）；
 * - 新增 device_client_serial_instances（客户端上报的本地串口实例）；
 * - 扩展 device_serial_links：增加 client_id / instance_id / 运行统计 / 场景作业类型；
 *   旧服务端原生串口行 client_id/instance_id 为 NULL，保持兼容；
 * - 扩展 device_serial_logs：增加客户端/实例/序列/协议/测量采集时间用于追溯与去重；
 * - 新增 wbgt_risk_rules（按组织/场景/作业类型配置热应激阈值）并播种站内通知规则；
 * - 幂等；默认 dry-run；仅允许 areon_test apply（gb28181_safety 白名单）。
 *
 * 用法：
 *   node scripts/migrate/82_serial_client_access.js
 *   node scripts/migrate/82_serial_client_access.js --apply --confirm-db=areon_test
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
const VERSION = '20261228-serial-client-access';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

const NEW_TABLES = [
    {
        table: 'device_clients',
        sql: `CREATE TABLE IF NOT EXISTS \`device_clients\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`client_no\` varchar(64) NOT NULL COMMENT '客户端编号（独立身份，非设备编号）',
  \`name\` varchar(128) NOT NULL,
  \`os\` varchar(16) NOT NULL DEFAULT '' COMMENT 'windows/linux',
  \`client_version\` varchar(64) NOT NULL DEFAULT '',
  \`hostname\` varchar(128) NOT NULL DEFAULT '',
  \`machine_id\` varchar(128) NOT NULL DEFAULT '',
  \`branch_id\` int unsigned DEFAULT NULL COMMENT '所属组织（审核授权时分配）',
  \`site_id\` int unsigned DEFAULT NULL,
  \`agency_id\` int unsigned DEFAULT NULL,
  \`status\` varchar(16) NOT NULL DEFAULT 'pending' COMMENT 'pending/enabled/disabled',
  \`last_seen_at\` datetime DEFAULT NULL,
  \`last_ip\` varchar(64) DEFAULT NULL,
  \`last_error\` varchar(255) DEFAULT NULL,
  \`approved_by\` varchar(64) DEFAULT NULL,
  \`approved_at\` datetime DEFAULT NULL,
  \`disabled_at\` datetime DEFAULT NULL,
  \`created_by\` varchar(64) DEFAULT NULL,
  \`updated_by\` varchar(64) DEFAULT NULL,
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uk_device_client_no\` (\`client_no\`),
  KEY \`idx_device_client_org\` (\`branch_id\`,\`site_id\`,\`agency_id\`),
  KEY \`idx_device_client_status\` (\`status\`,\`last_seen_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='RS232 现场客户端（独立于正式设备档案）'`,
        columns: [
            'id', 'client_no', 'name', 'os', 'client_version', 'hostname', 'machine_id',
            'branch_id', 'site_id', 'agency_id', 'status', 'last_seen_at', 'last_ip', 'last_error',
            'approved_by', 'approved_at', 'disabled_at', 'created_by', 'updated_by', 'created_at', 'updated_at'
        ],
        indexes: ['uk_device_client_no', 'idx_device_client_org', 'idx_device_client_status']
    },
    {
        table: 'device_client_credentials',
        sql: `CREATE TABLE IF NOT EXISTS \`device_client_credentials\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`client_id\` bigint unsigned NOT NULL,
  \`credential_type\` varchar(32) NOT NULL DEFAULT 'token',
  \`secret_ciphertext\` text NOT NULL COMMENT 'secretBox 加密的客户端 token',
  \`version\` int unsigned NOT NULL DEFAULT '1',
  \`is_active\` tinyint NOT NULL DEFAULT '1',
  \`created_by\` varchar(64) DEFAULT NULL,
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`rotated_at\` datetime DEFAULT NULL,
  \`revoked_at\` datetime DEFAULT NULL,
  PRIMARY KEY (\`id\`),
  KEY \`idx_dcc_client_active\` (\`client_id\`,\`credential_type\`,\`is_active\`),
  CONSTRAINT \`fk_dcc_client\` FOREIGN KEY (\`client_id\`) REFERENCES \`device_clients\` (\`id\`)
    ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='RS232 现场客户端登录凭据（密文）'`,
        columns: [
            'id', 'client_id', 'credential_type', 'secret_ciphertext', 'version', 'is_active',
            'created_by', 'created_at', 'rotated_at', 'revoked_at'
        ],
        indexes: ['idx_dcc_client_active']
    },
    {
        table: 'device_client_serial_instances',
        sql: `CREATE TABLE IF NOT EXISTS \`device_client_serial_instances\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`client_id\` bigint unsigned NOT NULL,
  \`instance_id\` varchar(64) NOT NULL COMMENT '客户端本地串口实例标识',
  \`port_name\` varchar(128) NOT NULL,
  \`serial_params_json\` json NOT NULL,
  \`enabled\` tinyint NOT NULL DEFAULT '1',
  \`local_status\` varchar(32) NOT NULL DEFAULT 'unknown',
  \`last_error\` varchar(255) DEFAULT NULL,
  \`connected_at\` datetime DEFAULT NULL,
  \`reconnects\` int unsigned NOT NULL DEFAULT '0',
  \`frames_received\` bigint unsigned NOT NULL DEFAULT '0',
  \`bytes_received\` bigint unsigned NOT NULL DEFAULT '0',
  \`buffer_count\` int unsigned NOT NULL DEFAULT '0',
  \`last_data_at\` datetime DEFAULT NULL,
  \`last_reported_at\` datetime DEFAULT NULL,
  \`runtime_json\` json DEFAULT NULL,
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uk_client_instance\` (\`client_id\`,\`instance_id\`),
  KEY \`idx_client_instance_port\` (\`client_id\`,\`port_name\`),
  CONSTRAINT \`fk_csi_client\` FOREIGN KEY (\`client_id\`) REFERENCES \`device_clients\` (\`id\`)
    ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='客户端上报的本地串口实例（库存与最近运行态）'`,
        columns: [
            'id', 'client_id', 'instance_id', 'port_name', 'serial_params_json', 'enabled',
            'local_status', 'last_error', 'connected_at', 'reconnects', 'frames_received',
            'bytes_received', 'buffer_count', 'last_data_at', 'last_reported_at', 'runtime_json',
            'created_at', 'updated_at'
        ],
        indexes: ['uk_client_instance', 'idx_client_instance_port']
    },
    {
        table: 'wbgt_risk_rules',
        sql: `CREATE TABLE IF NOT EXISTS \`wbgt_risk_rules\` (
  \`id\` int unsigned NOT NULL AUTO_INCREMENT,
  \`branch_id\` int unsigned NOT NULL DEFAULT '0',
  \`site_id\` int unsigned NOT NULL DEFAULT '0',
  \`agency_id\` int unsigned NOT NULL DEFAULT '0',
  \`scene\` varchar(64) NOT NULL DEFAULT '' COMMENT '场景（空=不限）',
  \`job_type\` varchar(64) NOT NULL DEFAULT '' COMMENT '作业类型（空=不限）',
  \`low_max\` double NOT NULL,
  \`medium_max\` double NOT NULL,
  \`high_max\` double NOT NULL,
  \`very_high_max\` double NOT NULL,
  \`enabled\` tinyint NOT NULL DEFAULT '1',
  \`note\` varchar(255) DEFAULT NULL COMMENT '阈值依据说明',
  \`created_by\` varchar(64) DEFAULT NULL,
  \`updated_by\` varchar(64) DEFAULT NULL,
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  KEY \`idx_wbgt_rule_scope\` (\`branch_id\`,\`site_id\`,\`agency_id\`,\`scene\`,\`job_type\`,\`enabled\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='WBGT 热应激风险阈值规则（按组织/场景/作业类型）'`,
        columns: [
            'id', 'branch_id', 'site_id', 'agency_id', 'scene', 'job_type',
            'low_max', 'medium_max', 'high_max', 'very_high_max', 'enabled', 'note',
            'created_by', 'updated_by', 'created_at', 'updated_at'
        ],
        indexes: ['idx_wbgt_rule_scope']
    }
];

const ALTERS = {
    device_serial_links: {
        columns: [
            { name: 'client_id', ddl: '`client_id` bigint unsigned DEFAULT NULL COMMENT \'现场客户端 ID（NULL=服务端原生串口）\' AFTER `device_id`' },
            { name: 'instance_id', ddl: '`instance_id` varchar(64) DEFAULT NULL COMMENT \'客户端本地串口实例 ID\' AFTER `client_id`' },
            { name: 'last_data_at', ddl: '`last_data_at` datetime DEFAULT NULL COMMENT \'最近数据时间\' AFTER `last_seen_at`' },
            { name: 'runtime_json', ddl: '`runtime_json` json DEFAULT NULL COMMENT \'客户端上报的非敏感运行态\' AFTER `last_data_at`' },
            { name: 'scene', ddl: '`scene` varchar(64) NOT NULL DEFAULT \'\' COMMENT \'绑定场景（热应激规则匹配）\' AFTER `runtime_json`' },
            { name: 'job_type', ddl: '`job_type` varchar(64) NOT NULL DEFAULT \'\' COMMENT \'作业类型（热应激规则匹配）\' AFTER `scene`' }
        ],
        indexes: [
            {
                name: 'uk_serial_link_client_instance',
                ddl: 'ALTER TABLE `device_serial_links` ADD UNIQUE KEY `uk_serial_link_client_instance` (`client_id`,`instance_id`)'
            }
        ]
    },
    device_serial_logs: {
        columns: [
            { name: 'client_id', ddl: '`client_id` bigint unsigned DEFAULT NULL COMMENT \'现场客户端 ID（日志保留快照，不建外键）\' AFTER `device_no`' },
            { name: 'instance_id', ddl: '`instance_id` varchar(64) DEFAULT NULL AFTER `client_id`' },
            { name: 'sequence_id', ddl: '`sequence_id` varchar(64) DEFAULT NULL COMMENT \'客户端帧序列号（去重/补传确认）\' AFTER `port_name`' },
            { name: 'protocol_type', ddl: '`protocol_type` varchar(16) DEFAULT NULL COMMENT \'json/text/nmea/binary\' AFTER `direction`' },
            { name: 'measurement_at', ddl: '`measurement_at` datetime DEFAULT NULL COMMENT \'设备测量时间（上报值）\' AFTER `points_inserted`' },
            { name: 'collected_at', ddl: '`collected_at` datetime DEFAULT NULL COMMENT \'客户端采集时间（上报值）\' AFTER `measurement_at`' }
        ],
        indexes: [
            {
                name: 'idx_serial_log_client_time',
                ddl: 'ALTER TABLE `device_serial_logs` ADD KEY `idx_serial_log_client_time` (`client_id`,`created_at`)'
            },
            {
                name: 'idx_serial_log_dedup',
                ddl: 'ALTER TABLE `device_serial_logs` ADD KEY `idx_serial_log_dedup` (`client_id`,`instance_id`,`sequence_id`)'
            }
        ]
    }
};

const RULE = {
    module: 'device',
    event_key: 'device.wbgt.risk.triggered',
    severity_min: 'info',
    internal_enabled: 1,
    external_enabled: 0,
    channel_codes: '[]',
    recipient_rule: JSON.stringify({ permission: 'device.view' }),
    priority: 100,
    quiet_hours_respect: 1
};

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
        `SELECT 1 FROM information_schema.TABLES
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? LIMIT 1`,
        [table]
    );
    return rows.length > 0;
}

async function columnNames(conn, table) {
    const [rows] = await conn.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?`,
        [table]
    );
    return new Set(rows.map((r) => r.COLUMN_NAME));
}

async function indexNames(conn, table) {
    const [rows] = await conn.query(
        `SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?`,
        [table]
    );
    return new Set(rows.map((r) => r.INDEX_NAME));
}

async function main() {
    const c = cfg();
    const conn = await mysql.createConnection({
        host: c.host, port: c.port, user: c.user, password: c.password, database: c.database
    });
    try {
        const [[db]] = await conn.query('SELECT DATABASE() db');
        safety.assertTarget(db.db, APPLY, confirmDb);
        await safety.assertTables(conn, ['devices', 'device_serial_links', 'device_serial_logs', 'notify_rules']);

        const plan = [];
        for (const item of NEW_TABLES) {
            const existed = await tableExists(conn, item.table);
            plan.push({ table: item.table, type: 'table', action: existed ? 'EXISTS' : 'CREATE_TABLE' });
            if (APPLY && !existed) await conn.query(item.sql);
        }

        for (const [table, spec] of Object.entries(ALTERS)) {
            const cols = await columnNames(conn, table);
            for (const col of spec.columns) {
                const action = cols.has(col.name) ? 'EXISTS' : 'ADD_COLUMN';
                plan.push({ table, type: 'column', name: col.name, action });
                if (APPLY && action === 'ADD_COLUMN') {
                    await conn.query('ALTER TABLE `' + table + '` ADD COLUMN ' + col.ddl);
                }
            }
            const idxs = await indexNames(conn, table);
            for (const idx of spec.indexes) {
                const action = idxs.has(idx.name) ? 'EXISTS' : 'ADD_INDEX';
                plan.push({ table, type: 'index', name: idx.name, action });
                if (APPLY && action === 'ADD_INDEX') await conn.query(idx.ddl);
            }
        }

        const [ruleRows] = await conn.query(
            'SELECT id FROM notify_rules WHERE module=? AND event_key=? LIMIT 1',
            [RULE.module, RULE.event_key]
        );
        const hasRule = ruleRows.length > 0;
        plan.push({ type: 'rule', name: RULE.event_key, action: hasRule ? 'EXISTS' : 'ADD' });
        if (!hasRule && APPLY) {
            await conn.query(
                `INSERT INTO notify_rules
                    (module, event_key, severity_min, internal_enabled, external_enabled,
                     channel_codes, template_code, recipient_rule, priority, quiet_hours_respect, enabled)
                 VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 1)`,
                [RULE.module, RULE.event_key, RULE.severity_min, RULE.internal_enabled,
                    RULE.external_enabled, RULE.channel_codes, RULE.recipient_rule,
                    RULE.priority, RULE.quiet_hours_respect]
            );
        }

        if (APPLY) {
            for (const item of NEW_TABLES) {
                await safety.assertTables(conn, [item.table]);
                await safety.assertColumns(conn, item.table, item.columns);
                await safety.assertIndexes(conn, item.table, item.indexes);
            }
            for (const [table, spec] of Object.entries(ALTERS)) {
                await safety.assertColumns(conn, table, spec.columns.map((x) => x.name));
                await safety.assertIndexes(conn, table, spec.indexes.map((x) => x.name));
            }
            await conn.query(
                `INSERT INTO schema_migrations
                    (version,name,db_name,checksum,applied_by,status,detail,scope)
                 VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
                 ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',
                    detail=VALUES(detail),applied_at=NOW()`,
                [VERSION, 'RS232 serial clients, instances, binding, WBGT risk rules', db.db, SHA,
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
    console.error('[migrate 82] 失败:', err && err.message ? err.message : err);
    process.exit(1);
});
