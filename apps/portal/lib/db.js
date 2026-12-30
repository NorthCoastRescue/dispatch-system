const path = require('path');
const { loadLocalEnv } = require('../../_shared/env');
const { getCorePool } = require('../../_shared/db');

// 非数据库配置仍读取门户自身 .env
const local = loadLocalEnv(path.join(__dirname, '..'));

// 统一数据库：门户与所有模块共用 Core Pool
const pool = getCorePool();

async function query(sql, params = []) {
    const [rows] = await pool.query(sql, params);
    return rows;
}

module.exports = { pool, query, localEnv: local };
