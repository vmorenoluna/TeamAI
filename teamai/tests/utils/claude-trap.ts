/**
 * A `claude` that must never run: it goes on PATH ahead of any installed CLI for
 * a whole test run, records each launch, and the run's teardown fails on them.
 * `--version` probes are answered and not recorded.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { installClaudeStub } from './claude-stub';

const LOG = 'launches.log';

/** Creates the trap and returns its directory plus the PATH that puts it first. */
export function createClaudeTrap(path = process.env.PATH ?? ''): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'teamai-claude-trap-'));
  const log = join(dir, LOG);
  installClaudeStub(dir, {
    win32: [
      'if "%STUB_ARG1%"=="--version" (echo 0.0.0-test-trap& exit /b 0)',
      `echo claude %STUB_ARG1% %STUB_ARG2%>>"${log}"`,
      'exit /b 1',
    ].join('\r\n'),
    posix: [
      '[ "$1" = "--version" ] && { echo 0.0.0-test-trap; exit 0; }',
      `echo "claude $1 $2" >> "${log}"`,
      'exit 1',
    ].join('\n'),
  });
  return { dir, path: `${dir}${delimiter}${path}` };
}

/** Removes the trap; returns the failure message if anything launched it. */
export function closeClaudeTrap(dir: string): string | null {
  const log = join(dir, LOG);
  const launches = existsSync(log) ? readFileSync(log, 'utf-8').trim() : '';
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  if (!launches) return null;
  return `A test launched the claude CLI. Mock child_process, or install a stub with tests/utils/claude-stub.\n${launches}`;
}
