/** Container-local MCP JSON-RPC 2.0 tool server strictly jailed to workspaceRoot (/data). */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const SUPPORTED_PROTOCOLS = new Set(['2025-03-26', '2024-11-05']);
const MAX_LIST_ENTRIES = 200;
const MAX_READ_LINES = 500;
const MAX_READ_BYTES = 64 * 1024;
const MAX_WRITE_BYTES = 1024 * 1024;
const MAX_SEARCH_RESULTS = 100;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_SEARCH_FILES = 2000;
const MAX_SEARCH_MS = 10_000;
const MAX_CMD_OUTPUT_BYTES = 64 * 1024;
const MIN_CMD_TIMEOUT_SEC = 1;
const MAX_CMD_TIMEOUT_SEC = 45;
const DEFAULT_CMD_TIMEOUT_SEC = 20;

const DENIED_REL_PATHS = new Set([
  '.claude.json',
  '.claude/settings.json',
  '.codex/auth.json',
]);
const DENIED_SEGMENT_RES = [
  /^\.wp-/i,
  /^\.zp-/i,
  /^\.cc-connect$/i,
];
const ALLOWED_CMD_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'TZ',
  'NODE_PATH',
  'PLAYWRIGHT_BROWSERS_PATH',
  'WORKPARTNER_ORG_DIR',
];
const SEARCH_SKIP_DIRS = new Set(['.git', 'node_modules']);

