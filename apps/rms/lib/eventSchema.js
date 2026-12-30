/**
 * 事件扩展字段（阶段六）
 *
 * 目的：
 * - 每个事件有可读且唯一的事件编号（NEMSIS eCad.09：YYYYMMDDHHMMSS-NNNNNN）；
 * - 记录上报来源、二维码 / 位置 ID、室内外坐标快照；
 * - 记录确认人/时间与疑似重复关联，便于审计与人工合并。
 *
 * 幂等迁移：仅补列 / 补索引 / 回填历史数据，不删除任何字段。
 */
'use strict';

let ready = null;

const EVENT_COLUMNS = [
    ['event_no', 'VARCHAR(32) NULL COMMENT \'事件编号（eCad.09）：YYYYMMDDHHMMSS-NNNNNN\''],
    ['source', "VARCHAR(24) NOT NULL DEFAULT 'dispatch' COMMENT 'dispatch / public / qr'"],
    ['qr_id', 'INT UNSIGNED NULL'],
    ['report_no', 'VARCHAR(32) NULL COMMENT \'二维码上报编号\''],
    ['location_type', "VARCHAR(16) NULL COMMENT 'outdoor / indoor'"],
    ['latitude', 'DOUBLE NULL'],
    ['longitude', 'DOUBLE NULL'],
    ['building_id', 'VARCHAR(32) NULL'],
    ['floor_id', 'VARCHAR(32) NULL'],
    ['floor_plan_id', 'INT UNSIGNED NULL'],
    ['x', 'DOUBLE NULL'],
    ['y', 'DOUBLE NULL'],
    ['zone_id', 'VARCHAR(32) NULL'],
    ['location_label', 'VARCHAR(255) NULL'],
    ['reported_at', 'DATETIME NULL COMMENT \'上报时间（二维码提交时间）\''],
    ['confirmed_at', 'DATETIME NULL'],
    ['confirmed_by', 'VARCHAR(64) NULL'],
    ['duplicate_of_event_id', 'INT UNSIGNED NULL COMMENT \'疑似重复 / 已关联的目标事件\''],
    ['merged_at', 'DATETIME NULL']
];

const EVENT_INDEXES = [
    ['uk_events_event_no', 'event_no', true],
    ['idx_events_qr', 'qr_id', false],
    ['idx_events_duplicate_of', 'duplicate_of_event_id', false],
    ['idx_events_reported_at', 'reported_at', false]
];

function pad(n, width) {
    return String(n).padStart(width, '0');
}

function dayStamp(d) {
    return '' + d.getFullYear() + pad(d.getMonth() + 1, 2) + pad(d.getDate(), 2)
        + pad(d.getHours(), 2) + pad(d.getMinutes(), 2) + pad(d.getSeconds(), 2);
}

/** eCad.09：YYYYMMDDHHMMSS-NNNNNN（6 位当天顺序流水号） */
function eventNoFor(seq, date) {
    const d = date ? new Date(date) : new Date();
    return dayStamp(d) + '-' + pad(seq, 6);
}

/** 同一天已有编号中的最大流水号 */
async function maxSeqOfDay(db, date) {
    const d = date ? new Date(date) : new Date();
    const day = '' + d.getFullYear() + pad(d.getMonth() + 1, 2) + pad(d.getDate(), 2);
    const [rows] = await db.query(
        'SELECT COALESCE(MAX(CAST(SUBSTRING_INDEX(event_no, \'-\', -1) AS UNSIGNED)), 0) AS n FROM events WHERE event_no LIKE ?',
        [day + '%']
    );
    return Number((rows[0] && rows[0].n) || 0);
}

/**
 * 避免 SHOW COLUMNS ... LIKE ? 在混合排序规则库上报
 * “Illegal mix of collations”：改为取回全部列后在 JS 侧比较。
 */
async function ensureColumn(db, name, ddl) {
    const [cols] = await db.query('SHOW COLUMNS FROM events');
    const exists = cols.some((c) => String(c.Field || '').toLowerCase() === String(name).toLowerCase());
    if (!exists) {
        await db.query(`ALTER TABLE events ADD COLUMN ${name} ${ddl}`);
    }
}

