import type { HelperSettings } from './helper-settings.js';
import { abortable, checkSignal } from './helper-confirm.js';
import { fail, ToolError } from './helper-errors.js';
import type { ToolData } from './helper-tools.js';

export const desktopTools = ['desktop_list_windows', 'desktop_capture_screen', 'desktop_mouse_action', 'desktop_keyboard_action'];
export type Permissions = { supported: boolean; accessibility: boolean; screen: boolean };
export type DesktopBackend = { execute(name: string, args: Record<string, unknown>, check: () => void, signal?: AbortSignal): Promise<ToolData> };
export type DesktopOptions = {
  settings: HelperSettings; platform?: string; permissions(): Permissions;
  backend(): Promise<DesktopBackend>; active(value: boolean): void;
  shortcut(enabled: boolean, stop: () => void): boolean; stopped?(): void;
};
export class DesktopControl {
  private jobs = new Set<AbortController>();
  private tail: Promise<unknown> = Promise.resolve();
  private idle?: NodeJS.Timeout;
  private registered = false;
  private confirmations = 0;
  controlling = false;
  constructor(private opts: DesktopOptions) {}
  permissions(): Permissions {
    return (this.opts.platform ?? process.platform) === 'darwin' ? this.opts.permissions() :
      { supported: false, accessibility: false, screen: false };
  }
  private supported() { if ((this.opts.platform ?? process.platform) !== 'darwin') fail('UNSUPPORTED_PLATFORM'); }
  private permitted() {
    const p = this.permissions();
    if (!p.accessibility || !p.screen) fail('PERMISSION_REQUIRED');
  }
  setEnabled(enabled: boolean) {
    if (typeof enabled !== 'boolean') fail('INVALID_PARAMS');
    if (enabled) {
      this.supported(); this.permitted();
      if (this.opts.settings.snapshot().paused) fail('DESKTOP_CONTROL_DISABLED');
      if (!this.registered) {
        if (!this.opts.shortcut(true, () => this.emergencyStop())) fail('INTERNAL_ERROR');
        this.registered = true;
      }
    }
    try { this.opts.settings.setDesktopControlEnabled(enabled); }
    finally { this.sync(); }
  }
  sync() {
    const state = this.opts.settings.snapshot();
    if (!state.desktopControlEnabled || state.paused) {
      this.cancel();
      if (this.registered) this.opts.shortcut(false, () => {});
      this.registered = false;
      // Resuming the helper must not silently re-arm input without a shortcut.
      if (state.paused && state.desktopControlEnabled) this.opts.settings.setDesktopControlEnabled(false);
    }
  }
  private active(value: boolean) {
    clearTimeout(this.idle);
    if (this.controlling !== value) {
      this.controlling = value;
      try { this.opts.active(value); }
      catch (error) { this.controlling = false; throw error; }
    }
  }
  cancel() {
    for (const controller of this.jobs) controller.abort(new ToolError('USER_STOPPED'));
    this.active(false);
  }
  holdForConfirmation() {
    this.confirmations++;
    try { this.cancel(); }
    catch (error) { this.confirmations--; throw error; }
    // Drain native work (including an already started capture) before showing
    // any dialog. Aborting callers alone does not mean their backend has exited.
    const ready = this.tail;
    let released = false;
    return { ready, release: () => {
      if (!released) { released = true; this.confirmations--; }
    } };
  }
  emergencyStop() {
    this.cancel();
    // Cancel input before touching disk; a persistence failure cannot leave a
    // live controller or an armed shortcut running.
    try { this.opts.settings.setDesktopControlEnabled(false); }
    finally { this.sync(); this.opts.stopped?.(); }
  }
  dispose() {
    this.cancel();
    if (this.registered) this.opts.shortcut(false, () => {});
    this.registered = false;
  }
  async execute(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolData> {
    if (this.confirmations) fail('CONCURRENCY_LIMIT_EXCEEDED');
    this.supported();
    if (!desktopTools.includes(name)) fail('TOOL_NOT_SUPPORTED');
    const epoch = this.opts.settings.epoch;
    const controller = new AbortController();
    const combined = AbortSignal.any([signal, controller.signal]);
    const check = () => {
      checkSignal(combined);
      if (this.confirmations) fail('CONCURRENCY_LIMIT_EXCEEDED');
      if (this.opts.settings.epoch !== epoch) fail('USER_STOPPED');
      const state = this.opts.settings.snapshot();
      if (!state.desktopControlEnabled || state.paused) fail('DESKTOP_CONTROL_DISABLED');
      this.permitted();
    };
    check();
    this.jobs.add(controller);
    const work = this.tail.then(async () => {
      check(); this.active(true);
      const backend = await this.opts.backend();
      check();
      const result = await backend.execute(name, args, check, combined);
      check();
      return result;
    });
    this.tail = work.catch(() => {});
    try { return await abortable(work, combined); }
    finally {
      this.jobs.delete(controller);
      if (this.controlling && !this.jobs.size) {
        this.idle = setTimeout(() => this.active(false), 15000);
        this.idle.unref();
      }
    }
  }
}
export async function desktopPermissions(): Promise<Permissions> {
  if (process.platform !== 'darwin') return { supported: false, accessibility: false, screen: false };
  const { systemPreferences } = await import('electron');
  return { supported: true, accessibility: systemPreferences.isTrustedAccessibilityClient(false),
    screen: systemPreferences.getMediaAccessStatus('screen') === 'granted' };
}
