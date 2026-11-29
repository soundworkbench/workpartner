// WebSocket Origin policy shared by gateway upgrade branches.
// Browser traffic must be same-origin; desktop clients may use a non-web origin.
export function allowedUpgradeOrigin(rawOrigin, { publicOrigin, isPreviewHost, desktop = false } = {}) {
  if (!rawOrigin) return true;
  if (desktop && String(rawOrigin).toLowerCase() === 'null') return true;

  let origin;
  try { origin = new URL(String(rawOrigin)); } catch { return false; }
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return desktop;
  if (isPreviewHost?.(origin.host)) return false;
  if (!publicOrigin) return false;
  try {
    return origin.origin === new URL(publicOrigin).origin;
  } catch {
    return false;
  }
}
