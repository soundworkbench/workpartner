import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, rmSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { ErrorCode } from './helper-errors.js';

const known = ['desktop_list_dir','desktop_read_file','desktop_search_files', 'desktop_write_file', 'desktop_move_file', 'desktop_trash_file',
  'desktop_list_windows', 'desktop_capture_screen', 'desktop_mouse_action', 'desktop_keyboard_action', 'desktop_emergency_stop'];
type Event = { reqId: string; tool: string; args: Record<string, unknown>; code?: ErrorCode;
  durationMs: number; returnedBytes: number; truncated: boolean };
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
    for (const key of ['start_line','end_line','max_bytes','max_results','max_depth','limit','case_sensitive','include_hidden']) {
      const v = event.args[key];
      if ((typeof v === 'number' && Number.isSafeInteger(v)) || typeof v === 'boolean') argsSummary[key] = v;
    }
    // Paths and free-form strings may themselves contain credentials. Only persist bounded metadata.
    const line = JSON.stringify({ ts, reqId: /^req_[a-f0-9-]{1,64}$/i.test(event.reqId) ? event.reqId : null,
      tool: known.includes(event.tool) ? event.tool : null, argsSummary,
      paths: Object.fromEntries(['path', 'source_path', 'destination_path'].filter(key => typeof event.args[key] === 'string')
        .map(key => [key, 'sha256:' + createHash('sha256').update(event.args[key] as string).digest('hex').slice(0, 16)])),
      decision: event.code === 'USER_STOPPED' ? 'stopped' : event.code ? 'rejected' : 'allowed',
      ok: !event.code, errorCode: event.code || null, durationMs: event.durationMs,
      returnedBytes: event.returnedBytes, truncated: event.truncated }) + '\n';
    const fd = openSync(join(dir, 'audit-' + day + '.jsonl'), constants.O_APPEND | constants.O_WRONLY |
      constants.O_CREAT | (constants.O_NOFOLLOW || 0), 0o600);
    try { if (fstatSync(fd).size + Buffer.byteLength(line) <= 50 * 1024 * 1024) writeSync(fd, line); }
    finally { closeSync(fd); }
  };
}
