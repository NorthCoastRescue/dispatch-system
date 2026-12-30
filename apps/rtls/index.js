const { app, reloadMqtt } = require('./app.core');

function createApp() {
    return app;
}

module.exports = { createApp, app, reloadMqtt };
