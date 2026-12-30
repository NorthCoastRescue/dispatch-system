/**
 * 迁移 54：生产数据库结构与完整性整改
 *
 * 默认 dry-run。生产执行必须同时提供：
 *   node scripts/migrate/54_production_integrity.js --apply \
 *     --confirm-db=beian \
 *     --backup-result="H:\\areon-db-backups\\...\\backup-result.json"
 *
 * 本迁移只做已经确认的增量结构、约束和数据修复，不删除业务表或历史日志。
 * 物理库名保持 beian；数据库命名切换必须在代码和服务配置可同时切换的维护窗口内单独执行。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');

const ROOT = path.join(__dirname, '..', '..');
const APPLY = process.argv.includes('--apply');
const confirmArg = process.argv.find((x) => x.startsWith('--confirm-db='));
const backupArg = process.argv.find((x) => x.startsWith('--backup-result='));
const confirmDb = confirmArg ? confirmArg.slice('--confirm-db='.length) : '';
const backupResultPath = backupArg ? backupArg.slice('--backup-result='.length) : '';
const VERSION = '20261204-production-integrity';
const SCRIPT_SHA256 = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

function ident(value) {
    return '`' + String(value).replace(/`/g, '``') + '`';
}

function sqlValue(value) {
    return value == null ? 'NULL' : mysql.escape(value);
}

function readConfig() {
    const rootEnv = dotenv.parse(fs.readFileSync(path.join(ROOT, '.env')));
    const portalPath = path.join(ROOT, 'apps', 'portal', '.env');
    const portalEnv = fs.existsSync(portalPath) ? dotenv.parse(fs.readFileSync(portalPath)) : {};
    const pick = (key, fallback) => rootEnv[key] || portalEnv[key] || process.env[key] || fallback;
    return {
        host: pick('DB_HOST', '127.0.0.1'),
        port: Number(pick('DB_PORT', '3306')) || 3306,
        user: pick('DB_USER', ''),
        password: pick('DB_PASSWORD', ''),
        database: pick('DB_NAME', '')
    };
}

function verifyBackup(file, database) {
    if (!file) throw new Error('生产迁移必须提供 --backup-result=<backup-result.json>');
    const abs = path.resolve(file);
    if (!fs.existsSync(abs)) throw new Error('备份结果文件不存在：' + abs);
    const result = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (result.table_count !== 72 || result.sql_table_count !== 72) {
        throw new Error('备份表数量不是 72，禁止执行迁移');
    }
    if (Number(result.errors || 0) !== 0 || result.has_end_marker !== true) {
        throw new Error('备份存在错误或缺少结束标记，禁止执行迁移');
    }
    const sqlPath = path.join(result.backup_dir, 'beian-full-backup.sql');
    if (!fs.existsSync(sqlPath)) throw new Error('备份 SQL 文件不存在：' + sqlPath);
    const actual = crypto.createHash('sha256').update(fs.readFileSync(sqlPath)).digest('hex');
    if (actual !== result.sha256) throw new Error('备份 SHA-256 不一致，禁止执行迁移');
    const manifestPath = path.join(result.backup_dir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) throw new Error('备份 manifest.json 不存在，禁止执行迁移');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.database !== database) throw new Error('备份数据库名与目标不一致，禁止执行迁移');
    if (manifest.restore_drill !== 'NOT_PERFORMED') {
        throw new Error('备份恢复状态异常；本流程要求明确记录 NOT_PERFORMED');
    }
    return { result, manifest, sqlPath, actualSha: actual, resultPath: abs };
}

async function columnInfo(conn, table, column) {
    const [rows] = await conn.query(
        `SELECT COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=? LIMIT 1`,
        [table, column]
    );
    return rows[0] || null;
}

async function indexExists(conn, table, index) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=? LIMIT 1`,
        [table, index]
    );
    return rows.length > 0;
}

async function constraintExists(conn, table, name) {
    const [rows] = await conn.query(
        `SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
          WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME=? LIMIT 1`,
        [table, name]
    );
    return rows.length > 0;
}

async function count(conn, sql, params = []) {
    const [rows] = await conn.query(sql, params);
    return Number(rows[0] && rows[0].n) || 0;
}

async function addColumn(conn, table, column, definition, after, actions) {
    if (await columnInfo(conn, table, column)) return;
    const ddl = `ALTER TABLE ${ident(table)} ADD COLUMN ${ident(column)} ${definition}` +
        (after ? ` AFTER ${ident(after)}` : '');
    actions.push(ddl);
    await conn.query(ddl);
}

async function addIndex(conn, table, name, columns, actions) {
    if (await indexExists(conn, table, name)) return;
    const ddl = `ALTER TABLE ${ident(table)} ADD INDEX ${ident(name)} (${columns})`;
    actions.push(ddl);
    await conn.query(ddl);
}

async function addUniqueIndex(conn, table, name, columns, actions) {
    if (await indexExists(conn, table, name)) return;
    const ddl = `ALTER TABLE ${ident(table)} ADD UNIQUE KEY ${ident(name)} (${columns})`;
    actions.push(ddl);
    await conn.query(ddl);
}

async function addForeignKey(conn, table, name, column, refTable, refColumn, onDelete, actions) {
    if (await constraintExists(conn, table, name)) return;
    const ddl = `ALTER TABLE ${ident(table)} ADD CONSTRAINT ${ident(name)}
        FOREIGN KEY (${ident(column)}) REFERENCES ${ident(refTable)} (${ident(refColumn)})
        ON DELETE ${onDelete} ON UPDATE RESTRICT`;
    actions.push(ddl);
    await conn.query(ddl);
}

async function addCheck(conn, table, name, expression, actions) {
    if (await constraintExists(conn, table, name)) return;
    const ddl = `ALTER TABLE ${ident(table)} ADD CONSTRAINT ${ident(name)} CHECK (${expression})`;
    actions.push(ddl);
    await conn.query(ddl);
}

async function setMigrationStatus(conn, status, detail) {
    await conn.query(
        `INSERT INTO schema_migrations
            (version,name,db_name,checksum,applied_by,status,detail,scope)
         VALUES (?,?,?,?,CURRENT_USER(),?,CAST(? AS JSON),'core')
         ON DUPLICATE KEY UPDATE
            checksum=VALUES(checksum), applied_by=VALUES(applied_by),
            status=VALUES(status), detail=VALUES(detail), applied_at=NOW()`,
        [VERSION, 'Production integrity and organization scope hardening', detail.database, SCRIPT_SHA256,
            status, JSON.stringify(detail)]
    );
}

async function inspect(conn) {
    const warnings = [];
    const current = await count(conn, 'SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE="BASE TABLE"');
    const fields = await count(conn, 'SELECT COUNT(*) n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()');
    const fkOrphans = {};
    const checks = {
        users_without_member: 'SELECT COUNT(*) n FROM users u LEFT JOIN members m ON m.id=u.member_id WHERE u.member_id IS NOT NULL AND m.id IS NULL',
        members_without_user: 'SELECT COUNT(*) n FROM members m LEFT JOIN users u ON u.member_id=m.id WHERE u.id IS NULL',
        duplicate_active_assignments: `SELECT COUNT(*) n FROM (
            SELECT event_id,COALESCE(user_id,0),COALESCE(member_id,0)
              FROM event_assignments
             WHERE is_active=1 AND status IN ('offered','accepted','en_route','arrived')
             GROUP BY event_id,COALESCE(user_id,0),COALESCE(member_id,0) HAVING COUNT(*)>1
        ) x`,
        qr_report_orphans: 'SELECT COUNT(*) n FROM qr_reports r LEFT JOIN qr_codes q ON q.id=r.qr_id WHERE r.qr_id IS NOT NULL AND q.id IS NULL',
        ended_but_active_assignments: "SELECT COUNT(*) n FROM event_assignments WHERE is_active=1 AND status IN ('completed','declined','cancelled')",
        expired_sessions: 'SELECT COUNT(*) n FROM sessions WHERE expires<=UNIX_TIMESTAMP()',
        expired_refresh_tokens: 'SELECT COUNT(*) n FROM auth_refresh_tokens WHERE exp<=UNIX_TIMESTAMP() OR revoked=1'
    };
    for (const [key, sql] of Object.entries(checks)) fkOrphans[key] = await count(conn, sql);
    if (fkOrphans.users_without_member) warnings.push('存在指向不存在 Member 的 User');
    if (fkOrphans.duplicate_active_assignments) warnings.push('存在重复有效事件指派');
    const [triggerRows] = await conn.query(
        `SELECT TRIGGER_NAME,ACTION_STATEMENT FROM information_schema.TRIGGERS
          WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN ('users','members') ORDER BY TRIGGER_NAME`
    );
    return {
        database: (await conn.query('SELECT DATABASE() db'))[0][0].db,
        version: (await conn.query('SELECT VERSION() v'))[0][0].v,
        tables: current,
        fields,
        data_checks: fkOrphans,
        triggers: triggerRows,
        warnings
    };
}

async function apply(conn, config, backup, preflight) {
    const actions = [];
    const dataChanges = [];
    const startedAt = new Date();

    try {
        // Schema migration ledger must hold SHA-256, not the old 32-char MD5.
        const checksumCol = await columnInfo(conn, 'schema_migrations', 'checksum');
        if (checksumCol && String(checksumCol.COLUMN_TYPE).toLowerCase() !== 'char(64)') {
            const ddl = 'ALTER TABLE `schema_migrations` MODIFY COLUMN `checksum` CHAR(64) NULL';
            actions.push(ddl);
            await conn.query(ddl);
        }

        await setMigrationStatus(conn, 'running', {
            database: config.database,
            backup_result: backup.resultPath,
            backup_sha256: backup.actualSha,
            restore_drill: 'NOT_PERFORMED',
            started_at: startedAt.toISOString()
        });

        // Migration 53: organization snapshots for audit and forms.
        for (const table of ['auth_login_logs', 'org_settings_logs', 'org_profile_logs', 'rms_event_logs', 'rms_status_logs', 'dispatch_message_logs']) {
            await addColumn(conn, table, 'branch_id', 'INT UNSIGNED NULL COMMENT \'事件/操作发生时所属分局快照\'', null, actions);
            await addColumn(conn, table, 'site_id', 'INT UNSIGNED NULL COMMENT \'事件/操作发生时所属站点快照\'', 'branch_id', actions);
            await addColumn(conn, table, 'agency_id', 'INT UNSIGNED NULL COMMENT \'事件/操作发生时所属单位快照\'', 'site_id', actions);
        }
        for (const [column, definition, after] of [
            ['branch_id', 'INT UNSIGNED NOT NULL DEFAULT 0 COMMENT \'0=全部分局\'', 'updated_by'],
            ['site_id', 'INT UNSIGNED NOT NULL DEFAULT 0 COMMENT \'0=全部站点\'', 'branch_id'],
            ['agency_id', 'INT UNSIGNED NOT NULL DEFAULT 0 COMMENT \'0=全部单位\'', 'site_id']
        ]) {
            await addColumn(conn, 'forms_templates', column, definition, after, actions);
        }
        await addColumn(conn, 'forms_submissions', 'site_id', 'INT UNSIGNED NOT NULL DEFAULT 0', 'branch_id', actions);

        // Target rule: User may exist without a Member. NULL remains valid under UNIQUE/FK.
        const userIdCol = await columnInfo(conn, 'users', 'member_id');
        if (userIdCol && userIdCol.IS_NULLABLE === 'NO') {
            const ddl = 'ALTER TABLE `users` MODIFY COLUMN `member_id` INT NULL COMMENT \'关联 members.id；纯系统账号允许为 NULL\'';
            actions.push(ddl);
            await conn.query(ddl);
        }

        const qrIdCol = await columnInfo(conn, 'qr_reports', 'qr_id');
        if (qrIdCol && qrIdCol.IS_NULLABLE === 'NO') {
            const ddl = 'ALTER TABLE `qr_reports` MODIFY COLUMN `qr_id` INT UNSIGNED NULL COMMENT \'来源二维码；二维码删除后保留上报并将此列置 NULL\'';
            actions.push(ddl);
            await conn.query(ddl);
        }

        // Explicit organization ownership for RTLS devices, maps, spaces and telemetry.
        // NULL means shared infrastructure or historical data with no defensible owner.
        const rtlsTables = [
            'device_bindings', 'device_config', 'positions_latest', 'positions_samples',
            'rtls_activities', 'rtls_activity_members', 'indoor_buildings', 'indoor_floors',
            'indoor_floor_plans', 'indoor_zones', 'map_markers', 'indoor_kml_files'
        ];
        for (const table of rtlsTables) {
            await addColumn(conn, table, 'branch_id', 'INT UNSIGNED NULL COMMENT \'所属分局；NULL=共享基础设施或历史归属未知\'', null, actions);
            await addIndex(conn, table, 'idx_' + table + '_branch', '`branch_id`', actions);
        }

        // Add organization snapshot backfills only from deterministic relationships.
        dataChanges.push(`UPDATE rms_event_logs l JOIN events e ON e.id=l.event_id
            SET l.branch_id=COALESCE(l.branch_id,e.branch_id),l.site_id=COALESCE(l.site_id,e.site_id),l.agency_id=COALESCE(l.agency_id,e.agency_id)
            WHERE l.branch_id IS NULL`);
        dataChanges.push(`UPDATE rms_status_logs l LEFT JOIN events e ON e.id=l.event_id
            LEFT JOIN users u ON u.id=l.target_user_id LEFT JOIN members m ON m.id=u.member_id
            LEFT JOIN agencies a ON a.id=m.agency_id LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
            SET l.branch_id=COALESCE(l.branch_id,e.branch_id,m.branch_id,s.branch_id),
                l.site_id=COALESCE(l.site_id,e.site_id,m.site_id,a.site_id),
                l.agency_id=COALESCE(l.agency_id,e.agency_id,m.agency_id,0)
            WHERE l.branch_id IS NULL`);
        dataChanges.push(`UPDATE dispatch_message_logs l LEFT JOIN users u ON u.id=l.recipient_user_id
            LEFT JOIN members m ON m.id=u.member_id LEFT JOIN agencies a ON a.id=m.agency_id
            LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
            SET l.branch_id=COALESCE(l.branch_id,m.branch_id,s.branch_id),
                l.site_id=COALESCE(l.site_id,m.site_id,a.site_id),
                l.agency_id=COALESCE(l.agency_id,m.agency_id,0)
            WHERE l.branch_id IS NULL`);
        dataChanges.push(`UPDATE org_profile_logs l LEFT JOIN members m ON m.id=l.member_id
            LEFT JOIN agencies a ON a.id=m.agency_id LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
            SET l.branch_id=COALESCE(l.branch_id,m.branch_id,s.branch_id),
                l.site_id=COALESCE(l.site_id,m.site_id,a.site_id),
                l.agency_id=COALESCE(l.agency_id,m.agency_id,0)
            WHERE l.branch_id IS NULL`);
        dataChanges.push(`UPDATE org_settings_logs l LEFT JOIN users u ON u.id=l.actor_user_id
            LEFT JOIN members m ON m.id=u.member_id LEFT JOIN agencies a ON a.id=m.agency_id
            LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
            SET l.branch_id=COALESCE(l.branch_id,m.branch_id,s.branch_id),
                l.site_id=COALESCE(l.site_id,m.site_id,a.site_id),
                l.agency_id=COALESCE(l.agency_id,m.agency_id,0)
            WHERE l.branch_id IS NULL`);
        dataChanges.push(`UPDATE forms_templates t LEFT JOIN users u ON u.id=t.created_by
            LEFT JOIN members m ON m.id=u.member_id LEFT JOIN agencies a ON a.id=m.agency_id
            LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
            SET t.branch_id=COALESCE(m.branch_id,s.branch_id,0),
                t.site_id=COALESCE(m.site_id,a.site_id,0),
                t.agency_id=COALESCE(m.agency_id,0)
            WHERE t.branch_id=0`);
        dataChanges.push(`UPDATE forms_submissions s LEFT JOIN agencies a ON a.id=s.agency_id
            SET s.site_id=CASE WHEN s.holder_type='site' THEN s.holder_id ELSE COALESCE(a.site_id,0) END
            WHERE s.site_id=0`);

        // RTLS ownership is derived only where a deterministic binding/parent exists.
        dataChanges.push(`UPDATE device_bindings b
            LEFT JOIN members m ON b.subject_type='member' AND m.id=b.subject_id
            LEFT JOIN agencies ua ON b.subject_type='unit' AND ua.id=b.subject_id
            LEFT JOIN sites ms ON ms.id=COALESCE(m.site_id,(SELECT a.site_id FROM agencies a WHERE a.id=m.agency_id))
            LEFT JOIN sites us ON us.id=ua.site_id
            SET b.branch_id=COALESCE(m.branch_id,ms.branch_id,us.branch_id)
            WHERE b.branch_id IS NULL`);
        dataChanges.push(`UPDATE device_config d LEFT JOIN device_bindings b
            ON b.device_id=d.device_id AND b.is_active=1 AND b.valid_to IS NULL
            SET d.branch_id=b.branch_id WHERE d.branch_id IS NULL`);
        dataChanges.push('UPDATE positions_latest p JOIN device_config d ON d.device_id=p.device_id SET p.branch_id=d.branch_id WHERE p.branch_id IS NULL');
        dataChanges.push('UPDATE positions_samples p JOIN device_config d ON d.device_id=p.device_id SET p.branch_id=d.branch_id WHERE p.branch_id IS NULL');
        dataChanges.push(`UPDATE indoor_floors f JOIN indoor_buildings b ON b.id=f.building_id
            SET f.branch_id=b.branch_id WHERE f.branch_id IS NULL AND b.branch_id IS NOT NULL`);
        dataChanges.push(`UPDATE indoor_floor_plans p JOIN indoor_floors f ON f.id=p.floor_id
            SET p.branch_id=f.branch_id WHERE p.branch_id IS NULL AND f.branch_id IS NOT NULL`);
        dataChanges.push(`UPDATE indoor_zones z JOIN indoor_floors f ON f.id=z.floor_id
            SET z.branch_id=f.branch_id WHERE z.branch_id IS NULL AND f.branch_id IS NOT NULL`);
        dataChanges.push(`UPDATE map_markers m JOIN indoor_buildings b ON b.code=m.building_id
            SET m.branch_id=b.branch_id WHERE m.branch_id IS NULL AND b.branch_id IS NOT NULL`);
        dataChanges.push(`UPDATE rtls_activity_members am JOIN rtls_activities a ON a.id=am.activity_id
            SET am.branch_id=a.branch_id WHERE am.branch_id IS NULL AND a.branch_id IS NOT NULL`);

        // Repair only semantically unambiguous historical inconsistencies.
        dataChanges.push("UPDATE event_assignments SET is_active=0,updated_at=NOW() WHERE is_active=1 AND status IN ('completed','declined','cancelled')");
        dataChanges.push("UPDATE qr_reports r LEFT JOIN qr_codes q ON q.id=r.qr_id SET r.qr_id=NULL WHERE r.qr_id IS NOT NULL AND q.id IS NULL");
        dataChanges.push('DELETE FROM sessions WHERE expires<=UNIX_TIMESTAMP()');
        dataChanges.push('DELETE FROM auth_refresh_tokens WHERE exp<=UNIX_TIMESTAMP() OR revoked=1');

        for (const sql of dataChanges) await conn.query(sql);

        // auth_login_logs is immutable during normal operation. Its historical organization
        // snapshot can only be backfilled inside this explicit migration window; recreate the
        // immutable UPDATE trigger immediately afterward.
        await conn.query('DROP TRIGGER IF EXISTS auth_login_logs_no_update');
        try {
            const [authResult] = await conn.query(`UPDATE auth_login_logs l LEFT JOIN users u ON u.id=l.user_id
                LEFT JOIN members m ON m.id=u.member_id LEFT JOIN agencies a ON a.id=m.agency_id
                LEFT JOIN sites s ON s.id=COALESCE(m.site_id,a.site_id)
                SET l.branch_id=COALESCE(l.branch_id,m.branch_id,s.branch_id),
                    l.site_id=COALESCE(l.site_id,m.site_id,a.site_id),
                    l.agency_id=COALESCE(l.agency_id,m.agency_id,0)
                WHERE l.branch_id IS NULL`);
            dataChanges.push(`auth_login_logs organization backfill (${authResult.affectedRows || 0} rows)`);
        } finally {
            await conn.query(`CREATE TRIGGER auth_login_logs_no_update
                BEFORE UPDATE ON auth_login_logs FOR EACH ROW
                BEGIN
                  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='auth_login_logs immutable';
                END`);
        }

        // Replace triggers with Dispatch variables while remaining compatible with the
        // still-running legacy service during the deployment window.
        await conn.query('DROP TRIGGER IF EXISTS trg_members_guard_insert');
        await conn.query('DROP TRIGGER IF EXISTS trg_members_guard_delete');
        await conn.query('DROP TRIGGER IF EXISTS trg_users_guard_delete');
        await conn.query('DROP TRIGGER IF EXISTS trg_users_guard_member_move');
        actions.push('Recreate Member/User integrity triggers');
        await conn.query(`CREATE TRIGGER trg_members_guard_insert BEFORE INSERT ON members
            FOR EACH ROW BEGIN
              IF COALESCE(@dispatch_member_insert_ok,@beian_member_insert_ok,0)<>1 THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='禁止独立创建 Member：必须通过 Member+User 事务创建';
              END IF;
            END`);
        await conn.query(`CREATE TRIGGER trg_members_guard_delete BEFORE DELETE ON members
            FOR EACH ROW BEGIN
              IF EXISTS(SELECT 1 FROM users WHERE member_id=OLD.id) THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Member 仍有关联账号，禁止单独删除';
              END IF;
            END`);
        await conn.query(`CREATE TRIGGER trg_users_guard_delete BEFORE DELETE ON users
            FOR EACH ROW BEGIN
              IF COALESCE(@dispatch_member_pair_delete,@beian_member_pair_delete,0)<>1 THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='禁止单独删除 User：必须走 Member+User 成对删除流程';
              END IF;
            END`);
        await conn.query(`CREATE TRIGGER trg_users_guard_member_move BEFORE UPDATE ON users
            FOR EACH ROW BEGIN
              IF OLD.member_id IS NOT NULL AND NEW.member_id IS NOT NULL AND NEW.member_id<>OLD.member_id THEN
                SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='禁止把既有账号改绑到其他 Member';
              END IF;
            END`);

        // Missing references and scope checks.
        await addForeignKey(conn, 'members', 'fk_member_site', 'site_id', 'sites', 'id', 'RESTRICT', actions);
        await addForeignKey(conn, 'auth_refresh_tokens', 'fk_auth_refresh_user', 'user_id', 'users', 'id', 'CASCADE', actions);
        await addForeignKey(conn, 'perm_user_roles', 'fk_pur_user', 'user_id', 'users', 'id', 'CASCADE', actions);
        await addForeignKey(conn, 'user_notifications', 'fk_notification_user', 'user_id', 'users', 'id', 'CASCADE', actions);
        await addForeignKey(conn, 'org_admin_scopes', 'fk_admin_scope_user', 'user_id', 'users', 'id', 'CASCADE', actions);
        for (const table of ['events', 'event_assignments', 'event_unit_dispatches']) {
            for (const [column, ref] of [['branch_id', 'branches'], ['site_id', 'sites'], ['agency_id', 'agencies']]) {
                if (await columnInfo(conn, table, column)) {
                    await addForeignKey(conn, table, `fk_${table}_${column}`, column, ref, 'id', 'RESTRICT', actions);
                }
            }
        }
        await addForeignKey(conn, 'event_tasks', 'fk_event_tasks_event', 'event_id', 'events', 'id', 'CASCADE', actions);
        await addForeignKey(conn, 'qr_reports', 'fk_qr_reports_code', 'qr_id', 'qr_codes', 'id', 'SET NULL', actions);
        for (const table of rtlsTables) {
            await addForeignKey(conn, table, `fk_${table}_branch`, 'branch_id', 'branches', 'id', 'SET NULL', actions);
        }

        // Forms relationships are safe because current submission subsystem is empty.
        await addForeignKey(conn, 'forms_template_versions', 'fk_forms_version_template', 'template_id', 'forms_templates', 'id', 'CASCADE', actions);
        await addForeignKey(conn, 'forms_submissions', 'fk_forms_submission_template', 'template_id', 'forms_templates', 'id', 'RESTRICT', actions);
        await addForeignKey(conn, 'forms_submission_versions', 'fk_forms_subversion_submission', 'submission_id', 'forms_submissions', 'id', 'CASCADE', actions);
        await addForeignKey(conn, 'forms_files', 'fk_forms_file_submission', 'submission_id', 'forms_submissions', 'id', 'CASCADE', actions);
        await addForeignKey(conn, 'forms_stock_items', 'fk_forms_stock_submission', 'submission_id', 'forms_submissions', 'id', 'CASCADE', actions);
        await addForeignKey(conn, 'forms_stock_items', 'fk_forms_stock_material', 'material_id', 'inv_materials', 'id', 'SET NULL', actions);

        await addCheck(conn, 'org_admin_scopes', 'chk_admin_scope',
            `(scope_type='branch' AND branch_id IS NOT NULL AND site_id IS NULL AND agency_id IS NULL)
             OR (scope_type='site' AND branch_id IS NOT NULL AND site_id IS NOT NULL AND agency_id IS NULL)
             OR (scope_type='agency' AND branch_id IS NOT NULL AND site_id IS NOT NULL AND agency_id IS NOT NULL)`,
            actions);
        await addCheck(conn, 'inv_stock', 'chk_inv_stock_nonnegative', 'required_qty>=0 AND actual_qty>=0', actions);
        await addCheck(conn, 'inv_movements', 'chk_inv_movement_math', 'after_qty=before_qty+qty', actions);

        await addUniqueIndex(conn, 'event_tasks', 'uk_event_task_no', '`event_id`,`task_no`', actions);
        await addUniqueIndex(conn, 'inv_stock', 'uk_inv_stock_holder_item', '`holder_type`,`holder_id`,`name`,`unit`', actions);

        const after = await inspect(conn);
        await setMigrationStatus(conn, 'applied', {
            database: config.database,
            backup_result: backup.resultPath,
            backup_sha256: backup.actualSha,
            restore_drill: 'NOT_PERFORMED',
            started_at: startedAt.toISOString(),
            completed_at: new Date().toISOString(),
            actions,
            data_updates: dataChanges.length,
            before: preflight,
            after
        });
        return { actions, dataChanges, after };
    } catch (err) {
        await setMigrationStatus(conn, 'failed', {
            database: config.database,
            backup_result: backup.resultPath,
            backup_sha256: backup.actualSha,
            restore_drill: 'NOT_PERFORMED',
            failed_at: new Date().toISOString(),
            error: String(err && err.message || err).slice(0, 2000),
            error_code: err && err.code || null,
            last_action: actions.length ? actions[actions.length - 1] : null,
            completed_actions: actions
        }).catch(() => {});
        throw err;
    }
}

async function main() {
    const config = readConfig();
    if (!config.user) throw new Error('缺少 DB_USER');
    const backup = verifyBackup(backupResultPath, config.database);
    const conn = await mysql.createConnection({
        host: config.host, port: config.port, user: config.user,
        password: config.password, database: config.database,
        charset: 'utf8mb4', multipleStatements: false
    });
    try {
        const current = await inspect(conn);
        if (APPLY && confirmDb !== current.database) {
            throw new Error(`执行迁移必须提供 --confirm-db=${current.database}`);
        }
        console.log(JSON.stringify({
            mode: APPLY ? 'APPLY' : 'DRY_RUN',
            target: `${config.host}:${config.port}/${current.database}`,
            mysql_version: current.version,
            tables: current.tables,
            fields: current.fields,
            data_checks: current.data_checks,
            backup_dir: backup.result.backup_dir,
            backup_sha256: backup.actualSha,
            restore_drill: 'NOT_PERFORMED'
        }, null, 2));
        if (!APPLY) {
            console.log('[dry-run] 未修改数据库。');
            return;
        }
        const result = await apply(conn, config, backup, current);
        console.log(JSON.stringify({
            status: result.after ? 'APPLIED' : 'UNKNOWN',
            actions: result.actions,
            data_updates: result.dataChanges.length,
            after: result.after
        }, null, 2));
    } finally {
        await conn.end();
    }
}

main().catch((err) => {
    console.error('MIGRATION_FAILED', err && err.code ? err.code : '', err && err.message ? err.message : err);
    process.exitCode = 1;
});
