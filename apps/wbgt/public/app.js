function tickClock() {
    document.getElementById('clock').innerText = new Date().toLocaleTimeString('zh-CN', { hour12: false });
}
tickClock();
setInterval(tickClock, 1000);

const barChart = echarts.init(document.getElementById('barChart'));
const lineChart = echarts.init(document.getElementById('lineChart'));

let globalHistoryData = [];

const SERIES_COLORS = { ta: '#2f6db0', rh: '#3a9a9a', tg: '#7d8794', wbgt: '#d9731a' };

const barOption = {
    grid: { top: 30, bottom: 30, left: 48, right: 48 },
    tooltip: {
        trigger: 'axis',
        formatter: function (params) {
            let res = params[0].name + '<br/>';
            params.forEach(item => {
                const unit = item.dataIndex === 1 ? '%' : '°C';
                res += item.marker + item.seriesName + '：<b>' + item.value + '</b> ' + unit + '<br/>';
            });
            return res;
        }
    },
    xAxis: {
        type: 'category',
        data: ['气温', '相对湿度', 'WBGT'],
        axisLabel: { fontSize: 12 },
        axisTick: { show: false }
    },
    yAxis: [
        { type: 'value', name: '°C', position: 'left', splitLine: { lineStyle: { type: 'dashed' } } },
        { type: 'value', name: '%', position: 'right', max: 100, splitLine: { show: false } }
    ],
    series: [{
        name: '当前值',
        type: 'bar',
        data: [0, 0, 0],
        itemStyle: {
            color: function (params) {
                return [SERIES_COLORS.ta, SERIES_COLORS.rh, SERIES_COLORS.wbgt][params.dataIndex];
            },
            borderRadius: [2, 2, 0, 0]
        },
        barWidth: '36%',
        label: {
            show: true,
            position: 'top',
            fontSize: 12,
            formatter: function (p) { return p.dataIndex === 1 ? p.value + '%' : p.value + '°C'; }
        }
    }]
};

const lineOption = {
    grid: { top: 24, bottom: 30, left: 44, right: 20 },
    tooltip: { trigger: 'axis' },
    legend: { show: false },
    xAxis: { type: 'time', splitLine: { show: false } },
    yAxis: { type: 'value', scale: true },
    series: [
        { name: '气温', type: 'line', showSymbol: false, itemStyle: { color: SERIES_COLORS.ta }, lineStyle: { width: 1.5 }, data: [] },
        { name: '相对湿度', type: 'line', showSymbol: false, itemStyle: { color: SERIES_COLORS.rh }, lineStyle: { width: 1.5 }, data: [] },
        { name: '黑球温度', type: 'line', showSymbol: false, itemStyle: { color: SERIES_COLORS.tg }, lineStyle: { width: 1.5 }, data: [] },
        { name: 'WBGT', type: 'line', showSymbol: false, itemStyle: { color: SERIES_COLORS.wbgt }, lineStyle: { width: 2.5 }, data: [] }
    ]
};

barChart.setOption(barOption);
lineChart.setOption(lineOption);

function applyWbgtChartTheme() {
    const dark = document.documentElement.getAttribute('data-theme') === 'dark';
    const axis = dark ? '#96a3af' : '#67737f';
    const label = dark ? '#dde4eb' : '#25313d';
    const split = dark ? '#2e3945' : '#e7ebef';
    const line = dark ? '#364250' : '#d6dce2';
    const font = { fontFamily: '"Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif' };
    const axisLine = { lineStyle: { color: line } };
    barChart.setOption({
        textStyle: font,
        xAxis: { axisLabel: { color: label }, axisLine },
        yAxis: [
            { axisLabel: { color: axis }, nameTextStyle: { color: axis }, splitLine: { lineStyle: { color: split, type: 'dashed' } } },
            { axisLabel: { color: axis }, nameTextStyle: { color: axis } }
        ],
        series: [{ label: { color: label } }]
    });
    lineChart.setOption({
        textStyle: font,
        xAxis: { axisLabel: { color: axis }, axisLine },
        yAxis: { axisLabel: { color: axis }, splitLine: { lineStyle: { color: split } } }
    });
}
applyWbgtChartTheme();
window.addEventListener('platform-theme-change', applyWbgtChartTheme);

const riskThresholds = { low: 18, medium: 23, high: 28, veryHigh: 30 };

function renderRiskRanges() {
    const t = riskThresholds;
    const ranges = {
        low: '< ' + t.low + '°C',
        medium: t.low + '–' + t.medium + '°C',
        high: t.medium + '–' + t.high + '°C',
        'very-high': t.high + '–' + t.veryHigh + '°C',
        extreme: '≥ ' + t.veryHigh + '°C'
    };
    document.querySelectorAll('[data-range]').forEach(el => {
        el.textContent = ranges[el.dataset.range] || '';
    });
}

