/**
 * 准备隔离测试运行目录：.test-env/app
 *
 * - 只复制运行所需文件（server.js / package*.json / apps）
 * - 不复制任何 .env、日志、备份、上传文件、测试目录、依赖
 * - node_modules 使用 junction 指向当前工作区，避免重复安装
 * - 不含生产密钥；测试 .env 由 setup-db.js 生成
 *
 * 用法：node scripts/test-env/prepare-app.js [--force]
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const TEST_ROOT = path.join(ROOT, '_dev', '.test-env');
const TEST_APP = path.join(TEST_ROOT, 'app');
const FORCE = process.argv.includes('--force');

const SKIP_DIRS = new Set([
    'node_modules', '.git', '.deploy-backup', '.sync-backup', 'logs',
    '.test-env', 'docs', 'scripts', 'test', 'tests', 'uploads', 'avatars', 'certificates', '_dev'
]);

function shouldSkip(src) {
    const base = path.basename(src);
    const norm = String(src).replace(/\\/g, '/');
    // portal 内置二维码库自带 node_modules，必须保留
    if (base === 'node_modules' && norm.includes('/lib/vendor/')) return false;
    // 本地系统设置（可能含生产组织/域名信息）不进入测试副本
    if (/\/apps\/_shared\/data\/system-settings\.json$/.test(norm)) return true;
    if (SKIP_DIRS.has(base)) return true;
    if (base === '.env' || base.startsWith('.env.')) return true;
    return false;
}

function copyTree(src, dst) {
    fs.cpSync(src, dst, {
        recursive: true,
        filter: (p) => !shouldSkip(p)
    });
}

function main() {
    if (fs.existsSync(TEST_APP)) {
        if (!FORCE) {
            console.log(JSON.stringify({ status: 'EXISTS', path: TEST_APP, hint: 'use --force to rebuild' }, null, 2));
            return;
        }
        if (!TEST_APP.startsWith(TEST_ROOT + path.sep)) throw new Error('拒绝删除非测试目录');
        fs.rmSync(TEST_APP, { recursive: true, force: true });
    }
    fs.mkdirSync(TEST_APP, { recursive: true });

    for (const file of ['server.js', 'package.json', 'package-lock.json']) {
        const src = path.join(ROOT, file);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(TEST_APP, file));
    }
    copyTree(path.join(ROOT, 'apps'), path.join(TEST_APP, 'apps'));

    const dep = path.join(ROOT, 'node_modules');
    if (!fs.existsSync(dep)) throw new Error('当前工作区没有 node_modules，无法建立依赖 junction');
    try {
        fs.symlinkSync(dep, path.join(TEST_APP, 'node_modules'), 'junction');
    } catch (err) {
        if (err && err.code !== 'EEXIST') throw err;
    }

    console.log(JSON.stringify({
        status: 'PREPARED',
        path: TEST_APP,
        copied: ['server.js', 'package.json', 'package-lock.json', 'apps/'],
        node_modules: 'junction -> ' + dep,
        env: 'NOT_WRITTEN（由 setup-db.js 生成测试 .env）'
    }, null, 2));
}

try {
    main();
} catch (err) {
    console.error('[prepare-app] 失败:', err && err.message ? err.message : err);
    process.exit(1);
}
