/**
 * Member / User 一对一完整性保障（数据库层）。
 *
 * MySQL 无法用单侧外键表达双向 1:1，因此采用：
 *   1. 事务创建：统一入口同时插入 Member 与 User，并设置会话标记放行；
 *   2. 触发器：未走统一入口的独立 Member 创建、单独 User 删除会被数据库拒绝；
 *   3. 外键：users.member_id UNIQUE + FK RESTRICT 阻止 Member 被单独删除；
 *      该列允许 NULL，以支持不绑定 Member 的纯系统账号。
 *
 * 说明：触发器是数据库层的可靠门禁，不依赖定时巡检；标记只作用于显式开启的同一连接。
 */
'use strict';

const TRIGGERS = {
    trg_members_guard_insert: `CREATE TRIGGER trg_members_guard_insert BEFORE INSERT ON members
FOR EACH ROW
BEGIN
    IF COALESCE(@dispatch_member_insert_ok, @beian_member_insert_ok, 0) <> 1 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '禁止独立创建 Member：必须通过 Member+User 事务创建';
    END IF;
END`,
    trg_members_guard_delete: `CREATE TRIGGER trg_members_guard_delete BEFORE DELETE ON members
FOR EACH ROW
BEGIN
    IF EXISTS (SELECT 1 FROM users WHERE member_id = OLD.id) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Member 仍有关联账号，禁止单独删除';
    END IF;
END`,
    trg_users_guard_delete: `CREATE TRIGGER trg_users_guard_delete BEFORE DELETE ON users
FOR EACH ROW
BEGIN
    IF COALESCE(@dispatch_member_pair_delete, @beian_member_pair_delete, 0) <> 1 THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '禁止单独删除 User：必须走 Member+User 成对删除流程';
    END IF;
END`,
    trg_users_guard_member_move: `CREATE TRIGGER trg_users_guard_member_move BEFORE UPDATE ON users
FOR EACH ROW
BEGIN
    IF OLD.member_id IS NOT NULL AND NEW.member_id IS NOT NULL AND NEW.member_id <> OLD.member_id THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '禁止把既有账号改绑到其他 Member';
    END IF;
END`
};

async function triggerExists(db, name) {
    const [rows] = await db.query(
        `SELECT 1 FROM information_schema.TRIGGERS
          WHERE TRIGGER_SCHEMA=DATABASE() AND TRIGGER_NAME=? LIMIT 1`, [name]);
    return rows.length > 0;
}

async function ensure(db) {
    if (require('./schemaContract').managed()) return true;
    for (const [name, sql] of Object.entries(TRIGGERS)) {
        if (await triggerExists(db, name)) continue;
        await db.query(sql);
    }
}

/** 放行本次连接上的 Member 插入（仅事务创建流程调用） */
async function beginMemberInsert(conn) {
    await conn.query('SET @dispatch_member_insert_ok = 1');
}

/** 放行本次连接上的 User 删除（仅 Member+User 成对删除流程调用） */
async function beginPairDelete(conn) {
    await conn.query('SET @dispatch_member_pair_delete = 1');
}

/** 清理会话标记，避免连接被复用时越权 */
async function clear(conn) {
    await conn.query('SET @dispatch_member_insert_ok = NULL, @dispatch_member_pair_delete = NULL');
}

module.exports = { ensure, beginMemberInsert, beginPairDelete, clear };
