/**
 * stopTask / restartCurrentPhase background work must wait for the cancelled
 * run (orchestrator.awaitCancelledRun) before touching task artifacts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';

const h = vi.hoisted(() => ({
  cancelPipeline: vi.fn(),
  awaitCancelledRun: vi.fn(),
  cleanupTaskArtifacts: vi.fn(),
  runTask: vi.fn(),
  moveTaskToPhase: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('@/lib/auto-mode', () => ({ retryAutoMerge: vi.fn() }));
vi.mock('@/lib/process-manager', async () => {
  const { EventEmitter: EE } = await import('events');
  return { processManager: new EE() };
});
vi.mock('@/lib/orchestrator', () => ({
  getOrchestrator: vi.fn(() => ({
    cancelPipeline: h.cancelPipeline,
    awaitCancelledRun: h.awaitCancelledRun,
    cleanupTaskArtifacts: h.cleanupTaskArtifacts,
    runTask: h.runTask,
    moveTaskToPhase: h.moveTaskToPhase,
  })),
  getActiveTaskIds: vi.fn(() => []),
}));
vi.mock('@/lib/orchestrator/worktree-utils', () => ({
  execGitQueued: vi.fn(),
  removeStaleWorktreeRegistration: vi.fn(),
}));

import { tasksHandlers } from '@/engine/handlers/tasks';
import { processManager } from '@/lib/process-manager';
import { TaskStore } from '@/lib/task-store';

const TEST_DIR = join(process.cwd(), '.teamai-test-cancel-wait-' + Math.random().toString(36).slice(2, 10));
const call = (name: string, params: Record<string, unknown>) =>
  tasksHandlers[`tasks.${name}`]({ projectPath: TEST_DIR, ...params }) as Promise<any>;
const flush = () => new Promise(resolve => setTimeout(resolve, 5));

let seq = 0;
function seedTask(phase: string) {
  const slug = `task-${++seq}`;
  const taskDir = join(TEST_DIR, '.teamai', slug);
  mkdirSync(taskDir, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(taskDir, 'task.json'), JSON.stringify({
    id: slug, title: slug, description: 'desc', phase, branch: `feat/${slug}`, createdAt: now, updatedAt: now,
  }));
  writeFileSync(join(taskDir, 'events.jsonl'), JSON.stringify({ phase, timestamp: now }) + '\n');
  return { taskId: slug, taskDir };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('cancelled-run wait in stopTask / restartCurrentPhase', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mkdirSync(TEST_DIR, { recursive: true });
    h.cleanupTaskArtifacts.mockResolvedValue(undefined);
    h.runTask.mockResolvedValue(undefined);
  });
  afterEach(() => {
    (processManager as unknown as EventEmitter).removeAllListeners('action-result');
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('stopTask cleans up only after the cancelled run settles', async () => {
    const { taskId } = seedTask('implement');
    const d = deferred();
    h.awaitCancelledRun.mockReturnValue(d.promise);
    expect((await call('stopTask', { taskId })).success).toBe(true);
    await flush();
    expect(h.cancelPipeline).toHaveBeenCalledWith(taskId);
    expect(h.awaitCancelledRun).toHaveBeenCalledWith(taskId);
    expect(h.cleanupTaskArtifacts).not.toHaveBeenCalled();
    d.resolve();
    await flush();
    expect(h.cleanupTaskArtifacts).toHaveBeenCalledTimes(1);
    expect(new TaskStore(TEST_DIR).getById(taskId)).toMatchObject({ phase: 'backlog' });
  });

  it('stopTask does not clean up when the wait times out, and stays paused', async () => {
    const { taskId } = seedTask('implement');
    h.awaitCancelledRun.mockRejectedValue(new Error('cancel timeout'));
    await call('stopTask', { taskId });
    await flush();
    expect(h.cleanupTaskArtifacts).not.toHaveBeenCalled();
    expect(new TaskStore(TEST_DIR).getById(taskId)).toMatchObject({ phase: 'implement', isPaused: true });
  });

  it('restartCurrentPhase (qa-review) clears artifacts only after the wait', async () => {
    const { taskId } = seedTask('qa-review');
    const d = deferred();
    h.awaitCancelledRun.mockReturnValue(d.promise);
    const clear = vi.spyOn(TaskStore.prototype, 'clearArtifacts');
    expect((await call('restartCurrentPhase', { taskId })).success).toBe(true);
    await flush();
    expect(h.cancelPipeline).toHaveBeenCalledWith(taskId);
    expect(clear).not.toHaveBeenCalled();
    expect(h.runTask).not.toHaveBeenCalled();
    d.resolve();
    await flush();
    expect(clear).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledWith(taskId, 'qa');
    expect(h.runTask).toHaveBeenCalledWith(taskId, 'desc', 'qa-review');
    clear.mockRestore();
  });

  it('restartCurrentPhase (implement) resets plan.json only after the wait', async () => {
    const { taskId, taskDir } = seedTask('implement');
    writeFileSync(join(taskDir, 'plan.json'), JSON.stringify({ subtasks: [{ id: 1, completed: true }] }));
    const d = deferred();
    h.awaitCancelledRun.mockReturnValue(d.promise);
    await call('restartCurrentPhase', { taskId });
    await flush();
    const completed = () => JSON.parse(readFileSync(join(taskDir, 'plan.json'), 'utf-8')).subtasks[0].completed;
    expect(completed()).toBe(true);
    expect(h.runTask).not.toHaveBeenCalled();
    d.resolve();
    await flush();
    expect(completed()).toBe(false);
    expect(h.runTask).toHaveBeenCalledWith(taskId, 'desc', 'implement');
  });

  it('restartCurrentPhase does nothing on a wait timeout', async () => {
    const q = seedTask('qa-review');
    const i = seedTask('implement');
    writeFileSync(join(i.taskDir, 'plan.json'), JSON.stringify({ subtasks: [{ id: 1, completed: true }] }));
    h.awaitCancelledRun.mockRejectedValue(new Error('cancel timeout'));
    const clear = vi.spyOn(TaskStore.prototype, 'clearArtifacts');
    await call('restartCurrentPhase', { taskId: q.taskId });
    await call('restartCurrentPhase', { taskId: i.taskId });
    await flush();
    expect(clear).not.toHaveBeenCalled();
    expect(h.runTask).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(join(i.taskDir, 'plan.json'), 'utf-8')).subtasks[0].completed).toBe(true);
    clear.mockRestore();
  });
});
