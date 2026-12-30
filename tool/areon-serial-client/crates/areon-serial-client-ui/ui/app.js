'use strict';

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args || {});
let currentConfig = null;

function $(id) { return document.getElementById(id); }
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}
function fmtTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString() : String(iso);
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.page').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $('page-' + btn.dataset.page).classList.add('active');
    if (btn.dataset.page === 'debug') loadDebug();
    if (btn.dataset.page === 'ports') loadStatus();
    if (btn.dataset.page === 'service') loadService();
  });
});

async function loadConfig() {
  currentConfig = await invoke('get_local_config');
  $('version').textContent = 'v' + currentConfig.version + ' · ' + currentConfig.os;
  $('server-url').value = currentConfig.server_url || '';
  $('client-name').value = currentConfig.client_name || '';
  $('heartbeat').value = currentConfig.heartbeat_sec || 15;
}

async function loadStatus() {
  let available = false;
  try { available = await invoke('ipc_available'); } catch (_) { available = false; }
  const pill = $('service-pill');
  if (!available) {
    pill.textContent = '后台服务未运行';
    pill.className = 'pill err';
    $('ws-pill').textContent = '—';
    $('ws-pill').className = 'pill';
    $('home-cards').innerHTML = '<div class="card"><div class="label">后台采集服务</div><div class="value">未运行</div></div>';
    $('instances-body').innerHTML = '<tr><td colspan="7" class="muted">后台服务未运行，无法读取状态</td></tr>';
    return;
  }
  pill.textContent = '后台服务运行中';
  pill.className = 'pill ok';
  const st = await invoke('ipc_call', { method: 'status', params: {} });
  const wsPill = $('ws-pill');
  const wsMap = {
    connected: ['已连接 AREON', 'ok'],
    reconnecting: ['重连中', 'warn'],
    pending_approval: ['待管理员审核', 'warn'],
    auth_failed: ['认证失败', 'err'],
    starting: ['启动中', ''],
  };
  const [wt, wc] = wsMap[st.ws_status] || [st.ws_status || '未知', ''];
  wsPill.textContent = wt;
  wsPill.className = 'pill ' + wc;

  const instances = st.instances || [];
  const online = instances.filter((i) => i.local_status === 'connected').length;
  const errorCount = instances.filter((i) => ['error', 'port_busy', 'port_missing', 'disconnected', 'invalid_port', 'open_failed'].includes(i.local_status)).length;
  const lastData = instances.map((i) => i.last_data_at).filter(Boolean).sort().pop();
  const cards = [
    ['客户端编号', st.client_no || '未注册'],
    ['授权状态', st.authorized ? '已授权' : (st.ws_status === 'pending_approval' ? '待审核' : '未授权')],
    ['串口总数', instances.length],
    ['在线串口', online],
    ['异常串口', errorCount],
    ['缓存待补传', st.cache_frames],
    ['最近数据时间', fmtTime(lastData)],
    ['最近错误', st.ws_last_error || instances.map((i) => i.last_error).filter(Boolean)[0] || '-'],
  ];
  $('home-cards').innerHTML = cards.map(([k, v]) =>
    `<div class="card"><div class="label">${esc(k)}</div><div class="value">${esc(v)}</div></div>`).join('');

  $('instances-body').innerHTML = instances.length ? instances.map((i) => `
    <tr>
      <td>${esc(i.instance_id)}</td>
      <td>${esc(i.port_name)}</td>
      <td>${esc(i.device_no || '未绑定')}</td>
      <td>${esc(i.local_status)}${i.last_error ? ' · ' + esc(i.last_error) : ''}</td>
      <td>${esc(i.frames_received)}</td>
      <td>${esc(fmtTime(i.last_data_at))}</td>
      <td><button data-del="${esc(i.instance_id)}" class="btn-del-inst">删除本地配置</button></td>
    </tr>`).join('') : '<tr><td colspan="7" class="muted">暂无串口实例（等待管理员在 AREON 绑定并下发，或在下方添加本地串口配置）</td></tr>';
  document.querySelectorAll('.btn-del-inst').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('仅删除本地串口配置，不影响 AREON 正式设备档案与历史数据。确认删除？')) return;
    try {
      await invoke('ipc_call', { method: 'delete_local_instance', params: { instance_id: b.dataset.del } });
      loadStatus();
    } catch (e) { alert(String(e)); }
  }));
}

async function loadService() {
  const rows = [];
  const available = await invoke('ipc_available');
  rows.push(['后台服务', available ? '运行中' : '未运行']);
  if (available) {
    const st = await invoke('ipc_call', { method: 'status', params: {} });
    rows.push(['客户端编号', st.client_no || '未注册']);
    rows.push(['服务端地址', st.server_url || '-']);
    rows.push(['连接状态', st.ws_status || '-']);
    rows.push(['配置版本', st.config_version || '-']);
    rows.push(['最近心跳', fmtTime(st.last_heartbeat_at)]);
    rows.push(['服务端开关', st.service_enabled ? '已启用' : '已停用']);
    rows.push(['本地缓存', st.cache_frames + ' 帧 / ' + st.cache_bytes + ' 字节']);
    rows.push(['最近错误', st.ws_last_error || '-']);
  }
  $('service-info').innerHTML = rows.map(([k, v]) => `<div><span class="k">${esc(k)}</span><span>${esc(v)}</span></div>`).join('');
}