function loadRiskThresholds() {
    fetch('/api/runtime-config', { credentials: 'same-origin' })
        .then(res => res.json())
        .then(data => {
            const w = data && data.settings && data.settings.wbgt;
            if (!w) return;
            const low = Number(w.risk_low_max);
            const medium = Number(w.risk_medium_max);
            const high = Number(w.risk_high_max);
            const veryHigh = Number(w.risk_very_high_max);
            if ([low, medium, high, veryHigh].every(Number.isFinite)) {
                riskThresholds.low = low;
                riskThresholds.medium = medium;
                riskThresholds.high = high;
                riskThresholds.veryHigh = veryHigh;
                renderRiskRanges();
            }
        })
        .catch(err => console.warn('读取 WBGT 阈值失败，使用默认值', err));
}

const RISK_LEVELS = [
    { key: 'low', label: '低风险' },
    { key: 'medium', label: '中等风险' },
    { key: 'high', label: '高风险' },
    { key: 'very-high', label: '极高风险' },
    { key: 'extreme', label: '极端风险' }
];

function riskLevelOf(wbgt) {
    if (wbgt < riskThresholds.low) return RISK_LEVELS[0];
    if (wbgt < riskThresholds.medium) return RISK_LEVELS[1];
    if (wbgt < riskThresholds.high) return RISK_LEVELS[2];
    if (wbgt < riskThresholds.veryHigh) return RISK_LEVELS[3];
    return RISK_LEVELS[4];
}

function updateRiskUI(wbgt) {
    const textObj = document.getElementById('riskText');
    document.getElementById('realtime-wbgt-value').innerText = wbgt.toFixed(1);
    const level = riskLevelOf(wbgt);
    RISK_LEVELS.forEach(lvl => {
        const el = document.getElementById('advice-' + lvl.key);
        if (el) el.classList.toggle('active', lvl.key === level.key);
    });
    textObj.innerText = level.label;
    textObj.dataset.level = level.key;
    document.getElementById('heat-reading').dataset.level = level.key;
}

function syncLineVisibility() {
    lineChart.setOption({
        legend: {
            selected: {
                '气温': document.getElementById('chk-ta').checked,
                '相对湿度': document.getElementById('chk-rh').checked,
                '黑球温度': document.getElementById('chk-tg').checked,
                'WBGT': document.getElementById('chk-wbgt').checked
            }
        }
    });
}
['chk-ta', 'chk-rh', 'chk-tg', 'chk-wbgt'].forEach(id => {
    document.getElementById(id).addEventListener('change', syncLineVisibility);
});

function setChartEmpty(empty) {
    document.getElementById('heat-chart-empty').hidden = !empty;
}

function filterAndRenderTrend() {
    if (!globalHistoryData || globalHistoryData.length === 0) {
        setChartEmpty(true);
        return;
    }
    const rangeVal = document.getElementById('time-range-select').value;
    const num = parseInt(rangeVal, 10);
    let cutoffTime = Date.now();
    if (rangeVal.endsWith('m')) cutoffTime -= num * 60 * 1000;
    else if (rangeVal.endsWith('h')) cutoffTime -= num * 60 * 60 * 1000;

    const filtered = globalHistoryData.filter(item => new Date(item.created_at).getTime() >= cutoffTime);
    const pick = key => filtered.map(item => [new Date(item.created_at).getTime(), parseFloat(item[key])]);
    setChartEmpty(filtered.length === 0);
    lineChart.setOption({
        series: [{ data: pick('ta') }, { data: pick('rh') }, { data: pick('tg') }, { data: pick('wbgt') }]
    });
}
document.getElementById('time-range-select').addEventListener('change', filterAndRenderTrend);

const baseUrl = window.location.origin;
const targetSensorId = '1';

function fixed(v, digits) {
    if (v === undefined || v === null || v === '') return '—';
    const n = parseFloat(v);
    return Number.isFinite(n) ? n.toFixed(digits) : '—';
}

function renderDashboard(data) {
    if (!data || data.wbgt == null || !Number.isFinite(Number(data.wbgt))) return;
    document.body.classList.add('heat-has-reading');
    const wbgt = parseFloat(data.wbgt);
    const ta = parseFloat(data.ta);
    const rh = parseFloat(data.rh);

    document.getElementById('val-ta').textContent = fixed(data.ta, 1);
    document.getElementById('val-tg').textContent = fixed(data.tg, 1);
    document.getElementById('val-rh').textContent = fixed(data.rh, 1);
    document.getElementById('val-ws').textContent = fixed(data.ws ?? data.WS, 1);
    document.getElementById('val-sr').textContent = fixed(data.sr ?? data.se ?? data.SR ?? data.SE, 1);
    document.getElementById('val-e').textContent = fixed(data.e, 1);
    document.getElementById('val-tnw').textContent = fixed(data.tnw, 1);
    document.getElementById('val-vpd').textContent = fixed(data.vpd, 2);
    document.getElementById('val-skin').textContent = fixed(data.skin_wettedness, 1);

    const at = data.created_at ? new Date(data.created_at) : null;
    document.getElementById('heat-updated').textContent = at && !isNaN(at.getTime())
        ? '更新于 ' + at.toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
        : '';

    updateRiskUI(wbgt);
    barChart.setOption({ series: [{ data: [fixed(ta, 1), fixed(rh, 1), wbgt.toFixed(1)] }] });
}

