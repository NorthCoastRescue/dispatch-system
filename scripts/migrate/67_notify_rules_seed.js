/**
 * 迁移 67：通知规则默认版本（dispatch 模块）。
 * 只做幂等 INSERT：同一 module + event_key 已存在则跳过，不覆盖管理员改过的规则。
 * 默认规则与切换新引擎前的旧行为一致：只发站内消息，外部渠道需管理员在页面上显式勾选。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');

const APPLY = process.argv.includes('--apply');
const arg = process.argv.find((x) => x.startsWith('--confirm-db='));
const confirmDb = arg ? arg.slice('--confirm-db='.length) : '';
const VERSION = '20261211-notify-rules-seed';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

// 通知对象：指派/消息类发给被指派队员，其余发给事件范围内有调度台权限的人
const DIRECT = /^dispatch\.(assignment|message)\./;
const EVENT_KEYS = [
    'dispatch.event.created',
    'dispatch.event.updated',
    'dispatch.event.completed',
    'dispatch.event.reopened',
    'dispatch.assignment.offered',
    'dispatch.assignment.cancelled',
    'dispatch.assignment.accepted',
    'dispatch.assignment.declined',
    'dispatch.assignment.arrived',
    'dispatch.emergency.triggered',
    'dispatch.emergency.cancelled',
    'dispatch.message.unicast',
    'dispatch.message.broadcast'
];

function ruleOf(eventKey) {
    return {
        eventKey,
        internal: 1,
        external: 0,
        channels: [],
        permission: DIRECT.test(eventKey) ? 'dispatch.terminal.use' : 'dispatch.view',
        // 紧急报警不受免打扰时段限制
        quietHours: eventKey.indexOf('emergency') === -1 ? 1 : 0
    };
}

function cfg() {
    const e = dotenv.parse(fs.readFileSync(path.join(__dirname, '..', '..', '.env')));
    return {
        host: e.DB_HOST, port: Number(e.DB_PORT || 3306),
        user: e.MIGRATE_DB_USER || e.DB_USER,
        password: e.MIGRATE_DB_PASSWORD || e.DB_PASSWORD,
        database: e.DB_NAME
    };
}

async function main() {
    const c = cfg();
    const conn = await mysql.createConnection({ host: c.host, port: c.port, user: c.user, password: c.password, database: c.database });
    try {
        const [[db]] = await conn.query('SELECT DATABASE() db');
        if (APPLY && confirmDb !== db.db) throw new Error('必须提供 --confirm-db=' + db.db);
        const plan = [];
        for (const eventKey of EVENT_KEYS) {
            const [rows] = await conn.query(
                "SELECT id FROM notify_rules WHERE module = 'dispatch' AND event_key = ? LIMIT 1",
                [eventKey]
            );
            plan.push({ eventKey, action: rows.length ? 'EXISTS' : 'INSERT' });
        }
        console.log(JSON.stringify({ mode: APPLY ? 'APPLY' : 'DRY_RUN', database: db.db, migration: VERSION, plan }, null, 2));
        if (!APPLY) return;
        let inserted = 0;
        for (const item of plan) {
            if (item.action !== 'INSERT') continue;
            const r = ruleOf(item.eventKey);
            await conn.query(
                `INSERT INTO notify_rules
                   (module, event_key, severity_min, internal_enabled, external_enabled, channel_codes,
                    template_code, recipient_rule, priority, quiet_hours_respect, enabled)
                 VALUES ('dispatch', ?, 'info', ?, ?, CAST(? AS JSON), NULL, CAST(? AS JSON), 100, ?, 1)`,
                [r.eventKey, r.internal, r.external, JSON.stringify(r.channels),
                    JSON.stringify({ permission: r.permission }), r.quietHours]
            );
            inserted += 1;
        }
        await conn.query(
            `INSERT INTO schema_migrations
                (version,name,db_name,checksum,applied_by,status,detail,scope)
             VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
             ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',detail=VALUES(detail),applied_at=NOW()`,
            [VERSION, 'Notify rule seed', db.db, SHA, JSON.stringify({ plan })]
        );
        console.log(JSON.stringify({ status: 'APPLIED', inserted }, null, 2));
    } finally {
        await conn.end();
    }
}

main().catch((err) => { console.error('[migrate 67] 失败:', err && err.message ? err.message : err); process.exit(1); });
