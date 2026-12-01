import { createToolRunner, type RunTool } from './helper-runner.js';
import { mutationTools } from './helper-tools.js';
import { executeMutation } from './helper-mutations.js';
import { createConfirmationQueue, type ConfirmHook } from './helper-confirm.js';
import { desktopTools, type DesktopControl } from './helper-cua.js';
import type { HelperSettings } from './helper-settings.js';
import { fail } from './helper-errors.js';

export function createMainToolRunner(settings: HelperSettings, options: {
  control?: DesktopControl; confirm?: ConfirmHook; trash?: (path: string) => Promise<void>; read?: RunTool
} = {}): RunTool {
  const read = options.read ?? createToolRunner();
  const confirm = createConfirmationQueue(options.confirm, options.control ? () => options.control!.holdForConfirmation() : undefined);
  const trash = options.trash ?? (async (path: string) => { const { shell } = await import('electron'); await shell.trashItem(path); });
  return async (job, signal) => {
    if (mutationTools.includes(job.name)) return executeMutation(job.name, job.args, settings, signal, confirm, trash);
    if (desktopTools.includes(job.name)) {
      if (!options.control) fail(process.platform === 'darwin' ? 'DESKTOP_CONTROL_DISABLED' : 'UNSUPPORTED_PLATFORM');
      return options.control.execute(job.name, job.args, signal);
    }
    return read(job, signal);
  };
}