async function ensureIndex(db, name, columns, unique) {
    const [idx] = await db.query('SHOW INDEX FROM events');
    const exists = idx.some((r) => String(r.Key_name || '') === String(name));
    if (!exists) {
        await db.query(`ALTER TABLE events ADD ${unique ? 'UNIQUE ' : ''}KEY ${name} (${columns})`);
    }
}

/** 为单个事件补齐编号（新事件写入后调用） */
async function assignEventNo(db, id, date) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const seq = (await maxSeqOfDay(db, date)) + 1;
        const no = eventNoFor(seq, date);
        try {
            await db.query(
                'UPDATE events SET event_no = ?, reported_at = COALESCE(reported_at, created_at) WHERE id = ? AND (event_no IS NULL OR event_no = \'\')',
                [no, id]
            );
            return no;
        } catch (err) {
            if (!err || err.code !== 'ER_DUP_ENTRY') throw err;
        }
    }
    throw new Error('事件编号生成失败：当天流水号冲突');
}

async function ensure(db) {
    if (require('../../_shared/schemaContract').managed()) return true;
    if (ready) return ready;
    ready = (async () => {
        for (const [name, ddl] of EVENT_COLUMNS) {
            await ensureColumn(db, name, ddl);
        }
        for (const [name, columns, unique] of EVENT_INDEXES) {
            await ensureIndex(db, name, columns, unique);
        }
        // 历史事件补编号（按创建日期生成当天流水号）
        const [pending] = await db.query(
            "SELECT id, COALESCE(created_at, NOW()) AS ts FROM events WHERE event_no IS NULL OR event_no = '' ORDER BY id LIMIT 5000"
        );
        const seqByDay = new Map();
        for (const row of pending) {
            const d = new Date(row.ts);
            const day = '' + d.getFullYear() + pad(d.getMonth() + 1, 2) + pad(d.getDate(), 2);
            if (!seqByDay.has(day)) seqByDay.set(day, await maxSeqOfDay(db, d));
            const seq = seqByDay.get(day) + 1;
            seqByDay.set(day, seq);
            await db.query('UPDATE events SET event_no = ? WHERE id = ?', [eventNoFor(seq, d), row.id]);
        }
        await db.query('UPDATE events SET reported_at = created_at WHERE reported_at IS NULL');
        // 历史二维码事件回填类型与位置快照（只补空值，不覆盖人工修改）
        try {
            await db.query(`
                UPDATE events e
                  JOIN qr_reports r ON r.event_id = e.id
                  JOIN qr_codes q ON q.id = r.qr_id
                   SET e.source = CASE WHEN e.source = 'dispatch' THEN 'qr' ELSE e.source END,
                       e.qr_id = COALESCE(e.qr_id, r.qr_id),
                       e.report_no = COALESCE(e.report_no, r.report_no),
                       e.location_type = COALESCE(e.location_type, r.location_type),
                       e.latitude = COALESCE(e.latitude, r.latitude),
                       e.longitude = COALESCE(e.longitude, r.longitude),
                       e.building_id = COALESCE(e.building_id, r.building_id),
                       e.floor_id = COALESCE(e.floor_id, r.floor_id),
                       e.floor_plan_id = COALESCE(e.floor_plan_id, r.floor_plan_id),
                       e.x = COALESCE(e.x, r.x),
                       e.y = COALESCE(e.y, r.y),
                       e.zone_id = COALESCE(e.zone_id, r.zone_id),
                       e.location_label = COALESCE(e.location_label, r.location_label),
                       e.reported_at = COALESCE(e.reported_at, r.created_at, e.created_at)
                 WHERE e.qr_id IS NULL OR e.location_label IS NULL
            `);
        } catch (err) {
            console.warn('[events] 回填二维码位置失败:', err && err.message ? err.message : err);
        }
    })().catch((err) => {
        ready = null;
        throw err;
    });
    return ready;
}

const SOURCE_LABELS = {
    qr: '二维码上报',
    public: '外部上报',
    dispatch: '调度中心',
    device: '设备报警'
};

function sourceLabel(code) {
    return SOURCE_LABELS[String(code || '').toLowerCase()] || '调度中心';
}

module.exports = { ensure, assignEventNo, eventNoFor, sourceLabel, SOURCE_LABELS };