const TOOL_DEFINITIONS = [
  {
    name: 'workspace_list_dir',
    description: 'List files and subdirectories inside the user workspace (/data).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path relative to workspace root (default ".").' },
        max_entries: { type: 'integer', minimum: 1, maximum: MAX_LIST_ENTRIES, description: 'Maximum entries to return (1..200).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_read_file',
    description: 'Read UTF-8 text lines from a file inside the user workspace (/data).',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'File path relative to workspace root or inside /data.' },
        start_line: { type: 'integer', minimum: 1, description: '1-based starting line number (default 1).' },
        max_lines: { type: 'integer', minimum: 1, maximum: MAX_READ_LINES, description: 'Maximum lines to return (default 200, max 500).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_write_file',
    description: 'Atomically create or overwrite a UTF-8 text file inside the user workspace (/data).',
    inputSchema: {
      type: 'object',
      required: ['path', 'content'],
      properties: {
        path: { type: 'string', description: 'File path relative to workspace root or inside /data.' },
        content: { type: 'string', description: 'Full UTF-8 file content (max 1 MiB).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_edit_file',
    description: 'Replace exact text in an existing file inside the user workspace (/data).',
    inputSchema: {
      type: 'object',
      required: ['path', 'old_text', 'new_text'],
      properties: {
        path: { type: 'string', description: 'File path relative to workspace root or inside /data.' },
        old_text: { type: 'string', description: 'Exact text to find and replace.' },
        new_text: { type: 'string', description: 'Replacement text.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a single match.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_search_files',
    description: 'Recursively search filenames and text files inside the user workspace (/data).',
    inputSchema: {
      type: 'object',
      required: ['pattern'],
      properties: {
        pattern: { type: 'string', description: 'Case-insensitive text substring to match in filenames or file contents.' },
        path: { type: 'string', description: 'Subdirectory to search (default ".").' },
        max_results: { type: 'integer', minimum: 1, maximum: MAX_SEARCH_RESULTS, description: 'Maximum hits to return (1..100).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_run_command',
    description: 'Run a shell command inside the user workspace (/data) with scrubbed environment variables.',
    inputSchema: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string', description: 'Shell command passed to bash -lc.' },
        cwd: { type: 'string', description: 'Working directory inside workspace root (default ".").' },
        timeout_sec: { type: 'integer', minimum: MIN_CMD_TIMEOUT_SEC, maximum: MAX_CMD_TIMEOUT_SEC, description: 'Timeout in seconds (1..45).' },
      },
      additionalProperties: false,
    },
  },
];

function isDeniedRelative(relPosix) {
  if (!relPosix || relPosix === '.') return false;
  const clean = relPosix.replace(/^\/+/, '');
  if (DENIED_REL_PATHS.has(clean)) return true;
  const parts = clean.split('/');
  const base = parts[parts.length - 1];
  if (base === '.claude.json') return true;
  if (parts.some(part => DENIED_SEGMENT_RES.some(re => re.test(part)))) return true;
  if (parts.length >= 2 && parts[parts.length - 2] === '.claude' && base === 'settings.json') return true;
  if (parts.length >= 2 && parts[parts.length - 2] === '.codex' && base === 'auth.json') return true;
  return false;
}

function scrubEnvironment(sourceEnv, workspaceRoot) {
  const out = {};
  const src = sourceEnv || {};
  for (const key of ALLOWED_CMD_ENV_KEYS) {
    if (src[key] !== undefined) out[key] = src[key];
  }
  out.HOME = workspaceRoot;
  return out;
}

function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function toolOk(text) {
  return { content: [{ type: 'text', text }] };
}

function toolErr(message) {
  return { isError: true, content: [{ type: 'text', text: String(message) }] };
}

function isBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Create a jailed workspace MCP JSON-RPC 2.0 handler.
 */
export function createWorkspaceMcpHandler({
  workspaceRoot = '/data',
  env = process.env,
  maxSearchFiles = MAX_SEARCH_FILES,
  maxSearchMs = MAX_SEARCH_MS,
} = {}) {
  const rootReal = fs.realpathSync(workspaceRoot);

  function toRelPosix(absPath) {
    const rel = path.relative(rootReal, absPath);
    if (!rel) return '.';
    return rel.split(path.sep).join('/');
  }

  function isInsideRoot(absPath) {
    return absPath === rootReal || absPath.startsWith(rootReal + path.sep);
  }

  /**
   * Resolve a user-supplied path strictly inside rootReal, resolving symlinks through the nearest existing ancestor.
   */
  function resolveJailedPath(inputPath, { allowRoot = false } = {}) {
    const raw = (inputPath === undefined || inputPath === null || inputPath === '') ? '.' : String(inputPath);
    if (raw.includes('\0')) throw new Error('Invalid path');
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(rootReal, raw);

    // Walk up to the nearest existing ancestor to resolve symlinks safely.
    const tail = [];
    let cursor = candidate;
    while (true) {
      try {
        const realAncestor = fs.realpathSync(cursor);
        const resolved = tail.length ? path.resolve(realAncestor, ...tail.reverse()) : realAncestor;
        if (!isInsideRoot(resolved)) throw new Error('Path escapes workspace root');
        if (!allowRoot && resolved === rootReal) throw new Error('Path must point to a file inside workspace');
        const relPosix = toRelPosix(resolved);
        if (isDeniedRelative(relPosix)) throw new Error('Access to sensitive credential/metadata file is denied');
        return { absPath: resolved, relPosix };
      } catch (err) {
        if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
        const parent = path.dirname(cursor);
        if (parent === cursor) throw new Error('Path escapes workspace root');
        tail.push(path.basename(cursor));
        cursor = parent;
      }
    }
  }

  function atomicWriteFile(absPath, contentBuf) {
    const dir = path.dirname(absPath);
    fs.mkdirSync(dir, { recursive: true });
    // Re-verify directory realpath stays inside root after mkdirSync.
    const realDir = fs.realpathSync(dir);
    if (!isInsideRoot(realDir)) throw new Error('Target directory escapes workspace root');
    const tmpName = `.wp-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const tmpPath = path.join(realDir, tmpName);
    try {
      fs.writeFileSync(tmpPath, contentBuf);
      fs.renameSync(tmpPath, path.join(realDir, path.basename(absPath)));
    } catch (err) {
      try { fs.unlinkSync(tmpPath); } catch {}
      throw err;
    }
  }

  function runListDir(args) {
    const { absPath, relPosix } = resolveJailedPath(args?.path ?? '.', { allowRoot: true });
    const maxEntries = clampInt(args?.max_entries, MAX_LIST_ENTRIES, 1, MAX_LIST_ENTRIES);
    const stat = fs.statSync(absPath);
    if (!stat.isDirectory()) return toolErr(`Not a directory: ${relPosix}`);

    const dirents = fs.readdirSync(absPath, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    const entries = [];
    let truncated = false;
    for (const dirent of dirents) {
      const childRel = relPosix === '.' ? dirent.name : `${relPosix}/${dirent.name}`;
      if (isDeniedRelative(childRel)) continue;
      if (entries.length >= maxEntries) {
        truncated = true;
        break;
      }
      const childAbs = path.join(absPath, dirent.name);
      let type = 'other';
      let size;
      if (dirent.isDirectory()) type = 'dir';
      else if (dirent.isFile()) {
        type = 'file';
        try { size = fs.statSync(childAbs).size; } catch {}
      } else if (dirent.isSymbolicLink()) {
        // Hide symlinks escaping the jail or targeting denied files
        try {
          const targetReal = fs.realpathSync(childAbs);
          if (!isInsideRoot(targetReal) || isDeniedRelative(toRelPosix(targetReal))) continue;
          const targetStat = fs.statSync(targetReal);
          type = targetStat.isDirectory() ? 'dir' : (targetStat.isFile() ? 'file' : 'symlink');
          if (targetStat.isFile()) size = targetStat.size;
        } catch {
          type = 'symlink';
        }
      }
      entries.push(size !== undefined ? { name: dirent.name, type, size } : { name: dirent.name, type });
    }

    return toolOk(JSON.stringify({ path: relPosix, entries, truncated }, null, 2));
  }

  function runReadFile(args) {
    if (typeof args?.path !== 'string' || !args.path.trim()) return toolErr('Missing required parameter: path');
    const { absPath, relPosix } = resolveJailedPath(args.path);
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return toolErr(`Not a regular file: ${relPosix}`);
    if (stat.size > 8 * 1024 * 1024) return toolErr('File too large to read (> 8 MiB)');

    const buf = fs.readFileSync(absPath);
    if (isBinaryBuffer(buf)) return toolErr(`Refusing to read binary file: ${relPosix}`);

    const startLine = clampInt(args?.start_line, 1, 1, 1_000_000);
    const maxLines = clampInt(args?.max_lines, 200, 1, MAX_READ_LINES);
    const allLines = buf.toString('utf8').split(/\r?\n/);
    const totalLines = allLines.length;
    const slice = allLines.slice(startLine - 1, startLine - 1 + maxLines);

    const outLines = [];
    let bytes = 0;
    let byteTruncated = false;
    for (let i = 0; i < slice.length; i++) {
      const formatted = `${startLine + i}: ${slice[i]}`;
      const lineBytes = Buffer.byteLength(formatted, 'utf8') + 1;
      if (bytes + lineBytes > MAX_READ_BYTES && outLines.length > 0) {
        byteTruncated = true;
        break;
      }
      if (lineBytes > MAX_READ_BYTES) {
        outLines.push(Buffer.from(formatted, 'utf8').subarray(0, MAX_READ_BYTES).toString('utf8'));
        byteTruncated = true;
        break;
      }
      outLines.push(formatted);
      bytes += lineBytes;
    }

    const header = `File: ${relPosix} (lines ${startLine}-${startLine + outLines.length - 1} of ${totalLines}${byteTruncated ? ', truncated at 64 KiB' : ''})`;
    return toolOk(`${header}\n${outLines.join('\n')}`);
  }

  function runWriteFile(args) {
    if (typeof args?.path !== 'string' || !args.path.trim()) return toolErr('Missing required parameter: path');
    if (typeof args?.content !== 'string') return toolErr('Missing required parameter: content');
    const { absPath, relPosix } = resolveJailedPath(args.path);
    const buf = Buffer.from(args.content, 'utf8');
    if (buf.length > MAX_WRITE_BYTES) return toolErr(`Content exceeds 1 MiB limit (${buf.length} bytes)`);
    atomicWriteFile(absPath, buf);
    return toolOk(JSON.stringify({ ok: true, path: relPosix, bytes: buf.length }));
  }

  function runEditFile(args) {
    if (typeof args?.path !== 'string' || !args.path.trim()) return toolErr('Missing required parameter: path');
    if (typeof args?.old_text !== 'string' || !args.old_text.length) return toolErr('old_text must be a non-empty string');
    if (typeof args?.new_text !== 'string') return toolErr('new_text must be a string');
    const { absPath, relPosix } = resolveJailedPath(args.path);
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return toolErr(`Not a regular file: ${relPosix}`);
    if (stat.size > MAX_WRITE_BYTES) return toolErr('File exceeds 1 MiB edit limit');

    const raw = fs.readFileSync(absPath);
    if (isBinaryBuffer(raw)) return toolErr(`Cannot edit binary file: ${relPosix}`);
    const text = raw.toString('utf8');
    const oldText = args.old_text;
    const newText = args.new_text;
    const replaceAll = args.replace_all === true;

    const firstIdx = text.indexOf(oldText);
    if (firstIdx === -1) return toolErr('old_text not found in file');
    if (!replaceAll && text.indexOf(oldText, firstIdx + oldText.length) !== -1) {
      return toolErr('old_text matched multiple locations; pass replace_all: true or provide more context');
    }

    const updated = replaceAll ? text.split(oldText).join(newText) : text.slice(0, firstIdx) + newText + text.slice(firstIdx + oldText.length);
    const updatedBuf = Buffer.from(updated, 'utf8');
    if (updatedBuf.length > MAX_WRITE_BYTES) return toolErr('Edited content exceeds 1 MiB limit');

    const replacements = replaceAll ? text.split(oldText).length - 1 : 1;
    atomicWriteFile(absPath, updatedBuf);
    return toolOk(JSON.stringify({ ok: true, path: relPosix, replacements, bytes: updatedBuf.length }));
  }

  function runSearchFiles(args) {
    if (typeof args?.pattern !== 'string' || !args.pattern.trim()) return toolErr('Missing required parameter: pattern');
    const { absPath, relPosix } = resolveJailedPath(args?.path ?? '.', { allowRoot: true });
    const maxResults = clampInt(args?.max_results, MAX_SEARCH_RESULTS, 1, MAX_SEARCH_RESULTS);
    const needle = args.pattern.toLowerCase();
    const hits = [];
    const visitedDirs = new Set();
    const deadline = Date.now() + maxSearchMs;
    let scannedFiles = 0;
    let limitReached = false;

    const shouldStop = () => {
      if (hits.length >= maxResults) return true;
      if (scannedFiles >= maxSearchFiles || Date.now() >= deadline) {
        limitReached = true;
        return true;
      }
      return false;
    };

    function walk(dirAbs, dirRel) {
      if (shouldStop()) return;
      let realDir;
      try { realDir = fs.realpathSync(dirAbs); } catch { return; }
      if (!isInsideRoot(realDir) || visitedDirs.has(realDir)) return;
      visitedDirs.add(realDir);

      let dirents;
      try { dirents = fs.readdirSync(realDir, { withFileTypes: true }); } catch { return; }
      dirents.sort((a, b) => a.name.localeCompare(b.name));

      for (const dirent of dirents) {
        if (shouldStop()) return;
        const childRel = dirRel === '.' ? dirent.name : `${dirRel}/${dirent.name}`;
        if (isDeniedRelative(childRel)) continue;
        const childAbs = path.join(realDir, dirent.name);

        if (dirent.isDirectory()) {
          if (SEARCH_SKIP_DIRS.has(dirent.name)) continue;
          if (dirent.name.toLowerCase().includes(needle)) {
            hits.push({ path: childRel, kind: 'dir' });
            if (hits.length >= maxResults) return;
          }
          walk(childAbs, childRel);
          continue;
        }

        if (!dirent.isFile()) continue;
        scannedFiles++;
        if (dirent.name.toLowerCase().includes(needle) || childRel.toLowerCase().includes(needle)) {
          hits.push({ path: childRel, kind: 'filename' });
          if (hits.length >= maxResults) return;
        }

        let stat;
        try { stat = fs.statSync(childAbs); } catch { continue; }
        if (stat.size > MAX_SEARCH_FILE_BYTES) continue;

        let buf;
        try { buf = fs.readFileSync(childAbs); } catch { continue; }
        if (isBinaryBuffer(buf)) continue;

        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(needle)) {
            hits.push({ path: childRel, kind: 'content', line: i + 1, text: lines[i].slice(0, 300) });
            if (hits.length >= maxResults) return;
          }
        }
      }
    }

    const startStat = fs.statSync(absPath);
    if (startStat.isDirectory()) {
      walk(absPath, relPosix);
    } else if (startStat.isFile() && startStat.size <= MAX_SEARCH_FILE_BYTES) {
      const buf = fs.readFileSync(absPath);
      if (!isBinaryBuffer(buf)) {
        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < maxResults; i++) {
          if (lines[i].toLowerCase().includes(needle)) {
            hits.push({ path: relPosix, kind: 'content', line: i + 1, text: lines[i].slice(0, 300) });
          }
        }
      }
    }

    return toolOk(JSON.stringify({
      root: relPosix,
      pattern: args.pattern,
      hits,
      truncated: hits.length >= maxResults || limitReached,
      ...(limitReached ? { limitReached: true } : {}),
    }, null, 2));
  }

  function runCommand(args) {
    if (typeof args?.command !== 'string' || !args.command.trim()) return Promise.resolve(toolErr('Missing required parameter: command'));
    let cwdInfo;
    try {
      cwdInfo = resolveJailedPath(args?.cwd ?? '.', { allowRoot: true });
      if (!fs.statSync(cwdInfo.absPath).isDirectory()) return Promise.resolve(toolErr(`Not a directory: ${cwdInfo.relPosix}`));
    } catch (err) {
      return Promise.resolve(toolErr(err.message));
    }

    const timeoutSec = clampInt(args?.timeout_sec, DEFAULT_CMD_TIMEOUT_SEC, MIN_CMD_TIMEOUT_SEC, MAX_CMD_TIMEOUT_SEC);
    const scrubbedEnv = scrubEnvironment(env, rootReal);

    return new Promise(resolve => {
      const child = spawn('bash', ['-lc', args.command], {
        cwd: cwdInfo.absPath,
        env: scrubbedEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });

      const chunks = [];
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;

      const append = (stream, chunk) => {
        if (truncated) return;
        const remaining = MAX_CMD_OUTPUT_BYTES - totalBytes;
        if (remaining <= 0) {
          truncated = true;
          return;
        }
        if (chunk.length > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          totalBytes += remaining;
          truncated = true;
        } else {
          chunks.push(chunk);
          totalBytes += chunk.length;
        }
      };

      child.stdout.on('data', c => append('stdout', c));
      child.stderr.on('data', c => append('stderr', c));

      const killGroup = signal => {
        if (child.pid) {
          try { process.kill(-child.pid, signal); } catch {
            try { child.kill(signal); } catch {}
          }
        }
      };

      let settled = false;
      const finish = (exitCode, signal, spawnErr) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (spawnErr) {
          resolve(toolErr(`Failed to run command: ${spawnErr.message}`));
          return;
        }
        const output = Buffer.concat(chunks).toString('utf8');
        const result = {
          cwd: cwdInfo.relPosix,
          exitCode: exitCode ?? null,
          ...(signal ? { signal } : {}),
          ...(timedOut ? { timedOut: true } : {}),
          ...(truncated ? { truncated: true } : {}),
          output,
        };
        resolve(toolOk(JSON.stringify(result, null, 2)));
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killGroup('SIGKILL');
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        finish(null, 'SIGKILL', null);
      }, timeoutSec * 1000);
      timer.unref();

      child.on('error', err => finish(null, null, err));
      child.on('close', (code, signal) => finish(code, signal, null));
    });
  }

  async function callTool(name, args) {
    try {
      switch (name) {
        case 'workspace_list_dir': return runListDir(args);
        case 'workspace_read_file': return runReadFile(args);
        case 'workspace_write_file': return runWriteFile(args);
        case 'workspace_edit_file': return runEditFile(args);
        case 'workspace_search_files': return runSearchFiles(args);
        case 'workspace_run_command': return await runCommand(args);
        default: return null;
      }
    } catch (err) {
      return toolErr(err?.message || 'Workspace tool failed');
    }
  }

  /**
   * Handle one MCP JSON-RPC 2.0 request/notification.
   * Returns a JSON-RPC response object, or null for notifications.
   */
  async function handle(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const hasId = Object.hasOwn(message, 'id') && message.id !== undefined;
    const id = hasId ? message.id : null;
    const method = message.method;

    if (method === 'notifications/initialized' || !hasId) {
      return null;
    }

    if (method === 'initialize') {
      const requested = message.params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : '2025-03-26';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'workpartner-tools', version: '1.0.0' },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: TOOL_DEFINITIONS },
      };
    }

    if (method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      if (typeof name !== 'string' || !name) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing tool name' } };
      }
      const result = await callTool(name, args);
      if (result === null) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } };
      }
      return { jsonrpc: '2.0', id, result };
    }

    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  return { handle, resolveJailedPath, tools: TOOL_DEFINITIONS };
}
