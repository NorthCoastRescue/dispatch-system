'use strict';

function stamp() {
    return new Date().toISOString();
}

function make(role) {
    const tag = '[gb28181:' + role + ']';
    return {
        info: (...args) => console.log(stamp(), tag, ...args),
        warn: (...args) => console.warn(stamp(), tag, ...args),
        error: (...args) => console.error(stamp(), tag, ...args)
    };
}

module.exports = { make };
