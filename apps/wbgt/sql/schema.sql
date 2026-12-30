-- WBGT（PostgreSQL）权威 DDL
--
-- 说明：
--   1) 本文件是 WBGT 模块唯一权威结构来源，仅由 WBGT 使用；
--      不得并入 MySQL 的 apps/_shared/sql/schema.sql。
--   2) 由 apps/_shared/schema.js 的 ensureWbgtSchema() 在首次安装与启动时执行。
--   3) 结构变更流程（版本化迁移台账）将在迁移体系阶段建立，本文件先固定基线。
--   4) 数据保留策略（12 小时清理）由应用定时任务负责，不属于结构定义。

CREATE TABLE IF NOT EXISTS public.wbgt_logs (
    id SERIAL PRIMARY KEY,
    sensor_id VARCHAR(50),
    wbgt FLOAT,
    ta FLOAT,
    tg FLOAT,
    rh FLOAT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
