/**
 * 组织结构：组织 → 分局 → 站点 → 单位 → 成员
 *
 * - 组织 = organizations（单组织主体）
 * - 分局 = branches
 * - 站点 = sites
 * - 单位 = agencies（上级为站点）
 * - 成员 = members
 *
 * 该模块被门户（组织管理）与库存（归属树）共同使用，
 * 因此把建表与回填放在共享层，避免任何一方假设另一方已启动过。
 */
'use strict';

const orgModel = require('./orgModel');

const DEFAULT_ORG_NAME = String(process.env.DEFAULT_ORG_NAME || '').trim() || 'AREON 先进应急响应与行动协同网络';
const DEFAULT_BRANCH_NAME = String(process.env.DEFAULT_BRANCH_NAME || '').trim() || '主分局';

let ensured = false;

async function columnExists(db, table, column) {
    const [rows] = await db.query(`SHOW COLUMNS FROM \`${table}\` LIKE ?`, [column]);
    return rows.length > 0;
}

async function addColumn(db, table, column, definition) {
    if (await columnExists(db, table, column)) return;
    await db.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
}

async function ensureOrganization(db) {
    await db.query(`CREATE TABLE IF NOT EXISTS organizations (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        name VARCHAR(128) NOT NULL,
        status ENUM('active','disabled') NOT NULL DEFAULT 'active',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_organization_name (name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='组织主体（单一 Organization）'`);
    const [rows] = await db.query('SELECT id FROM organizations ORDER BY id LIMIT 1');
    if (rows.length) return Number(rows[0].id);
    const [r] = await db.query('INSERT INTO organizations (name) VALUES (?)', [DEFAULT_ORG_NAME]);
    return Number(r.insertId);
}

async function ensureSites(db, organizationId) {
    await db.query(`CREATE TABLE IF NOT EXISTS sites (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        organization_id INT UNSIGNED NOT NULL,
        branch_id INT UNSIGNED NOT NULL,
        name VARCHAR(64) NOT NULL,
        sort_order INT NOT NULL DEFAULT 0,
        enabled TINYINT NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_site_branch_name (branch_id, name),
        KEY idx_site_org (organization_id),
        KEY idx_site_branch (branch_id),
        CONSTRAINT fk_site_org FOREIGN KEY (organization_id) REFERENCES organizations (id) ON DELETE RESTRICT,
        CONSTRAINT fk_site_branch FOREIGN KEY (branch_id) REFERENCES branches (id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='站点'`).catch(async (err) => {
        if (err && err.code === 'ER_FK_CANNOT_OPEN_PARENT') return;
        throw err;
    });
}

async function ensure(db) {
    if (require('./schemaContract').managed()) return true;
    if (!db) return false;
    if (ensured) return true;

    const organizationId = await ensureOrganization(db);

    await db.query(`CREATE TABLE IF NOT EXISTS branches (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        organization_id INT UNSIGNED NOT NULL,
        name VARCHAR(64) NOT NULL,
        sort_order INT NOT NULL DEFAULT 10,
        enabled TINYINT NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_branch_name (name),
        KEY idx_branch_org (organization_id),
        CONSTRAINT fk_branch_org FOREIGN KEY (organization_id) REFERENCES organizations (id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='分局'`);
    await addColumn(db, 'branches', 'organization_id', 'INT UNSIGNED NULL AFTER id');
    await db.query('UPDATE branches SET organization_id = ? WHERE organization_id IS NULL', [organizationId]);

    await ensureSites(db, organizationId);

    await db.query(`CREATE TABLE IF NOT EXISTS agencies (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        name VARCHAR(64) NOT NULL,
        sort_order INT NOT NULL DEFAULT 10,
        enabled TINYINT NOT NULL DEFAULT 1,
        site_id INT UNSIGNED NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_agency_name (name),
        KEY idx_agency_site (site_id),
        CONSTRAINT fk_agency_site FOREIGN KEY (site_id) REFERENCES sites (id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='单位 / Unit（上级为站点）'`);
    await addColumn(db, 'agencies', 'site_id', 'INT UNSIGNED NULL AFTER enabled');

    const [[cnt]] = await db.query('SELECT COUNT(*) n FROM branches');
    if (!Number(cnt.n)) {
        await db.query('INSERT INTO branches (organization_id, name, sort_order) VALUES (?, ?, 10)', [organizationId, DEFAULT_BRANCH_NAME]);
    }

    // 旧 Unit 迁移：按原分局归组创建承载 Site；没有 Unit 的分局不建空壳站点
    if (await columnExists(db, 'agencies', 'branch_id')) {
        const [units] = await db.query(
            `SELECT a.id, a.branch_id, b.name AS branch_name
               FROM agencies a JOIN branches b ON b.id = a.branch_id
              WHERE a.site_id IS NULL AND a.branch_id IS NOT NULL`);
        const siteByBranch = new Map();
        for (const u of units) {
            let siteId = siteByBranch.get(Number(u.branch_id));
            if (!siteId) {
                const siteName = String(u.branch_name || '') + '迁移站点';
                const [found] = await db.query(
                    'SELECT id FROM sites WHERE branch_id = ? AND name = ? LIMIT 1',
                    [u.branch_id, siteName]);
                if (found.length) siteId = Number(found[0].id);
                else {
                    const [r] = await db.query(
                        'INSERT INTO sites (organization_id, branch_id, name, sort_order) VALUES (?, ?, ?, 0)',
                        [organizationId, u.branch_id, siteName]);
                    siteId = Number(r.insertId);
                }
                siteByBranch.set(Number(u.branch_id), siteId);
            }
            await db.query('UPDATE agencies SET site_id = ? WHERE id = ?', [siteId, u.id]);
        }
    }

    // 成员归属字段、转隶历史与设备基础表随组织结构一起准备
    await orgModel.ensure(db);

    ensured = true;
    return true;
}

async function listBranches(db) {
    const [rows] = await db.query(
        `SELECT b.id, b.name, b.sort_order, b.enabled, b.organization_id,
                (SELECT COUNT(*) FROM sites s WHERE s.branch_id = b.id AND s.enabled = 1) AS site_count,
                (SELECT COUNT(*) FROM agencies a JOIN sites s2 ON s2.id = a.site_id
                  WHERE s2.branch_id = b.id AND a.enabled = 1) AS unit_count
           FROM branches b ORDER BY b.sort_order, b.name`);
    return rows;
}

module.exports = { DEFAULT_BRANCH_NAME, DEFAULT_ORG_NAME, ensure, listBranches };
