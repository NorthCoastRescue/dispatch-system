/** 迁移 57：统一历史外键名称，便于精确 schema diff。 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');

const APPLY = process.argv.includes('--apply');
const arg = process.argv.find((x) => x.startsWith('--confirm-db='));
const confirmDb = arg ? arg.slice('--confirm-db='.length) : '';
const VERSION = '20261204-constraint-names';
const SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

function cfg() {
    const e = dotenv.parse(fs.readFileSync(path.join(__dirname, '..', '..', '.env')));
    return { host: e.DB_HOST, port: Number(e.DB_PORT || 3306), user: e.MIGRATE_DB_USER || e.DB_USER, password: e.MIGRATE_DB_PASSWORD || e.DB_PASSWORD, database: e.DB_NAME };
}

async function main() {
    const c = cfg();
    const conn = await mysql.createConnection({ host: c.host, port: c.port, user: c.user, password: c.password, database: c.database });
    try {
        const [[row]] = await conn.query('SELECT DATABASE() db');
        if (APPLY && confirmDb !== row.db) throw new Error('必须提供 --confirm-db=' + row.db);
        const changes = [];
        const [fks] = await conn.query(
            `SELECT k.TABLE_NAME,k.CONSTRAINT_NAME,k.COLUMN_NAME,r.DELETE_RULE
               FROM information_schema.KEY_COLUMN_USAGE k
               JOIN information_schema.REFERENTIAL_CONSTRAINTS r
                 ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME
              WHERE k.CONSTRAINT_SCHEMA=DATABASE()
                AND ((k.TABLE_NAME='certs_external' AND k.CONSTRAINT_NAME='certs_external_ibfk_1')
                  OR (k.TABLE_NAME='certs_internal' AND k.CONSTRAINT_NAME='certs_internal_ibfk_1'))`
        );
        for (const fk of fks) {
            const target = fk.TABLE_NAME === 'certs_external' ? 'fk_certs_external_member' : 'fk_certs_internal_member';
            changes.push({ table: fk.TABLE_NAME, from: fk.CONSTRAINT_NAME, to: target });
        }
        console.log(JSON.stringify({ mode: APPLY ? 'APPLY' : 'DRY_RUN', database: row.db, changes }, null, 2));
        if (!APPLY) return;
        for (const ch of changes) {
            await conn.query('ALTER TABLE `' + ch.table + '` DROP FOREIGN KEY `' + ch.from + '`');
            await conn.query(
                'ALTER TABLE `' + ch.table + '` ADD CONSTRAINT `' + ch.to +
                '` FOREIGN KEY (`member_id`) REFERENCES `members` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT'
            );
        }
        await conn.query(
            `INSERT INTO schema_migrations
                (version,name,db_name,checksum,applied_by,status,detail,scope)
             VALUES (?,?,?,?,CURRENT_USER(),'applied',CAST(? AS JSON),'core')
             ON DUPLICATE KEY UPDATE checksum=VALUES(checksum),status='applied',detail=VALUES(detail),applied_at=NOW()`,
            [VERSION, 'Normalize certificate foreign-key names', row.db, SHA, JSON.stringify({ changes })]
        );
        console.log(JSON.stringify({ status: 'APPLIED', changes }, null, 2));
    } finally {
        await conn.end();
    }
}
main().catch((e) => { console.error('MIGRATION_FAILED', e.code || '', e.message); process.exitCode = 1; });
