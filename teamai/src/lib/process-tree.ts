import { spawn } from 'child_process';
import { warn } from './logger';

/**
 * Kill a Windows process and all of its descendants (`taskkill /t /f`).
 *
 * `taskkill /t` walks the parent chain, so call this while the root process is
 * still alive. Always resolves — a failure to run or a non-zero exit is logged,
 * never thrown. Exit code 128 means "no such process" (already gone) and is silent.
 */
export function killWindowsProcessTree(pid: number): Promise<void> {
  return new Promise<void>((resolve) => {
    try {
      const child = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on('error', (err: Error) => {
        warn('process-manager', `taskkill for pid ${pid} failed to run — ${err.message}`);
        resolve();
      });
      child.on('close', (code: number | null) => {
        if (code !== 0 && code !== 128) {
          warn('process-manager', `taskkill for pid ${pid} exited with code ${code}`);
        }
        resolve();
      });
    } catch (err) {
      warn('process-manager', `taskkill for pid ${pid} threw — ${err instanceof Error ? err.message : String(err)}`);
      resolve();
    }
  });
}
