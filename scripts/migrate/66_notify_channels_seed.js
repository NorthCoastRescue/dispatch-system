/**
 * 迁移 66：补齐通知渠道行（internal / wecom / webhook / smtp）。
 * 只做幂等 INSERT，不改表结构、不覆盖已配置的开关。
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
const VERSION = '20261210-notify-channels';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

const CHANNELS = [
    { code: 'internal', name: '站内消息', kind: 'internal' },
    { code: 'wecom', name: '企业微信', kind: 'external' },
    { code: 'webhook', name: 'Webhook', kind: 'external' },
    { code: 'smtp', name: 'SMTP 邮件', kind: 'external' }
];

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
        for (const ch of CHANNELS) {
            const [rows] = await conn.query('SELECT id FROM notify_channels WHERE code = ? LIMIT 1', [ch.code]);
            plan.push({ code: ch.code, action: rows.length ? 'EXISTS' : 'INSERT' });
        }
        console.log(JSON.stringify({ mode: APPLY ? 'APPLY' : 'DRY_RUN', database: db.db, migration: VERSION, plan }, null, 2));
        if (!APPLY) return;
        let inserted = 0;
        for (let i = 0; i < CHANNELS.length; i += 1) {
            if (plan[i].action !== 'INSERT') continue;
            const ch = CHANNELS[i];
            await conn.query(
                'INSERT INTO notify_channels (code, name, kind, enabled) VALUES (?, ?, ?, 1)',
                [ch.code, ch.name, ch.kind]
            );
            inserted += 1;
        }
        await conn.query(
            `INSERT INTO schema_migrations
                (version,name,db_name,checksum,applied_by,status,detail,scope)
             VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
             ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',detail=VALUES(detail),applied_at=NOW()`,
            [VERSION, 'Notify channel seed', db.db, SHA, JSON.stringify({ plan })]
        );
        console.log(JSON.stringify({ status: 'APPLIED', inserted }, null, 2));
    } finally {
        await conn.end();
    }
}

main().catch((err) => { console.error('[migrate 66] 失败:', err && err.message ? err.message : err); process.exit(1); });
