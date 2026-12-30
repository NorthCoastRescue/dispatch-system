/** 迁移 58：旧 volunteer 设备绑定主体归一为 member，并回填组织。 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');

const APPLY = process.argv.includes('--apply');
const arg = process.argv.find((x) => x.startsWith('--confirm-db='));
const confirmDb = arg ? arg.slice('--confirm-db='.length) : '';
const VERSION = '20261204-rtls-legacy-subject';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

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
        const [legacy] = await conn.query(
            `SELECT COUNT(*) n
               FROM device_bindings b JOIN members m ON m.id=b.subject_id
              WHERE b.subject_type='volunteer'`
        );
        const [orphan] = await conn.query(
            `SELECT COUNT(*) n FROM device_bindings b
              WHERE b.subject_type='volunteer' AND NOT EXISTS (SELECT 1 FROM members m WHERE m.id=b.subject_id)`
        );
        console.log(JSON.stringify({
            mode: APPLY ? 'APPLY' : 'DRY_RUN',
            database: db.db,
            legacy_bindings: Number(legacy[0].n),
            unresolved_legacy_bindings: Number(orphan[0].n)
        }, null, 2));
        if (!applyReady(orphan[0].n)) return;
        if (!APPLY) return;

        await conn.beginTransaction();
        try {
            await conn.query('UPDATE device_bindings SET subject_type=\'member\' WHERE subject_type=\'volunteer\'');
            await conn.query(`
                UPDATE device_bindings b
                   JOIN members m ON b.subject_type='member' AND m.id=b.subject_id
                   LEFT JOIN agencies a ON a.id=m.agency_id
                   LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
                   SET b.branch_id=COALESCE(m.branch_id,s.branch_id)
                 WHERE b.branch_id IS NULL
            `);
            await conn.query(`
                UPDATE device_config d
                   JOIN device_bindings b ON b.device_id=d.device_id AND b.is_active=1 AND b.valid_to IS NULL
                   SET d.branch_id=b.branch_id
                 WHERE d.branch_id IS NULL
            `);
            await conn.query(`
                UPDATE positions_latest p JOIN device_config d ON d.device_id=p.device_id
                   SET p.branch_id=d.branch_id WHERE p.branch_id IS NULL
            `);
            await conn.query(`
                UPDATE positions_samples p JOIN device_config d ON d.device_id=p.device_id
                   SET p.branch_id=d.branch_id WHERE p.branch_id IS NULL
            `);
            await conn.commit();
        } catch (e) {
            await conn.rollback();
            throw e;
        }

        const [check] = await conn.query(
            "SELECT COUNT(*) n FROM device_bindings WHERE subject_type NOT IN ('member','unit')"
        );
        if (Number(check[0].n) !== 0) throw new Error('设备绑定主体仍有非法值');
        await conn.query(
            `INSERT INTO schema_migrations
                (version,name,db_name,checksum,applied_by,status,detail,scope)
             VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'rtls')
             ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',detail=VALUES(detail),applied_at=NOW()`,
            [VERSION, 'Normalize legacy volunteer device bindings', db.db, SHA,
                JSON.stringify({ normalized_bindings: Number(legacy[0].n), unresolved: 0 })]
        );
        console.log(JSON.stringify({ status: 'APPLIED', normalized_bindings: Number(legacy[0].n) }, null, 2));
    } finally {
        await conn.end();
    }
}

function applyReady(unresolved) {
    if (Number(unresolved) > 0) throw new Error('存在无法对应 Member 的 volunteer 绑定，禁止猜测处理');
    return true;
}

main().catch((e) => { console.error('MIGRATION_FAILED', e.code || '', e.message); process.exitCode = 1; });