function loadHistoryData() {
    fetch(`${baseUrl}/api/history/${targetSensorId}`)
        .then(res => res.json())
        .then(history => {
            if (!Array.isArray(history)) { setChartEmpty(true); return; }
            globalHistoryData = history;
            filterAndRenderTrend();
            syncLineVisibility();
            if (history.length > 0) renderDashboard(history[history.length - 1]);
        })
        .catch(err => {
            setChartEmpty(true);
            console.error('读取历史数据失败', err);
        });
}

function pollRealtimeData() {
    return fetch(`${baseUrl}/api/realtime/${targetSensorId}`)
        .then(res => res.json())
        .then(data => {
            if (data && data.wbgt != null && Number.isFinite(Number(data.wbgt))) {
                renderDashboard(data);
                const last = globalHistoryData[globalHistoryData.length - 1];
                if (!last || !data.created_at || new Date(data.created_at).getTime() > new Date(last.created_at).getTime()) {
                    if (!data.created_at) data.created_at = new Date().toISOString();
                    globalHistoryData.push(data);
                    filterAndRenderTrend();
                }
            }
        })
        .catch(err => console.error('读取实时数据失败', err));
}

function checkSystemStatus() {
    const badge = document.getElementById('system-status-badge');
    if (!badge) return;
    Promise.all([
        fetch(`${baseUrl}/api/health`).then(res => res.json()).catch(() => ({ status: 'error' })),
        fetch(`${baseUrl}/api/db-status`).then(res => res.json()).catch(() => ({ status: 'error' })),
        fetch(`${baseUrl}/api/mqtt-status`).then(res => res.json()).catch(() => ({ status: 'error' }))
    ]).then(([healthData, dbData, mqttData]) => {
        const isHealthOk = healthData?.status === 'ok';
        const isDbOk = dbData?.status === 'ok';
        const isMqttOk = mqttData?.status === 'ok';
        const notOkCount = [isHealthOk, isDbOk, isMqttOk].filter(ok => !ok).length;
        let text = '数据服务正常';
        if (notOkCount >= 2) text = '数据服务未就绪';
        else if (!isHealthOk) text = '健康检查失败';
        else if (!isDbOk) text = '数据库未连接';
        else if (!isMqttOk) text = '探头未连接';
        badge.textContent = text;
        badge.dataset.state = notOkCount === 0 ? 'ok' : 'error';
    }).catch(err => console.error('健康检查异常', err));
}

const manualRefreshBtn = document.getElementById('btn-manual-refresh');
if (manualRefreshBtn) {
    manualRefreshBtn.addEventListener('click', () => {
        manualRefreshBtn.disabled = true;
        checkSystemStatus();
        Promise.resolve(pollRealtimeData()).finally(() => {
            setTimeout(() => { manualRefreshBtn.disabled = false; }, 400);
        });
    });
}

function loadUser() {
    fetch('/api/session', { credentials: 'same-origin' })
        .then(res => res.json())
        .then(data => {
            if (data && data.success && data.user) document.getElementById('heat-user').textContent = data.user.username || '';
        })
        .catch(() => {});
}

