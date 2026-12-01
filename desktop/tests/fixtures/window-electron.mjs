import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';

export const app = { userData: '', getPath: () => app.userData, getVersion: () => '0.3.0' };
export const net = { online: true, isOnline: () => net.online };
export const screen = { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] };
export const shell = { openExternal: async () => {} };
export const systemPreferences = {};
function localSession() {
  return {
    webRequest: { onBeforeRequest(fn) { this.filter = fn; } },
    setPermissionCheckHandler(fn) { this.check = fn; },
    setPermissionRequestHandler(fn) { this.request = fn; },
    fetch: async () => ({ ok: true, status: 200 })
  };
}
const partitions = new Map();
export const session = { defaultSession: localSession(), fromPartition(name) {
  if (!partitions.has(name)) partitions.set(name, localSession());
  return partitions.get(name);
} };
class Contents extends EventEmitter {
  constructor(prefs) {
    super();
    this.prefs = prefs;
    this.session = prefs.session ?? session.defaultSession;
    this.mainFrame = { url: '', origin: '' };
    this.ipc = new EventEmitter();
    this.ipc.handlers = new Map();
    this.ipc.handle = (name, fn) => this.ipc.handlers.set(name, fn);
    this.sent = [];
    this.destroyed = false;
  }
  isDestroyed() { return this.destroyed; }
  getURL() { return this.mainFrame.url; }
  setWindowOpenHandler(fn) { this.popup = fn; }
  send(...args) { this.sent.push(args); }
  async loadURL(url) {
    this.emit('did-start-loading');
    this.mainFrame.url = url;
    this.mainFrame.origin = new URL(url).origin;
  }
  loadFile(file) { return this.loadURL(pathToFileURL(file).href); }
  async executeJavaScript() { return true; }
  reload() { this.reloaded = true; }
  close(options) { this.closeOptions = options; this.destroyed = true; }
}
export class WebContentsView {
  constructor({ webPreferences }) { this.webContents = new Contents(webPreferences); }
  setBounds(bounds) { this.bounds = bounds; }
}
export class BrowserWindow extends EventEmitter {
  constructor(options) {
    super(); this.options = options; this.size = [options.width, options.height]; this.destroyed = false;
    this.webContents = new Contents(options.webPreferences);
    this.contentView = { children: [], addChildView: view => this.contentView.children.push(view) };
  }
  getContentSize() { return this.size; }
  getNormalBounds() { return { x: 40, y: 50, width: this.size[0], height: this.size[1] }; }
  isDestroyed() { return this.destroyed; }
  loadFile(file) { return this.webContents.loadFile(file); }
  loadURL(url) { return this.webContents.loadURL(url); }
  destroy() { this.destroyed = true; this.webContents.close(); this.emit('closed'); }
}
