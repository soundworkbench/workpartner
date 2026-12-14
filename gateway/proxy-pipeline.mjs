import { pipeline } from 'node:stream';

/** Pipe an upstream response and only invalidate the route when the upstream failed. */
export function proxyPipeline(upstream, response, { transform, lost }) {
  if (response.destroyed || response.closed || response.writableEnded) {
    upstream.destroy();
    if (transform && !transform.destroyed) transform.destroy();
    return;
  }
  let upstreamError;
  let clientGone = false;
  upstream.on('error', error => { upstreamError = error; });
  response.once('close', () => {
    if (!response.writableFinished && !upstreamError) clientGone = true;
  });
  const finished = error => {
    if (!error || clientGone) return;
    if (upstreamError) { lost(); return response.destroy(error); }
    response.destroy(error);
  };
  if (transform) pipeline(upstream, transform, response, finished);
  else pipeline(upstream, response, finished);
}
