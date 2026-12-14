import crypto from 'node:crypto';
import { compressBuffer, compressible, encodedEtag, encodingFor, mergeVary } from './compress.mjs';

const MAX_COMPRESSED_CACHE = 64;
const compressedCache = new Map();

function cachedCompress(hash, raw, encoding) {
  const key = `${hash}:${encoding}`;
  const hit = compressedCache.get(key);
  if (hit) {
    compressedCache.delete(key);
    compressedCache.set(key, hit);
    return hit;
  }
  const compressed = compressBuffer(raw, encoding);
  compressedCache.set(key, compressed);
  while (compressedCache.size > MAX_COMPRESSED_CACHE) {
    compressedCache.delete(compressedCache.keys().next().value);
  }
  return compressed;
}

export function clientResponse(req, res, body, headers = {}, { compress = true, cache = true } = {}) {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const hash = cache ? crypto.createHash('sha256').update(raw).digest('hex') : undefined;
  const base = hash ? `"${hash.slice(0, 20)}"` : undefined;
  const encoding = encodingFor(req);
  const sourceHeaders = { 'content-type': 'text/javascript; charset=utf-8', ...headers, 'content-length': String(raw.length) };
  const useCompression = cache && compress && compressible(sourceHeaders, 200, req, encoding);
  const etag = base && encodedEtag(base, useCompression ? encoding : null);
  const cacheControl = cache ? 'private, no-cache' : 'no-store';
  const vary = cache
    ? (compress ? mergeVary(mergeVary(headers.vary, 'cookie'), 'accept-encoding') : mergeVary(headers.vary, 'cookie'))
    : undefined;
  if (cache && req.headers?.['if-none-match'] && String(req.headers['if-none-match']).split(',').some(v => v.trim().replace(/^W\//, '') === etag.replace(/^W\//, ''))) {
    res.writeHead(304, { etag, 'cache-control': cacheControl, vary });
    return res.end();
  }
  const output = useCompression ? cachedCompress(hash, raw, encoding) : raw;
  const out = { ...headers, 'cache-control': cacheControl };
  if (cache) { out.etag = etag; out.vary = vary; }
  if (useCompression) out['content-encoding'] = encoding;
  out['content-length'] = String(output.length);
  res.writeHead(200, out);
  res.end(req.method === 'HEAD' ? undefined : output);
}
