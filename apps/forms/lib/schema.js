/**
 * Forms 表单系统：数据库结构（幂等建表）
 *
 * 模板与版本分离：forms_templates.schema_json 是当前编辑态；
 * 每次发布写入 forms_template_versions 快照，提交记录绑定当时的版本快照，
 * 后续改模板不影响历史记录。
 */
'use strict';

const TABLES = {
    templates: `CREATE TABLE IF NOT EXISTS forms_templates (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        code VARCHAR(48) NOT NULL,
        name VARCHAR(128) NOT NULL,
        category VARCHAR(64) NULL,
        description VARCHAR(500) NULL,
        intro TEXT NULL,
        submit_tip VARCHAR(255) NULL,
        status ENUM('draft','published','disabled') NOT NULL DEFAULT 'draft',
        current_version INT NOT NULL DEFAULT 0,
        schema_json LONGTEXT NULL,
        settings_json LONGTEXT NULL,
        created_by INT NULL,
        updated_by INT NULL,
        branch_id INT UNSIGNED NOT NULL DEFAULT 0,
        site_id INT UNSIGNED NOT NULL DEFAULT 0,
        agency_id INT UNSIGNED NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_forms_code (code),
        KEY idx_forms_status (status, updated_at),
        KEY idx_forms_template_org (branch_id, site_id, agency_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='表单模板（当前编辑态）'`,

    versions: `CREATE TABLE IF NOT EXISTS forms_template_versions (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        template_id INT UNSIGNED NOT NULL,
        version INT NOT NULL,
        schema_json LONGTEXT NOT NULL,
        settings_json LONGTEXT NOT NULL,
        published_by INT NULL,
        published_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_forms_version (template_id, version),
        KEY idx_forms_version_time (template_id, published_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='表单版本快照'`,

    submissions: `CREATE TABLE IF NOT EXISTS forms_submissions (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        no VARCHAR(40) NOT NULL,
        template_id INT UNSIGNED NOT NULL,
        template_version INT NOT NULL,
        status ENUM('submitted','void') NOT NULL DEFAULT 'submitted',
        event_id INT NULL,
        user_id INT NOT NULL,
        member_id INT NULL,
        branch_id INT UNSIGNED NOT NULL DEFAULT 0,
        site_id INT UNSIGNED NOT NULL DEFAULT 0,
        agency_id INT UNSIGNED NOT NULL DEFAULT 0,
        holder_type VARCHAR(16) NOT NULL DEFAULT 'agency',
        holder_id INT UNSIGNED NOT NULL DEFAULT 0,
        location_json TEXT NULL,
        current_version INT NOT NULL DEFAULT 1,
        submitted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        void_by INT NULL,
        void_at DATETIME NULL,
        void_reason VARCHAR(255) NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uk_forms_no (no),
        KEY idx_forms_sub_template (template_id, submitted_at),
        KEY idx_forms_sub_event (event_id, submitted_at),
        KEY idx_forms_sub_user (user_id, submitted_at),
        KEY idx_forms_sub_org (branch_id, site_id, agency_id, submitted_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='表单提交记录'`,

    submissionVersions: `CREATE TABLE IF NOT EXISTS forms_submission_versions (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        submission_id BIGINT UNSIGNED NOT NULL,
        version INT NOT NULL,
        snapshot_json LONGTEXT NOT NULL,
        values_json LONGTEXT NOT NULL,
        editor_user_id INT NULL,
        reason VARCHAR(255) NULL,
        diff_json LONGTEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_forms_sub_version (submission_id, version),
        KEY idx_forms_subv_time (submission_id, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='提交版本（原始提交 + 每次修改）'`,

    files: `CREATE TABLE IF NOT EXISTS forms_files (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        submission_id BIGINT UNSIGNED NULL,
        version INT NOT NULL DEFAULT 1,
        field_key VARCHAR(64) NOT NULL,
        file_name VARCHAR(255) NOT NULL,
        stored_name VARCHAR(255) NOT NULL,
        mime VARCHAR(128) NOT NULL,
        size INT UNSIGNED NOT NULL DEFAULT 0,
        sha256 CHAR(64) NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_forms_file_sub (submission_id, version),
        KEY idx_forms_file_hash (sha256)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='表单附件'`,

    stockItems: `CREATE TABLE IF NOT EXISTS forms_stock_items (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        submission_id BIGINT UNSIGNED NOT NULL,
        version INT NOT NULL DEFAULT 1,
        stock_id INT UNSIGNED NOT NULL,
        material_id INT UNSIGNED NULL,
        holder_type VARCHAR(16) NOT NULL,
        holder_id INT UNSIGNED NOT NULL,
        name VARCHAR(128) NOT NULL,
        unit VARCHAR(32) NOT NULL DEFAULT '个',
        qty INT NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_forms_stock_sub (submission_id, version),
        KEY idx_forms_stock_item (stock_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='表单库存消耗项'`,

    audit: `CREATE TABLE IF NOT EXISTS forms_audit_logs (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        submission_id BIGINT UNSIGNED NULL,
        template_id INT UNSIGNED NULL,
        action VARCHAR(32) NOT NULL,
        actor_user_id INT NULL,
        actor_name VARCHAR(128) NULL,
        detail_json LONGTEXT NULL,
        ip VARCHAR(64) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_forms_audit_sub (submission_id, id),
        KEY idx_forms_audit_time (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='表单审计日志'`
};

let ensured = false;

async function ensure(db) {
    if (require('../../_shared/schemaContract').managed()) return true;
    if (!db || ensured) return;
    for (const sql of Object.values(TABLES)) {
        await db.query(sql);
    }
    for (const ddl of [
        "ALTER TABLE forms_templates ADD COLUMN branch_id INT UNSIGNED NOT NULL DEFAULT 0 AFTER updated_by",
        "ALTER TABLE forms_templates ADD COLUMN site_id INT UNSIGNED NOT NULL DEFAULT 0 AFTER branch_id",
        "ALTER TABLE forms_templates ADD COLUMN agency_id INT UNSIGNED NOT NULL DEFAULT 0 AFTER site_id",
        "ALTER TABLE forms_submissions ADD COLUMN site_id INT UNSIGNED NOT NULL DEFAULT 0 AFTER branch_id"
    ]) {
        try {
            await db.query(ddl);
        } catch (err) {
            if (!err || err.code !== 'ER_DUP_FIELDNAME') throw err;
        }
    }
    ensured = true;
}

module.exports = { ensure, TABLES };
