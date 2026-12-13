import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStartupGuard } from '../dist/main/startup-guard.js';

test('startup guard writes redacted diagnostics and shows one Chinese error dialog', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-guard-'));
  try {
    const shown = [], exits = [];
    const guard = createStartupGuard({ userDataPath: dir, productName: '工作伙伴', version: '1.2.3', testMode: false,
      app: { exit: code => exits.push(code) }, dialog: { showErrorBox: (title, body) => shown.push({ title, body }) },
      now: () => new Date('2026-01-02T03:04:05Z') });
    const file = guard.report(new Error('Bearer abc123 {"token":"secret"} Cookie: a=1; b=2')); guard.report(new Error('late'));
    const log = fs.readFileSync(file, 'utf8');
    assert.match(log, /工作伙伴 启动失败/); assert.match(log, /2026-01-02T03:04:05/);
    assert.doesNotMatch(log, /abc123|secret|Bearer|token|a=1|b=2/i); assert.equal(shown.length, 1); assert.deepEqual(exits, [1]);
    assert.match(shown[0].title, /启动失败/); assert.match(shown[0].body, /诊断日志/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('startup guard falls back to temp and stays quiet when logging is unavailable', () => {
  const shown = [];
  const blocked = path.join(os.tmpdir(), 'startup-guard-file-' + process.pid); fs.writeFileSync(blocked, 'x');
  const fallback = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-guard-fallback-'));
  try {
    const guard = createStartupGuard({ userDataPath: blocked, productName: '工作伙伴', testMode: false,
      fallbackDir: fallback, app: { exit() {} }, dialog: { showErrorBox: (title, body) => shown.push({ title, body }) } });
    const file = guard.report(new Error('{"authorization":"secret"}\n{"token":"a b"}\n{"password":"a \\"b\\""}\nCookie: a=1; b=2'));
    assert.equal(path.dirname(file), fallback); assert.match(file, /startup-error\.log$/); assert.equal(shown.length, 1);
    const log = fs.readFileSync(file, 'utf8'); assert.doesNotMatch(log, /secret|authorization|a=1|b=2/i);
    assert.doesNotMatch(log, /"token"|a b|password/i);
    assert.doesNotMatch(log, /b\\"/);
  } finally { fs.rmSync(blocked, { force: true }); fs.rmSync(fallback, { recursive: true, force: true }); }
});
