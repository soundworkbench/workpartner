import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { checkSignal } from './helper-confirm.js';
import { fail } from './helper-errors.js';
import type { DesktopBackend } from './helper-cua.js';

type Args = Record<string, unknown>;
type Point = { x: number; y: number };
const keys: Record<string, number> = {
  a:0,s:1,d:2,f:3,h:4,g:5,z:6,x:7,c:8,v:9,b:11,q:12,w:13,e:14,r:15,y:16,t:17,
  '1':18,'2':19,'3':20,'4':21,'6':22,'5':23,'9':25,'7':26,'8':28,'0':29,
  o:31,u:32,i:34,p:35,l:37,j:38,k:40,n:45,m:46,
  '-':27,minus:27,'=':24,equal:24,equals:24,'[':33,bracketleft:33,']':30,bracketright:30,
  '\\':42,backslash:42,';':41,semicolon:41,"'":39,quote:39,',':43,comma:43,'.':47,period:47,
  '/':44,slash:44,'`':50,backquote:50,
  return:36,enter:36,escape:53,esc:53,tab:48,space:49,' ':49,backspace:51,back_space:51,
  delete:117,del:117,forwarddelete:117,
  up:126,arrowup:126,down:125,arrowdown:125,left:123,arrowleft:123,right:124,arrowright:124,
  home:115,end:119,pageup:116,page_up:116,pagedown:121,page_down:121,
  f1:122,f2:120,f3:99,f4:118,f5:96,f6:97,f7:98,f8:100,f9:101,f10:109,f11:103,f12:111
};
const modifierBits: Record<string, number> = { command: 1 << 20, control: 1 << 18, alt: 1 << 19, shift: 1 << 17 };
function number(value: unknown, fallback: number, min: number, max: number, integer = false) {
  const v = value === undefined ? fallback : value;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max || (integer && !Number.isInteger(v))) fail('INVALID_PARAMS');
  return v;
}
function fields(args: Args, allowed: string[]) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k => k !== 'device_id' && !allowed.includes(k)) ||
      (args.device_id !== undefined && (typeof args.device_id !== 'string' || !args.device_id || args.device_id.length > 64))) fail('INVALID_PARAMS');
}
// Koffi and all Apple frameworks are lazy: importing this file is safe on Linux
// and Windows. CoreFoundation objects and events are released in finally blocks.
function loadNative() {
  if (process.platform !== 'darwin') fail('UNSUPPORTED_PLATFORM');
  const koffi = createRequire(import.meta.url)('koffi');
  const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
  const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
  const point = koffi.struct('WPPoint', { x: 'double', y: 'double' });
  return {
    release: cf.func('void CFRelease(void *)'),
    windows: cg.func('void * CGWindowListCopyWindowInfo(uint32_t, uint32_t)'),
    count: cf.func('long CFArrayGetCount(void *)'), item: cf.func('void * CFArrayGetValueAtIndex(void *, long)'),
    value: cf.func('void * CFDictionaryGetValue(void *, void *)'),
    string: cf.func('void * CFStringCreateWithCString(void *, str, uint32_t)'),
    length: cf.func('long CFStringGetLength(void *)'),
    utf8: cf.func('bool CFStringGetCString(void *, _Out_ void *, long, uint32_t)'),
    numeric: cf.func('bool CFNumberGetValue(void *, int, _Out_ void *)'),
    type: cf.func('unsigned long CFGetTypeID(void *)'),
    numberType: cf.func('unsigned long CFNumberGetTypeID()'), stringType: cf.func('unsigned long CFStringGetTypeID()'),
    dictionaryType: cf.func('unsigned long CFDictionaryGetTypeID()'),
    booleanType: cf.func('unsigned long CFBooleanGetTypeID()'), booleanValue: cf.func('bool CFBooleanGetValue(void *)'),
    mouse: cg.func('CGEventCreateMouseEvent', 'void *', ['void *', 'uint32_t', point, 'uint32_t']),
    scroll: cg.func('void * CGEventCreateScrollWheelEvent(void *, uint32_t, uint32_t, ...)'),
    integer: cg.func('void CGEventSetIntegerValueField(void *, uint32_t, int64_t)'),
    post: cg.func('void CGEventPost(uint32_t, void *)'),
    keyboard: cg.func('void * CGEventCreateKeyboardEvent(void *, uint16_t, bool)'),
    unicode: cg.func('void CGEventKeyboardSetUnicodeString(void *, unsigned long, void *)'),
    flags: cg.func('void CGEventSetFlags(void *, uint64_t)')
  };
}
let native: ReturnType<typeof loadNative> | undefined;
function api() { return native ??= loadNative(); }
function event(n: ReturnType<typeof loadNative>, pointer: unknown, configure?: (event: unknown) => void) {
  if (!pointer) fail('INTERNAL_ERROR');
  try { configure?.(pointer); n.post(0, pointer); } finally { n.release(pointer); }
}
function listWindows(n: ReturnType<typeof loadNative>, includeMinimized: boolean) {
  const list = n.windows(includeMinimized ? 16 : 1 | 16, 0); // exclude desktop elements
  if (!list) fail('PERMISSION_REQUIRED');
  const values = new Map<string, unknown>();
  function value(dict: unknown, key: string) {
    if (!values.has(key)) values.set(key, n.string(null, key, 0x08000100));
    return n.value(dict, values.get(key));
  }
  function numeric(dict: unknown, key: string) {
    const v = value(dict, key), out = Buffer.alloc(8);
    if (!v || n.type(v) !== n.numberType() || !n.numeric(v, 13, out)) return 0; // kCFNumberDoubleType
    return out.readDoubleLE();
  }
  function string(dict: unknown, key: string) {
    const v = value(dict, key);
    if (!v || n.type(v) !== n.stringType()) return '';
    const out = Buffer.alloc(Math.min(65536, n.length(v) * 4 + 1));
    return n.utf8(v, out, out.length, 0x08000100) ? out.subarray(0, out.indexOf(0)).toString('utf8') : '';
  }
  try {
    const windows = [];
    for (let i = 0; i < Math.min(2000, n.count(list)); i++) {
      const item = n.item(list, i), rect = value(item, 'kCGWindowBounds');
      if (!rect || n.type(rect) !== n.dictionaryType()) continue;
      const title = string(item, 'kCGWindowName');
      const bounds = { x: numeric(rect, 'X'), y: numeric(rect, 'Y'), width: numeric(rect, 'Width'), height: numeric(rect, 'Height') };
      if (bounds.width < 40 || bounds.height < 30 || title === '工作伙伴桌面操控急停') continue;
      // Own process windows include the overlay even when macOS omits its title.
      if (numeric(item, 'kCGWindowOwnerPID') === process.pid && numeric(item, 'kCGWindowLayer') >= 25 && bounds.height <= 60) continue;
      const onScreen = value(item, 'kCGWindowIsOnscreen');
      windows.push({ id: numeric(item, 'kCGWindowNumber'), app_name: string(item, 'kCGWindowOwnerName'), title,
        bounds, layer: numeric(item, 'kCGWindowLayer'),
        on_screen: !!onScreen && n.type(onScreen) === n.booleanType() && n.booleanValue(onScreen) });
    }
    return { windows };
  } finally { for (const key of values.values()) n.release(key); n.release(list); }
}
export function createMacBackend({ platform = process.platform, host = () => import('electron'), getNative = api }: {
  platform?: string; host?: () => Promise<Pick<typeof import('electron'), 'screen' | 'desktopCapturer'>>;
  getNative?: () => ReturnType<typeof loadNative>
} = {}): DesktopBackend { return {
  async execute(name, args, checkState, signal) {
    const check = () => { if (signal) checkSignal(signal); checkState(); };
    const held = new Set<() => void>();
    const releaseAll = () => { for (const release of held) release(); };
    // Abort listeners run synchronously inside AbortController.abort(). Each
    // release removes itself first, so normal finally cleanup is idempotent.
    function track(release: () => void) {
      const once = () => { if (held.delete(once)) release(); };
      held.add(once);
      return once;
    }
    signal?.addEventListener('abort', releaseAll, { once: true });
    try {
    if (platform !== 'darwin') fail('UNSUPPORTED_PLATFORM');
    check();
    if (name === 'desktop_list_windows') {
      fields(args, ['include_minimized']);
      if (args.include_minimized !== undefined && typeof args.include_minimized !== 'boolean') fail('INVALID_PARAMS');
      return listWindows(getNative(), args.include_minimized === true);
    }
    const { screen, desktopCapturer } = await host();
    check();
    const displays = screen.getAllDisplays();
    function point(x: unknown, y: unknown): Point {
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y) ||
          !displays.some(d => x >= d.bounds.x && x < d.bounds.x + d.bounds.width && y >= d.bounds.y && y < d.bounds.y + d.bounds.height)) fail('INVALID_PARAMS');
      return { x, y };
    }
    if (name === 'desktop_capture_screen') {
      fields(args, ['display_id', 'max_dimension', 'quality']);
      if (args.display_id !== undefined && (typeof args.display_id !== 'string' || !/^[-]?\d{1,20}$/.test(args.display_id))) fail('INVALID_PARAMS');
      const display = args.display_id === undefined ? screen.getPrimaryDisplay() : displays.find(d => String(d.id) === args.display_id);
      if (!display) fail('INVALID_PARAMS');
      const dimension = number(args.max_dimension, 1440, 320, 1920, true);
      let quality = number(args.quality, 75, 30, 95, true);
      const { width, height } = display.bounds;
      const ratio = Math.min(1, dimension / Math.max(width * display.scaleFactor, height * display.scaleFactor));
      const thumbnailSize = { width: Math.max(1, Math.round(width * display.scaleFactor * ratio)), height: Math.max(1, Math.round(height * display.scaleFactor * ratio)) };
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize });
      check();
      let image = sources.find(s => s.display_id === String(display.id))?.thumbnail;
      if (!image || image.isEmpty()) fail('PERMISSION_REQUIRED');
      image = image.resize(thumbnailSize);
      for (let tries = 0; tries < 15; tries++) {
        check();
        const bytes = image.toJPEG(quality);
        if (Math.ceil(bytes.length / 3) * 4 < 2.8 * 1024 * 1024) {
          const size = image.getSize();
          return { display_id: String(display.id), width, height, image_width: size.width, image_height: size.height,
            scale_factor: display.scaleFactor, mime_type: 'image/jpeg', image_base64: bytes.toString('base64') };
        }
        if (quality > 35) quality = Math.max(25, quality - 15);
        else image = image.resize({ width: Math.max(1, Math.floor(image.getSize().width * 0.8)) });
      }
      fail('PAYLOAD_TOO_LARGE');
    }
    if (name === 'desktop_mouse_action') {
      fields(args, ['action', 'x', 'y', 'to_x', 'to_y', 'delta_x', 'delta_y']);
      const action = args.action;
      if (!['move', 'click', 'double_click', 'right_click', 'drag', 'scroll'].includes(action as string)) fail('INVALID_PARAMS');
      const dx = number(args.delta_x, 0, -5000, 5000, true), dy = number(args.delta_y, 0, -5000, 5000, true);
      if (action === 'scroll' && ((args.x === undefined) !== (args.y === undefined) || !(dx || dy))) fail('INVALID_PARAMS');
      const pos = action === 'scroll' && args.x === undefined ? undefined : point(args.x, args.y);
      const end = action === 'drag' ? point(args.to_x, args.to_y) : undefined;
      const duration = 400;
      const n = getNative();
      const mouse = (type: number, at: Point, button = 0, clicks = 1) => event(n, n.mouse(null, type, at, button), e => n.integer(e, 1, clicks));
      check();
      if (action === 'scroll') {
        if (pos) { mouse(5, pos); check(); }
        event(n, n.scroll(null, 0, 2, 'int32_t', dy, 'int32_t', dx));
        return { action, ok: true };
      }
      if (!pos) fail('INVALID_PARAMS');
      if (action === 'move') mouse(5, pos);
      else if (action === 'drag' && end) {
        // Validate every interpolated step up front (displays may have gaps).
        const steps = Math.ceil(duration / 16);
        const points = Array.from({ length: steps }, (_, i) => point(pos.x + (end.x - pos.x) * (i + 1) / steps, pos.y + (end.y - pos.y) * (i + 1) / steps));
        let current = pos;
        const release = track(() => mouse(2, current));
        try {
          mouse(1, pos);
          for (const next of points) { await delay(duration / steps); check(); current = next; mouse(6, current); }
        } finally { release(); }
      } else {
        const right = action === 'right_click';
        for (let i = 1; i <= (action === 'double_click' ? 2 : 1); i++) {
          check();
          const release = track(() => mouse(right ? 4 : 2, pos, right ? 1 : 0, i));
          try { mouse(right ? 3 : 1, pos, right ? 1 : 0, i); await delay(20); }
          finally { release(); }
          check();
        }
      }
      return { action, ok: true };
    }
    if (name === 'desktop_keyboard_action') {
      fields(args, ['action', 'text', 'key', 'modifiers']);
      const action = args.action;
      if (!['type_text', 'key_press'].includes(action as string)) fail('INVALID_PARAMS');
      const modifiers = args.modifiers ?? [];
      const normalizedModifiers = Array.isArray(modifiers) ? modifiers.map(v => typeof v === 'string' ? v.toLowerCase() : v) : [];
      if (!Array.isArray(modifiers) || modifiers.length > 4 || normalizedModifiers.some(v => typeof v !== 'string' || !Object.hasOwn(modifierBits, v))) fail('INVALID_PARAMS');
      const flags = normalizedModifiers.reduce((bits, key) => bits | modifierBits[key as string], 0);
      if (action === 'type_text' && (typeof args.text !== 'string' || !args.text.length || Buffer.from(args.text).toString('utf8') !== args.text || args.text.includes('\0') || args.text.length > 2000)) fail('INVALID_PARAMS');
      const key = typeof args.key === 'string' ? (args.key === ' ' ? ' ' : args.key.trim().toLowerCase()) : args.key;
      if (action === 'key_press' && (typeof key !== 'string' || !Object.hasOwn(keys, key))) fail('INVALID_PARAMS');
      const n = getNative();
      const press = (code: number, text?: string) => {
        const configure = (e: unknown) => { n.flags(e, flags); if (text !== undefined) n.unicode(e, text.length, Buffer.from(text, 'utf16le')); };
        check();
        const release = track(() => event(n, n.keyboard(null, code, false), configure));
        try { event(n, n.keyboard(null, code, true), configure); }
        finally { release(); }
        check();
      };
      if (action === 'type_text') for (const char of args.text as string) { check(); press(0, char); await delay(1); }
      else press(keys[key as string]);
      return { action, ok: true };
    }
    fail('TOOL_NOT_SUPPORTED');
    } finally {
      try { releaseAll(); } finally { signal?.removeEventListener('abort', releaseAll); }
    }
  }
};
}
export const macBackend = createMacBackend();
