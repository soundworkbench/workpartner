const messages = {
  WRITE_ACCESS_DISABLED: '该目录未开启读写权限。',
  DESKTOP_CONTROL_DISABLED: '本机桌面操控尚未开启。',
  COMMAND_EXEC_DISABLED: '本机命令执行尚未开启。',
  CANCELLED: '本机命令已取消。',
  PERMISSION_REQUIRED: '请先授予辅助功能与屏幕录制权限。',
  USER_REJECTED: '用户拒绝了本次操作。',
  USER_STOPPED: '用户已停止本次操作。',
  FILE_EXISTS: '目标已存在，请选择其他路径或明确允许覆盖。',
  UNSUPPORTED_PLATFORM: '当前平台暂不支持桌面操控。',
  NO_ALLOWED_ROOTS: '尚未配置授权目录，请在桌面端添加文件夹。',
  PATH_NOT_ALLOWED: '目标路径不在已授权的目录内。',
  SENSITIVE_PATH_BLOCKED: '目标命中敏感文件或系统目录保护规则。',
  PATH_NOT_FOUND: '授权目录内的目标路径不存在。',
  NOT_A_DIRECTORY: '目标路径不是目录。',
  NOT_A_REGULAR_FILE: '只能读取普通文件。',
  BINARY_FILE_UNSUPPORTED: '仅支持读取 UTF-8 文本文件。',
  FILE_TOO_LARGE: '文件大小超过 20 MiB 上限。',
  PAYLOAD_TOO_LARGE: '数据超过单次传输上限，请缩小读取范围。',
  INVALID_PARAMS: '参数缺失、类型无效或超出允许范围。',
  TOOL_NOT_SUPPORTED: '此设备不支持该工具。',
  TOOL_TIMEOUT: '本机响应超时，请缩小范围后重试。',
  CONFIRM_TIMEOUT: '等待本机确认超时。',
  CONCURRENCY_LIMIT_EXCEEDED: '本机并发请求已达上限。',
  LIMIT_EXCEEDED: '本机打开的文件数量已达上限。',
  INTERNAL_ERROR: '执行过程中发生内部错误。'
};
export type ErrorCode = keyof typeof messages;
export class ToolError extends Error {
  constructor(readonly code: ErrorCode) { super(messages[code]); }
}
export function fail(code: ErrorCode): never { throw new ToolError(code); }
export function wireError(code: ErrorCode) {
  return { code, message: messages[code], retryable: ['TOOL_TIMEOUT', 'CONFIRM_TIMEOUT', 'LIMIT_EXCEEDED', 'CONCURRENCY_LIMIT_EXCEEDED', 'INTERNAL_ERROR'].includes(code) };
}
export function errorCode(e: unknown): ErrorCode {
  if (e instanceof ToolError) return e.code;
  switch ((e as NodeJS.ErrnoException)?.code) {
    case 'EMFILE': case 'ENFILE': return 'LIMIT_EXCEEDED';
    case 'ENOTDIR': return 'NOT_A_DIRECTORY';
    case 'EEXIST': return 'FILE_EXISTS';
    case 'ENOENT': return 'PATH_NOT_FOUND';
    case 'EPERM': case 'EACCES': case 'ELOOP': return 'PATH_NOT_ALLOWED';
    default: return 'INTERNAL_ERROR';
  }
}
