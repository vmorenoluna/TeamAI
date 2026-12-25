/**
 * Cancelling a pipeline while a phase is suspended in an awaited git call:
 * takeovers wait for the run, and the cancelled run writes nothing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';

import { makePipeline, setupTestProject, makeOrch, type AnyOrch } from '../utils/orchestrator-harness';

const h = vi.hoisted(() => ({
  handler: (_file: string, _args: string[]): string | Promise<string> => '',
}));
const mockExecFileSync = vi.hoisted(() => vi.fn(() => '0'));
const mockExecFile = await vi.hoisted(async () => {
  const { createExecFileMock } = await import('../utils/mock-child-process');
  return createExecFileMock({ resetSafe: true, handler: (file, args) => h.handler(file, args) });
});

vi.mock('child_process', async (orig) => {
  const { buildChildProcessMock } = await import('../utils/mock-child-process');
  return { ...buildChildProcessMock(await orig(), mockExecFile), execFileSync: mockExecFileSync };
});

vi.mock('../../src/lib/logger', () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() }));

vi.mock('../../src/lib/process-manager', () => ({
  processManager: {
    on: vi.fn(), off: vi.fn(), emit: vi.fn(), createSession: vi.fn(), sendMessage: vi.fn(),
    killSession: vi.fn(), getSession: vi.fn(), getAllSessions: vi.fn(() => []), getStaleSessions: vi.fn(() => []),
    removeStaleSession: vi.fn(), getTerminalSessions: vi.fn(() => []), killTerminalSession: vi.fn(),
    writeToSession: vi.fn(), terminateSession: vi.fn(),
  },
  containerSessionOpts: (projectRoot: string) => ({ projectRoot }),
}));

vi.mock('../../src/lib/container-manager', () => ({
  readContainerConfig: vi.fn(() => ({ enabled: false, explicit: false })),
  readContainerRemoteUser: vi.fn(() => 'node'),
  containerManager: { ensureContainer: vi.fn(), getRunningContainer: vi.fn(() => null) },
  hostToContainerPath: vi.fn((p: string) => p),
  dockerAvailable: vi.fn(() => true),
  _resetDockerAvailableCache: vi.fn(),
}));

const gp = vi.hoisted(() => ({
  resolveBaseBranch: vi.fn(async () => 'main'),
  detectGitPlatform: vi.fn(async () => 'github'),
  checkExistingPRViaCLI: vi.fn(async () => null),
  createPRViaCLI: vi.fn(async () => 'https://github.com/o/r/pull/1'),
  buildPRBody: vi.fn(() => 'body'),
  isPrMerged: vi.fn(async () => false),
}));
vi.mock('../../src/lib/git-platform', () => gp);

import { getOrchestrator, CANCEL_SETTLE_TIMEOUT_MS } from '../../src/lib/orchestrator';
import { PipelineCancelledError, PipelineCancelTimeoutError } from '../../src/lib/orchestrator/errors';
import { RateLimitError } from '../../src/lib/orchestrator/rate-limit';

/** A promise the test resolves by hand, to hold a git call mid-flight. */
function deferred() {
  let release!: () => void;
  const promise = new Promise<string>(r => { release = () => r(''); });
  return { promise, release };
}
const tick = () => new Promise<void>(r => setTimeout(r, 10));

