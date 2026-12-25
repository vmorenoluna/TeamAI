/**
 * Safe-point cancellation checkpoints (R4b/R4c): a run cancelled while a git step is pending stops at
 * the next checkpoint (no squash, sensors, fast-forward, push or PR), and a cancelled rebase is aborted,
 * never left in progress and never treated like a rate limit.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

vi.mock('../../src/lib/logger', () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('../../src/lib/process-manager', () => ({
  processManager: { createSession: vi.fn(), sendMessage: vi.fn(), killSession: vi.fn(), on: vi.fn(), off: vi.fn() },
}));
vi.mock('../../src/lib/container-manager', () => ({
  readContainerConfig: vi.fn(() => ({ enabled: false, explicit: false })),
  readContainerRemoteUser: vi.fn(() => 'node'),
  containerManager: { ensureContainer: vi.fn(), getRunningContainer: vi.fn(async () => null) },
  hostToContainerPath: vi.fn((p: string) => p),
}));

const gp = vi.hoisted(() => ({
  resolveBaseBranch: vi.fn(async () => 'main'),
  detectGitPlatform: vi.fn(async () => 'github'),
  checkExistingPRViaCLI: vi.fn(async () => null),
  createPRViaCLI: vi.fn(async () => 'https://github.com/o/r/pull/1'),
  buildPRBody: vi.fn(() => 'body'),
}));
vi.mock('../../src/lib/git-platform', () => gp);

const ac = vi.hoisted(() => ({
  squashWithMessage: vi.fn(async () => true),
  hasCommitsBeyondBase: vi.fn(async () => true),
  readImplementationSummary: vi.fn(() => 'impl'),
  readSpecSummary: vi.fn(() => 'spec'),
}));
vi.mock('../../src/lib/orchestrator/artifact-commit', () => ac);

const sensors = vi.hoisted(() => ({
  runSensors: vi.fn(async () => ({ allPassed: true, reports: [] })),
  sensorRunSummary: vi.fn(() => ''),
}));
vi.mock('../../src/lib/sensors', () => sensors);

vi.mock('../../src/lib/orchestrator/worktree-utils', () => ({
  restoreWorktreeGitFileToHostPaths: vi.fn(),
  worktreeGitEnv: vi.fn(() => ({})),
  execGitQueued: vi.fn(async () => undefined),
  removeStaleWorktreeRegistration: vi.fn(),
}));

import { runMergePhase, runCreatePRPhase, rebaseResolvingConflicts } from '../../src/lib/orchestrator/phase-runners';
import { PipelineCancelledError } from '../../src/lib/orchestrator/errors';
import { processManager } from '../../src/lib/process-manager';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cancel-safe-'));
  writeFileSync(join(dir, 'plan.json'), JSON.stringify({ subtasks: [] }));
  vi.clearAllMocks();
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function makeCancelFlag() {
  const state = { cancelled: false };
  const throwIfCancelled = (taskId: string) => { if (state.cancelled) throw new PipelineCancelledError(taskId); };
  return { state, throwIfCancelled };
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(r => { release = r; });
  return { promise, release };
}

const pipeline = () => ({
  taskId: 't1', branch: 'feat/x', worktreePath: join(dir, 'wt'), specPath: dir, title: 'T', description: 'D',
}) as never;

describe('merge/create-pr checkpoints (AC4)', () => {
  it('runMergePhase cancelled while the rebase step is pending never squashes, runs sensors, fast-forwards or removes the worktree', async () => {
    const { state, throwIfCancelled } = makeCancelFlag();
    const gate = deferred();
    const execGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rebase') await gate.promise;
    });
    const removeWorktree = vi.fn(async () => undefined);
    const run = runMergePhase(pipeline(), {
      projectRoot: dir, persistAndEmitPhase: vi.fn(), advancePhase: vi.fn(), sessionOpts: vi.fn(), waitForCompletion: vi.fn(),
      execGit, execGitCapture: vi.fn(async () => '0'), gitPush: vi.fn(async () => undefined), phaseHeader: vi.fn(),
      getPipelineConfig: () => ({ maxQaAttempts: 3, parallelSubtasks: false, sensors: { pre_merge: [{ name: 's', command: 'true' }] } }),
      removeWorktree, buildTicketMessage: () => ({ message: 'm', trailerLines: [] }), throwIfCancelled,
    } as never);
    const settled = run.then(() => 'ok', (e: unknown) => e);
    await vi.waitFor(() => expect(execGit.mock.calls.some(c => c[0][0] === 'rebase')).toBe(true));
    state.cancelled = true;
    gate.release();
    expect(await settled).toBeInstanceOf(PipelineCancelledError);
    expect(ac.squashWithMessage).not.toHaveBeenCalled();
    expect(sensors.runSensors).not.toHaveBeenCalled();
    expect(execGit.mock.calls.some(c => c[0][0] === 'merge' && c[0][1] === '--ff-only')).toBe(false);
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it('runCreatePRPhase cancelled before the squash never pushes or creates a PR', async () => {
    const { state, throwIfCancelled } = makeCancelFlag();
    writeFileSync(join(dir, 'spec_summary.md'), 's');
    const gate = deferred();
    const execGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rebase') await gate.promise;
    });
    const gitPush = vi.fn(async (_args: string[], _logFile: string) => undefined);
    const run = runCreatePRPhase(pipeline(), {
      projectRoot: dir, persistAndEmitPhase: vi.fn(), advancePhase: vi.fn(), sessionOpts: vi.fn(), waitForCompletion: vi.fn(),
      taskStore: { update: vi.fn() }, execGit, execGitCapture: vi.fn(async () => '0'), gitPush, extractPrUrl: () => null,
      buildTicketMessage: () => ({ message: 'm', trailerLines: [] }), removeWorktree: vi.fn(), phaseHeader: vi.fn(), throwIfCancelled,
    } as never);
    const settled = run.then(() => 'ok', (e: unknown) => e);
    await vi.waitFor(() => expect(execGit.mock.calls.some(c => c[0][0] === 'rebase')).toBe(true));
    state.cancelled = true;
    gate.release();
    expect(await settled).toBeInstanceOf(PipelineCancelledError);
    expect(ac.squashWithMessage).not.toHaveBeenCalled();
    expect(gitPush.mock.calls.some(c => c[0].includes('push'))).toBe(false);
    expect(gp.createPRViaCLI).not.toHaveBeenCalled();
  });
});

describe('cancelled rebase (AC5, R4c)', () => {
  it('aborts the rebase and propagates PipelineCancelledError when the merger spawn is cancelled', async () => {
    const cancelled = new PipelineCancelledError('t1');
    const calls: string[][] = [];
    const execGit = vi.fn(async (args: string[]) => {
      calls.push(args);
      if (args[0] === 'rebase' && args[1] === 'origin/main') throw new Error('CONFLICT');
    });
    const execGitCapture = vi.fn(async (args: string[]) => {
      if (args[0] === 'diff') return 'a.ts\n';
      throw new Error('not in progress');
    });
    const sessionOpts = vi.fn(() => { throw cancelled; });
    let err: unknown;
    try {
      await rebaseResolvingConflicts(
        { execGit, execGitCapture, sessionOpts: sessionOpts as never, waitForCompletion: vi.fn() },
        { worktreePath: join(dir, 'wt'), taskId: 't1', projectRoot: dir, targetRef: 'origin/main', targetLabel: 'main', logDir: dir },
      );
    } catch (e) { err = e; }
    expect(err).toBe(cancelled);
    expect((err as { name: string }).name).not.toBe('RateLimitError');
    expect(calls.some(c => c[0] === 'rebase' && c[1] === '--abort')).toBe(true);
    expect(sessionOpts).toHaveBeenCalledTimes(1);
    expect(processManager.createSession).not.toHaveBeenCalled();
  });
});
