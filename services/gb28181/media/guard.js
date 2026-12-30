'use strict';

/** RTP 来源/SSRC/Payload Type 校验（纯函数，便于测试）。 */

function maskIp(ip) {
    const s = String(ip || '');
    const m = s.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (m) return m[1] + '.' + m[2] + '.' + m[3] + '.*';
    return s ? '***' : '';
}

function checkSource(session, rinfo) {
    const s = session || {};
    const expected = [];
    if (s.remote_ip) expected.push(String(s.remote_ip));
    if (s.negotiated_ip) expected.push(String(s.negotiated_ip));
    if (!expected.length) return { ok: true };
    const addr = rinfo && rinfo.address ? String(rinfo.address) : '';
    if (!addr || expected.indexOf(addr) === -1) return { ok: false, reason: 'source_ip' };
    return { ok: true };
}

function numericSsrc(v) {
    const s = String(v == null ? '' : v).trim();
    return /^\d+$/.test(s) ? Number(s) : 0;
}

function checkRtp(session, rtp) {
    const s = session || {};
    if (!rtp) return { ok: false, reason: 'invalid_rtp' };
    if (s.expected_payload_type != null && Number(rtp.payloadType) !== Number(s.expected_payload_type)) {
        return { ok: false, reason: 'payload_type' };
    }
    const locked = numericSsrc(s.ssrc);
    const actual = Number(rtp.ssrc);
    // 已锁定实际 SSRC 后，来源变化必须拒绝
    if (locked && actual !== locked) return { ok: false, reason: 'ssrc' };
    if (!locked) {
        const expected = numericSsrc(s.expected_ssrc);
        // 部分设备（如海康）不在 RTP 中使用 SDP y= 协商的 SSRC；
        // 允许首个包建立绑定，由调用方把实际 SSRC 锁定到会话
        if (expected && actual !== expected) return { ok: true, ssrc_mismatch: true };
    }
    return { ok: true };
}

module.exports = { maskIp, checkSource, checkRtp };