describe('cancelling a pipeline with a run in flight', () => {
  let td: ReturnType<typeof setupTestProject>;
  let orch: AnyOrch;
  let gate: ReturnType<typeof deferred>;

  beforeEach(() => {
    td = setupTestProject({ initGit: false });
    orch = makeOrch(td.root, getOrchestrator);
    gate = deferred();
    // Hold every `git rebase` until the test releases it.
    h.handler = (_file, args) => (args[0] === 'rebase' ? gate.promise : '');
  });
  afterEach(() => {
    gate.release();
    vi.useRealTimers();
    vi.restoreAllMocks();
    td.clean();
  });

  /** Register a pipeline and start a run whose phase awaits the held git call, then `after`. */
  function startHeldRun(after: (p: AnyOrch) => Promise<void> | void = () => undefined) {
    const pipeline = makePipeline({ taskId: td.taskId, phase: 'implement', specPath: td.taskDir, worktreePath: join(td.root, 'wt'), branch: 'feat/x' });
    orch.pipelines.set(td.taskId, pipeline);
    orch.activeTasks.add(td.taskId);
    vi.spyOn(orch, '_executePhaseImpl').mockImplementation(async (p: AnyOrch) => {
      await orch._ctx.execGit(['rebase', 'main'], td.root);
      await after(p);
    });
    const handleFailure = vi.spyOn(orch, '_handleRunFailure');
    const run: Promise<void> = orch._runPipeline(pipeline);
    return { pipeline, run, handleFailure };
  }
  const phase = () => orch.taskStore.getById(td.taskId).phase;
  const eventsText = () => {
    const f = join(td.taskDir, 'events.jsonl');
    return existsSync(f) ? readFileSync(f, 'utf-8') : '';
  };

  it('AC1: moving to backlog waits for the held git step before removing the worktree', async () => {
    const { run } = startHeldRun();
    const remove = vi.spyOn(orch._ctx, 'removeWorktree').mockResolvedValue(undefined);
    const move = orch.moveTaskToPhase(td.taskId, 'backlog');
    await tick();
    expect(remove).not.toHaveBeenCalled();
    gate.release();
    await move;
    await run;
    expect(remove).toHaveBeenCalledTimes(1);
    expect(phase()).toBe('backlog');
  });

  it.each([
    ['success path advancing to done', async (p: AnyOrch) => { orch._ctx.advancePhase(p, 'done'); }],
    ['non-SessionKilledError throw', async () => { throw new Error('boom'); }],
  ])('AC2: a cancelled run does not overwrite the chosen phase (%s)', async (_name, after) => {
    const { run, handleFailure } = startHeldRun(after);
    vi.spyOn(orch._ctx, 'removeWorktree').mockResolvedValue(undefined);
    const move = orch.moveTaskToPhase(td.taskId, 'backlog');
    await tick();
    gate.release();
    await move;
    await run;
    expect(phase()).toBe('backlog');
    expect(eventsText()).not.toMatch(/"phase":"(done|failed)"/);
    expect(orch.taskStore.getById(td.taskId).completionSummary).toBeUndefined();
    for (const r of handleFailure.mock.results) expect(r.value).toBe('superseded');
  });

  it('AC3: sessionOpts throws PipelineCancelledError for a cancelled run and spawns nothing', async () => {
    let caught: unknown;
    const { run } = startHeldRun(async () => {
      try { orch._ctx.sessionOpts('coder', td.root, td.taskId); } catch (e) { caught = e; }
    });
    orch.cancelPipeline(td.taskId);
    gate.release();
    await run;
    expect(caught).toBeInstanceOf(PipelineCancelledError);
    const { processManager } = await import('../../src/lib/process-manager');
    expect(processManager.createSession).not.toHaveBeenCalled();
  });

  it('AC3: sessionOpts is unchanged when there is no cancelled run', () => {
    expect(() => orch._ctx.sessionOpts('coder', td.root, td.taskId)).not.toThrow();
  });

  it('AC6: runTask still registers the pipeline synchronously when nothing is cancelled', () => {
    vi.spyOn(orch, '_executePhaseImpl').mockImplementation(() => new Promise(() => undefined));
    void orch.runTask(td.taskId, 'desc');
    expect(orch.pipelines.get(td.taskId)).toBeDefined();
    expect(orch.activeTasks.has(td.taskId)).toBe(true);
  });

  it('AC6: runTask / approveTask / rejectTask register nothing until the cancelled run settles', async () => {
    const { run } = startHeldRun();
    orch.cancelPipeline(td.taskId);
    const getById = vi.spyOn(orch.taskStore, 'getById');
    const calls = [
      orch.runTask(td.taskId, 'desc'),
      orch.approveTask(td.taskId, 'local-merge'),
      orch.rejectTask(td.taskId, 'nope', 'coder'),
    ].map(p => p.catch(() => undefined));
    await tick();
    expect(orch.pipelines.get(td.taskId)).toBeUndefined();
    expect(orch.activeTasks.has(td.taskId)).toBe(false);
    expect(getById).not.toHaveBeenCalled();
    gate.release();
    await run;
    await Promise.all(calls);
  });

  it('AC7: a run that does not settle in time rejects the move without touching the worktree or phase', async () => {
    expect(CANCEL_SETTLE_TIMEOUT_MS).toBe(300000);
    const { run } = startHeldRun();
    const remove = vi.spyOn(orch._ctx, 'removeWorktree').mockResolvedValue(undefined);
    const before = phase();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const move = orch.moveTaskToPhase(td.taskId, 'backlog');
    const assertion = expect(move).rejects.toBeInstanceOf(PipelineCancelTimeoutError);
    await vi.advanceTimersByTimeAsync(CANCEL_SETTLE_TIMEOUT_MS + 1);
    await assertion;
    vi.useRealTimers();
    expect(remove).not.toHaveBeenCalled();
    expect(phase()).toBe(before);
    gate.release();
    await run;
  });

  it('AC7: awaitCancelledRun honours an injected timeout and returns at once with nothing to wait for', async () => {
    await expect(orch.awaitCancelledRun(td.taskId, 1)).resolves.toBeUndefined();
    const { run } = startHeldRun();
    orch.cancelPipeline(td.taskId);
    await expect(orch.awaitCancelledRun(td.taskId, 20)).rejects.toBeInstanceOf(PipelineCancelTimeoutError);
    gate.release();
    await run;
    await expect(orch.awaitCancelledRun(td.taskId, 20)).resolves.toBeUndefined();
  });

  it('AC8: a RateLimitError from a cancelled run arms no timer and re-inserts nothing', async () => {
    const { pipeline, run } = startHeldRun(async () => { throw new RateLimitError(Math.floor(Date.now() / 1000) + 3600); });
    vi.spyOn(orch._ctx, 'removeWorktree').mockResolvedValue(undefined);
    const move = orch.moveTaskToPhase(td.taskId, 'backlog');
    await tick();
    gate.release();
    await move;
    await run;
    expect(pipeline.pendingTimer).toBeUndefined();
    expect(orch.taskStore.getById(td.taskId).rateLimitedUntil).toBeUndefined();
    expect(orch.pipelines.has(td.taskId)).toBe(false);
    expect(orch.activeTasks.has(td.taskId)).toBe(false);
  });

  it('AC8: _scheduleWakeup from a cancelled pipeline sets no timer, no wakeupUntil, no map entries', () => {
    const pipeline = makePipeline({ taskId: td.taskId, specPath: td.taskDir, cancelled: true, wakeupUntil: new Date(Date.now() + 60_000).toISOString() });
    orch._scheduleWakeup(pipeline);
    expect(pipeline.pendingTimer).toBeUndefined();
    expect(orch.taskStore.getById(td.taskId).wakeupUntil).toBeUndefined();
    expect(orch.pipelines.has(td.taskId)).toBe(false);
    expect(orch.activeTasks.has(td.taskId)).toBe(false);
  });
});
