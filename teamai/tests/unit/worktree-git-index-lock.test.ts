import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, utimesSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const { mockExecFile } = vi.hoisted(() => ({ mockExecFile: vi.fn() }));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFile: mockExecFile };
});
vi.mock('../../src/lib/container-manager', () => ({
  readContainerConfig: vi.fn(() => ({ enabled: false, explicit: false })),
  readContainerRemoteUser: vi.fn(() => 'node'),
  hostToContainerPath: vi.fn((p: string) => p),
  containerManager: { getRunningContainer: vi.fn() },
}));
vi.mock('../../src/lib/tool-checker', () => ({ getToolPath: (t: string) => t }));
vi.mock('../../src/lib/logger', () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }));

import { execGit, indexLockRecovery } from '../../src/lib/orchestrator/worktree-utils';

type Outcome = { ok: true } | { ok: false; message: string };

function script(outcomes: Outcome[]) {
  let i = 0;
  mockExecFile.mockImplementation((...a: unknown[]) => {
    const cb = a[a.length - 1] as (e: Error | null, out?: { stdout: string; stderr: string }) => void;
    const o = outcomes[Math.min(i++, outcomes.length - 1)];
    setImmediate(() => (o.ok ? cb(null, { stdout: '', stderr: '' }) : cb(new Error(o.message))));
    return { stdin: { end: vi.fn() } };
  });
}

const lockError = (p: string) =>
  `Command failed: git add -A\nfatal: Unable to create '${p}': File exists.\n\nAnother git process seems to be running in this repository`;

describe('git index.lock recovery', () => {
  let root: string;
  let lock: string;
  const saved = { ...indexLockRecovery, retryDelaysMs: [...indexLockRecovery.retryDelaysMs] };

  beforeEach(() => {
    vi.clearAllMocks();
    root = mkdtempSync(path.join(tmpdir(), 'lock-'));
    const gitdir = path.join(root, '.git', 'worktrees', 'wt');
    mkdirSync(gitdir, { recursive: true });
    lock = path.join(gitdir, 'index.lock');
    indexLockRecovery.retryDelaysMs = [1, 1];
    indexLockRecovery.staleAfterMs = 60_000;
  });

  afterEach(() => {
    Object.assign(indexLockRecovery, saved);
    rmSync(root, { recursive: true, force: true });
  });

  const age = (ms: number) => {
    const t = new Date(Date.now() - ms);
    utimesSync(lock, t, t);
  };

  it('retries a transient lock and succeeds without touching the file', async () => {
    writeFileSync(lock, '');
    script([{ ok: false, message: lockError(lock) }, { ok: true }]);
    await execGit(['add', '-A'], root, root);
    expect(mockExecFile).toHaveBeenCalledTimes(2);
    expect(existsSync(lock)).toBe(true);
  });

  it('removes an empty lock that stays old, then retries once more', async () => {
    writeFileSync(lock, '');
    age(10 * 60_000);
    script([{ ok: false, message: lockError(lock) }, { ok: false, message: lockError(lock) }, { ok: false, message: lockError(lock) }, { ok: true }]);
    await execGit(['add', '-A'], root, root);
    expect(existsSync(lock)).toBe(false);
    expect(mockExecFile).toHaveBeenCalledTimes(4);
  });

  it('maps a container-reported lock path onto the host .git directory', async () => {
    writeFileSync(lock, '');
    age(10 * 60_000);
    const reported = '/workspaces/proj/.git/worktrees/wt/index.lock';
    script([{ ok: false, message: lockError(reported) }, { ok: false, message: lockError(reported) }, { ok: false, message: lockError(reported) }, { ok: true }]);
    await execGit(['add', '-A'], root, root);
    expect(existsSync(lock)).toBe(false);
  });

  it('keeps a recent lock and rethrows', async () => {
    writeFileSync(lock, '');
    script([{ ok: false, message: lockError(lock) }]);
    await expect(execGit(['add', '-A'], root, root)).rejects.toThrow(/index\.lock/);
    expect(existsSync(lock)).toBe(true);
  });

  it('keeps an old but non-empty lock and rethrows', async () => {
    writeFileSync(lock, 'pid');
    age(10 * 60_000);
    script([{ ok: false, message: lockError(lock) }]);
    await expect(execGit(['add', '-A'], root, root)).rejects.toThrow(/index\.lock/);
    expect(existsSync(lock)).toBe(true);
  });

  it('does not retry unrelated git failures', async () => {
    script([{ ok: false, message: 'fatal: bad revision' }]);
    await expect(execGit(['log', 'x'], root, root)).rejects.toThrow(/bad revision/);
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });

  it('stops after one stale removal if the lock keeps coming back', async () => {
    writeFileSync(lock, '');
    age(10 * 60_000);
    script([{ ok: false, message: lockError(lock) }]);
    await expect(execGit(['add', '-A'], root, root)).rejects.toThrow(/index\.lock/);
    expect(mockExecFile).toHaveBeenCalledTimes(4);
  });

  it('forgets a half-started cherry-pick before retrying it on a lock error', async () => {
    writeFileSync(lock, '');
    script([{ ok: false, message: lockError(lock) }, { ok: true }, { ok: true }]);
    await execGit(['cherry-pick', 'a..b'], root, root);
    const calls = mockExecFile.mock.calls.map(c => (c[1] as string[]).join(' '));
    expect(calls).toEqual(['cherry-pick a..b', 'cherry-pick --quit', 'cherry-pick a..b']);
  });

  it('does not quit anything when the retried command is not a cherry-pick start', async () => {
    writeFileSync(lock, '');
    script([{ ok: false, message: lockError(lock) }, { ok: true }]);
    await execGit(['cherry-pick', '--continue'], root, root);
    const calls = mockExecFile.mock.calls.map(c => (c[1] as string[]).join(' '));
    expect(calls).toEqual(['cherry-pick --continue', 'cherry-pick --continue']);
  });
});
