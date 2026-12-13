import fs from 'node:fs';
import path from 'node:path';

export const desktopTools = JSON.parse(fs.readFileSync(new URL('./desktop-tools.json', import.meta.url), 'utf8'));
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const executableSuffixes = ['.exe', '.com', '.bat', '.cmd', '.ps1', '.psm1', '.sh', '.py', '.pl', '.rb', '.php', '.lua'];
function programName(value) {
  let name = path.basename(value.replaceAll('\\', '/')).toLowerCase();
  let previous;
  do {
    previous = name;
    for (const suffix of executableSuffixes) if (name.endsWith(suffix)) { name = name.slice(0, -suffix.length); break; }
  } while (name !== previous);
  return name;
}
export const errors = {
  UNAUTHORIZED: '认证凭据无效或已过期。',
  TOKEN_REVOKED: '桌面登录凭据已被撤销，请重新登录。',
  DESKTOP_NOT_ADMITTED: '当前账号尚未开通桌面端本地助手权限。',
  PROTOCOL_VERSION_UNSUPPORTED: '桌面客户端协议版本不兼容，请升级到最新版本。',
  DEVICE_LIMIT_EXCEEDED: '当前账号同时在线桌面设备数已达上限（5 台）。',
  DEVICE_OFFLINE: '桌面客户端当前未连接，请提醒用户打开桌面端确认已连接后再试，不要循环自动重试。',
  DEVICE_NOT_FOUND: '指定的 device_id 不在线或不存在。',
  DEVICE_DISCONNECTED: '执行中途桌面端断开连接，请确认桌面端重连后再试。',
  NO_ALLOWED_ROOTS: '桌面端尚未配置任何授权目录，请在桌面端设置中添加允许访问的文件夹。',
  PATH_NOT_ALLOWED: '目标路径不在已授权的目录白名单内（或符号链接指向白名单之外）。',
  SENSITIVE_PATH_BLOCKED: '目标命中敏感文件或系统目录保护规则，禁止访问。',
  PATH_NOT_FOUND: '白名单内的目标路径不存在。',
  NOT_A_DIRECTORY: '目标路径不是目录。',
  NOT_A_REGULAR_FILE: '目标路径不是普通文件，无法读取。',
  BINARY_FILE_UNSUPPORTED: '目标文件为二进制格式，阶段 2 仅支持读取 UTF-8 文本文件。',
  FILE_TOO_LARGE: '目标文件超过单文件读取大小上限（20 MiB）。',
  PAYLOAD_TOO_LARGE: '请求或响应数据超过单次传输上限，请缩小读取范围或行数。',
  INVALID_PARAMS: '参数缺失、类型无效或超出允许范围。',
  TOOL_NOT_SUPPORTED: '当前设备或协议阶段不支持该工具，请升级桌面端。',
  TOOL_TIMEOUT: '等待本机响应超时（已自动取消），请缩小范围或稍后重试。',
  CONFIRM_TIMEOUT: '等待本机确认超时，请稍后重试。',
  CONCURRENCY_LIMIT_EXCEEDED: '本机并发请求数已达上限，请等待当前操作完成后再试。',
  INTERNAL_ERROR: '执行过程中发生内部错误（不回传敏感详情）。',
  WRITE_ACCESS_DISABLED: '该授权目录目前为只读模式，请在桌面端本机访问设置中将该目录切换为「可读写」后再试。',
  DESKTOP_CONTROL_DISABLED: '桌面端尚未开启「本机桌面操控」总开关（默认关闭），请提醒用户在桌面端设置中手动开启并完成系统权限授权后再试。',
  PERMISSION_REQUIRED: '桌面端缺少必要的系统权限（如 macOS 辅助功能或屏幕录制权限），请提醒用户在桌面端本机访问设置中完成授权后再试。',
  USER_REJECTED: '用户拒绝了本次本机操作请求，请停止该操作并尊重用户决定，不要重复弹窗。',
  USER_STOPPED: '用户已触发桌面操控一键急停，操控已立即中断，请停止后续桌面操作并告知用户。',
  FILE_EXISTS: '目标文件已存在且当前调用禁止覆盖。',
  UNSUPPORTED_PLATFORM: '当前桌面设备操作系统暂不支持此操作。',
  COMMAND_EXEC_DISABLED: '桌面端尚未开启本机命令执行，请在设置中手动开启后再试。',
  CANCELLED: '本机命令已取消。',
};
export function failure(code, details) {
  if (!Object.hasOwn(errors, code)) code = 'INTERNAL_ERROR';
  return { isError: true, content: [{ type: 'text', text: `[${code}] ${errors[code]}` },
    ...(details ? [{ type: 'text', text: JSON.stringify(details) }] : [])] };
}
export function success(data, toolName) {
  if (toolName === 'desktop_capture_screen' && typeof data.image_base64 === 'string' && data.image_base64.length
    && ['image/jpeg', 'image/png', 'image/webp'].includes(data.mime_type)) {
    const { image_base64, ...metadata } = data;
    return { isError: false, content: [{ type: 'image', data: image_base64, mimeType: data.mime_type },
      { type: 'text', text: JSON.stringify(metadata) }] };
  }
  return { isError: false, content: [{ type: 'text', text: JSON.stringify(data) }] };
}
function validValue(rule, value) {
  if (rule.type === 'array') {
    return Array.isArray(value) && value.length <= (rule.maxItems ?? Infinity) && value.every(item => validValue(rule.items, item));
  }
  if (rule.type === 'integer' ? !Number.isSafeInteger(value) : typeof value !== rule.type) return false;
  if (rule.enum && !rule.enum.includes(value)) return false;
  if (typeof value === 'string' && (value.length < (rule.minLength ?? 0) || value.length > (rule.maxLength ?? Infinity))) return false;
  if (typeof value === 'number' && (!Number.isFinite(value) || value < (rule.minimum ?? -Infinity) || value > (rule.maximum ?? Infinity))) return false;
  return true;
}
export function validArguments(schema, args) {
  if (!object(args) || (schema.required || []).some(key => !Object.hasOwn(args, key))) return false;
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) return false;
    if (!validValue(schema.properties[key], value)) return false;
  }
  if (args.content !== undefined && Buffer.byteLength(args.content, 'utf8') > 2097152) return false;
  if (schema.properties?.command) {
    if (/\0|[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(args.command)) return false;
    if (args.args?.some(value => /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value))) return false;
    if (args.reason && /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(args.reason)) return false;
    const executable = programName(args.command);
    if (['cmd','powershell','pwsh','bash','sh','zsh','fish','dash','ksh','csh','tcsh','wscript','cscript','mshta','osascript','env','rundll32','regsvr32','node','python','python3','py','perl','ruby','php','lua'].includes(executable)
      || /^python(?:3)?(?:\.\d+)*$/.test(executable)) return false;
  }
  if (['move', 'click', 'double_click', 'right_click', 'drag'].includes(args.action)
    && !['x', 'y', ...(args.action === 'drag' ? ['to_x', 'to_y'] : [])].every(key => Number.isFinite(args[key]))) return false;
  if (args.action === 'scroll' && (!(args.delta_x || args.delta_y) || (args.x === undefined) !== (args.y === undefined))) return false;
  if (args.action === 'type_text' && args.text === undefined) return false;
  if (args.action === 'key_press' && args.key === undefined) return false;
  return args.end_line === undefined || args.end_line >= (args.start_line ?? 1);
}

