/** Shared skill market: validation, review, immutable releases and live links. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { jsonResponse } from './compress.mjs';

const semver = {
  valid(value) {
    const text = String(value);
    if (!/^\d+\.\d+\.\d+$/.test(text)) return null;
    if (text.split('.').some(part => Number(part) > 0xffffff)) return null;
    return text;
  },
  gt(a, b) {
    const left = String(a).split('.').map(Number);
    const right = String(b).split('.').map(Number);
    for (let index = 0; index < 3; index++) {
      if (left[index] !== right[index]) return left[index] > right[index];
    }
    return false;
  },
};

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_LINE = 1000;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;

const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character]));
const text = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit;
const trusted = domains => (Array.isArray(domains) ? domains : [])
  .map(String)
  .map(value => value.toLowerCase().replace(/\.$/, ''));
const isTrusted = (host, domains) => {
  const lower = String(host || '').toLowerCase();
  return domains.some(domain => lower === domain || lower.endsWith(`.${domain}`));
};
const finding = (file, line, rule, label, level) => ({ file, line, rule, label, level });

function logicalLines(source) {
  const physical = String(source).split(/\r?\n/);
  const result = [];
  for (let index = 0; index < physical.length; index++) {
    const firstLine = index + 1;
    let value = physical[index];
    while (value.length <= MAX_LINE && index + 1 < physical.length && /\\\s*$/.test(value)) {
      value = value.replace(/\\\s*$/, '') + physical[++index];
    }
    result.push({ line: firstLine, text: value });
  }
  return result;
}

function destinationHost(value) {
  try {
    return new URL(value.includes('://') ? value : `https://${value}`).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return '';
  }
}

function commandArguments(lineText) {
  const tokens = [];
  let token = '';
  let quote = '';
  const pushToken = () => {
    if (token) tokens.push(token);
    token = '';
  };
  for (let index = 0; index < lineText.length; index++) {
    const character = lineText[index];
    if (quote) {
      if (quote === '"' && character === '\\' && index + 1 < lineText.length) {
        token += character + lineText[++index];
        continue;
      }
      if (character === quote) quote = '';
      else token += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (/\s/.test(character)) {
      pushToken();
      continue;
    }
    if (lineText.startsWith('&&', index) || lineText.startsWith('||', index)) {
      pushToken();
      tokens.push(lineText.slice(index, index + 2));
      index++;
      continue;
    }
    if (lineText.startsWith('$(', index)) {
      pushToken();
      tokens.push('$(');
      index++;
      continue;
    }
    if ('|;&`'.includes(character)) {
      pushToken();
      tokens.push(character);
      continue;
    }
    token += character;
  }
  pushToken();
  return tokens;
}

const networkCommands = new Set(['curl', 'wget', 'scp', 'rsync', 'nc', 'ncat', 'netcat', 'ssh', 'sftp', 'dig', 'nslookup', 'telnet', 'ftp']);
const interpreterCommands = new Set(['python', 'python3', 'node', 'perl', 'ruby']);

function positionalArgs(args, options = []) {
  const values = [];
  const optionSet = new Set(options);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (optionSet.has(arg)) {
      index++;
    } else if (!arg.startsWith('-')) {
      values.push(arg);
    }
  }
  return values;
}

function externalEgress({ name, args }, domains) {
  if (['scp', 'rsync'].includes(name)) {
    return args.some(arg => {
      const remote = /^(?:[^@:]+@)?([^:]+):/.exec(arg);
      return remote && !isTrusted(remote[1].toLowerCase().replace(/\.$/, ''), domains);
    });
  }
  if (['nc', 'ncat', 'netcat'].includes(name)) {
    const hosts = positionalArgs(args, ['-p', '--source-port', '-s', '--source', '-w', '--wait', '-i', '--interval'])
      .filter(arg => !/^\d+$/.test(arg));
    return !hosts.length || hosts.some(host => !isTrusted(destinationHost(host), domains));
  }
  if (['ssh', 'sftp', 'telnet', 'ftp', 'dig', 'nslookup'].includes(name)) {
    const hosts = positionalArgs(args, ['-p', '-P', '-i', '-o', '-b', '-c', '-f', '-t', '-x', '--port', '--server', '--source', '--class', '--type', '--query', '--file']);
    return !hosts.length || hosts.some(host => !isTrusted(destinationHost(host), domains));
  }
  if (['curl', 'wget'].includes(name)) {
    const destinations = [];
    const valueOptions = name === 'curl'
      ? ['-d', '--data', '--data-ascii', '--data-binary', '--data-raw', '--data-urlencode', '-F', '--form', '-T', '--upload-file', '-H', '--header', '-u', '--user', '-A', '--user-agent', '-e', '--referer', '-o', '--output', '-x', '--proxy', '-X', '--request']
      : ['--post-data', '--post-file', '--body-data', '--body-file', '-O', '-o', '--output-document', '-e', '--execute'];
    const optionSet = new Set(valueOptions);
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      const option = arg.split('=', 1)[0];
      if (optionSet.has(option) && !arg.includes('=')) index++;
      else if (option === '--url') destinations.push(arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[++index] || '');
      else if (!arg.startsWith('-')) destinations.push(arg);
    }
    return !destinations.length || destinations.some(value => !isTrusted(destinationHost(value), domains));
  }
  return false;
}

// Compressed image bytes often contain short command names by chance. Require
// structured arguments here; the more conservative text rules stay unchanged.
function bitmapEgress({ name, args }, domains) {
  const hostname = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
  const destination = value => hostname.test(value) && value.includes('.');
  const untrustedDestination = value => destination(value) && !isTrusted(value, domains);
  if (['scp', 'rsync'].includes(name)) {
    return args.some(arg => {
      const remote = /^(?:[A-Za-z0-9_.-]+@)?([^:]+):/.exec(arg);
      return remote && hostname.test(remote[1]) && !isTrusted(remote[1], domains);
    });
  }
  if (['nc', 'ncat', 'netcat'].includes(name)) {
    return positionalArgs(args, ['-p', '--source-port', '-s', '--source', '-w', '--wait', '-i', '--interval'])
      .some(untrustedDestination);
  }
  if (['ssh', 'sftp', 'telnet', 'ftp', 'dig', 'nslookup'].includes(name)) {
    const normalizeHost = value => {
      let host = value;
      if (name === 'ftp') host = host.replace(/^ftp:\/\//i, '');
      return host.replace(/^[^@\s]+@/, '');
    };
    return positionalArgs(args, ['-p', '-P', '-i', '-o', '-b', '-c', '-f', '-t', '-x', '--port', '--server', '--source', '--class', '--type', '--query', '--file'])
      .some(value => untrustedDestination(normalizeHost(value)));
  }
  if (['curl', 'wget'].includes(name)) {
    const valueOptions = new Set(name === 'curl'
      ? ['-H', '--header', '-u', '--user', '-A', '--user-agent', '-e', '--referer', '-o', '--output', '-x', '--proxy', '-X', '--request']
      : ['--header', '-O', '-o', '--output-document', '-e', '--execute']);
    const explicitDestination = value => {
      if (!/^[\x21-\x7e]+$/.test(value)) return false;
      const url = /^https?:\/\//i.test(value);
      const authority = value.split(/[/?#]/, 1)[0].split('@').at(-1).replace(/:\d+$/, '');
      if (!url && !destination(authority)) return false;
      const host = destinationHost(value);
      return hostname.test(host) && !isTrusted(host, domains);
    };
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      const option = arg.split('=', 1)[0];
      const upload = /^(?:-d|--data[A-Za-z-]*|-F|--form|-T|--upload-file|--post-data|--post-file|--body-data|--body-file)$/.test(option);
      if (upload || valueOptions.has(option) || option === '--url') {
        const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[++index] || '';
        if (upload && value) return true;
        if (option === '--url' && explicitDestination(value)) return true;
      } else if (/^-[dFT].+/.test(arg)) {
        return true;
      } else if (!arg.startsWith('-') && explicitDestination(arg)) {
        return true;
      }
    }
  }
  return false;
}

function scanContent(source, file = 'SKILL.md', domains = [], { strictEgressOnly = false, binaryPrefix = false } = {}) {
  const results = [];
  const domainList = trusted(domains);
  for (const { line, text: lineText } of logicalLines(source)) {
    const longLine = lineText.length > MAX_LINE;
    if (longLine) {
      results.push(finding(file, line, 'long-line', '有超长行，需要人工审核', 'manual'));
    }
    const credential = /(?:sk-|ghp_)[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._~+\/-]{8,}|(?:口令|密码|password|secret)\s*[:=：]\s*["']?[A-Za-z0-9!@#$%^&*_-]{6,}|(?<![0-9A-Za-z])1[3-9]\d{9}(?![0-9A-Za-z])|(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])/u;
    if (credential.test(lineText)) {
      results.push(finding(file, line, 'credential', '疑似密钥、口令或个人证件信息', 'block'));
    }

    // Tokenize once; each argument belongs to at most one command, even on repeated-command lines.
    const commands = [];
    let current;
    for (const rawToken of commandArguments(lineText)) {
      const token = rawToken.replace(/^["']|["']$/g, '');
      const command = /(?:^|[/(])(curl|wget|dd|scp|rsync|rm|nc|ncat|netcat|ssh|sftp|dig|nslookup|telnet|ftp|python|python3|node|perl|ruby)$/i.exec(token);
      if (/^(?:&&|\|\||[|;&]|\$\(|`)$/.test(token)) current = undefined;
      else if (current) current.args.push(token);
      else if (command) {
        current = { name: command[1].toLowerCase(), args: [] };
        commands.push(current);
      }
    }
    const dangerousDelete = commands.some(({ name, args }) => {
      if (name !== 'rm') return false;
      const shortFlags = args.filter(arg => /^-[A-Za-z0-9]+$/.test(arg)).join('').toLowerCase();
      const recursive = shortFlags.includes('r') || args.includes('--recursive');
      const force = shortFlags.includes('f') || args.includes('--force');
      const target = /^(?:\/(?:\*)?|~(?:\/(?:\*)?)?|\$HOME(?:\/(?:\*)?)?|\$\{HOME\}(?:\/(?:\*)?)?)$/;
      return recursive && force && args.some(arg => arg === '--no-preserve-root' || target.test(arg));
    });
    const dangerousMkfs = binaryPrefix
      ? /(?:^|[\s;|&`(])mkfs(?:\.[a-z0-9_-]+)?(?:\s+\S+)*\s+\/dev\//.test(lineText)
      : /\bmkfs(?:\.[A-Za-z0-9_-]+)?\b/i.test(lineText);
    const dangerous = dangerousDelete
      || dangerousMkfs
      || commands.some(({ name, args }) => name === 'dd' && /\bof\s*=\s*\/dev\//i.test(args.join(' ')))
      || /\bDROP\s+DATABASE\b/i.test(lineText);
    if (dangerous) results.push(finding(file, line, 'dangerous-delete', '危险删除命令', 'block'));

    const downloadExecute = (commands.some(command => ['curl', 'wget'].includes(command.name))
      && /\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python3?|node|perl)\b/i.test(lineText))
      || /(?:bash|sh)\s+<\(\s*(?:curl|wget)\b/i.test(lineText)
      || /(?:bash|sh)\s+-c\s+["']?\$\(\s*(?:curl|wget)\b/i.test(lineText);
    if (downloadExecute) results.push(finding(file, line, 'download-execute', '下载后直接执行', 'block'));

    const urls = [...lineText.matchAll(/https?:\/\/[^\s<>"']+/gi)].map(match => match[0]);
    const hosts = [];
    for (const candidate of urls) {
      let host = '';
      try {
        host = new URL(candidate).hostname.toLowerCase().replace(/\.$/, '');
      } catch {
        host = '';
      }
      hosts.push(host);
      if (!host || !isTrusted(host, domainList)) {
        const label = host || '链接无法解析';
        results.push(finding(file, line, `external-link:${label}`, `外部链接 ${label}`, 'manual'));
      }
    }
    if (commands.some(command => (strictEgressOnly ? bitmapEgress : externalEgress)(command, domainList)
      || (interpreterCommands.has(command.name) && command.args.includes('-c')
        && /(?:http|socket|urllib|requests|fetch)/i.test(command.args.join(' '))))) {
      results.push(strictEgressOnly
        ? finding(file, line, 'bitmap-egress', '图片内疑似外发命令，需要人工审核', 'manual')
        : finding(file, line, 'external-egress', '向外部发送数据', 'manual'));
    }

    const internal = /(?:localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)/i.test(lineText)
      || hosts.some(host => !isTrusted(host, domainList) && /\.(?:internal|local|corp)(?:\.|$)/i.test(host))
      || /(?:\/Users\/|\/home\/|\/data\/|\/srv\/|~\/\.ssh\b|[A-Za-z]:\\)/.test(lineText);
    if (internal) results.push(finding(file, line, 'internal-path', '内部地址或本机路径', 'manual'));
  }
  return results;
}

function findingMessage(findings) {
  const first = findings.slice(0, 5).map(item => `${item.file} 第 ${item.line} 行：${item.label}`);
  return first.join('；') + (findings.length > 5 ? `；等 ${findings.length - 5} 处` : '');
}

function scriptFile(file) {
  const source = file.content.toString('utf8');
  return Boolean(file.executable) || /\.(?:py|sh|bash|zsh|fish|js|mjs|cjs|ts|ps1|bat|cmd|rb|pl|lua|php)$/i.test(file.path)
    || source.startsWith('#!') || file.path.startsWith('scripts/');
}

function scriptManifest(files) {
  return files.filter(scriptFile).map(file => ({
    path: file.path,
    digest: crypto.createHash('sha256').update(file.content).digest('hex'),
  }));
}

function storedFileManifest(stateDir, name, version) {
  const root = path.join(stateDir, 'submissions', name, version.id);
  if (!fs.existsSync(root)) return [];
  const files = [];
  const visit = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(filename);
      else {
        const relative = path.relative(root, filename);
        const content = fs.readFileSync(filename);
        const stat = fs.statSync(filename);
        files.push({
          path: relative,
          digest: crypto.createHash('sha256').update(content).digest('hex'),
          executable: Boolean(stat.mode & 0o111),
          shebang: content.toString('utf8').startsWith('#!'),
        });
      }
    }
  };
  visit(root);
  return files;
}

function storedScriptManifest(stateDir, name, version) {
  if (Array.isArray(version.scriptFiles)) return version.scriptFiles;
  return storedFileManifest(stateDir, name, version)
    .filter(file => scriptFile({
      path: file.path,
      content: file.shebang ? Buffer.from('#!') : Buffer.alloc(0),
      executable: file.executable,
    }));
}

function scriptsChanged(stateDir, name, live, files) {
  if (!live) return false;
  const previous = new Map(storedScriptManifest(stateDir, name, live).map(item => [item.path, item.digest]));
  return scriptManifest(files).some(item => !previous.has(item.path) || previous.get(item.path) !== item.digest);
}

function changedFiles(stateDir, name, live, files) {
  if (!live) return files.map(file => file.path);
  const previous = new Map(storedFileManifest(stateDir, name, live).map(item => [item.path, item.digest]));
  return files.filter(file => !previous.has(file.path)
    || previous.get(file.path) !== crypto.createHash('sha256').update(file.content).digest('hex'))
    .map(file => file.path);
}

const bitmapExtensions = /\.(?:png|jpe?g|gif|webp)$/i;
const binaryExtensions = /\.(?:bmp|ico|tiff?|avif|pdf|zip|gz|tar|7z|jar|exe|dll|so)$/i;

function bitmapFile(file, content) {
  if (!bitmapExtensions.test(file)) return { image: false, valid: false };
  const starts = (bytes, offset = 0) => content.length >= offset + bytes.length
    && content.subarray(offset, offset + bytes.length).equals(Buffer.from(bytes));
  const valid = starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    || starts([0xff, 0xd8, 0xff])
    || starts([0x47, 0x49, 0x46, 0x38, 0x37, 0x61])
    || starts([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    || starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8);
  return { image: true, valid };
}

function textFile(file, content) {
  return !bitmapFile(file, content).valid && !binaryExtensions.test(file);
}

function documentationFile(file) {
  return /\.md$/i.test(file.path) || bitmapFile(file.path, file.content).valid;
}

export function inspectSkill(bundle, protectedNames = [], reservedPrefixes = [], displayName = '', trustedDomains = []) {
  if (!bundle || typeof bundle.name !== 'string' || !NAME.test(bundle.name) || protectedNames.includes(bundle.name)) {
    throw fail(400, '技能名称无效或与预装技能重名。');
  }
  if (reservedPrefixes.some(prefix => bundle.name.startsWith(prefix) || displayName.startsWith(prefix))) {
    throw fail(400, '这个名称前缀留给官方技能。');
  }
  if (!text(bundle.description, 4000) || !Array.isArray(bundle.files) || !bundle.files.length || bundle.files.length > 200) {
    throw fail(400, '技能说明或文件数量无效。');
  }
  const seen = new Set();
  const files = [];
  const findings = [];
  const warnings = new Set();
  let size = 0;
  let scripts = 0;
  let scanBytes = 0;
  let binaryScanBytes = 0;
  let scanBudgetExceeded = false;
  for (const file of bundle.files) {
    if (typeof file.path !== 'string' || !file.path || file.path.length > 512
      || file.path.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/.test(part))
      || seen.has(file.path)) {
      throw fail(400, '技能包含无效或重复的文件路径。');
    }
    if (typeof file.content !== 'string' || file.content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.content)) {
      throw fail(400, '技能文件无法读取。');
    }
    const content = Buffer.from(file.content, 'base64');
    size += content.length;
    if (size > 10 * 1024 * 1024) throw fail(413, '分享的技能总计不能超过 10 MB。');
    let rows = [];
    const bitmap = bitmapFile(file.path, content);
    if (bitmap.image && !bitmap.valid) rows.push(finding(file.path, 1, 'invalid-image', '图片文件内容不是图片，需要人工审核', 'manual'));
    const scannable = textFile(file.path, content);
    if (scannable) scanBytes += content.length;
    if (scannable && content.includes(0)) {
      rows.push(finding(file.path, 1, 'binary-bytes', '文件含二进制字节，需要人工审核', 'manual'));
    }
    if (!scannable) {
      const remaining = Math.max(0, MAX_SCAN_BYTES - binaryScanBytes);
      if (!bitmap.valid || file.executable || content.length > remaining) {
        rows.push(finding(file.path, 1, 'unscanned-file', `文件 ${file.path} 无法完整审核，需要人工审核`, 'manual'));
      }
      // Bound all binary prefix scans together, independently of the text budget.
      if (remaining > 0) {
        const bytes = Math.min(content.length, remaining);
        rows.push(...scanContent(content.subarray(0, bytes).toString('utf8').replaceAll('\0', ''), file.path, trustedDomains,
          { strictEgressOnly: bitmap.valid, binaryPrefix: true })
          .filter(item => item.level === 'block' || bitmap.valid && item.rule === 'bitmap-egress'));
        binaryScanBytes += bytes;
      }
    } else if (scanBytes > MAX_SCAN_BYTES) {
      if (!scanBudgetExceeded) rows.push(finding(file.path, 1, 'scan-budget', '内容过多，需要人工审核', 'manual'));
      scanBudgetExceeded = true;
    } else {
      rows.push(...scanContent(content.toString('utf8').replaceAll('\0', ''), file.path, trustedDomains));
    }
    findings.push(...rows);
    if (rows.some(item => item.rule === 'internal-path')) warnings.add('含内部地址或本机路径，请核对是否已换成占位说明。');
    const normalized = { path: file.path, content, executable: Boolean(file.executable) };
    if (scriptFile(normalized)) scripts++;
    seen.add(file.path);
    files.push(normalized);
  }
  if (!seen.has('SKILL.md')) throw fail(400, '技能缺少 SKILL.md。');
  const blocks = findings.filter(item => item.level === 'block');
  if (blocks.length) throw fail(400, `${findingMessage(blocks)}。`, { findings: blocks });
  return { files, findings, warnings: [...warnings], scripts, scriptFiles: scriptManifest(files) };
}

export function createSharedSkillStore({
  stateDir,
  sharedDir,
  approvers = [],
  dauUsers = [],
  awardsUsers = [],
  reservedPrefixes = [],
  protectedNames = [],
  trustedDomains = [],
  notify = async () => {},
  notifyAuto = notify,
  notifyAuthor = async () => {},
  createReviewToken,
  verifyReviewToken,
  modelReview,
  autoPublish = false,
  autoPublishPolicy = 'strict',
}) {
  const relaxedAutoPublish = autoPublish === true && autoPublishPolicy === 'relaxed';
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  for (const directory of [sharedDir, path.join(sharedDir, 'live'), path.join(sharedDir, 'releases')]) {
    fs.mkdirSync(directory, { recursive: true });
    fs.chmodSync(directory, 0o755);
  }
  const stateFile = path.join(stateDir, 'catalog.json');
  const dauFile = path.join(stateDir, 'dau.json');
  let state = fs.existsSync(stateFile)
    ? JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    : { version: 1, skills: {} };
  if (state.version !== 1 || !state.skills || Array.isArray(state.skills)) throw new Error('Unsupported skill market state');

  let queue = Promise.resolve();
  const serial = work => {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  };
  const keyedQueues = new Map();
  const keyedSerial = (key, work) => {
    const result = (keyedQueues.get(key) || Promise.resolve()).then(work);
    const settled = result.catch(() => {});
    keyedQueues.set(key, settled);
    void settled.then(() => {
      if (keyedQueues.get(key) === settled) keyedQueues.delete(key);
    });
    return result;
  };
  function save() {
    const temporary = `${stateFile}.${crypto.randomUUID()}`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, stateFile);
    } catch (error) {
      state = fs.existsSync(stateFile)
        ? JSON.parse(fs.readFileSync(stateFile, 'utf8'))
        : { version: 1, skills: {} };
      throw error;
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
  const admin = user => approvers.includes(user?.unionId);
  dauUsers = Array.isArray(dauUsers)
    ? dauUsers.filter(value => typeof value === 'string').map(value => value.trim()).filter(Boolean)
    : [];
  awardsUsers = Array.isArray(awardsUsers)
    ? awardsUsers.filter(value => typeof value === 'string').map(value => value.trim()).filter(Boolean)
    : [];
  const dauVisible = user => Boolean(user && (
    dauUsers.includes('*')
    || (user.slug && dauUsers.includes(user.slug))
    || (user.unionId && dauUsers.includes(user.unionId))
  ));
  const awardsVisible = user => Boolean(user && (
    awardsUsers.includes('*')
    || (user.slug && awardsUsers.includes(user.slug))
    || (user.unionId && awardsUsers.includes(user.unionId))
  ));
  const dauWindows = ['today', 'last7d', 'last30d'];
  const allDauWindows = ['today', 'last7d', 'last30d', 'thisWeek', 'lastWeek'];
  const AWARD_STATUSES = new Set(['preview', 'confirmed']);
  const AWARD_REASONS = new Set(['preinstalled', 'department', 'already_awarded', 'below_min_users']);
  const plainObject = value => value !== null && typeof value === 'object'
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const positiveInt = value => Number.isSafeInteger(value) && value >= 1;
  const date = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  };
  const optionalText = (value, limit) => value === undefined || (typeof value === 'string' && value.length <= limit);
  const validAwardEntry = entry => plainObject(entry)
    && positiveInt(entry.rank)
    && typeof entry.name === 'string' && NAME.test(entry.name)
    && optionalText(entry.displayName, 120)
    && optionalText(entry.authorName, 120)
    && count(entry.prizePersonDays)
    && count(entry.prizeUniqueUsers)
    && (entry.installs === undefined || count(entry.installs));
  const validExcludedEntry = entry => plainObject(entry)
    && (entry.overallRank === undefined || entry.overallRank === null || count(entry.overallRank))
    && typeof entry.name === 'string' && NAME.test(entry.name)
    && optionalText(entry.displayName, 120)
    && optionalText(entry.authorName, 120)
    && count(entry.prizePersonDays)
    && count(entry.prizeUniqueUsers)
    && (entry.installs === undefined || count(entry.installs))
    && AWARD_REASONS.has(entry.reason)
    && optionalText(entry.reasonLabel, 80);
  const validHistoryEntry = entry => plainObject(entry)
    && date(entry.start) && date(entry.end)
    && optionalText(entry.label, 80)
    && (entry.confirmedAt === undefined || entry.confirmedAt === null
      || (typeof entry.confirmedAt === 'string' && entry.confirmedAt.length <= 64))
    && Array.isArray(entry.winners) && entry.winners.length <= 20
    && entry.winners.every(validAwardEntry);
  function validAwards(awards) {
    if (!plainObject(awards)) return false;
    if (!plainObject(awards.period) || !date(awards.period.start) || !date(awards.period.end)
      || !optionalText(awards.period.label, 80)) return false;
    if (!AWARD_STATUSES.has(awards.status)) return false;
    if (awards.minUniqueUsers !== undefined && !count(awards.minUniqueUsers)) return false;
    if (awards.rules !== undefined && (!Array.isArray(awards.rules) || awards.rules.length > 30
      || awards.rules.some(rule => typeof rule !== 'string' || !rule.trim() || rule.length > 300))) return false;
    if (!Array.isArray(awards.winners) || awards.winners.length > 20
      || !awards.winners.every(validAwardEntry)) return false;
    if (awards.runnerUps !== undefined && (!Array.isArray(awards.runnerUps) || awards.runnerUps.length > 50
      || !awards.runnerUps.every(validAwardEntry))) return false;
    if (awards.excluded !== undefined && (!Array.isArray(awards.excluded) || awards.excluded.length > 100
      || !awards.excluded.every(validExcludedEntry))) return false;
    if (awards.history !== undefined && (!Array.isArray(awards.history) || awards.history.length > 104
      || !awards.history.every(validHistoryEntry))) return false;
    return true;
  }
  function validInstalledCounts(installedCounts) {
    if (!plainObject(installedCounts)) return false;
    const entries = Object.entries(installedCounts);
    if (entries.length > 500) return false;
    return entries.every(([name, entry]) => NAME.test(name)
      && plainObject(entry)
      && count(entry.workspaceUsers)
      && count(entry.marketBaseline));
  }
  function cleanInstalledCounts(raw) {
    const cleaned = Object.create(null);
    for (const [name, entry] of Object.entries(raw)) {
      cleaned[name] = { workspaceUsers: entry.workspaceUsers, marketBaseline: entry.marketBaseline };
    }
    return cleaned;
  }
  function validDau(payload) {
    if (!plainObject(payload) || payload.version !== 1
      || typeof payload.generatedAt !== 'string' || !payload.generatedAt.trim() || payload.generatedAt.length > 64
      || !plainObject(payload.windows) || !allDauWindows.some(key => Object.hasOwn(payload.windows, key))) {
      return false;
    }
    const windowsOk = allDauWindows.every(key => {
      if (!Object.hasOwn(payload.windows, key)) return true;
      const window = payload.windows[key];
      return plainObject(window) && date(window.start) && date(window.end)
        && ['eligible', 'preinstalled'].every(group => Array.isArray(window[group])
          && window[group].every(item => plainObject(item)
            && typeof item.name === 'string' && NAME.test(item.name)
            && count(item.prizePersonDays) && count(item.prizeUniqueUsers)
            && optionalText(item.awardTag, 64)
            && (item.awardReason === undefined || item.awardReason === '' || AWARD_REASONS.has(item.awardReason))
            && optionalText(item.awardReasonLabel, 80)));
    });
    if (!windowsOk) return false;
    if (Object.hasOwn(payload, 'awards') && payload.awards !== undefined && !validAwards(payload.awards)) {
      return false;
    }
    if (Object.hasOwn(payload, 'installedCounts') && payload.installedCounts !== undefined
      && !validInstalledCounts(payload.installedCounts)) {
      return false;
    }
    return true;
  }
  // Reconstruct every level: even nested values in public fields must never carry audit data.
  function sanitizeDau(payload, { audit = false, includeAwards = false } = {}) {
    const string = value => typeof value === 'string' ? value : '';
    const number = value => count(value) ? value : 0;
    const days = (value, clean) => Object.fromEntries(Object.entries(plainObject(value) ? value : {})
      .filter(([day]) => date(day)).map(([day, entry]) => [day, clean(entry)]));
    const activeWindows = includeAwards ? allDauWindows : dauWindows;
    const skill = item => {
      const awardTag = includeAwards ? string(item.awardTag).trim() : '';
      const awardReason = includeAwards && AWARD_REASONS.has(item.awardReason) ? item.awardReason : '';
      const awardReasonLabel = includeAwards ? string(item.awardReasonLabel).trim() : '';
      return {
        name: item.name,
        displayName: string(item.displayName) || item.name,
        authorName: string(item.authorName),
        installs: number(item.installs),
        preinstalled: item.preinstalled === true,
        prizePersonDays: item.prizePersonDays,
        prizeUniqueUsers: item.prizeUniqueUsers,
        dailyPrize: days(item.dailyPrize, number),
        ...(awardTag ? { awardTag } : {}),
        ...(awardReason ? { awardReason } : {}),
        ...(awardReasonLabel ? { awardReasonLabel } : {}),
        ...(audit ? {
          authorSlug: string(item.authorSlug),
          totalPersonDays: number(item.totalPersonDays),
          authorPersonDays: number(item.authorPersonDays),
          cronOnlyPersonDays: number(item.cronOnlyPersonDays),
          dailyAudit: days(item.dailyAudit, entries => (Array.isArray(entries) ? entries : [])
            .filter(plainObject).map(entry => ({
              slug: string(entry.slug), name: string(entry.name),
              channels: (Array.isArray(entry.channels) ? entry.channels : []).filter(channel => typeof channel === 'string'),
            }))),
        } : {}),
      };
    };
    const awardEntry = entry => ({
      rank: entry.rank,
      name: entry.name,
      displayName: string(entry.displayName) || entry.name,
      authorName: string(entry.authorName),
      prizePersonDays: entry.prizePersonDays,
      prizeUniqueUsers: entry.prizeUniqueUsers,
      ...(count(entry.installs) ? { installs: entry.installs } : {}),
    });
    const excludedEntry = entry => ({
      overallRank: positiveInt(entry.overallRank) ? entry.overallRank : null,
      name: entry.name,
      displayName: string(entry.displayName) || entry.name,
      authorName: string(entry.authorName),
      prizePersonDays: entry.prizePersonDays,
      prizeUniqueUsers: entry.prizeUniqueUsers,
      ...(count(entry.installs) ? { installs: entry.installs } : {}),
      reason: entry.reason,
      reasonLabel: string(entry.reasonLabel).trim(),
    });
    const historyEntry = entry => ({
      start: entry.start,
      end: entry.end,
      label: string(entry.label).trim() || `${entry.start} ~ ${entry.end}`,
      ...(typeof entry.confirmedAt === 'string' && entry.confirmedAt.trim() ? { confirmedAt: entry.confirmedAt.trim() } : {}),
      winners: entry.winners.map(awardEntry),
    });
    const awards = includeAwards && plainObject(payload.awards) ? {
      period: {
        start: payload.awards.period.start,
        end: payload.awards.period.end,
        label: string(payload.awards.period.label).trim() || `${payload.awards.period.start} ~ ${payload.awards.period.end}`,
      },
      status: payload.awards.status,
      minUniqueUsers: count(payload.awards.minUniqueUsers) ? payload.awards.minUniqueUsers : 3,
      rules: Array.isArray(payload.awards.rules) ? payload.awards.rules.map(rule => rule.trim()).filter(Boolean) : [],
      winners: payload.awards.winners.map(awardEntry),
      runnerUps: Array.isArray(payload.awards.runnerUps) ? payload.awards.runnerUps.map(awardEntry) : [],
      excluded: Array.isArray(payload.awards.excluded) ? payload.awards.excluded.map(excludedEntry) : [],
      history: Array.isArray(payload.awards.history) ? payload.awards.history.map(historyEntry) : [],
    } : undefined;
    return {
      version: 1, generatedAt: payload.generatedAt, timezone: string(payload.timezone) || 'Asia/Shanghai',
      windows: Object.fromEntries(activeWindows.filter(key => Object.hasOwn(payload.windows, key)).map(key => {
        const window = payload.windows[key];
        return [key, { start: window.start, end: window.end,
          eligible: window.eligible.map(skill), preinstalled: window.preinstalled.map(skill) }];
      })),
      ...(awards ? { awards } : {}),
      ...(audit ? { totalPvcsScanned: number(payload.totalPvcsScanned) } : {}),
    };
  }
  let dauCache;
  function loadDauCache() {
    try {
      const { mtimeMs, size } = fs.statSync(dauFile);
      if (!dauCache || dauCache.mtimeMs !== mtimeMs || dauCache.size !== size) {
        dauCache = { mtimeMs, size, public: null, awards: null, audit: null, installedCounts: null };
        const payload = JSON.parse(fs.readFileSync(dauFile, 'utf8'));
        if (validDau(payload)) {
          dauCache.public = sanitizeDau(payload, { audit: false, includeAwards: false });
          dauCache.awards = sanitizeDau(payload, { audit: false, includeAwards: true });
          dauCache.audit = sanitizeDau(payload, { audit: true, includeAwards: true });
          if (Object.hasOwn(payload, 'installedCounts') && payload.installedCounts !== undefined) {
            dauCache.installedCounts = cleanInstalledCounts(payload.installedCounts);
          }
        }
      }
      return dauCache;
    } catch (error) {
      if (error.code === 'ENOENT') dauCache = undefined;
      return null;
    }
  }
  function readDau({ audit = false, includeAwards = false } = {}) {
    const cache = loadDauCache();
    if (!cache) return null;
    return structuredClone(audit ? cache.audit : includeAwards ? cache.awards : cache.public);
  }
  function readInstalledCounts() {
    return loadDauCache()?.installedCounts || null;
  }
  function effectiveInstalls(name, row, installedCounts) {
    if (installedCounts && Object.hasOwn(installedCounts, name)) {
      const rec = installedCounts[name];
      return Math.max(0, rec.workspaceUsers + (row.installs - rec.marketBaseline));
    }
    return row.installs;
  }
  const get = name => {
    if (!NAME.test(name) || !Object.hasOwn(state.skills, name)) throw fail(404, '没有找到这个技能。');
    return state.skills[name];
  };
  const versionOf = (row, id, message = '没有找到这个版本。') => {
    if (!row || typeof id !== 'string' || !Object.hasOwn(row.versions, id)) throw fail(404, message);
    return row.versions[id];
  };
  function release(name, id) {
    const target = path.join(sharedDir, 'releases', name, id);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.chmodSync(path.dirname(target), 0o755);
    if (!fs.existsSync(target)) {
      const stage = `${target}.${crypto.randomUUID()}`;
      try {
        fs.cpSync(path.join(stateDir, 'submissions', name, id), stage, { recursive: true });
        const readable = directory => {
          fs.chmodSync(directory, 0o755);
          for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const file = path.join(directory, entry.name);
            if (entry.isDirectory()) readable(file);
            else fs.chmodSync(file, fs.statSync(file).mode & 0o111 ? 0o755 : 0o644);
          }
        };
        readable(stage);
        fs.renameSync(stage, target);
      } finally {
        fs.rmSync(stage, { force: true, recursive: true });
      }
    }
    if (!fs.existsSync(path.join(target, 'SKILL.md'))) throw new Error('Approved skill release is missing');
    return target;
  }
  const unavailable = new Set();
  function reconcile(name) {
    const row = get(name);
    const link = path.join(sharedDir, 'live', name);
    if (!row.live) {
      fs.rmSync(link, { force: true });
      return;
    }
    const target = release(name, row.live);
    const temporary = `${link}.${crypto.randomUUID()}`;
    try {
      fs.symlinkSync(path.relative(path.dirname(link), target), temporary);
      fs.renameSync(temporary, link);
      unavailable.delete(name);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  let stale = 0;
  const interruptedReviews = [];
  for (const [name, row] of Object.entries(state.skills)) {
    const live = row.live && Object.hasOwn(row.versions, row.live) ? row.versions[row.live] : null;
    if (live?.status === 'approved') {
      for (const version of Object.values(row.versions)) {
        if (version.status === 'pending' && version.createdAt < live.createdAt) {
          version.status = 'superseded';
          version.supersededBy = live.id;
          version.supersededAt = new Date().toISOString();
          stale++;
        }
      }
    }
    for (const version of Object.values(row.versions)) {
      if (version.status !== 'pending' || version.modelReview !== 'running') continue;
      delete version.modelReview;
      delete version.modelFiles;
      version.manualReasons = [...(version.manualReasons || []), {
        rule: 'model-review', label: '模型审核没有结论，需要人工审核',
      }];
      interruptedReviews.push({ name, id: version.id });
    }
    try {
      reconcile(name);
    } catch (error) {
      unavailable.add(name);
      console.warn(`[skill-market] ${name}: release unavailable (${error.code || error.message}); skipped, gateway startup continues`);
    }
  }
  if (stale || interruptedReviews.length) save();
  if (stale) {
    console.warn(`[skill-market] superseded ${stale} stale pending versions`);
  }

  const summary = (name, row, version, installs = row.installs) => ({
    name,
    version: version.id,
    displayName: version.displayName,
    description: version.description,
    example: version.example,
    author: row.authorName,
    installs,
    status: version.status,
    reason: version.reason || '',
    warnings: version.warnings || [],
    scripts: version.scripts || 0,
    reviewNotice: version.reviewNotice,
    authorNotice: version.authorNotice,
    createdAt: version.createdAt,
    semver: version.semver || '',
    currentSemver: row.live && Object.hasOwn(row.versions, row.live) ? row.versions[row.live]?.semver || '' : '',
    hasLive: Boolean(row.live),
    autoPublished: version.reviewer === 'auto',
    changedFiles: version.changedFiles || [],
    manualReasons: version.manualReasons || [],
    findings: version.findings || [],
    supersededBy: version.supersededBy,
  });

  async function sendReview(name, id) {
    const request = await serial(() => {
      const row = state.skills[name];
      if (!row) return null;
      const version = versionOf(row, id);
      const noticeId = crypto.randomUUID();
      version.reviewNoticeId = noticeId;
      delete version.reviewNotice;
      save();
      const reasons = version.manualReasons || [];
      const tokenAllowed = version.scripts === 0 && reasons.length > 0
        && reasons.every(reason => ['first-submission', 'no-semver'].includes(reason.rule));
      const reviewToken = tokenAllowed ? createReviewToken?.(name, id, 'approve', noticeId) : undefined;
      return { noticeId, payload: { ...summary(name, row, version), approvers, reviewToken } };
    });
    if (!request) return;
    let notice = 'sent';
    try {
      await notify(request.payload);
    } catch {
      notice = 'failed';
    }
    await serial(() => {
      const row = state.skills[name];
      let version;
      try { version = versionOf(row, id); } catch { return; }
      if (version.reviewNoticeId !== request.noticeId) return;
      version.reviewNotice = notice;
      save();
    });
  }

  async function sendAuto(name, id) {
    const request = await serial(() => {
      const row = state.skills[name];
      if (!row) return null;
      const version = versionOf(row, id);
      return { payload: { ...summary(name, row, version), approvers } };
    });
    if (!request || !notifyAuto) return;
    try {
      await notifyAuto(request.payload);
    } catch {
      // Publication remains committed even when a notification transport fails.
    }
  }

  async function sendAuthor(name, id) {
    const request = await serial(() => {
      const row = state.skills[name];
      if (!row) return null;
      const version = versionOf(row, id);
      const noticeId = crypto.randomUUID();
      version.authorNoticeId = noticeId;
      delete version.authorNotice;
      save();
      return { noticeId, payload: { ...summary(name, row, version), unionId: row.author } };
    });
    if (!request) return;
    let notice = 'sent';
    try {
      await notifyAuthor(request.payload);
    } catch {
      notice = 'failed';
    }
    await serial(() => {
      const row = state.skills[name];
      let version;
      try { version = versionOf(row, id); } catch { return; }
      if (version.authorNoticeId !== request.noticeId) return;
      version.authorNotice = notice;
      save();
    });
  }

  function newer(a, b) {
    return a?.semver && b?.semver ? semver.gt(a.semver, b.semver) : a.createdAt > b.createdAt;
  }

  function publish(name, id, reviewer) {
    const row = get(name);
    const version = versionOf(row, id);
    release(name, id);
    if (!row.live || newer(version, versionOf(row, row.live))) row.live = id;
    version.status = 'approved';
    version.reviewedAt = new Date().toISOString();
    version.reviewer = reviewer;
    if (reviewer === 'auto') version.autoPublished = true;
    else delete version.autoPublished;
    version.reason = '';
    for (const old of Object.values(row.versions)) {
      if (old.id !== id && old.status === 'pending' && old.createdAt < version.createdAt) {
        old.status = 'superseded';
        old.supersededBy = id;
        old.supersededAt = new Date().toISOString();
      }
    }
    // save() reloads the persisted catalog on failure, restoring live, version
    // fields and superseded flags. Callers must inspect state, not stale row
    // references. Once saved, a reconcile failure must not undo the decision.
    save();
    reconcile(name);
    return { row, version, notice: 'author' };
  }

  for (const { name, id } of interruptedReviews) {
    void sendReview(name, id).catch(error => {
      console.warn(`[skill-market] ${name}: recovered review notification failed (${error.code || 'save failed'})`);
    });
  }

  return {
    admin,
    awardsVisible,
    dau(user, { audit = false } = {}) {
      if (audit === true && !admin(user)) throw fail(403, '只有配置的审批人可以查看统计明细。');
      if (audit !== true && !dauVisible(user) && !awardsVisible(user)) throw fail(403, '日活榜单暂未向你开放。');
      return readDau({ audit: audit === true, includeAwards: audit === true || awardsVisible(user) });
    },
    async saveDau(user, payload) {
      if (!admin(user)) throw fail(403, '只有配置的审批人可以更新日活数据。');
      if (!validDau(payload)) throw fail(400, '日活统计数据格式无效。');
      const snapshot = sanitizeDau(payload, { audit: true, includeAwards: true });
      const diskSnapshot = Object.hasOwn(payload, 'installedCounts') && payload.installedCounts !== undefined
        ? { ...snapshot, installedCounts: cleanInstalledCounts(payload.installedCounts) }
        : snapshot;
      return serial(() => {
        const temporary = `${dauFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
        try {
          fs.writeFileSync(temporary, JSON.stringify(diskSnapshot), { flag: 'wx', mode: 0o600 });
          fs.renameSync(temporary, dauFile);
          dauCache = undefined;
          loadDauCache();
        } finally {
          fs.rmSync(temporary, { force: true });
        }
        return { saved: true, generatedAt: snapshot.generatedAt };
      });
    },
    list(user) {
      const includeAwards = awardsVisible(user);
      const dau = (dauVisible(user) || includeAwards) ? readDau({ audit: false, includeAwards }) : null;
      const installedCounts = readInstalledCounts();
      const company = [];
      const mine = [];
      const pending = [];
      const reviewed = [];
      for (const [name, row] of Object.entries(state.skills)) {
        const installs = effectiveInstalls(name, row, installedCounts);
        if (row.live && !unavailable.has(name)) {
          const live = versionOf(row, row.live);
          company.push({ ...summary(name, row, live, installs), canWithdraw: admin(user) || row.author === user.unionId });
        }
        for (const version of Object.values(row.versions)) {
          if (row.author === user.unionId) mine.push(summary(name, row, version, installs));
          if (admin(user) && version.status !== 'pending') reviewed.push(summary(name, row, version, installs));
          if (admin(user) && version.status === 'pending') pending.push(summary(name, row, version, installs));
        }
      }
      return {
        company: company.sort((a, b) => b.installs - a.installs || a.name.localeCompare(b.name)),
        mine,
        pending,
        reviewed,
        isApprover: admin(user),
        submissionsEnabled: approvers.length > 0,
        ...(dau ? { dau } : {}),
      };
    },
    async submit(user, bundle, meta) {
      const name = bundle?.name;
      const outcome = await serial(async () => {
        if (!approvers.length) throw fail(403, '管理员尚未开放技能分享。');
        if (!text(meta.displayName, 80) || !text(meta.description, 300) || !text(meta.example, 500)) {
          throw fail(400, '请填写技能中文名、一句话说明和一个例句。');
        }
        const hasSemver = meta.semver !== undefined;
        if (hasSemver && (typeof meta.semver !== 'string' || !/^\d+\.\d+\.\d+$/.test(meta.semver)
          || meta.semver.split('.').some(part => part.length > 6 || (part.length > 1 && part.startsWith('0')))
          || !semver.valid(meta.semver))) {
          throw fail(400, '版本号格式应为 1.2.3');
        }
        let checked;
        try {
          checked = inspectSkill(bundle, protectedNames, reservedPrefixes, meta.displayName, trustedDomains);
        } catch (error) {
          if (error.findings) throw fail(400, `${findingMessage(error.findings)}。`, { findings: error.findings });
          throw error;
        }
        const formFindings = scanContent(
          [name, meta.displayName, meta.description, meta.example].join('\n'),
          '表单信息',
          trustedDomains,
        );
        checked.findings.push(...formFindings);
        if (formFindings.some(item => item.rule === 'internal-path')) {
          checked.warnings.push('含内部地址或本机路径，请核对是否已换成占位说明。');
        }
        checked.warnings = [...new Set(checked.warnings)];
        const blocks = checked.findings.filter(item => item.level === 'block');
        if (blocks.length) throw fail(400, `${findingMessage(blocks)}。`, { findings: blocks });

        const old = Object.hasOwn(state.skills, name) ? state.skills[name] : undefined;
        if (old && old.author !== user.unionId) throw fail(409, '这个名称已由其他作者使用，请改名。');
        if (hasSemver) {
          const versions = old
            ? Object.values(old.versions).filter(version => ['approved', 'pending', 'withdrawn'].includes(version.status))
            : [];
          const maximum = versions.reduce((current, version) => {
            const candidate = version.semver || '0.0.0';
            return semver.gt(candidate, current) ? candidate : current;
          }, '0.0.0');
          if (!semver.gt(meta.semver, maximum)) throw fail(400, `版本号需大于已有的 ${maximum}`);
        }
        const digestData = {
          displayName: meta.displayName,
          description: meta.description,
          example: meta.example,
          files: bundle.files,
        };
        if (hasSemver) digestData.semver = meta.semver;
        const digest = crypto.createHash('sha256').update(JSON.stringify(digestData)).digest('hex');
        const duplicate = old && Object.values(old.versions)
          .find(version => version.digest === digest && ['pending', 'approved'].includes(version.status));
        if (duplicate) return { row: old, version: duplicate, notify: false, auto: false };

        const id = crypto.randomUUID();
        const location = path.join(stateDir, 'submissions', name, id);
        fs.mkdirSync(location, { recursive: true });
        for (const file of checked.files) {
          const target = path.join(location, file.path);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, file.content, { flag: 'wx', mode: file.executable ? 0o755 : 0o644 });
        }
        const row = old || { author: user.unionId, authorName: user.name || name, installs: 0, live: null, versions: {} };
        const currentLive = row.live && Object.hasOwn(row.versions, row.live) ? row.versions[row.live] : null;
        const changed = changedFiles(stateDir, name, currentLive, checked.files);
        const processReasons = [];
        if (!old || currentLive?.status !== 'approved') processReasons.push({ rule: 'first-submission', label: '首次分享需人工审批' });
        if (!hasSemver) processReasons.push({ rule: 'no-semver', label: '未填写版本号' });
        const changedScripts = currentLive && scriptsChanged(stateDir, name, currentLive, checked.files);
        if (changedScripts) {
          processReasons.push({ rule: 'scripts-changed', label: '脚本有改动，需要人工审核' });
        }
        if (currentLive && changed.some(file => {
          const current = checked.files.find(item => item.path === file);
          return current && !documentationFile(current) && !scriptFile(current);
        })) {
          processReasons.push({ rule: 'files-changed', label: '有非文档文件改动，需要人工审核' });
        }
        const staticManualReasons = checked.findings.filter(item => item.level === 'manual');
        const manualReasons = relaxedAutoPublish
          ? staticManualReasons.filter(item => ['external-egress', 'bitmap-egress', 'scan-budget', 'invalid-image', 'long-line', 'binary-bytes', 'unscanned-file'].includes(item.rule))
          : [...processReasons, ...staticManualReasons.filter(item => !['unscanned-file', 'bitmap-egress'].includes(item.rule))];
        const version = {
          id,
          digest,
          displayName: meta.displayName,
          description: meta.description,
          example: meta.example,
          warnings: checked.warnings,
          findings: checked.findings,
          modelFiles: checked.files
            .filter(file => changed.includes(file.path) && /\.md$/i.test(file.path))
            .map(file => ({ path: file.path, content: file.content.toString('utf8') })),
          manualReasons,
          scripts: checked.scripts,
          scriptFiles: checked.scriptFiles,
          changedFiles: changed,
          status: 'pending',
          createdAt: new Date().toISOString(),
        };
        if (hasSemver) version.semver = meta.semver;
        row.versions[id] = version;
        state.skills[name] = row;
        if (!autoPublish && !manualReasons.some(reason => reason.rule === 'auto-publish-off')) {
          manualReasons.push({ rule: 'auto-publish-off', label: '自动发布已关闭，需要人工审批' });
        }
        if (relaxedAutoPublish && manualReasons.length === 0) {
          delete version.modelFiles;
          try {
            publish(name, id, 'auto');
          } catch (error) {
            // A release failure leaves the new pending row in memory; a save
            // failure reloads the catalog and detaches it. Clean up either
            // uncommitted submission, but retain a committed approval if only
            // reconcile() failed after save().
            if (state.skills[name]?.versions[id]?.status !== 'approved') {
              if (state.skills[name] === row) {
                if (old) delete row.versions[id];
                else delete state.skills[name];
              }
              fs.rmSync(location, { recursive: true, force: true });
              fs.rmSync(path.join(sharedDir, 'releases', name, id), { recursive: true, force: true });
            }
            throw error;
          }
          return {
            row, version, notify: true, auto: true, needsModel: false,
            liveId: currentLive?.id || null, liveDigest: currentLive?.digest || null,
            notifyAuthorOnReview: false,
          };
        }
        save();
        const needsModel = manualReasons.length === 0 && autoPublish;
        if (needsModel) {
          version.modelReview = 'running';
          save();
        } else {
          delete version.modelFiles;
          save();
        }
        return {
          row, version, notify: true, auto: false, needsModel,
          liveId: currentLive?.id || null, liveDigest: currentLive?.digest || null,
          notifyAuthorOnReview: relaxedAutoPublish && manualReasons.length > 0,
        };
      });
      if (outcome.needsModel) {
        let verdict;
        try {
          const review = typeof modelReview === 'function' ? modelReview : modelReview.review;
          verdict = await review(user, {
            name,
            displayName: outcome.version.displayName,
            description: outcome.version.description,
            example: outcome.version.example,
            files: outcome.version.modelFiles,
            versionId: outcome.version.id,
            liveId: outcome.liveId,
            liveDigest: outcome.liveDigest,
            digest: outcome.version.digest,
          });
        } catch {
          verdict = { verdict: 'error', reasons: [] };
        }
        const finalized = await serial(() => {
          const row = state.skills[name];
          if (!row) return { auto: false, stale: true };
          const version = versionOf(row, outcome.version.id);
          const live = row.live && Object.hasOwn(row.versions, row.live) ? row.versions[row.live] : null;
          if (version.status !== 'pending' || version.modelReview !== 'running'
            || version.digest !== outcome.version.digest || (live?.id || null) !== outcome.liveId
            || (live?.digest || null) !== outcome.liveDigest) {
            if (version.status === 'pending' && version.modelReview === 'running') {
              delete version.modelReview;
              version.manualReasons = [...(version.manualReasons || []), {
                rule: 'model-review', label: '模型审核没有结论，需要人工审核',
              }];
              save();
            }
            return { auto: false, stale: true, version };
          }
          delete version.modelReview;
          const validVerdict = verdict && Object.getPrototypeOf(verdict) === Object.prototype
            && Object.keys(verdict).length === 2 && ['pass', 'manual'].includes(verdict.verdict)
            && Array.isArray(verdict.reasons) && verdict.reasons.every(reason => typeof reason === 'string');
          if (validVerdict && verdict.verdict === 'pass') {
            delete version.modelFiles;
            publish(name, version.id, 'auto');
            return { auto: true, version, row };
          }
          const reasons = validVerdict && verdict.verdict === 'manual' ? verdict.reasons : [];
          const clean = reasons.slice(0, 3).map(reason => String(reason)
            .replace(/[\r\n\[\]()*_~`\\<>#!|{}]/g, '').trim().slice(0, 60)).filter(Boolean);
          const label = validVerdict && verdict.verdict === 'manual'
            ? `模型审核发现可疑内容：${clean.join('；')}`
            : '模型审核没有结论，需要人工审核';
          version.manualReasons = [...(version.manualReasons || []), { rule: 'model-review', label }];
          delete version.modelFiles;
          save();
          return { auto: false, version, row };
        });
        outcome.auto = finalized.auto;
        outcome.version = finalized.version || outcome.version;
        outcome.row = finalized.row || outcome.row;
      }
      if (outcome.notify) {
        if (outcome.auto) {
          await sendAuthor(name, outcome.version.id);
          await sendAuto(name, outcome.version.id);
        }
        else {
          await sendReview(name, outcome.version.id);
          if (outcome.row.live || outcome.notifyAuthorOnReview) await sendAuthor(name, outcome.version.id);
        }
      }
      return serial(() => summary(name, state.skills[name], versionOf(state.skills[name], outcome.version.id)));
    },
    async review(user, name, id, action, reason = '') {
      const outcome = await serial(async () => {
        if (!admin(user)) throw fail(403, '只有配置的审批人可以审批。');
        const row = get(name);
        const version = versionOf(row, id);
        if (!['approve', 'reject', 'resend', 'notify-author'].includes(action)) throw fail(400, '审批参数无效。');
        if (action === 'notify-author') {
          if (version.status === 'pending') throw fail(409, '请先完成审批。');
          return { row, version, notice: 'author' };
        }
        if (action === 'resend') {
          if (version.status !== 'pending') throw fail(409, '这个版本已经审批。');
          return { row, version, notice: 'review' };
        }
        if (version.status !== 'pending') {
          const status = {
            approved: '已通过', rejected: '未通过', withdrawn: '已下架', superseded: '已被新版替代',
          }[version.status] || version.status;
          throw fail(409, `这个版本当前状态为“${status}”，不能重复审批，请刷新市场查看。`);
        }
        if (action === 'reject' && !text(reason, 1000)) throw fail(400, '拒绝时请填写原因。');
        if (action === 'approve') return publish(name, id, user.unionId);
        version.status = 'rejected';
        version.reason = reason;
        version.reviewedAt = new Date().toISOString();
        version.reviewer = user.unionId;
        save();
        return { row, version, notice: 'author' };
      });
      if (outcome.notice === 'review') await sendReview(name, id);
      else if (outcome.notice === 'author') await sendAuthor(name, id);
      return serial(() => summary(name, state.skills[name], versionOf(state.skills[name], id)));
    },
    withdraw(user, name) {
      return serial(() => {
        const row = get(name);
        if (!admin(user) && row.author !== user.unionId) throw fail(403, '只有作者或审批人可以下架。');
        row.live = null;
        for (const version of Object.values(row.versions)) {
          if (['approved', 'pending'].includes(version.status)) version.status = 'withdrawn';
        }
        save();
        reconcile(name);
        return { name };
      });
    },
    install(user, name, execute) {
      return keyedSerial(`${user.slug}:${name}`, async () => {
        await serial(async () => {
          const row = get(name);
          if (!row.live) throw fail(404, '这个技能已经下架。');
          reconcile(name);
        });
        const result = await execute(user, 'shared-install', { name });
        if (result.error) {
          throw Object.assign(
            fail(result.error === 'not_found' ? 404 : 409, result.error === 'not_found' ? '这个技能已经下架。' : result.message),
            { code: result.error },
          );
        }
        await serial(() => {
          if (result.changed && Object.hasOwn(state.skills, name)) {
            state.skills[name].installs++;
            save();
          }
        });
        return { name, installed: true, changed: Boolean(result.changed) };
      });
    },
    uninstall(user, name, execute) {
      return keyedSerial(`${user.slug}:${name}`, async () => {
        const result = await execute(user, 'delete', { name });
        if (!result.error && result.shared && Object.hasOwn(state.skills, name)) {
          await serial(() => {
            state.skills[name].installs = Math.max(0, state.skills[name].installs - 1);
            save();
          });
        }
        return { ...result, installed: false };
      });
    },
    source(user, name, id) {
      if (!admin(user)) throw fail(403, '只有审批人可以查看待审内容。');
      const row = get(name);
      versionOf(row, id);
      const root = path.join(stateDir, 'submissions', name, id);
      const sections = [];
      const visit = directory => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const file = path.join(directory, entry.name);
          if (entry.isDirectory()) visit(file);
          else sections.push(`--- ${path.relative(root, file)} ---\n${fs.readFileSync(file, 'utf8')}`);
        }
      };
      visit(root);
      return sections.join('\n\n');
    },
    verifyReviewToken,
    reviewToken(token, name, id) {
      let row;
      try { row = get(name); } catch { return null; }
      let version;
      try { version = versionOf(row, id); } catch { return null; }
      const claims = verifyReviewToken?.(token, name, id, 'approve', version.reviewNoticeId);
      if (!claims || claims.name !== name || claims.id !== id || claims.action !== 'approve') return null;
      return { processed: version.status !== 'pending', version, claims };
    },
  };
}

function renderAwardsPage(prefix) {
  const endpoint = `${prefix}/dau`;
  const style = [
    ':root{--bg:#f6f7f9;--card:#fff;--sub:#f8f9fb;--line:#e5e7eb;--ink:#111827;--muted:#6b7280;',
    '--accent:#111827;--accent-fg:#fff;--gold:#d97706;--silver:#64748b;--bronze:#b45309;',
    '--warn-bg:#fef3c7;--warn-fg:#92400e;--warn-line:#fde68a;',
    '--ok-bg:#d1fae5;--ok-fg:#065f46;--ok-line:#a7f3d0;',
    '--pill-bg:#eef2f6;--pill-fg:#475569;--banner-bg:#eef2ff;--banner-fg:#3730a3;--banner-line:#c7d2fe;',
    '--rules-bg:#f8fafc;--rules-line:#dde3ec}',
    '@media(prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#171a21;--sub:#1f242d;--line:#2b3240;',
    '--ink:#f3f4f6;--muted:#9ca3af;--accent:#f3f4f6;--accent-fg:#111827;',
    '--warn-bg:#3b2b0a;--warn-fg:#fcd34d;--warn-line:#78350f;',
    '--ok-bg:#063628;--ok-fg:#6ee7b7;--ok-line:#065f46;',
    '--pill-bg:#272f3d;--pill-fg:#cbd5e1;--banner-bg:#1e2242;--banner-fg:#c7d2fe;--banner-line:#3730a3;',
    '--rules-bg:#1c212c;--rules-line:#2e3748}}',
    '*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.6 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}',
    '.wrap{max-width:1040px;margin:0 auto;padding:24px 20px 48px}',
    '.banner{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;',
    'border:1px solid var(--banner-line);border-radius:12px;background:var(--banner-bg);color:var(--banner-fg);margin-bottom:18px}',
    '.banner-info{display:flex;flex-wrap:wrap;align-items:center;gap:10px}.banner-tag{font-weight:600;font-size:13px}',
    '.banner-time{font-size:12px;opacity:.85}.banner-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
    '.btn,.btn-link{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:6px 12px;border-radius:8px;',
    'font:inherit;font-size:12px;font-weight:500;cursor:pointer;text-decoration:none;white-space:nowrap}',
    '.btn{border:1px solid var(--line);background:var(--card);color:var(--ink)}.btn:disabled{opacity:.55;cursor:wait}',
    '.btn-link{border:1px solid var(--accent);background:var(--accent);color:var(--accent-fg)}',
    '.btn:focus-visible,.btn-link:focus-visible,.seg-btn:focus-visible,.tab-btn:focus-visible,summary:focus-visible{outline:2px solid var(--ink);outline-offset:2px}',
    '.board{padding:22px;border:1px solid var(--line);border-radius:16px;background:var(--card)}',
    '.board-top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:14px;margin-bottom:18px}',
    '.seg{display:inline-flex;gap:4px;padding:4px;border:1px solid var(--line);border-radius:10px;background:var(--sub)}',
    '.seg-btn{border:1px solid transparent;border-radius:7px;padding:6px 14px;background:transparent;color:var(--muted);font:inherit;font-size:13px;font-weight:500;cursor:pointer;white-space:nowrap}',
    '.seg-btn.active{background:var(--card);border-color:var(--line);color:var(--ink);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.06)}',
    '.status-line{margin:0 0 12px;font-size:13px;color:var(--muted)}.status-line:empty{display:none}.status-line.error{color:#dc2626}',
    '.view-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:14px;margin-bottom:18px}',
    '.view-title-row{display:flex;flex-wrap:wrap;align-items:center;gap:10px}.view-title{margin:0;font-size:20px;font-weight:650;line-height:1.35}',
    '.view-sub{margin:6px 0 0;font-size:12px;color:var(--muted)}',
    '.pill{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;line-height:1.6;white-space:nowrap}',
    '.pill-preview{background:var(--warn-bg);color:var(--warn-fg);border:1px solid var(--warn-line)}',
    '.pill-confirmed{background:var(--ok-bg);color:var(--ok-fg);border:1px solid var(--ok-line)}',
    '.pill-muted{background:var(--pill-bg);color:var(--pill-fg);font-weight:500}',
    '.tabs{display:flex;flex-wrap:wrap;gap:4px;padding:4px;border:1px solid var(--line);border-radius:9px;background:var(--sub)}',
    '.tab-btn{border:1px solid transparent;border-radius:6px;padding:5px 10px;background:transparent;color:var(--muted);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}',
    '.tab-btn.active{background:var(--card);border-color:var(--line);color:var(--ink);font-weight:600}',
    '.podium{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}',
    '.podium-card{padding:16px;border:1px solid var(--line);border-top:3px solid var(--medal);border-radius:12px;background:var(--sub);min-width:0}',
    '.rank-1{--medal:var(--gold)}.rank-2{--medal:var(--silver)}.rank-3{--medal:var(--bronze)}',
    '.podium-empty{border-style:dashed;opacity:.85}.podium-rank{font-size:12px;font-weight:700;color:var(--medal);font-variant-numeric:tabular-nums}',
    '.name-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:8px}.skill-name{margin:0;font-size:15px;font-weight:600;line-height:1.4;overflow-wrap:anywhere}',
    '.author,.users{margin:4px 0 0;font-size:12px;color:var(--muted);overflow-wrap:anywhere}',
    '.count{margin:16px 0 0;font-size:24px;font-weight:700;line-height:1.25;font-variant-numeric:tabular-nums}',
    '.rows{margin-top:14px;border-top:1px solid var(--line)}',
    '.row{display:grid;grid-template-columns:40px minmax(0,1fr) minmax(72px,.45fr) auto;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid var(--line)}',
    '.row-excluded{grid-template-columns:48px minmax(0,1fr) minmax(72px,.35fr) auto auto}',
    '.row-rank{font-size:12px;font-weight:700;color:var(--muted);font-variant-numeric:tabular-nums}',
    '.row .name-row{margin-top:0}.row .skill-name{font-size:14px;font-weight:600}.row .author{margin:0}',
    '.metrics{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}',
    '.section{margin-top:20px;padding-top:16px;border-top:1px solid var(--line)}',
    '.section-title{margin:0 0 8px;font-size:14px;font-weight:600;color:var(--ink)}',
    '.empty{margin:8px 0 0;padding:18px;border:1px dashed var(--line);border-radius:10px;text-align:center;color:var(--muted);font-size:13px}',
    '.preinstalled{margin:16px 0 0;padding-top:12px;border-top:1px solid var(--line);font-size:12px;color:var(--muted);line-height:1.6}',
    '.fold{margin-top:14px;border:1px solid var(--line);border-radius:10px;background:var(--sub);padding:10px 14px}',
    '.fold summary{cursor:pointer;font-size:13px;font-weight:600;list-style:none;display:flex;align-items:center;justify-content:space-between}',
    '.fold summary::-webkit-details-marker{display:none}.fold summary::after{content:"▸";font-size:12px;color:var(--muted);transition:transform .15s}',
    '.fold[open] summary::after{transform:rotate(90deg)}.fold-body{margin-top:10px;font-size:13px;color:var(--muted)}',
    '.fold-more{margin-top:10px;padding:8px 12px}.fold-more .rows{margin-top:8px}.fold-more .row:last-child{border-bottom:0;padding-bottom:2px}',
    '.rules-card{margin-top:14px;padding:12px 16px;border:1px solid var(--rules-line);border-radius:12px;background:var(--rules-bg)}',
    '.rules-title{margin:0 0 6px;font-size:13px;font-weight:600;color:var(--ink)}',
    '.rules-list{margin:0;padding-left:0;list-style:none;display:grid;gap:5px;color:var(--ink);font-size:13px;line-height:1.55}',
    '.history-week{padding:10px 0;border-top:1px solid var(--line)}.history-week:first-child{border-top:0;padding-top:2px}',
    '.history-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;font-weight:600;color:var(--ink);margin-bottom:6px}',
    '.history-time{font-size:12px;font-weight:400;color:var(--muted)}.history-items{display:grid;gap:4px;font-size:12px;color:var(--muted)}',
    '@media(max-width:767px){.wrap{padding:16px 12px 36px}.board{padding:16px}.podium{grid-template-columns:1fr}',
    '.row{grid-template-columns:34px minmax(0,1fr) auto;gap:8px}.row .author{grid-column:2;grid-row:2}.row .metrics{grid-column:3;grid-row:1 / span 2}',
    '.row-excluded{grid-template-columns:44px minmax(0,1fr) auto}.row-excluded .author{grid-column:2;grid-row:2}',
    '.row-excluded .metrics{grid-column:3;grid-row:1}.row-excluded .reason-cell{grid-column:2 / span 2;grid-row:3}.count{margin-top:10px}}',
  ].join('');
  const script = `<script>(function(){
'use strict';
var main=document.querySelector('main'),endpoint=main.dataset.endpoint||'${endpoint}';
var updatedEl=document.getElementById('updated-at'),statusEl=document.getElementById('status'),contentEl=document.getElementById('board-content');
var refreshBtn=document.getElementById('refresh-btn'),segButtons=Array.prototype.slice.call(document.querySelectorAll('.seg-btn'));
var state={data:null,view:'awards',period:null,loading:false};
var MEDALS=['🥇 冠军 #1','🥈 亚军 #2','🥉 季军 #3'];
var PERIOD_LABELS={thisWeek:'本周（周一至今）',lastWeek:'上周（周一~周日）',last7d:'本周（近7天）',today:'今日',last30d:'近30天'};
function el(tag,cls,text){var n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;}
function reasonFallback(reason,minUsers){
  if(reason==='preinstalled')return '系统预装';
  if(reason==='department')return '指定部门不参奖';
  if(reason==='already_awarded')return '往期已获奖';
  if(reason==='below_min_users')return '未满'+(minUsers||3)+'人';
  return '';
}
function sortActive(items){
  return (items||[]).filter(function(item){return item&&item.prizePersonDays>0;}).sort(function(a,b){
    return b.prizePersonDays-a.prizePersonDays||(b.prizeUniqueUsers||0)-(a.prizeUniqueUsers||0)||String(a.name||'').localeCompare(String(b.name||''));
  });
}
function metricsText(item){return item.prizePersonDays+' 人次 / '+item.prizeUniqueUsers+' 人';}
function availablePeriods(windows){
  if(!windows)return [];
  var order=(windows.thisWeek||windows.lastWeek)?['thisWeek','lastWeek','today','last30d']:['last7d','today','last30d'];
  return order.filter(function(key){return Object.prototype.hasOwnProperty.call(windows,key);});
}
function setStatus(text,isError){statusEl.textContent=text||'';statusEl.className='status-line'+(isError?' error':'');}
function renderAwards(awards){
  contentEl.replaceChildren();
  if(!awards){
    contentEl.appendChild(el('div','empty','暂无上周奖金榜数据，请等待统计任务生成或点击「刷新数据」。'));
    return;
  }
  var minUsers=typeof awards.minUniqueUsers==='number'?awards.minUniqueUsers:3;
  var head=el('div','view-head'),left=el('div'),titleRow=el('div','view-title-row');
  titleRow.appendChild(el('h1','view-title','技能上架限时有奖 · 上周奖金榜'));
  var confirmed=awards.status==='confirmed';
  titleRow.appendChild(el('span','pill '+(confirmed?'pill-confirmed':'pill-preview'),confirmed?'已确认定榜':'待确认公示'));
  var periodLabel=(awards.period&&(awards.period.label||(awards.period.start+' ~ '+awards.period.end)))||'';
  left.appendChild(titleRow);
  left.appendChild(el('p','view-sub',(periodLabel?'结算周期：'+periodLabel+' · ':'')+'按有效日活人次排序（剔除作者本人与定时任务，需满 '+minUsers+' 位同事使用）'));
  head.appendChild(left);
  contentEl.appendChild(head);

  var podium=el('div','podium');
  var winners=Array.isArray(awards.winners)?awards.winners:[];
  for(var i=0;i<3;i++){
    var w=winners[i];
    var card=el('article','podium-card rank-'+(i+1)+(w?'':' podium-empty'));
    card.appendChild(el('span','podium-rank',MEDALS[i]));
    if(w){
      var nr=el('div','name-row');
      nr.appendChild(el('h2','skill-name',w.displayName||w.name));
      card.appendChild(nr);
      card.appendChild(el('p','author',w.authorName||''));
      card.appendChild(el('p','count',w.prizePersonDays+' 人次'));
      card.appendChild(el('p','users',w.prizeUniqueUsers+' 位同事使用 · 不含作者'));
    }else{
      var er=el('div','name-row');
      er.appendChild(el('h2','skill-name','第 '+(i+1)+' 名空缺'));
      card.appendChild(er);
      card.appendChild(el('p','author','本期满足“至少 '+minUsers+' 位同事使用”且具备参奖资格的技能不足 3 个。'));
    }
    podium.appendChild(card);
  }
  contentEl.appendChild(podium);

  var rules=Array.isArray(awards.rules)?awards.rules:[];
  if(rules.length){
    var rulesCard=el('section','rules-card');
    rulesCard.appendChild(el('h2','rules-title','评奖规则'));
    var rulesUl=el('ul','rules-list');
    rules.forEach(function(rule){rulesUl.appendChild(el('li','',rule));});
    rulesCard.appendChild(rulesUl);
    contentEl.appendChild(rulesCard);
  }

  var runners=Array.isArray(awards.runnerUps)?awards.runnerUps:[];
  if(runners.length){
    var rSec=el('section','section');
    rSec.appendChild(el('h2','section-title','顺延候补（符合参奖条件）'));
    var rList=el('div','rows');
    runners.forEach(function(item){
      var row=el('div','row');
      row.appendChild(el('span','row-rank','#'+item.rank));
      var nr=el('div','name-row');
      nr.appendChild(el('span','skill-name',item.displayName||item.name));
      row.appendChild(nr);
      row.appendChild(el('span','author',item.authorName||''));
      row.appendChild(el('span','metrics',metricsText(item)));
      rList.appendChild(row);
    });
    rSec.appendChild(rList);
    contentEl.appendChild(rSec);
  }

  var excluded=Array.isArray(awards.excluded)?awards.excluded:[];
  if(excluded.length){
    var eSec=el('section','section');
    eSec.appendChild(el('h2','section-title','本期照常计入排名但不参与发奖'));
    function excludedRow(item){
      var row=el('div','row row-excluded');
      var rankText=typeof item.overallRank==='number'&&item.overallRank>0?'#'+item.overallRank:'预装';
      row.appendChild(el('span','row-rank',rankText));
      var nr=el('div','name-row');
      nr.appendChild(el('span','skill-name',item.displayName||item.name));
      row.appendChild(nr);
      row.appendChild(el('span','author',item.authorName||''));
      row.appendChild(el('span','metrics',metricsText(item)));
      var rc=el('div','reason-cell');
      rc.appendChild(el('span','pill pill-muted',item.reasonLabel||reasonFallback(item.reason,minUsers)||'不参奖'));
      row.appendChild(rc);
      return row;
    }
    var eList=el('div','rows');
    excluded.slice(0,5).forEach(function(item){eList.appendChild(excludedRow(item));});
    eSec.appendChild(eList);
    if(excluded.length>5){
      var moreExcluded=excluded.slice(5);
      var moreDetails=el('details','fold fold-more');
      moreDetails.appendChild(el('summary','','展开其余 '+moreExcluded.length+' 项不参奖记录'));
      var moreList=el('div','rows');
      moreExcluded.forEach(function(item){moreList.appendChild(excludedRow(item));});
      moreDetails.appendChild(moreList);
      eSec.appendChild(moreDetails);
    }
    contentEl.appendChild(eSec);
  }

  var hDetails=el('details','fold');
  var history=Array.isArray(awards.history)?awards.history:[];
  hDetails.appendChild(el('summary','',history.length?'往期获奖记录（'+history.length+' 期）':'往期获奖记录'));
  var hBody=el('div','fold-body');
  if(!history.length){
    hBody.appendChild(el('p','','当前为首期核算，确认发奖后将在此归档历史记录'));
  }else{
    history.forEach(function(week){
      var box=el('div','history-week');
      var hh=el('div','history-head');
      hh.appendChild(el('span','',week.label||(week.start+' ~ '+week.end)));
      if(week.confirmedAt)hh.appendChild(el('span','history-time','确认时间：'+week.confirmedAt));
      box.appendChild(hh);
      var hi=el('div','history-items');
      (week.winners||[]).forEach(function(w){
        hi.appendChild(el('div','',(MEDALS[w.rank-1]||('#'+w.rank))+' · '+(w.displayName||w.name)+(w.authorName?'（'+w.authorName+'）':'')+' — '+metricsText(w)));
      });
      box.appendChild(hi);
      hBody.appendChild(box);
    });
  }
  hDetails.appendChild(hBody);
  contentEl.appendChild(hDetails);
}
function renderDau(data){
  contentEl.replaceChildren();
  var windows=data&&data.windows,periods=availablePeriods(windows);
  if(!periods.length){
    contentEl.appendChild(el('div','empty','暂无日活榜统计数据。'));
    return;
  }
  if(!state.period||periods.indexOf(state.period)===-1)state.period=periods[0];
  var period=windows[state.period]||{},ranked=sortActive(period.eligible).slice(0,10),preinstalled=sortActive(period.preinstalled);
  var minUsers=(data&&data.awards&&typeof data.awards.minUniqueUsers==='number')?data.awards.minUniqueUsers:3;

  var head=el('div','view-head'),left=el('div');
  left.appendChild(el('h1','view-title','热门技能日活榜'));
  left.appendChild(el('p','view-sub',(period.start&&period.end?period.start+' ~ '+period.end+' · ':'')+'剔除作者本人与定时任务'));
  var tabs=el('div','tabs');tabs.setAttribute('aria-label','日活榜时段');
  periods.forEach(function(key){
    var btn=el('button','tab-btn'+(key===state.period?' active':''),PERIOD_LABELS[key]||key);
    btn.type='button';btn.dataset.period=key;btn.setAttribute('aria-pressed',String(key===state.period));
    btn.addEventListener('click',function(){state.period=key;renderDau(state.data);});
    tabs.appendChild(btn);
  });
  head.appendChild(left);head.appendChild(tabs);
  contentEl.appendChild(head);

  if(!ranked.length){
    contentEl.appendChild(el('div','empty','该时段暂无同事共创技能调用记录'));
  }else{
    var podium=el('div','podium');
    ranked.slice(0,3).forEach(function(item,idx){
      var card=el('article','podium-card rank-'+(idx+1));
      card.appendChild(el('span','podium-rank','#'+(idx+1)));
      var nr=el('div','name-row');
      nr.appendChild(el('h2','skill-name',item.displayName||item.name));
      var tag=item.awardReasonLabel||reasonFallback(item.awardReason,minUsers)||item.awardTag||'';
      if(tag)nr.appendChild(el('span','pill pill-muted',tag));
      card.appendChild(nr);
      card.appendChild(el('p','author',item.authorName||''));
      card.appendChild(el('p','count',item.prizePersonDays+' 人次'));
      card.appendChild(el('p','users',item.prizeUniqueUsers+' 位同事'));
      podium.appendChild(card);
    });
    contentEl.appendChild(podium);
    if(ranked.length>3){
      var rows=el('div','rows');
      ranked.slice(3).forEach(function(item,idx){
        var row=el('div','row');
        row.appendChild(el('span','row-rank','#'+(idx+4)));
        var nr=el('div','name-row');
        nr.appendChild(el('span','skill-name',item.displayName||item.name));
        var tag=item.awardReasonLabel||reasonFallback(item.awardReason,minUsers)||item.awardTag||'';
        if(tag)nr.appendChild(el('span','pill pill-muted',tag));
        row.appendChild(nr);
        row.appendChild(el('span','author',item.authorName||''));
        row.appendChild(el('span','metrics',metricsText(item)));
        rows.appendChild(row);
      });
      contentEl.appendChild(rows);
    }
  }
  if(preinstalled.length){
    contentEl.appendChild(el('p','preinstalled','预装技能单列（不占发奖名额）：'+preinstalled.map(function(item){
      return (item.displayName||item.name)+' '+metricsText(item);
    }).join('；')));
  }
  var dauRules=data&&data.awards&&Array.isArray(data.awards.rules)?data.awards.rules:[];
  if(dauRules.length){
    var drDetails=el('details','fold');
    drDetails.appendChild(el('summary','','查看评奖规则'));
    var drBody=el('div','fold-body');
    var drUl=el('ul','rules-list');
    dauRules.forEach(function(rule){drUl.appendChild(el('li','',rule));});
    drBody.appendChild(drUl);
    drDetails.appendChild(drBody);
    contentEl.appendChild(drDetails);
  }
}
function draw(){
  segButtons.forEach(function(btn){
    var active=btn.dataset.view===state.view;
    btn.className='seg-btn'+(active?' active':'');
    btn.setAttribute('aria-pressed',String(active));
  });
  if(!state.data)return;
  if(state.view==='awards')renderAwards(state.data.awards||null);
  else renderDau(state.data);
}
async function load(){
  if(state.loading)return;
  state.loading=true;refreshBtn.disabled=true;refreshBtn.textContent='刷新中…';setStatus('正在加载最新榜单数据…',false);
  try{
    var res=await fetch(endpoint,{cache:'no-store',credentials:'same-origin'});
    var payload=await res.json();
    if(!res.ok)throw new Error(payload&&payload.message||'加载榜单失败（HTTP '+res.status+'）');
    state.data=payload;
    updatedEl.textContent='数据更新时间：'+(payload&&payload.generatedAt?payload.generatedAt:'暂无快照');
    setStatus('',false);
    draw();
  }catch(err){
    setStatus(err&&err.message?err.message:'加载榜单失败，请稍后重试。',true);
  }finally{
    state.loading=false;refreshBtn.disabled=false;refreshBtn.textContent='刷新数据';
  }
}
segButtons.forEach(function(btn){
  btn.addEventListener('click',function(){state.view=btn.dataset.view;draw();});
});
refreshBtn.addEventListener('click',function(){void load();});
void load();
})();</script>`;
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>技能市场榜单测试预览</title>',
    `<style>${style}</style></head><body>`,
    `<main class="wrap" data-endpoint="${esc(endpoint)}">`,
    '<header class="banner"><div class="banner-info">',
    '<span class="banner-tag">测试预览页 · 仅授权成员可见</span>',
    '<span class="banner-time" id="updated-at">数据更新时间：加载中…</span></div>',
    '<div class="banner-actions"><button type="button" class="btn" id="refresh-btn">刷新数据</button>',
    '<a class="btn-link" href="/#/market">返回技能市场</a></div></header>',
    '<section class="board"><div class="board-top">',
    '<div class="seg" role="tablist" aria-label="榜单视图切换">',
    '<button type="button" class="seg-btn active" data-view="awards" aria-pressed="true">上周奖金榜</button>',
    '<button type="button" class="seg-btn" data-view="dau" aria-pressed="false">热门日活榜</button>',
    '</div></div><p id="status" class="status-line" role="status" aria-live="polite"></p>',
    '<div id="board-content"></div></section></main>',
    `${script}</body></html>`,
  ].join('');
}

/** Cookie callers require same-origin JSON; signed container callers use the same routes and review policy. */
export function createSharedSkillsHandler({ store, authenticate, tokenAuthenticate, origin, execute }) {
  const prefix = '/_wp/market/shared';
  const html = (res, body) => {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': [
        "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
        "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'",
      ].join('; '),
      'referrer-policy': 'no-referrer',
    });
    res.end(body);
  };
  return async (req, res, url) => {
    const json = (response, status, data) => jsonResponse(req, response, status, data);
    if (![prefix, `${prefix}/review`, `${prefix}/dau`, `${prefix}/awards`].includes(url.pathname)) return false;
    const isDau = url.pathname === `${prefix}/dau`;
    const isAwards = url.pathname === `${prefix}/awards`;
    const started = Date.now();
    let action = req.method === 'GET' ? 'list' : 'unknown';
    let skillName = url.searchParams.get('name') || undefined;
    let actor;
    const logError = (error, status) => {
      const httpStatus = Number.isInteger(status) ? status : 503;
      const unknown = !Number.isInteger(error?.status);
      const entry = {
        event: 'market_shared_error',
        action,
        name: typeof skillName === 'string' && NAME.test(skillName) ? skillName : undefined,
        status: httpStatus,
        code: unknown ? (error?.name || 'Error') : (error?.code || `HTTP_${httpStatus}`),
        message: unknown ? undefined : String(error?.message || '操作失败').slice(0, 300),
        durationMs: Date.now() - started,
        user: actor,
      };
      (httpStatus >= 400 && httpStatus < 500 ? console.warn : console.error)(JSON.stringify(entry));
    };
    try {
      const signed = tokenAuthenticate(req);
      const user = signed || authenticate(req);
      actor = user?.slug;
      if (!user) {
        if (req.method === 'GET' && (url.pathname.endsWith('/review') || isAwards)) {
          const next = new URL(url.href);
          next.searchParams.delete('t');
          res.writeHead(302, {
            location: '/_wp/login?next=' + encodeURIComponent(next.pathname + next.search),
            'cache-control': 'no-store',
          });
          res.end();
          return true;
        }
        throw fail(401, '请先登录工作伙伴。');
      }
      if (!store.admin(user) && (user.backend !== 'aionui' || !/^[a-zA-Z0-9_-]+$/.test(user.slug))) {
        throw fail(403, '请在新版工作伙伴中使用。');
      }
      if (isAwards) {
        action = 'awards';
        if (req.method !== 'GET') {
          json(res, 405, { message: '请求方法不支持。' });
          return true;
        }
        if (!store.awardsVisible(user)) {
          throw fail(403, '奖金榜测试页暂未向你开放。');
        }
        html(res, renderAwardsPage(prefix));
        return true;
      }
      if (isDau) {
        action = 'dau';
        if (req.method === 'GET') {
          json(res, 200, store.dau(user, { audit: url.searchParams.get('audit') === '1' })
            || { version: 1, generatedAt: null, windows: {} });
          return true;
        }
        if (req.method === 'POST') {
          if (!store.admin(user)) throw fail(403, '只有配置的审批人可以更新日活数据。');
          if (!signed && req.headers.origin !== origin) throw fail(403, '请求来源不受信任。');
        }
      }
      if (req.method === 'GET' && url.pathname.endsWith('/review')) {
        const name = url.searchParams.get('name');
        const id = url.searchParams.get('version');
        const requested = url.searchParams.get('action');
        const token = url.searchParams.get('t');
        let tokenCheck;
        if (requested === 'approve' && token && !store.admin(user)) throw fail(403, '只有配置的审批人可以审批。');
        if (requested === 'approve' && token && store.admin(user)) tokenCheck = store.reviewToken?.(token, name, id);
        const source = store.source(user, name, id);
        const catalog = store.list(user);
        const info = [...catalog.pending, ...catalog.reviewed].find(item => item.name === name && item.version === id);
        const hint = requested !== 'approve' ? ''
          : tokenCheck?.processed ? `链接已使用，这个版本已处理：${tokenCheck.version?.status || ''}`
            : tokenCheck?.claims ? '请查看附带文件，确认后在下方批准'
              : token ? '链接已失效或需要确认，请在下方操作' : '请查看附带文件，确认后在下方批准';
        const reasonItems = [...(info?.manualReasons || []), ...(info?.findings || []).filter(item => item.level === 'manual')];
        const reasons = [...new Map(reasonItems.map(item => [
          `${item.rule || ''}:${item.file || ''}:${item.line || ''}:${item.label || ''}`,
          item,
        ])).values()]
          .map(item => `<li>${esc(item.file ? `${item.file} 第 ${item.line} 行：${item.label}` : `${item.rule}：${item.label}`)}</li>`)
          .join('');
        const live = catalog.company.find(item => item.name === name);
        const reviewScript = `<script>
          document.querySelector('form').onsubmit = async event => {
            event.preventDefault();
            const form = event.target;
            const status = document.querySelector('[role=status]');
            try {
              const response = await fetch(form.dataset.prefix, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  action: event.submitter.value,
                  name: form.dataset.name,
                  version: form.dataset.version,
                  token: form.dataset.token,
                  reason: form.reason.value,
                }),
              });
              const result = await response.json();
              status.textContent = response.ok ? '已保存，请返回市场查看结果。' : result.message;
            } catch {
              status.textContent = '结果未确认，请刷新市场核实。';
            }
          };
        </script>`;
        const body = [
          '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>技能审批</title>',
          '<style>body{max-width:768px;margin:32px auto;padding:16px;font:16px/1.6 system-ui}',
          'pre{white-space:pre-wrap}textarea{display:block;width:100%;min-height:8em}.warning{color:#a22}</style>',
          `<h1>${esc(info?.displayName || name)}</h1><p class="warning">${esc(hint)}</p>`,
          `<p>版本：${esc(info?.semver ? `v${info.semver}` : '未标注')}；当前上架：${esc(live?.semver ? `v${live.semver}` : '未标注')}</p>`,
          `<ul>${reasons}</ul><p>含脚本 ${info?.scripts ?? 0} 个。技能以安装者身份运行。请查看附带文件后审批。</p>`,
          '<a href="/#/market">返回技能市场查看所有待审版本</a>',
          `<pre>${esc(source)}</pre>`,
          `<form data-prefix="${esc(prefix)}" data-name="${esc(name)}" data-version="${esc(id)}" data-token="${esc(tokenCheck?.claims ? token : '')}"><label for="reason">拒绝原因</label>`,
          `<textarea id="reason" name="reason" maxlength="1000" ${requested === 'reject' ? 'autofocus' : ''}></textarea>`,
          `<button name="action" value="approve" ${requested === 'approve' ? 'autofocus' : ''}>批准</button> <button name="action" value="reject">拒绝</button>`,
          ...(live?.version === id ? [' <button name="action" value="withdraw">下架</button>'] : []),
          '<button name="action" value="resend">重发审批卡片</button></form><p role="status"></p>',
          `${reviewScript}</html>`,
        ].join('');
        html(res, body);
        return true;
      }
      if (req.method === 'GET') {
        json(res, 200, store.list(user));
        return true;
      }
      if (req.method !== 'POST') {
        json(res, 405, { message: '请求方法不支持。' });
        return true;
      }
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw fail(415, '请求必须使用 JSON。');
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
        if (size > (isDau ? 2 * 1024 * 1024 : 16384)) throw fail(413, '请求过大。');
        chunks.push(chunk);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        throw fail(400, '请求格式无效。');
      }
      if (isDau) {
        json(res, 200, await store.saveDau(user, body));
        return true;
      }
      if (!body || typeof body.name !== 'string' || !NAME.test(body.name)) throw fail(400, '技能名称无效。');
      skillName = body.name;
      action = ['install', 'uninstall', 'withdraw', 'approve', 'reject', 'resend', 'notify-author', 'submit'].includes(body.action)
        ? body.action : 'unknown';
      // Cookie callers keep the main Origin rule; approval always needs the exact Origin, even when signed.
      if ((!signed || body.action === 'approve') && req.headers.origin !== origin) throw fail(403, '请求来源不受信任。');
      const approvalToken = typeof body.token === 'string' ? body.token : typeof body.t === 'string' ? body.t : '';
      if (body.action === 'approve' && approvalToken) {
        if (!store.admin(user)) throw fail(403, '只有配置的审批人可以审批。');
        const checked = store.reviewToken?.(approvalToken, body.name, body.version);
        if (!checked?.claims) throw fail(403, '审批令牌无效或已失效。');
        if (checked.processed) throw fail(409, '这个版本已经审批，请刷新市场查看。');
      }
      if (['submit', 'install'].includes(body.action) && (user.backend !== 'aionui' || !/^[a-zA-Z0-9_-]+$/.test(user.slug))) {
        throw fail(403, '请先开通新版工作伙伴。');
      }
      let result;
      if (body.action === 'submit') {
        const bundle = await execute(user, 'export', { name: body.name });
        if (bundle.error) throw fail(400, bundle.message);
        result = await store.submit(user, bundle, body);
      } else if (body.action === 'install') result = await store.install(user, body.name, execute);
      else if (body.action === 'uninstall') result = await store.uninstall(user, body.name, execute);
      else if (body.action === 'withdraw') result = await store.withdraw(user, body.name);
      else result = await store.review(user, body.name, body.version, body.action, body.reason);
      json(res, 200, result);
    } catch (error) {
      const status = error.status || 503;
      logError(error, status);
      json(res, status, {
        message: error.status ? error.message : '操作尚未确认完成，请刷新市场核实。',
        ...(error.findings ? { findings: error.findings } : {}),
      });
    }
    return true;
  };
}
