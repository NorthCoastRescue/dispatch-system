/**
 * Runtime schema contract.
 *
 * Production is migration-managed: the application must never create or alter
 * schema objects during startup or lazily from request handlers.
 */
'use strict';

const path = require('path');
const { loadLocalEnv } = require('./env');

const REQUIRED_MIGRATIONS = [
    '20261204-production-integrity',
    '20261204-runtime-accounts',
    '20261204-schema-cleanup',
    '20261204-constraint-names',
    '20261204-rtls-legacy-subject',
    '20261204-business-checks',
    '20261204-index-normalization'
];
const rootEnv = loadLocalEnv(path.join(__dirname, '..', '..'));

function managed() {
    return String(rootEnv.SCHEMA_MANAGED || process.env.SCHEMA_MANAGED || '').trim() === '1';
}

async function existingColumns(db) {
    const [rows] = await db.query(
        `SELECT TABLE_NAME,COLUMN_NAME
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE()`
    );
    return new Set(rows.map((r) => r.TABLE_NAME + '.' + r.COLUMN_NAME));
}

async function existingConstraints(db) {
    const [rows] = await db.query(
        `SELECT TABLE_NAME,CONSTRAINT_NAME
           FROM information_schema.TABLE_CONSTRAINTS
          WHERE CONSTRAINT_SCHEMA=DATABASE()`
    );
    return new Set(rows.map((r) => r.TABLE_NAME + '.' + r.CONSTRAINT_NAME));
}

const requiredColumns = [
    'auth_login_logs.branch_id', 'auth_login_logs.site_id', 'auth_login_logs.agency_id',
    'org_settings_logs.branch_id', 'org_settings_logs.site_id', 'org_settings_logs.agency_id',
    'org_profile_logs.branch_id', 'org_profile_logs.site_id', 'org_profile_logs.agency_id',
    'rms_event_logs.branch_id', 'rms_event_logs.site_id', 'rms_event_logs.agency_id',
    'rms_status_logs.branch_id', 'rms_status_logs.site_id', 'rms_status_logs.agency_id',
    'dispatch_message_logs.branch_id', 'dispatch_message_logs.site_id', 'dispatch_message_logs.agency_id',
    'user_notifications.user_id', 'user_notifications.kind', 'user_notifications.dedupe_key', 'user_notifications.read_at',
    'forms_templates.branch_id', 'forms_templates.site_id', 'forms_templates.agency_id',
    'device_bindings.branch_id', 'device_config.branch_id', 'positions_latest.branch_id',
    'positions_samples.branch_id',
    'indoor_buildings.branch_id', 'indoor_floors.branch_id', 'indoor_floor_plans.branch_id',
    'indoor_zones.branch_id', 'map_markers.branch_id', 'indoor_kml_files.branch_id'
];

const requiredConstraints = [
    'members.fk_member_site', 'users.fk_users_member',
    'org_admin_scopes.fk_admin_scope_user', 'org_admin_scopes.chk_admin_scope',
    'qr_reports.fk_qr_reports_code',
    'inv_stock.chk_inv_stock_nonnegative', 'inv_movements.chk_inv_movement_math',
    'perm_user_roles.fk_pur_user', 'auth_refresh_tokens.fk_auth_refresh_user',
    'auth_refresh_tokens.chk_refresh_revoked', 'device_bindings.chk_binding_subject_type',
    'event_assignments.chk_assignment_subject_type',
    'events.chk_event_location_type', 'users.chk_user_disabled_reason',
    'user_notifications.uk_un_user_dedupe'
];

async function assertReady(db) {
    if (!managed()) return { managed: false, ready: true };
    const [migrations] = await db.query(
        `SELECT version,status
           FROM schema_migrations
          WHERE version IN (?)`,
        [REQUIRED_MIGRATIONS]
    );
    const applied = new Set(migrations.filter((x) => x.status === 'applied').map((x) => x.version));
    const pending = REQUIRED_MIGRATIONS.filter((x) => !applied.has(x));
    if (pending.length) {
        throw new Error('数据库迁移未完成：' + pending.join(', '));
    }
    const columns = await existingColumns(db);
    const constraints = await existingConstraints(db);
    const missing = [];
    requiredColumns.forEach((x) => { if (!columns.has(x)) missing.push('column:' + x); });
    requiredConstraints.forEach((x) => { if (!constraints.has(x)) missing.push('constraint:' + x); });
    if (missing.length) {
        throw new Error('数据库结构与运行时契约不一致：' + missing.join(', '));
    }
    return { managed: true, ready: true, versions: REQUIRED_MIGRATIONS };
}

module.exports = { managed, assertReady, REQUIRED_MIGRATIONS };
