'use strict';

const api = window.localAccess;
const byId = id => document.getElementById(id);
let state, reading = 0, busy = false;

function showRoots(next) {
  const roots = next.allowedRoots;
  const list = byId('roots');
  if (state && state.allowedRoots.length === roots.length &&
      roots.every((root, index) => state.allowedRoots[index] === root) &&
      JSON.stringify(state.writableRoots) === JSON.stringify(next.writableRoots)) return;
  list.replaceChildren();
  for (const root of roots) {
    const item = document.createElement('li');
    item.className = 'split';
    const info = document.createElement('div');
    info.className = 'directory';
    const title = document.createElement('strong');
    const path = document.createElement('small');
    // A backslash is a valid filename character on POSIX.
    title.textContent = root.slice(root.lastIndexOf(root.startsWith('/') ? '/' : '\\') + 1);
    path.textContent = root;
    const writable = next.writableRoots.includes(root);
    const badge = document.createElement('span');
    badge.className = writable ? 'badge violet' : 'badge';
    badge.textContent = writable ? '可读写 · 写删确认' : '仅只读';
    info.append(title, badge, path);
    const select = document.createElement('select');
    select.setAttribute('aria-label', root + ' 的访问权限');
    for (const [value, label] of [['read', '仅只读'], ['readwrite', '可读写（写删确认）']]) {
      const option = document.createElement('option');
      option.value = value; option.textContent = label; select.append(option);
    }
    select.value = writable ? 'readwrite' : 'read';
    select.addEventListener('change', () => {
      void run(() => api.setDirectoryAccess(root, select.value), '权限保存失败，请重试。').then(ok => {
        if (!ok) select.value = state.writableRoots.includes(root) ? 'readwrite' : 'read';
      });
    });
    const remove = document.createElement('button');
    remove.textContent = '移除';
    remove.setAttribute('aria-label', '移除 ' + root);
    remove.addEventListener('click', async () => {
      if (await run(() => api.removeDirectory(root), '未能移除目录，请重试。')) byId('add').focus();
    });
    const actions = document.createElement('div');
    actions.className = 'root-actions'; actions.append(select, remove);
    item.append(info, actions);
    list.append(item);
  }
}

function updateControls() {
  for (const control of document.querySelectorAll('button, input, select')) control.disabled = busy || !state;
  byId('emergencyStop').disabled = !state?.controlling && !state?.commandRunning;
  if (!state || busy) return;
  byId('add').disabled = !state.canRevoke || state.allowedRoots.length >= 32;
  byId('addFirst').disabled = byId('add').disabled;
  byId('preferred').disabled = !state.canRevoke;
  byId('logoutAll').disabled = !state.canRevoke;
  byId('pause').disabled = state.connection === 'revoked';
  byId('desktopControl').disabled = !state.permissions.supported || !state.canRevoke ||
    (!state.desktopControlEnabled && (state.paused || !state.permissions.accessibility || !state.permissions.screen));
  byId('commandExec').disabled = !state.canRevoke || (!state.commandExecEnabled && (state.paused || state.writableRoots.length === 0));
  byId('accessibilityGrant').disabled = state.permissions.accessibility;
  byId('screenGrant').disabled = state.permissions.screen;
}

async function refresh() {
  const request = ++reading;
  const next = await api.read();
  if (request !== reading) return;
  showRoots(next);
  state = next;
  byId('deviceName').textContent = state.deviceName;
  byId('preferredBadge').hidden = !state.preferred;
  byId('preferred').checked = state.preferred;
  byId('pause').textContent = state.paused ? '恢复本机助手' : '暂停本机助手';
  byId('connection').dataset.state = state.connection;
  byId('connection').textContent = state.connectionLabel;
  byId('platform').textContent = state.platform + ' · 本机访问 · v' + state.version;
  byId('detail').textContent = state.detail;
  byId('detail').hidden = state.connection !== 'offline' && state.connection !== 'revoked';
  byId('count').textContent = state.allowedRoots.length + ' / 32';
  byId('empty').hidden = state.allowedRoots.length > 0;
  byId('notice').textContent = state.notice;
  byId('desktopControl').checked = state.desktopControlEnabled;
  byId('commandExec').checked = state.commandExecEnabled;
  byId('commandStatus').textContent = state.commandRunning ? '正在执行本机命令 · 点击急停' : state.commandExecEnabled ? '已开启' : '已关闭（默认）';
  byId('controlStatus').textContent = state.controlling ? '正在操控中' : state.desktopControlEnabled ? '已开启待命' : '已关闭（默认）';
  byId('controlStatus').dataset.active = String(state.controlling);
  byId('macPermissions').hidden = !state.permissions.supported;
  byId('unsupportedControl').hidden = state.permissions.supported;
  byId('unsupportedControl').textContent = state.platform === 'Windows' ?
    'Windows 桌面操控即将支持，当前授权文件夹读写删已可用。' : '当前平台暂不支持桌面操控，授权文件夹读写删已可用。';
  for (const kind of ['accessibility', 'screen']) {
    byId(kind + 'Status').textContent = state.permissions[kind] ? '已授权' : '待授权';
    byId(kind + 'Status').dataset.granted = String(state.permissions[kind]);
  }
  byId('emergencyStop').hidden = !state.controlling && !state.commandRunning;
  updateControls();
}

