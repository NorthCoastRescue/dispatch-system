const initialToken = new URLSearchParams(location.search).get('token') || '';
const reportToken = initialToken;
if (initialToken) {
    try {
        const url = new URL(location.href);
        url.searchParams.delete('token');
        history.replaceState(null, '', url.pathname + (url.search || '') + (url.hash || ''));
    } catch (_) {}
}
let qrInfo = null;

async function loadReportStatus() {
    const urls = ['/api/public-report-status', '/rms/api/public-report-status'];
    for (const url of urls) {
        try {
            const res = await fetch(url, { cache: 'no-store' });
            if (!res.ok) continue;
            const data = await res.json();
            if (data && data.success) return data;
        } catch (_) {}
    }
    return { success: true, enabled: true, token_required: false };
}

async function resolveQr() {
    if (!reportToken) return null;
    try {
        const res = await fetch('/rms/api/qr/resolve?token=' + encodeURIComponent(reportToken), { cache: 'no-store' });
        const data = await res.json().catch(() => ({}));
        if (data && data.success && data.qr) return data.qr;
        return { error: (data && data.message) || '二维码无效' };
    } catch (_) {
        return { error: '网络异常，无法校验二维码' };
    }
}

function applyQrLocation(qr) {
    qrInfo = qr;
    const box = document.getElementById('report-location');
    const text = document.getElementById('report-location-text');
    text.textContent = qr.location_label || qr.name || '';
    box.hidden = false;
    const title = document.getElementById('title');
    title.value = qr.location_label || qr.name || '';
    title.readOnly = true;
    document.getElementById('title-hint').hidden = false;
}

async function submitReport({ report_type, title, contact, details, force }) {
    const payload = { report_type, title, contact, details, force: !!force };
    if (reportToken) payload.token = reportToken;
    const res = await fetch('/rms/api/public-report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    return { res, data };
}

const reportForm = document.getElementById('report-form');

(async () => {
    const closed = document.getElementById('report-closed');
    let unavailable = '';
    if (reportToken) {
        const location = await resolveQr();
        if (location && !location.error) applyQrLocation(location);
        else unavailable = location && location.error || '二维码无效';
    } else {
        const status = await loadReportStatus();
        if (!status.enabled) unavailable = '当前未开放公开上报。';
        else if (status.token_required) unavailable = '请扫描现场上报二维码，或使用调度员提供的链接。';
    }

    document.getElementById('report-checking').hidden = true;
    reportForm.hidden = Boolean(unavailable);
    if (unavailable) {
        closed.textContent = unavailable;
        closed.hidden = false;
    }
})();

reportForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btn-submit');
    const msg = document.getElementById('msg');
    const report_type = reportForm.elements.report_type.value;
    const title = qrInfo
        ? (qrInfo.location_label || '')
        : document.getElementById('title').value.trim();
    const contact = document.getElementById('contact').value.trim();
    const details = document.getElementById('details').value.trim();

    if (!report_type) {
        msg.className = 'work-message is-error';
        msg.textContent = '请先选择求助类型';
        msg.hidden = false;
        return;
    }

    btn.disabled = true;
    btn.textContent = '提交中…';
    msg.hidden = true;

    try {
        let { res, data } = await submitReport({ report_type, title, contact, details, force: false });

        if (data.blocked_duplicate) {
            throw new Error(data.message || '请勿重复提交');
        }

        if (data.duplicate) {
            const ok = await UI.confirm({ title: '疑似重复上报', message: (data.message || '检测到可能重复的上报') + '\n\n确定仍要提交吗？', confirmText: '仍然提交' });
            if (!ok) {
                msg.className = 'work-message is-error';
                msg.textContent = '已取消提交（可能与已有事件重复）';
                msg.hidden = false;
                return;
            }
            ({ res, data } = await submitReport({ report_type, title, contact, details, force: true }));
        }

        if (!data.success) throw new Error(data.message || '提交失败');

        msg.className = 'work-message is-success';
        let successText;
        if (data.event_no) {
            successText = '已提交，事件编号：' + data.event_no
                + (data.report_no ? '（上报编号 ' + data.report_no + '）' : '')
                + '。调度中心已收到通知。';
        } else if (data.report_no) {
            successText = '已提交，上报编号：' + data.report_no + '。调度中心已收到通知。';
        } else {
            successText = '已提交，调度中心已收到通知。';
        }
        if (data.suspected_duplicate) {
            successText += ' 系统检测到可能重复，已提醒调度员人工核对。';
        }
        msg.textContent = successText;
        msg.hidden = false;
        e.target.reset();
        if (qrInfo) {
            document.getElementById('title').value = qrInfo.location_label || '';
        }
    } catch (err) {
        msg.className = 'work-message is-error';
        msg.textContent = err.message || '网络异常';
        msg.hidden = false;
    } finally {
        btn.disabled = false;
        btn.textContent = '提交上报';
    }
});
