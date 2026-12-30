/**
 * 资质表结构补列（幂等，进程内只执行一次）：
 * - certs_internal / certs_external.cert_status
 * - certs_internal.expiry_date（队内资质也支持有效期）
 */
const { getOrgPool } = require('./orgDb');

let ready = null;

function ensureCertColumns() {
    if (require('./schemaContract').managed()) return Promise.resolve(true);
    if (ready) return ready;
    ready = (async () => {
        const pool = getOrgPool();
        for (const table of ['certs_internal', 'certs_external']) {
            const [cols] = await pool.query(`SHOW COLUMNS FROM ${table} LIKE 'cert_status'`);
            if (!cols.length) {
                await pool.query(
                    `ALTER TABLE ${table} ADD COLUMN cert_status VARCHAR(16) NOT NULL DEFAULT 'active'`
                );
            }
        }
        const [expiryCols] = await pool.query("SHOW COLUMNS FROM certs_internal LIKE 'expiry_date'");
        if (!expiryCols.length) {
            await pool.query(
                'ALTER TABLE certs_internal ADD COLUMN expiry_date DATE NULL AFTER issue_date'
            );
        }
    })().catch((err) => {
        ready = null;
        throw err;
    });
    return ready;
}

module.exports = { ensureCertColumns };