async function run(action, failure) {
  if (busy || !state) return false;
  const focus = document.activeElement;
  busy = true;
  updateControls();
  byId('feedback').textContent = '';
  try {
    await action();
    await refresh();
    return true;
  } catch {
    byId('feedback').textContent = failure;
    if (state) { byId('preferred').checked = state.preferred; byId('desktopControl').checked = state.desktopControlEnabled; byId('commandExec').checked = state.commandExecEnabled; }
    return false;
  } finally {
    busy = false;
    updateControls();
    if (focus?.isConnected && document.activeElement === document.body) focus.focus();
  }
}

function editName(editing) {
  byId('feedback').textContent = '';
  byId('nameForm').hidden = !editing;
  byId('nameView').hidden = editing;
  if (editing) {
    const input = byId('nameInput');
    input.value = state.deviceName;
    input.focus();
    input.select();
  } else byId('edit').focus();
}

byId('edit').onclick = () => editName(true);
byId('cancel').onclick = () => editName(false);
byId('nameInput').onkeydown = event => {
  if (event.key === 'Escape' && !event.isComposing) editName(false);
};
byId('nameForm').onsubmit = async event => {
  event.preventDefault();
  const name = byId('nameInput').value.trim();
  if (!name) {
    byId('feedback').textContent = '请输入设备名称。';
    byId('nameInput').focus();
    return;
  }
  if (await run(() => api.setDeviceName(name), '保存失败，请检查设备名称后重试。')) editName(false);
};
byId('add').onclick = byId('addFirst').onclick = () =>
  run(() => api.addDirectory(), '未能授权该目录。请选择可访问的工作文件夹，系统目录、敏感目录和磁盘根目录无法添加。');
byId('preferred').onchange = event => {
  const checked = event.target.checked;
  void run(() => api.setPreferred(checked), '首选设备保存失败，请重试。');
};
byId('pause').onclick = () => run(() => api.setPaused(!state.paused), '暂停设置保存失败，请重试。');
byId('logout').onclick = () => run(() => api.logout(), '退出登录失败，请重试。');
byId('logoutAll').onclick = () => run(() => api.logoutAll(), '退出所有桌面设备失败，请重试。');

byId('desktopControl').onchange = event => {
  const enabled = event.target.checked;
  void run(() => api.setDesktopControlEnabled(enabled), '无法开启操控。请检查系统权限、暂停状态及急停快捷键是否可用。');
};
byId('commandExec').onchange = event => {
  const enabled = event.target.checked;
  void run(() => api.setCommandExecEnabled(enabled), '无法保存命令执行设置，请重试。');
};
for (const kind of ['accessibility', 'screen']) byId(kind + 'Grant').onclick = () =>
  run(() => api.openPermission(kind), '无法打开系统设置，请手动前往隐私与安全性设置。');
byId('refreshPermissions').onclick = () => load();
byId('emergencyStop').onclick = () => {
  void api.emergencyStop().then(load).catch(() => { byId('feedback').textContent = '急停设置保存失败，请关闭本机助手。'; load(); });
};
window.addEventListener('focus', () => load());
setInterval(() => { if (!document.hidden && !busy) load(); }, 3000);

function load() {
  void refresh().catch(() => { byId('feedback').textContent = '无法读取本机设置，请重新打开设置窗。'; });
}
updateControls();
api.onChanged(load);
load();