/** Lexical checks only. The desktop owns realpath, filesystem access and final authorization. */
export function precheck(target, roots, platform) {
  if (!roots.length) return 'NO_ALLOWED_ROOTS';
  if (target === undefined) return null;
  const win = platform === 'win32', paths = win ? path.win32 : path.posix;
  if (target.includes('\0') || (win ? !/^[a-z]:[\\/]/i.test(target) : !paths.isAbsolute(target))) return 'PATH_NOT_ALLOWED';
  const normalized = paths.normalize(target);
  // Windows aliases must match the same sensitive rules as their base names.
  // Keep the drive colon, but strip ADS suffixes before trailing dots/spaces.
  const sensitiveSegments = value => value.replaceAll('\\', '/').toLowerCase().split('/').map((part, index) =>
    win && !(index === 0 && /^[a-z]:$/.test(part)) ? part.split(':', 1)[0].replace(/[. ]+$/, '') : part);
  const slash = sensitiveSegments(normalized).join('/');
  const segments = sensitiveSegments(target);
  if (segments.some(part => part.startsWith('.env') || ['.ssh', '.aws', '.gnupg', '.kube', '.git-credentials', '.npmrc', '.pypirc', '.netrc'].includes(part)
      || /\.(pem|key|p12|pfx|jks|kdbx)$/.test(part))
    || /(?:^|\/)\.docker\/config\.json(?:\/|$)/.test(slash)
    || /^(?:\/system|\/library|\/etc|\/private\/(?:etc|var)|\/proc|\/sys|\/dev|[a-z]:\/(?:windows|program files(?: \(x86\))?|programdata))(?:\/|$)/.test(slash)
    || /\/(?:\.config\/(?:google-chrome|chromium|microsoft-edge|bravesoftware)|\.mozilla\/firefox)(?:\/|$)/.test(slash)
    || /\/(?:library\/(?:keychains|cookies|safari|application support\/(?:google\/chrome|chromium|microsoft edge|bravesoftware|firefox))|appdata\/(?:local\/(?:google\/chrome\/user data|microsoft\/edge\/user data)|roaming\/mozilla\/firefox))(?:\/|$)/.test(slash)) return 'SENSITIVE_PATH_BLOCKED';
  const inside = roots.some(root => {
    if (!paths.isAbsolute(root)) return false;
    const rel = paths.relative(win ? root.toLowerCase() : root, win ? normalized.toLowerCase() : normalized);
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + paths.sep) && !paths.isAbsolute(rel));
  });
  return inside ? null : 'PATH_NOT_ALLOWED';
}