var currentWbgtDevice = '';
function wbgtApi(pathname) {
    return new URL('api/' + pathname, document.baseURI).toString();
}
function renderDeviceDashboard(data) {
    if (!data) return;
    var m = data.latest || {};
    var val = function (code) {
        return m[code] && m[code].value_num != null ? m[code].value_num : null;
    };
    var wbgt = val('wbgt');
    var ta = val('temperature');
    var rh = val('humidity');
    var tg = val('black_globe_temperature');
    document.getElementById('val-ta').textContent = fixed(ta, 1);
    document.getElementById('val-tg').textContent = fixed(tg, 1);
    document.getElementById('val-rh').textContent = fixed(rh, 1);
    document.getElementById('val-ws').textContent = fixed(val('wind_speed'), 1);
    document.getElementById('val-tnw').textContent = fixed(val('natural_wet_bulb_temperature'), 1);
    var sensorStatus = m.sensor_status ? (m.sensor_status.value_text || '') : '';
    var updated = document.getElementById('heat-updated');
    var at = data.last_captured_at ? new Date(data.last_captured_at) : null;
    updated.textContent = (at && !isNaN(at.getTime())
        ? '更新于 ' + at.toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
        : '')
        + (sensorStatus ? ' · 设备状态：' + sensorStatus : '');
    if (wbgt == null || !Number.isFinite(Number(wbgt))) {
        document.getElementById('realtime-wbgt-value').textContent = '--.-';
        var rt = document.getElementById('riskText');
        rt.innerText = sensorStatus && /error|fault|invalid|fail|异常|故障|错误|失效/i.test(sensorStatus)
            ? '传感器异常，不生成风险等级' : '无 WBGT 读数';
        rt.dataset.level = 'none';
        document.getElementById('heat-reading').dataset.level = 'none';
        setChartEmpty(!(globalHistoryData && globalHistoryData.length));
        return;
    }
    document.body.classList.add('heat-has-reading');
    document.getElementById('realtime-wbgt-value').innerText = Number(wbgt).toFixed(1);
    if (data.risk && data.risk.thresholds) {
        riskThresholds.low = data.risk.thresholds.low_max;
        riskThresholds.medium = data.risk.thresholds.medium_max;
        riskThresholds.high = data.risk.thresholds.high_max;
        riskThresholds.veryHigh = data.risk.thresholds.very_high_max;
        renderRiskRanges();
    } else {
        loadRiskThresholds();
    }
    updateRiskUI(Number(wbgt));
    if (data.risk) {
        var rt2 = document.getElementById('riskText');
        rt2.innerText = data.risk.label + (data.risk.rule_source === 'rule' ? '（规则 #' + data.risk.rule_id + '）' : '（系统阈值）');
        rt2.dataset.level = data.risk.level === 'very_high' ? 'very-high' : data.risk.level;
        document.getElementById('heat-reading').dataset.level = data.risk.level === 'very_high' ? 'very-high' : data.risk.level;
    }
    barChart.setOption({ series: [{ data: [fixed(ta, 1), fixed(rh, 1), Number(wbgt).toFixed(1)] }] });
}
function loadDeviceView(deviceNo) {
    currentWbgtDevice = deviceNo || '';
    if (!currentWbgtDevice) {
        loadHistoryData();
        pollRealtimeData();
        return;
    }
    return Promise.all([
        fetch(wbgtApi('wbgt-devices/' + encodeURIComponent(currentWbgtDevice) + '/latest'), { credentials: 'same-origin' }).then(function (r) { return r.json(); }),
        fetch(wbgtApi('wbgt-devices/' + encodeURIComponent(currentWbgtDevice) + '/history?hours=12'), { credentials: 'same-origin' }).then(function (r) { return r.json(); })
    ]).then(function (arr) {
        if (arr[0] && arr[0].success) renderDeviceDashboard(arr[0].data);
        if (arr[1] && arr[1].success) {
            globalHistoryData = (arr[1].data && arr[1].data.items) || [];
            filterAndRenderTrend();
            syncLineVisibility();
        }
    }).catch(function (err) {
        console.error('读取设备 WBGT 数据失败', err);
        setChartEmpty(true);
    });
}
function loadWbgtDevices() {
    var sel = document.getElementById('wbgt-device-select');
    if (!sel) return;
    fetch(wbgtApi('wbgt-devices'), { credentials: 'same-origin' })
        .then(function (r) { return r.json(); })
        .then(function (res) {
            if (!res || !res.success) return;
            var items = (res.data && res.data.items) || [];
            sel.innerHTML = '<option value="">原生探头 1</option>' + items.map(function (d) {
                return '<option value="' + String(d.device_no).replace(/"/g, '&quot;') + '">' +
                    (d.name || d.device_no) + '（' + d.device_no + '）</option>';
            }).join('');
            if (currentWbgtDevice) sel.value = currentWbgtDevice;
        })
        .catch(function () { /* 无权限或无设备时保留原生探头 */ });
}
var deviceSelect = document.getElementById('wbgt-device-select');
if (deviceSelect) {
    deviceSelect.addEventListener('change', function () { loadDeviceView(deviceSelect.value); });
}

renderRiskRanges();
loadRiskThresholds();
loadUser();
loadWbgtDevices();
checkSystemStatus();
setInterval(checkSystemStatus, 5000);

loadHistoryData();
setInterval(function () {
    if (currentWbgtDevice) loadDeviceView(currentWbgtDevice);
    else pollRealtimeData();
}, 300000);

window.addEventListener('resize', () => { barChart.resize(); lineChart.resize(); });

document.querySelectorAll('.heat-details').forEach(section => {
    section.addEventListener('toggle', () => {
        if (section.open) requestAnimationFrame(() => barChart.resize());
    });
});
