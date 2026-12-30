/**
 * 统一标记与室内结构：表结构准备（幂等，可重复执行）
 *
 * 坐标约定：
 * - 室外：map_markers.lat / lng（WGS84 经纬度）
 * - 室内：map_markers.building_id / floor_id / floor_plan_id + x / y（0~1 归一化，相对平面图）
 * 两套坐标互不复用，禁止把室内 x/y 当经纬度写入。
 */
'use strict';

let ready = null;

/** 预置分类（可在管理端扩展）；water/medical/hospital 为旧数据兼容分类 */
const CATEGORY_SEED = [
    ['aed', 'AED', 'aed', '#dc2626', 10],
    ['first_aid_kit', '急救箱', 'kit', '#0ea5e9', 20],
    ['medical_point', '医疗保障点', 'medical', '#16a34a', 30],
    ['alarm_device', '固定报警设备', 'alarm', '#f59e0b', 40],
    ['fire_equipment', '消防设备', 'fire', '#ea580c', 50],
    ['emergency_exit', '紧急出口', 'exit', '#15803d', 60],
    ['stairs', '楼梯', 'stairs', '#64748b', 70],
    ['elevator', '电梯', 'elevator', '#475569', 80],
    ['assembly_point', '集合点', 'flag', '#2563eb', 90],
    ['danger_area', '危险区域', 'danger', '#b91c1c', 100],
    ['command_center', '指挥中心', 'command', '#7c3aed', 110],
    ['custom', '自定义标记', 'pin', '#0056b3', 120],
    // 旧数据兼容
    ['water', '补给点', 'water', '#0284c7', 200],
    ['medical', '医疗点', 'medical', '#ef4444', 210],
    ['hospital', '转运医院', 'hospital', '#334155', 220]
];

const MARKER_COLUMNS = [
    ['branch_id', 'INT UNSIGNED NULL'],
    ['location_type', "VARCHAR(16) NOT NULL DEFAULT 'outdoor'"],
    ['building_id', 'VARCHAR(32) NULL'],
    ['floor_id', 'VARCHAR(32) NULL'],
    ['floor_plan_id', 'INT UNSIGNED NULL'],
    ['x', 'DOUBLE NULL'],
    ['y', 'DOUBLE NULL'],
    ['category', "VARCHAR(32) NOT NULL DEFAULT 'custom'"],
    ['icon', "VARCHAR(32) NOT NULL DEFAULT 'pin'"],
    ['description', 'VARCHAR(255) NULL'],
    ['enabled', 'TINYINT NOT NULL DEFAULT 1'],
    ['sort_order', 'INT NOT NULL DEFAULT 0'],
    ['zone_id', 'VARCHAR(32) NULL'],
    ['created_by', 'VARCHAR(64) NULL'],
    ['updated_by', 'VARCHAR(64) NULL'],
    ['created_at', 'DATETIME NULL'],
    ['updated_at', 'DATETIME NULL']
];

const MARKER_INDEXES = [
    ['idx_mm_location_type', 'location_type'],
    ['idx_mm_building_floor', 'building_id, floor_id'],
    ['idx_mm_category', 'category'],
    ['idx_mm_enabled', 'enabled'],
    ['idx_mm_zone', 'zone_id']
];

const BUILDING_COLUMNS = [
    ['branch_id', 'INT UNSIGNED NULL'],
    ['description', 'VARCHAR(500) NULL'],
    ['entrance_lat', 'DOUBLE NULL'],
    ['entrance_lng', 'DOUBLE NULL'],
    ['boundary_json', 'TEXT NULL'],
    ['icon', "VARCHAR(32) NOT NULL DEFAULT 'building'"]
];

const PLAN_COLUMNS = [
    ['file_type', "VARCHAR(16) NOT NULL DEFAULT 'image'"],
    ['version', 'INT NOT NULL DEFAULT 1'],
    ['uploaded_by', 'VARCHAR(64) NULL'],
    ['is_default', 'TINYINT NOT NULL DEFAULT 0']
];

/**
 * 避免 SHOW COLUMNS ... LIKE ? 在混合排序规则库上报
 * “Illegal mix of collations”：改为取回全部列后在 JS 侧比较。
 */
