const { app } = require('./app');
const gb28181 = require('./lib/gb28181');
const serialManager = require('./lib/serialManager');
const mqttManager = require('./lib/mqttManager');
const deviceAlarmMonitor = require('./lib/deviceAlarmMonitor');
const { getCorePool } = require('../_shared/db');

function createApp() {
    gb28181.startPlayReaper(getCorePool());
    try { deviceAlarmMonitor.start(getCorePool()); } catch (err) {
        console.warn('[device-alarm] 巡检启动失败:', err && err.message ? err.message : err);
    }
    try { serialManager.start(getCorePool()); } catch (err) {
        console.warn('[serial] 启动失败:', err && err.message ? err.message : err);
    }
    try {
        mqttManager.start(getCorePool()).catch((err) => {
            console.warn('[mqtt] 启动失败:', err && err.message ? err.message : err);
        });
    } catch (err) {
        console.warn('[mqtt] 启动失败:', err && err.message ? err.message : err);
    }
    return app;
}

module.exports = { createApp, app };
