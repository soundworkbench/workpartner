import { createBrotliCompress, createGzip, constants, brotliCompressSync, gzipSync } from 'node:zlib';

export function encodingFor(req) {
  const qualities = new Map(String(req?.headers?.['accept-encoding'] || '').toLowerCase().split(',').map(item => {
    const [name, ...params] = item.trim().split(';');
    const q = params.map(p => p.trim()).find(p => p.startsWith('q='));
    const quality = q === undefined ? 1 : Number(q.slice(2));
    return [name.trim(), Number.isFinite(quality) && quality >= 0 && quality <= 1 ? quality : 0];
  }));
  const br = qualities.get('br') ?? qualities.get('*') ?? 0;
  const gzip = qualities.get('gzip') ?? qualities.get('*') ?? 0;
  if (br <= 0 && gzip <= 0) return null;
  return br >= gzip ? 'br' : 'gzip';
}

export function mergeVary(value, token) {
  const values = String(value || '').split(',').map(v => v.trim()).filter(Boolean);
  if (values.includes('*')) return '*';
  if (!values.some(v => v.toLowerCase() === token.toLowerCase())) values.push(token);
  return values.join(', ');
}

export function compressibleContentType(contentType) {
  const type = String(contentType || '').toLowerCase().split(';', 1)[0].trim();
  if (type === 'text/event-stream') return false;
  return type.startsWith('text/')
    || ['application/javascript', 'application/json', 'image/svg+xml', 'application/manifest+json', 'application/wasm'].includes(type);
}

export function compressible(headers, status, req, encoding) {
  if (!encoding || process.env.WP_GATEWAY_COMPRESS === '0' || req.method !== 'GET' || status === 204 || status === 206 || status === 304) return false;
  const rawUrl = String(req.url || '/');
  if (rawUrl.startsWith('//') || rawUrl.startsWith('/\\')) return false;
  let pathname;
  try { pathname = decodeURIComponent(new URL(rawUrl, 'http://gateway').pathname).replace(/\\/g, '/'); } catch { return false; }
  if (req.headers?.range !== undefined || /^\/+api(?:\/|$)/i.test(pathname) || headers['set-cookie'] !== undefined
    || /(?:^|,)\s*no-transform\s*(?:,|$)/i.test(String(headers['cache-control'] || ''))) return false;
  if (headers['content-encoding'] !== undefined || String(headers['x-accel-buffering'] || '').toLowerCase() === 'no') return false;
  if (!compressibleContentType(headers['content-type'])) return false;
  const length = Number(headers['content-length']);
  return !Number.isFinite(length) || length >= 1024;
}

export function compressor(encoding) {
  if (encoding === 'br') return createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });
  if (encoding === 'gzip') return createGzip({ level: 6 });
  return null;
}

export function compressBuffer(body, encoding) {
  if (encoding === 'br') return brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });
  if (encoding === 'gzip') return gzipSync(body, { level: 6 });
  return body;
}

export function encodedEtag(etag, encoding) {
  if (!etag || !encoding) return etag;
  const value = String(etag).replace(/^W\//, '');
  return `W/${value.slice(0, -1)}-${encoding}"`;
}

/**
 * Send a JSON response with negotiated br/gzip compression for payloads >= 1024 bytes.
 * Preserves caller-specified status code, Cache-Control, and custom headers.
 */
export function jsonResponse(req, res, status, data, headers = {}) {
  const text = data === undefined ? '' : JSON.stringify(data);
  const raw = Buffer.from(text);
  const out = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  };
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower !== key && Object.hasOwn(out, lower)) delete out[lower];
  }
  const findKey = name => Object.keys(out).find(k => k.toLowerCase() === name);
  const headerOf = name => { const key = findKey(name); return key ? out[key] : undefined; };
  const cacheControl = String(headerOf('cache-control') || '');
  const noTransform = /(?:^|,)\s*no-transform\s*(?:,|$)/i.test(cacheControl);
  const encoding = req ? encodingFor(req) : null;
  const canCompress = process.env.WP_GATEWAY_COMPRESS !== '0'
    && req?.method !== 'HEAD'
    && status !== 204 && status !== 206 && status !== 304
    && raw.length >= 1024
    && !noTransform
    && headerOf('content-encoding') === undefined;
  if (canCompress && encoding) {
    const output = compressBuffer(raw, encoding);
    const varyKey = findKey('vary') || 'vary';
    out[varyKey] = mergeVary(out[varyKey], 'accept-encoding');
    out['content-encoding'] = encoding;
    const lenKey = findKey('content-length') || 'content-length';
    out[lenKey] = String(output.length);
    res.writeHead(status, out);
    res.end(output);
    return;
  }
  if (canCompress) {
    const varyKey = findKey('vary') || 'vary';
    out[varyKey] = mergeVary(out[varyKey], 'accept-encoding');
  }
  if (findKey('content-length') === undefined) out['content-length'] = String(raw.length);
  res.writeHead(status, out);
  res.end(req?.method === 'HEAD' ? undefined : text);
}
