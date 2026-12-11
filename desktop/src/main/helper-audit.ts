import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, rmSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { ErrorCode } from './helper-errors.js';

const known = ['desktop_list_dir','desktop_read_file','desktop_search_files', 'desktop_write_file', 'desktop_move_file', 'desktop_trash_file', 'desktop_run_command',
  'desktop_list_windows', 'desktop_capture_screen', 'desktop_mouse_action', 'desktop_keyboard_action', 'desktop_emergency_stop'];
type Event = { reqId: string; tool: string; args: Record<string, unknown>; code?: ErrorCode;
  durationMs: number; returnedBytes: number; truncated: boolean; command?: { basename?: string; cwd?: string; timeout_seconds?: number; exit_code?: number | null; timed_out?: boolean; cancelled?: boolean } };
export function createAudit(userData: string, now = Date.now) {
  const dir = join(userData, 'logs');
  let lastDay = '', nextConcurrencyAudit = -Infinity;
  return (event: Event) => {
    const time = now();
    if (event.code === 'CONCURRENCY_LIMIT_EXCEEDED') {
      if (time < nextConcurrencyAudit) return;
      nextConcurrencyAudit = time + 1000;
    }
    const ts = new Date(time).toISOString(), day = ts.slice(0, 10);
    mkdirSync(dir, { mode: 0o700, recursive: true });
    if (lastDay !== day) {
      const oldest = new Date(now() - 29 * 86400000).toISOString().slice(0,10);
      for (const file of readdirSync(dir)) {
        const match = /^audit-(\d{4}-\d\d-\d\d)\.jsonl$/.exec(file);
        if (match && match[1] < oldest) rmSync(join(dir, file), { force: true });
      }
      lastDay = day;
    }
    const argsSummary: Record<string, number | boolean> = {};
    const summaryKeys = event.tool === 'desktop_run_command'
      ? ['start_line','end_line','max_bytes','max_results','max_depth','limit','case_sensitive','include_hidden']
      : ['start_line','end_line','max_bytes','max_results','max_depth','limit','case_sensitive','include_hidden','timeout_seconds'];
    for (const key of summaryKeys) {
      const v = event.args[key];
      if ((typeof v === 'number' && Number.isSafeInteger(v)) || typeof v === 'boolean') argsSummary[key] = v;
    }
    // Paths and free-form strings may themselves contain credentials. Only persist bounded metadata.
    const command = event.tool === 'desktop_run_command' && event.command ? {
      basename: typeof event.command.basename === 'string' ? event.command.basename
        .replaceAll('\\', '/').split('/').pop()!.replace(/[\0-\x1f\x7f-\x9f\u2028\u2029]/g, '').slice(-128) : null,
      cwd: typeof event.command.cwd === 'string' ? 'sha256:' + createHash('sha256').update(event.command.cwd).digest('hex').slice(0, 16) : null,
      timeout_seconds: Number.isSafeInteger(event.command.timeout_seconds) ? event.command.timeout_seconds : null,
      exit_code: Number.isSafeInteger(event.command.exit_code) ? event.command.exit_code : null,
      timed_out: event.command.timed_out === true, cancelled: event.command.cancelled === true,
    } : undefined;
    const pathKeys = event.tool === 'desktop_run_command' ? ['path', 'source_path', 'destination_path'] : ['path', 'source_path', 'destination_path', 'cwd'];
    const line = JSON.stringify({ ts, reqId: /^req_[a-f0-9-]{1,64}$/i.test(event.reqId) ? event.reqId : null,
      tool: known.includes(event.tool) ? event.tool : null, argsSummary,
      paths: Object.fromEntries(pathKeys.filter(key => typeof event.args[key] === 'string')
        .map(key => [key, 'sha256:' + createHash('sha256').update(event.args[key] as string).digest('hex').slice(0, 16)])),
      decision: event.code === 'USER_STOPPED' ? 'stopped' : event.code ? 'rejected' : 'allowed',
      ok: !event.code, errorCode: event.code || null, durationMs: event.durationMs,
      returnedBytes: event.returnedBytes, truncated: event.truncated, ...(command ? { command } : {}) }) + '\n';
    const fd = openSync(join(dir, 'audit-' + day + '.jsonl'), constants.O_APPEND | constants.O_WRONLY |
      constants.O_CREAT | (constants.O_NOFOLLOW || 0), 0o600);
    try { if (fstatSync(fd).size + Buffer.byteLength(line) <= 50 * 1024 * 1024) writeSync(fd, line); }
    finally { closeSync(fd); }
  };
}
