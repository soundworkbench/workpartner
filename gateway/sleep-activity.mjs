import fs from 'node:fs';
import path from 'node:path';

/**
 * Small, durable activity ledger for gateway-side deep-sleep decisions.
 * Unknown users are initialized at process start (or first observation), so a
 * newly enabled policy never treats an existing user as idle for a full week.
 */
export function createSleepActivity({ stateDir, now = Date.now, writeIntervalMs = 60000, fsImpl = fs, log = console.warn } = {}) {
  if (typeof stateDir !== 'string' || !stateDir) throw new Error('stateDir is required');
  const file = path.join(stateDir, 'sleep-activity.json');
  const values = new Map();
  const startedAt = now();
  let lastWrite = -Infinity;
  let timer;

  try {
    try { fsImpl.chmodSync(file, 0o600); } catch { /* best effort */ }
    const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [slug, value] of Object.entries(parsed)) {
        if (typeof slug === 'string' && Number.isFinite(value) && value > 0) values.set(slug, value);
      }
    }
  } catch { /* Missing or corrupt state safely starts afresh. */ }

  const ensure = (slug, at = now()) => {
    if (typeof slug !== 'string' || !slug) return undefined;
    if (!values.has(slug)) values.set(slug, at);
    return values.get(slug);
  };
  const write = () => {
    const data = Object.fromEntries(values);
    const temporary = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
      fsImpl.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      fsImpl.writeFileSync(temporary, JSON.stringify(data), { mode: 0o600 });
      try { fsImpl.chmodSync(temporary, 0o600); } catch { /* best effort on unusual filesystems */ }
      fsImpl.renameSync(temporary, file);
      try { fsImpl.chmodSync(file, 0o600); } catch { /* best effort */ }
      lastWrite = now();
    } catch (error) {
      try { log(`写入休眠活动记录失败：${error.message}`); } catch { /* logging must not break requests */ }
    } finally { try { fsImpl.rmSync(temporary, { force: true }); } catch { /* ignored */ } }
  };
  const schedule = () => {
    const current = now();
    if (current - lastWrite >= writeIntervalMs) { write(); return; }
    if (!timer) {
      timer = setTimeout(() => { timer = undefined; if (values.size) write(); }, Math.max(1, writeIntervalMs - (current - lastWrite)));
      timer.unref?.();
    }
  };
  const touch = slug => { const at = now(); values.set(slug, at); schedule(); return at; };
  const observe = (slug, at = now()) => ensure(slug, at);
  const lastWebAt = (slug, at = now()) => ensure(slug, at);
  const snapshot = () => Object.fromEntries(values);
  const flush = () => { if (timer) clearTimeout(timer); timer = undefined; if (values.size) write(); };
  return { file, touch, observe, lastWebAt, get: lastWebAt, getLastWebAt: lastWebAt, snapshot, flush, close: flush, startedAt };
}

export default createSleepActivity;
