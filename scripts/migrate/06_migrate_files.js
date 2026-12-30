/**
 * 06_migrate_files.js —— RTLS 文件核对与迁移
 *
 * 默认不移动文件（应用服务器不变，文件仍在 apps/rtls/uploads）。
 * - 校验数据库引用（indoor_floor_plans.image_path / indoor_kml_files.file_name）对应的文件存在且哈希一致；
 * - 生成 file-mapping.json（业务 ID → 文件名 → SHA-256）；
 * - 如设置 MIGRATE_TARGET_UPLOADS_DIR，则复制到目标目录并再次校验。
 *
 * 用法：RTLS_UPLOADS_DIR="\\\\host\\...\\uploads" node scripts/migrate/06_migrate_files.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { BACKUP_ROOT, sourceConfigs, createConnection, logger } = require('./lib');

const log = logger('migrate-files');

function sha256(file) {
    const h = crypto.createHash('sha256');
    h.update(fs.readFileSync(file));
    return h.digest('hex');
}

function listAll(dir, base, out) {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        const st = fs.statSync(p);
        const rel = path.posix.join(base, name);
        if (st.isDirectory()) listAll(p, rel, out);
        else if (name !== '.gitkeep') out.push({ rel, file: p, size: st.size, sha256: sha256(p) });
    }
}

async function main() {
    const uploads = process.env.RTLS_UPLOADS_DIR
        || path.join(__dirname, '..', '..', 'apps', 'rtls', 'uploads');
    const cfg = sourceConfigs().rtls;
    const conn = await createConnection(cfg, 'source-rtls');
    const [plans] = await conn.query('SELECT id, floor_id, name, image_path, file_type, version FROM indoor_floor_plans');
    const [kmls] = await conn.query('SELECT id, name, file_name, size_bytes, point_count FROM indoor_kml_files');
    await conn.end();

    const files = [];
    listAll(uploads, '', files);
    const byRel = new Map(files.map((f) => [f.rel, f]));
    const problems = [];
    const mapping = { uploads, at: new Date().toISOString(), plans: [], kml: [], files };

    for (const p of plans) {
        const rel = path.posix.join('floorplans', String(p.image_path || ''));
        const f = byRel.get(rel);
        if (!f) problems.push('平面图文件缺失：plan#' + p.id + ' → ' + rel);
        mapping.plans.push({ id: p.id, floor_id: p.floor_id, name: p.name, image_path: p.image_path, rel, sha256: f ? f.sha256 : null, size: f ? f.size : null });
    }
    for (const k of kmls) {
        const rel = path.posix.join('kml', String(k.file_name || ''));
        const f = byRel.get(rel);
        if (!f) problems.push('KML 文件缺失：kml#' + k.id + ' → ' + rel);
        mapping.kml.push({ id: k.id, name: k.name, file_name: k.file_name, rel, sha256: f ? f.sha256 : null, size: f ? f.size : null });
    }

    const target = process.env.MIGRATE_TARGET_UPLOADS_DIR;
    if (target) {
        for (const f of files) {
            const dp = path.join(target, f.rel);
            fs.mkdirSync(path.dirname(dp), { recursive: true });
            fs.copyFileSync(f.file, dp);
            const h = sha256(dp);
            if (h !== f.sha256) problems.push('复制后校验不一致：' + f.rel);
        }
        log.info('已复制 ' + files.length + ' 个文件到 ' + target);
    } else {
        log.info('未设置 MIGRATE_TARGET_UPLOADS_DIR，文件保留原目录（同服务器部署无需移动）');
    }

    const out = path.join(BACKUP_ROOT, 'file-mapping-' + Date.now() + '.json');
    fs.mkdirSync(BACKUP_ROOT, { recursive: true });
    fs.writeFileSync(out, JSON.stringify(mapping, null, 2), 'utf8');
    log.info('文件映射：' + out + '，文件数=' + files.length);
    if (problems.length) {
        problems.forEach((p) => log.error('  ' + p));
        process.exit(2);
    }
    log.info('文件核对通过');
}

main().catch((err) => {
    log.error('文件迁移失败：' + (err && err.stack ? err.stack : err));
    process.exit(1);
});
