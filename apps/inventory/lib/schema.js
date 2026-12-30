/**
 * 库存与装备：归属与物资（幂等建表）
 *
 * 归属统一用 (holder_type, holder_id)：
 *   branch = branches.id（分局）/ site = sites.id（站点）/ agency = agencies.id（单位）/
 *   member = members.id（成员）/ kit = inv_kits.id（装备包）。
 */
'use strict';

const orgStructure = require('../../_shared/orgStructure');

const TABLES = {
    kits: `CREATE TABLE IF NOT EXISTS inv_kits (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        name VARCHAR(128) NOT NULL,
        code VARCHAR(64) NULL,
        holder_type ENUM('branch','site','agency','member') NOT NULL,
        holder_id INT UNSIGNED NOT NULL,
        note VARCHAR(255) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_kit_code (code),
        KEY idx_kit_holder (holder_type, holder_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='装备包'`,

    stock: `CREATE TABLE IF NOT EXISTS inv_stock (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        holder_type ENUM('branch','site','agency','member','kit') NOT NULL,
        holder_id INT UNSIGNED NOT NULL,
        material_id INT UNSIGNED NULL,
        name VARCHAR(128) NOT NULL,
        unit VARCHAR(32) NOT NULL DEFAULT '个',
        required_qty INT NOT NULL DEFAULT 0,
        actual_qty INT NOT NULL DEFAULT 0,
        expiry_date DATE NULL,
        note VARCHAR(255) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_stock_holder (holder_type, holder_id),
        KEY idx_stock_expiry (expiry_date),
        KEY idx_stock_material (material_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='耗材：应备/实备/有效期'`,

    materials: `CREATE TABLE IF NOT EXISTS inv_materials (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        name VARCHAR(128) NOT NULL,
        spec VARCHAR(128) NULL,
        unit VARCHAR(32) NOT NULL DEFAULT '个',
        category VARCHAR(64) NULL,
        enabled TINYINT NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_material_name_spec (name, spec),
        KEY idx_material_enabled (enabled)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='物资主数据'`,

    movements: `CREATE TABLE IF NOT EXISTS inv_movements (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        kind ENUM('consume','return','adjust','move') NOT NULL,
        material_id INT UNSIGNED NULL,
        stock_id INT UNSIGNED NULL,
        holder_type ENUM('branch','site','agency','member','kit') NOT NULL,
        holder_id INT UNSIGNED NOT NULL,
        name VARCHAR(128) NOT NULL,
        unit VARCHAR(32) NOT NULL DEFAULT '个',
        qty INT NOT NULL,
        before_qty INT NOT NULL,
        after_qty INT NOT NULL,
        source_type VARCHAR(32) NULL,
        source_id BIGINT NULL,
        reason VARCHAR(255) NULL,
        actor_user_id INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_move_holder (holder_type, holder_id, id),
        KEY idx_move_source (source_type, source_id),
        KEY idx_move_material (material_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='库存流水：表单消耗/返还/纠正'`,

    categories: `CREATE TABLE IF NOT EXISTS inv_categories (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        holder_type ENUM('branch','site','agency','member','kit') NOT NULL,
        holder_id INT UNSIGNED NOT NULL,
        kind ENUM('stock','asset','kit') NOT NULL,
        name VARCHAR(64) NOT NULL,
        sort_order INT NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_category (holder_type, holder_id, kind, name),
        KEY idx_category_holder (holder_type, holder_id, kind)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='库存分类（按归属与物资类型）'`,

    assets: `CREATE TABLE IF NOT EXISTS inv_assets (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        holder_type ENUM('branch','site','agency','member','kit') NOT NULL,
        holder_id INT UNSIGNED NOT NULL,
        name VARCHAR(128) NOT NULL,
        serial_no VARCHAR(128) NULL,
        status ENUM('normal','damaged','repair') NOT NULL DEFAULT 'normal',
        note VARCHAR(255) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_asset_serial (serial_no),
        KEY idx_asset_holder (holder_type, holder_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='固定装备：名称/序列号/状态'`
};

let ensured = false;

async function ensure(db) {
    if (require('../../_shared/schemaContract').managed()) return true;
    if (!db || ensured) return;
    await orgStructure.ensure(db);
    for (const sql of Object.values(TABLES)) {
        await db.query(sql);
    }
    // 兼容已存在的 inv_stock：补物资主数据关联列
    try {
        await db.query('ALTER TABLE inv_stock ADD COLUMN material_id INT UNSIGNED NULL');
    } catch (err) {
        if (!err || err.code !== 'ER_DUP_FIELDNAME') throw err;
    }
    for (const sql of [
        'ALTER TABLE inv_stock ADD COLUMN category_id INT UNSIGNED NULL',
        'ALTER TABLE inv_assets ADD COLUMN category_id INT UNSIGNED NULL',
        'ALTER TABLE inv_kits ADD COLUMN category_id INT UNSIGNED NULL'
    ]) {
        try { await db.query(sql); } catch (err) {
            if (!err || err.code !== 'ER_DUP_FIELDNAME') throw err;
        }
    }
    // 已存在的表升级枚举：新增站点归属与「move」流水类型（幂等，失败不阻断启动）
    for (const sql of [
        "ALTER TABLE inv_kits MODIFY COLUMN holder_type ENUM('branch','site','agency','member') NOT NULL",
        "ALTER TABLE inv_stock MODIFY COLUMN holder_type ENUM('branch','site','agency','member','kit') NOT NULL",
        "ALTER TABLE inv_assets MODIFY COLUMN holder_type ENUM('branch','site','agency','member','kit') NOT NULL",
        "ALTER TABLE inv_categories MODIFY COLUMN holder_type ENUM('branch','site','agency','member','kit') NOT NULL",
        "ALTER TABLE inv_movements MODIFY COLUMN holder_type ENUM('branch','site','agency','member','kit') NOT NULL",
        "ALTER TABLE inv_movements MODIFY COLUMN kind ENUM('consume','return','adjust','move') NOT NULL"
    ]) {
        try { await db.query(sql); } catch (err) {
            console.error('[inventory] 枚举升级跳过:', err && err.message);
        }
    }
    // 已存在的 inv_stock 可能缺物资索引（CREATE TABLE IF NOT EXISTS 不会补）
    try {
        await db.query('ALTER TABLE inv_stock ADD KEY idx_stock_material (material_id)');
    } catch (err) {
        if (!err || err.code !== 'ER_DUP_KEYNAME') throw err;
    }
    ensured = true;
}

module.exports = { ensure, TABLES };