async function loadDebug() {
  try {
    const res = await invoke('ipc_call', { method: 'debug_recent', params: { limit: 200 } });
    const showHex = $('debug-hex').checked;
    const items = (res.items || []).slice().reverse();
    $('debug-list').innerHTML = items.length ? items.map((d) => {
      const body = showHex ? (d.raw_hex || '') : (d.raw_text || '');
      return `<div class="debug-item"><div class="meta">${esc(fmtTime(d.collection_timestamp))} · ${esc(d.instance_id || '-')} · ${esc(d.kind)} · ${esc(d.status || '')} · 上传:${esc(d.upload_status || '-')} ${d.detail ? '· ' + esc(d.detail) : ''}</div>${esc(body || '(空)')}</div>`;
    }).join('') : '<div class="muted">暂无调试数据</div>';
  } catch (e) {
    $('debug-list').innerHTML = `<div class="muted">${esc(String(e))}</div>`;
  }
}

function readInstanceForm() {
  return {
    instance_id: $('inst-id').value.trim(),
    port_name: $('inst-port').value.trim(),
    label: $('inst-label').value.trim(),
    enabled: true,
    params: {
      baud_rate: Number($('inst-baud').value) || 9600,
      data_bits: Number($('inst-data-bits').value) || 8,
      stop_bits: Number($('inst-stop-bits').value) || 1,
      parity: $('inst-parity').value,
      flow_control: $('inst-flow').value,
      receive_timeout_ms: Number($('inst-read-timeout').value) || 200,
      write_timeout_ms: Number($('inst-write-timeout').value) || 1000,
      buffer_limit_bytes: Number($('inst-buffer').value) || 65536,
      auto_reconnect: $('inst-auto-reconnect').checked,
      reconnect_interval_ms: Number($('inst-reconnect-ms').value) || 3000,
    },
  };
}

$('btn-save-config').addEventListener('click', async () => {
  try {
    await invoke('save_local_config', {
      serverUrl: $('server-url').value.trim(),
      clientName: $('client-name').value.trim(),
      heartbeatSec: Number($('heartbeat').value) || 15,
    });
    $('register-result').textContent = '配置已保存';
    loadConfig();
  } catch (e) { $('register-result').textContent = String(e); }
});

$('btn-register').addEventListener('click', async () => {
  const btn = $('btn-register');
  const name = $('client-name').value.trim();
  if (!name) { $('register-result').textContent = '请先填写客户端名称'; return; }
  btn.disabled = true;
  $('register-result').textContent = '正在注册…';
  try {
    const res = await invoke('register_client', {
      serverUrl: $('server-url').value.trim(),
      name,
      hostname: currentConfig && currentConfig.hostname || '',
    });
    $('register-result').textContent = `注册成功（${res.client_no}，状态 ${res.status}）：${res.message || res.note}`;
    loadConfig();
  } catch (e) {
    $('register-result').textContent = '注册失败：' + String(e);
  } finally {
    btn.disabled = false;
  }
});

$('btn-list-ports').addEventListener('click', async () => {
  try {
    const res = await invoke('ipc_call', { method: 'list_ports', params: {} });
    $('ports-list').textContent = (res.ports || []).map((p) => p.port_name + '(' + p.kind + ')').join('、') || '未发现串口';
  } catch (e) { $('ports-list').textContent = String(e); }
});

$('btn-save-instance').addEventListener('click', async () => {
  const inst = readInstanceForm();
  if (!inst.instance_id || !inst.port_name) { $('instance-result').textContent = '实例 ID 与串口名称必填'; return; }
  try {
    await invoke('ipc_call', { method: 'update_local_instance', params: { instance: inst } });
    $('instance-result').textContent = '已保存，后台服务将按新参数重连该串口';
    loadStatus();
  } catch (e) { $('instance-result').textContent = String(e); }
});

$('btn-test-port').addEventListener('click', async () => {
  const inst = readInstanceForm();
  if (!inst.port_name) { $('instance-result').textContent = '请填写串口名称'; return; }
  $('instance-result').textContent = '正在测试串口…';
  try {
    const res = await invoke('ipc_call', { method: 'test_port', params: { port_name: inst.port_name, params: inst.params } });
    $('instance-result').textContent = `测试成功：${res.port_name} 可打开（读取样本 ${res.sample_bytes} 字节）`;
  } catch (e) {
    $('instance-result').textContent = '测试失败：' + String(e);
  }
});

$('btn-debug-refresh').addEventListener('click', loadDebug);
$('debug-hex').addEventListener('change', loadDebug);

$('btn-request-config').addEventListener('click', async () => {
  try { await invoke('ipc_call', { method: 'request_config', params: {} }); loadService(); } catch (e) { alert(String(e)); }
});
$('btn-reload-config').addEventListener('click', async () => {
  try { await invoke('ipc_call', { method: 'reload_config', params: {} }); loadService(); } catch (e) { alert(String(e)); }
});
$('btn-logs').addEventListener('click', async () => {
  try {
    const lines = await invoke('read_logs', { maxLines: 200 });
    $('logs-box').textContent = lines.join('\n') || '暂无日志';
  } catch (e) { $('logs-box').textContent = String(e); }
});

$('btn-diag').addEventListener('click', async () => {
  $('diag-box').textContent = '诊断中…';
  try {
    const res = await invoke('network_diag', { serverUrl: $('server-url').value.trim() });
    $('diag-box').textContent = JSON.stringify(res, null, 2);
  } catch (e) { $('diag-box').textContent = '诊断失败：' + String(e); }
});

(async function boot() {
  try {
    await loadConfig();
    await loadStatus();
  } catch (e) {
    console.error(e);
  }
})();