async function ensureColumn(db, table, name, ddl) {
    const [cols] = await db.query(`SHOW COLUMNS FROM ${table}`);
    const exists = cols.some((c) => String(c.Field || '').toLowerCase() === String(name).toLowerCase());
    if (!exists) {
        await db.query(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
    }
}

async function ensureIndex(db, table, indexName, columns) {
    const [idx] = await db.query(`SHOW INDEX FROM ${table}`);
    const exists = idx.some((r) => String(r.Key_name || '') === String(indexName));
    if (!exists) {
        await db.query(`ALTER TABLE ${table} ADD KEY ${indexName} (${columns})`);
    }
}

/** 旧库 lat/lng 是 NOT NULL，室内标记不写经纬度，需要改为可空 */
async function ensureNullableCoords(db) {
    const [cols] = await db.query(`SHOW COLUMNS FROM map_markers`);
    for (const name of ['lat', 'lng']) {
        const col = cols.find((c) => String(c.Field || '').toLowerCase() === name);
        if (col && String(col.Null).toUpperCase() === 'NO') {
            await db.query(`ALTER TABLE map_markers MODIFY COLUMN ${name} DOUBLE NULL`);
        }
    }
}

/** 旧库 type 是 enum('water','medical','hospital')，新分类（aed 等）写入会报错，需放宽为字符串 */
async function ensureMarkerTypeColumn(db) {
    const [cols] = await db.query('SHOW COLUMNS FROM map_markers');
    const col = cols.find((c) => String(c.Field || '').toLowerCase() === 'type');
    if (col && /^enum/i.test(String(col.Type || ''))) {
        await db.query("ALTER TABLE map_markers MODIFY COLUMN type VARCHAR(64) NOT NULL DEFAULT 'custom'");
    }
}

async function ensureTables(db) {
    // 兼容极端情况：库里还没有 map_markers 时先建基础表，再由下方补列
    await db.query(`
        CREATE TABLE IF NOT EXISTS map_markers (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            branch_id INT UNSIGNED NULL,
            name VARCHAR(128) NOT NULL,
            type VARCHAR(64) NULL,
            lat DOUBLE NULL,
            lng DOUBLE NULL,
            remark VARCHAR(255) NULL,
            PRIMARY KEY (id),
            KEY idx_map_markers_branch (branch_id),
            CONSTRAINT fk_map_markers_branch FOREIGN KEY (branch_id)
                REFERENCES branches (id) ON DELETE SET NULL ON UPDATE RESTRICT
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await db.query(`
        CREATE TABLE IF NOT EXISTS marker_categories (
            category_key VARCHAR(32) NOT NULL,
            label VARCHAR(64) NOT NULL,
            icon VARCHAR(32) NOT NULL DEFAULT 'pin',
            color VARCHAR(16) NOT NULL DEFAULT '#0056b3',
            sort_order INT NOT NULL DEFAULT 0,
            is_system TINYINT NOT NULL DEFAULT 1,
            enabled TINYINT NOT NULL DEFAULT 1,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (category_key)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
          COMMENT='地图标记分类'
    `);

    await db.query(`
        CREATE TABLE IF NOT EXISTS indoor_buildings (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            branch_id INT UNSIGNED NULL,
            code VARCHAR(32) NOT NULL COMMENT '建筑业务编号，如 BLD-0001',
            name VARCHAR(128) NOT NULL,
            address VARCHAR(255) NULL,
            lat DOUBLE NULL,
            lng DOUBLE NULL,
            enabled TINYINT NOT NULL DEFAULT 1,
            sort_order INT NOT NULL DEFAULT 0,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uk_indoor_building_code (code),
            KEY idx_indoor_buildings_branch (branch_id),
            CONSTRAINT fk_indoor_buildings_branch FOREIGN KEY (branch_id)
                REFERENCES branches (id) ON DELETE SET NULL ON UPDATE RESTRICT
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
          COMMENT='室内建筑'
    `);

    await db.query(`
        CREATE TABLE IF NOT EXISTS indoor_floors (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            branch_id INT UNSIGNED NULL,
            building_id INT UNSIGNED NOT NULL,
            code VARCHAR(32) NOT NULL COMMENT '楼层编号，如 F1 / B1',
            name VARCHAR(64) NOT NULL,
            level INT NOT NULL DEFAULT 1,
            sort_order INT NOT NULL DEFAULT 0,
            enabled TINYINT NOT NULL DEFAULT 1,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uk_indoor_floor_code (building_id, code),
            KEY idx_indoor_floor_building (building_id),
            KEY idx_indoor_floors_branch (branch_id),
            CONSTRAINT fk_indoor_floors_branch FOREIGN KEY (branch_id)
                REFERENCES branches (id) ON DELETE SET NULL ON UPDATE RESTRICT
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
          COMMENT='室内楼层'
    `);

    await db.query(`
        CREATE TABLE IF NOT EXISTS indoor_floor_plans (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            branch_id INT UNSIGNED NULL,
            floor_id INT UNSIGNED NOT NULL,
            name VARCHAR(128) NOT NULL DEFAULT '默认平面图',
            image_path VARCHAR(255) NOT NULL COMMENT '仅存文件名，目录固定',
            width INT NOT NULL,
            height INT NOT NULL,
            is_active TINYINT NOT NULL DEFAULT 1,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            KEY idx_indoor_plan_floor (floor_id),
            KEY idx_indoor_floor_plans_branch (branch_id),
            CONSTRAINT fk_indoor_floor_plans_branch FOREIGN KEY (branch_id)
                REFERENCES branches (id) ON DELETE SET NULL ON UPDATE RESTRICT
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
          COMMENT='室内楼层平面图'
    `);

    await db.query(`
        CREATE TABLE IF NOT EXISTS indoor_zones (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            branch_id INT UNSIGNED NULL,
            zone_id VARCHAR(32) NOT NULL COMMENT '区域业务编号，如 ZONE-0001',
            floor_id INT UNSIGNED NOT NULL,
            floor_plan_id INT UNSIGNED NULL,
            name VARCHAR(128) NOT NULL,
            zone_type VARCHAR(32) NOT NULL DEFAULT 'custom',
            polygon_json TEXT NOT NULL COMMENT '归一化坐标 [[x,y],...]，0~1',
            centroid_x DOUBLE NULL,
            centroid_y DOUBLE NULL,
            description VARCHAR(255) NULL,
            enabled TINYINT NOT NULL DEFAULT 1,
            created_by VARCHAR(64) NULL,
            updated_by VARCHAR(64) NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uk_zone_code (zone_id),
            KEY idx_zone_floor (floor_id),
            KEY idx_zone_plan (floor_plan_id),
            KEY idx_indoor_zones_branch (branch_id),
            CONSTRAINT fk_indoor_zones_branch FOREIGN KEY (branch_id)
                REFERENCES branches (id) ON DELETE SET NULL ON UPDATE RESTRICT
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
          COMMENT='室内区域（房间/走廊/医疗室等）'
    `);

    await db.query(`
        CREATE TABLE IF NOT EXISTS map_marker_logs (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            marker_id INT UNSIGNED NOT NULL,
            action VARCHAR(32) NOT NULL,
            actor_user_id INT NULL,
            actor_username VARCHAR(64) NULL,
            before_json MEDIUMTEXT NULL,
            after_json MEDIUMTEXT NULL,
            ip VARCHAR(64) NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            KEY idx_mml_marker (marker_id),
            KEY idx_mml_time (created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
          COMMENT='地图标记操作日志'
    `);
}

async function seedCategories(db) {
    for (const [key, label, icon, color, sort] of CATEGORY_SEED) {
        // 只补缺失分类，不覆盖管理员改过的名称/图标/颜色
        await db.query(
            `INSERT IGNORE INTO marker_categories (category_key, label, icon, color, sort_order, is_system, enabled)
             VALUES (?, ?, ?, ?, ?, 1, 1)`,
            [key, label, icon, color, sort]
        );
    }
}

/** 旧数据补齐：type -> category，并保持 type 与新分类一致 */
async function migrateLegacy(db) {
    await db.query(`
        UPDATE map_markers
           SET category = CASE type
                    WHEN 'water' THEN 'water'
                    WHEN 'medical' THEN 'medical'
                    WHEN 'hospital' THEN 'hospital'
                    ELSE 'custom'
                  END
         WHERE (category IS NULL OR category = '' OR category = 'custom')
           AND type IS NOT NULL AND type <> ''
    `);
    await db.query("UPDATE map_markers SET location_type = 'outdoor' WHERE location_type IS NULL OR location_type = ''");
    await db.query('UPDATE map_markers SET enabled = 1 WHERE enabled IS NULL');
    // 仅给历史数据补图标（历史行 created_by 为空），不覆盖管理员手工选择的图标
    // 逐分类更新，避免 map_markers 与 marker_categories 排序规则不一致时 JOIN 报错
    const [cats] = await db.query('SELECT category_key, icon FROM marker_categories');
    for (const cat of cats) {
        await db.query(
            "UPDATE map_markers SET icon = ? WHERE category = ? AND (icon IS NULL OR icon = '' OR (icon = 'pin' AND created_by IS NULL))",
            [cat.icon, cat.category_key]
        );
    }
    await db.query('UPDATE map_markers SET created_at = NOW() WHERE created_at IS NULL');
    await db.query('UPDATE map_markers SET updated_at = NOW() WHERE updated_at IS NULL');
}

/** 图纸：补文件类型、按楼层重排版本号、保证每层有默认图纸 */
async function migratePlans(db) {
    await db.query("UPDATE indoor_floor_plans SET file_type = 'image' WHERE file_type IS NULL OR file_type = ''");
    const [floors] = await db.query('SELECT DISTINCT floor_id FROM indoor_floor_plans');
    for (const row of floors) {
        const [plans] = await db.query(
            'SELECT id, version FROM indoor_floor_plans WHERE floor_id = ? ORDER BY id ASC',
            [row.floor_id]
        );
        let version = 0;
        for (const plan of plans) {
            version += 1;
            if (Number(plan.version) !== version) {
                await db.query('UPDATE indoor_floor_plans SET version = ? WHERE id = ?', [version, plan.id]);
            }
        }
    }
    const [missing] = await db.query(`
        SELECT f.floor_id FROM (SELECT DISTINCT floor_id FROM indoor_floor_plans) f
        LEFT JOIN (SELECT floor_id FROM indoor_floor_plans WHERE is_default = 1 GROUP BY floor_id) d
               ON d.floor_id = f.floor_id
        WHERE d.floor_id IS NULL
    `);
    for (const row of missing) {
        const [plans] = await db.query(
            'SELECT id FROM indoor_floor_plans WHERE floor_id = ? AND is_active = 1 ORDER BY id DESC LIMIT 1',
            [row.floor_id]
        );
        if (plans.length) {
            await db.query('UPDATE indoor_floor_plans SET is_default = 1 WHERE id = ?', [plans[0].id]);
        }
    }
}

async function ensure(db) {
    if (require('../../_shared/schemaContract').managed()) return true;
    if (ready) return ready;
    ready = (async () => {
        await ensureTables(db);
        for (const [name, ddl] of MARKER_COLUMNS) {
            await ensureColumn(db, 'map_markers', name, ddl);
        }
        for (const [indexName, columns] of MARKER_INDEXES) {
            await ensureIndex(db, 'map_markers', indexName, columns);
        }
        for (const [name, ddl] of BUILDING_COLUMNS) {
            await ensureColumn(db, 'indoor_buildings', name, ddl);
        }
        for (const [name, ddl] of PLAN_COLUMNS) {
            await ensureColumn(db, 'indoor_floor_plans', name, ddl);
        }
        for (const table of ['indoor_floors', 'indoor_zones', 'indoor_kml_files']) {
            await ensureColumn(db, table, 'branch_id', 'INT UNSIGNED NULL');
        }
        await ensureNullableCoords(db);
        await ensureMarkerTypeColumn(db);
        await seedCategories(db);
        await migrateLegacy(db);
        await migratePlans(db);
    })().catch((err) => {
        ready = null;
        throw err;
    });
    return ready;
}

module.exports = { ensure, CATEGORY_SEED };
