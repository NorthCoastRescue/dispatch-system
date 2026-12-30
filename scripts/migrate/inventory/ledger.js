/**
 * 迁移台账 DDL 与纯校验逻辑。
 * 本模块只定义表结构和校验函数；不在真实数据库中创建表。
 */
'use strict';

const LEDGER_DDL = `CREATE TABLE IF NOT EXISTS inv_migration_ledger (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  migration_id VARCHAR(64) NOT NULL,
  source_table VARCHAR(64) NOT NULL,
  source_identity VARCHAR(191) NOT NULL,
  target_table VARCHAR(64) NOT NULL,
  target_id BIGINT UNSIGNED NULL,
  link_role ENUM('primary','reused') NOT NULL,
  is_primary TINYINT NULL,
  source_hash CHAR(64) NOT NULL,
  target_hash CHAR(64) NULL,
  target_hash_final CHAR(64) NULL,
  status ENUM('planned','migrated','reused','conflict','skipped','failed','target_drift','source_changed') NOT NULL,
  conflict_code VARCHAR(64) NULL,
  first_run_id CHAR(36) NOT NULL,
  last_run_id CHAR(36) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_source (migration_id, source_table, source_identity),
  UNIQUE KEY uk_target_primary (migration_id, target_table, target_id, is_primary),
  KEY idx_target (migration_id, target_table, target_id),
  KEY idx_status (migration_id, status),
  CONSTRAINT ck_primary CHECK (
    (link_role = 'primary' AND is_primary = 1) OR
    (link_role = 'reused' AND is_primary IS NULL)
  ),
  CONSTRAINT ck_reused_material CHECK (
    link_role = 'primary' OR target_table = 'inv_materials'
  ),
  CONSTRAINT ck_completed_target CHECK (
    status NOT IN ('migrated','reused') OR target_id IS NOT NULL
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

const ATTEMPTS_DDL = `CREATE TABLE IF NOT EXISTS inv_migration_attempts (
  attempt_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  migration_id VARCHAR(64) NOT NULL,
  run_id CHAR(36) NOT NULL,
  source_table VARCHAR(64) NOT NULL,
  source_identity VARCHAR(191) NOT NULL,
  attempt_no INT UNSIGNED NOT NULL,
  status VARCHAR(32) NOT NULL,
  source_hash CHAR(64) NOT NULL,
  target_hash CHAR(64) NULL,
  conflict_code VARCHAR(64) NULL,
  detail_json JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (attempt_id),
  UNIQUE KEY uk_attempt (run_id, source_table, source_identity, attempt_no),
  KEY idx_history (migration_id, source_table, source_identity, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

const BATCHES_DDL = `CREATE TABLE IF NOT EXISTS inv_migration_batches (
  batch_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  migration_id VARCHAR(64) NOT NULL,
  run_id CHAR(36) NOT NULL,
  target_table VARCHAR(64) NOT NULL,
  batch_no INT UNSIGNED NOT NULL,
  first_source_identity VARCHAR(191) NULL,
  last_source_identity VARCHAR(191) NULL,
  row_count INT UNSIGNED NOT NULL DEFAULT 0,
  status ENUM('started','committed','failed') NOT NULL,
  started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  committed_at DATETIME NULL,
  error VARCHAR(500) NULL,
  PRIMARY KEY (batch_id),
  UNIQUE KEY uk_batch (run_id, target_table, batch_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

const FINAL_SNAPSHOTS_DDL = `CREATE TABLE IF NOT EXISTS inv_migration_final_snapshots (
  migration_id VARCHAR(64) NOT NULL,
  target_table VARCHAR(64) NOT NULL,
  target_id BIGINT UNSIGNED NOT NULL,
  target_hash CHAR(64) NOT NULL,
  source_hash CHAR(64) NOT NULL,
  finalized_run_id CHAR(36) NOT NULL,
  finalized_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (migration_id, target_table, target_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

const STOCK_LINES_DDL = `CREATE TABLE IF NOT EXISTS inv_migration_stock_lines (
  migration_id VARCHAR(64) NOT NULL,
  target_stock_id BIGINT UNSIGNED NOT NULL,
  source_table VARCHAR(64) NOT NULL,
  source_line_id VARCHAR(64) NOT NULL,
  batch_no VARCHAR(64) NULL,
  quantity INT NOT NULL,
  production_date DATE NULL,
  expiry_date DATE NULL,
  included_in_actual TINYINT NOT NULL,
  exclusion_reason VARCHAR(255) NULL,
  expiry_policy VARCHAR(64) NULL,
  PRIMARY KEY (migration_id, source_table, source_line_id),
  KEY idx_target (migration_id, target_stock_id),
  CONSTRAINT ck_included CHECK (included_in_actual IN (0,1)),
  CONSTRAINT ck_qty CHECK (quantity >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

const LEDGER_STATUSES = new Set([
    'planned', 'migrated', 'reused', 'conflict', 'skipped', 'failed', 'target_drift', 'source_changed'
]);
const COMPLETED_STATUSES = new Set(['migrated', 'reused']);

function validateLedgerRows(rows) {
    const issues = [];
    const sourceSeen = new Set();
    const primarySeen = new Set();

    (rows || []).forEach((r) => {
        const sid = [r.migration_id, r.source_table, r.source_identity].join('\u0001');
        if (sourceSeen.has(sid)) issues.push({ code: 'DUPLICATE_SOURCE', row: r });
        sourceSeen.add(sid);

        if (r.is_primary != null && Number(r.is_primary) !== 1) {
            issues.push({ code: 'BAD_IS_PRIMARY', row: r });
        }
        if (r.link_role === 'primary' && Number(r.is_primary) !== 1) {
            issues.push({ code: 'PRIMARY_ROLE_MISMATCH', row: r });
        }
        if (r.link_role === 'reused' && r.is_primary != null) {
            issues.push({ code: 'REUSED_ROLE_MISMATCH', row: r });
        }
        if (r.link_role === 'reused' && r.target_table !== 'inv_materials') {
            issues.push({ code: 'REUSED_TARGET_NOT_MATERIALS', row: r });
        }
        if (Number(r.is_primary) === 1 && r.target_id != null) {
            const tid = [r.migration_id, r.target_table, r.target_id].join('\u0001');
            if (primarySeen.has(tid)) issues.push({ code: 'DUPLICATE_PRIMARY_TARGET', row: r });
            primarySeen.add(tid);
        }
        if (COMPLETED_STATUSES.has(r.status) && r.target_id == null) {
            issues.push({ code: 'COMPLETED_WITHOUT_TARGET', row: r });
        }
        if (!LEDGER_STATUSES.has(r.status)) issues.push({ code: 'BAD_STATUS', row: r });
        if (!r.source_identity) issues.push({ code: 'EMPTY_SOURCE_IDENTITY', row: r });
    });

    return { ok: issues.length === 0, issues };
}

function validateAttempts(rows) {
    const issues = [];
    const seen = new Set();
    (rows || []).forEach((r) => {
        const key = [r.run_id, r.source_table, r.source_identity, r.attempt_no].join('\u0001');
        if (seen.has(key)) issues.push({ code: 'DUPLICATE_ATTEMPT', row: r });
        seen.add(key);
        if (!Number.isInteger(Number(r.attempt_no)) || Number(r.attempt_no) < 1) {
            issues.push({ code: 'BAD_ATTEMPT_NO', row: r });
        }
    });
    return { ok: issues.length === 0, issues };
}

function validateBatches(rows) {
    const issues = [];
    const seen = new Set();
    (rows || []).forEach((r) => {
        const key = [r.run_id, r.target_table, r.batch_no].join('\u0001');
        if (seen.has(key)) issues.push({ code: 'DUPLICATE_BATCH', row: r });
        seen.add(key);
        if (!['started', 'committed', 'failed'].includes(r.status)) issues.push({ code: 'BAD_BATCH_STATUS', row: r });
        if (Number(r.row_count) < 0) issues.push({ code: 'BAD_BATCH_ROWS', row: r });
    });
    return { ok: issues.length === 0, issues };
}

function validateFinalSnapshots(rows) {
    const issues = [];
    const seen = new Set();
    (rows || []).forEach((r) => {
        const key = [r.migration_id, r.target_table, r.target_id].join('\u0001');
        if (seen.has(key)) issues.push({ code: 'DUPLICATE_FINAL_SNAPSHOT', row: r });
        seen.add(key);
        if (!r.target_hash) issues.push({ code: 'EMPTY_FINAL_HASH', row: r });
    });
    return { ok: issues.length === 0, issues };
}

function computeActualFromStockLines(lines) {
    const byTarget = new Map();
    (lines || []).forEach((l) => {
        const id = Number(l.target_stock_id);
        if (!byTarget.has(id)) byTarget.set(id, { target_stock_id: id, actual: 0, excluded: 0 });
        const item = byTarget.get(id);
        if (Number(l.included_in_actual) === 1) item.actual += Number(l.quantity) || 0;
        else item.excluded += Number(l.quantity) || 0;
    });
    return Array.from(byTarget.values());
}

function validateStockLines(lines, targetActualById) {
    const issues = [];
    const seen = new Set();
    (lines || []).forEach((l) => {
        const key = [l.migration_id, l.source_table, l.source_line_id].join('\u0001');
        if (seen.has(key)) issues.push({ code: 'DUPLICATE_STOCK_LINE', line: l });
        seen.add(key);
        if (![0, 1].includes(Number(l.included_in_actual))) issues.push({ code: 'BAD_INCLUDED_FLAG', line: l });
        if (Number(l.quantity) < 0) issues.push({ code: 'BAD_QUANTITY', line: l });
    });
    if (targetActualById) {
        computeActualFromStockLines(lines).forEach((x) => {
            const actual = targetActualById[String(x.target_stock_id)];
            if (actual == null || Number(actual) !== x.actual) {
                issues.push({ code: 'ACTUAL_MISMATCH', target_stock_id: x.target_stock_id, expected: x.actual, actual });
            }
        });
    }
    return { ok: issues.length === 0, issues };
}

/**
 * target_hash 生命周期：
 * - migration 阶段：与迁移时记录比较，不一致即 drift；
 * - done 之后：正常业务修改不视为迁移失败，返回 ignored。
 */
function evaluateTargetHash(phase, currentHash, ledgerTargetHash, finalHash) {
    if (phase === 'DONE') {
        if (finalHash && currentHash && currentHash !== finalHash) {
            return { status: 'IGNORED_AFTER_DONE', reason: '业务修改不改变迁移完成状态' };
        }
        return { status: 'OK' };
    }
    if (ledgerTargetHash && currentHash && currentHash !== ledgerTargetHash) {
        return { status: 'TARGET_DRIFT' };
    }
    return { status: 'OK' };
}

module.exports = {
    LEDGER_DDL,
    ATTEMPTS_DDL,
    BATCHES_DDL,
    FINAL_SNAPSHOTS_DDL,
    STOCK_LINES_DDL,
    LEDGER_STATUSES,
    validateLedgerRows,
    validateAttempts,
    validateBatches,
    validateFinalSnapshots,
    computeActualFromStockLines,
    validateStockLines,
    evaluateTargetHash
};
