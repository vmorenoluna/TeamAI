/**
 * Tests for ProcessManager.createSession with container (Docker) mode enabled.
 * Covers the docker exec spawn path (lines ~73-90 of process-manager.ts).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

// ── Hoisted mocks ──

const { mockReadContainerConfig, mockReadContainerRemoteUser, mockEnsureContainer, mockHostToContainerPath } = vi.hoisted(() => ({
  mockReadContainerConfig: vi.fn(),
  mockReadContainerRemoteUser: vi.fn(() => 'node'),
  mockEnsureContainer: vi.fn(),
  mockHostToContainerPath: vi.fn(),
}));

const { mockSpawn } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
}));

const { mockRandomUUID } = vi.hoisted(() => ({
  mockRandomUUID: vi.fn(() => 'test-session-id-123'),
}));

vi.mock('../../src/lib/container-manager', () => ({
  readContainerConfig: mockReadContainerConfig,
  readContainerRemoteUser: mockReadContainerRemoteUser,
  containerManager: { ensureContainer: mockEnsureContainer },
  hostToContainerPath: mockHostToContainerPath,
}));

vi.mock('child_process', () => ({
  spawn: mockSpawn,
  execFile: vi.fn(),
  execFileSync: vi.fn(),
}));

vi.mock('crypto', () => ({
  randomUUID: mockRandomUUID,
}));

// ── Imports ──

import { ProcessManager, containerSessionOpts } from '../../src/lib/process-manager';
import { getToolPath } from '../../src/lib/tool-checker';

// ── Helpers ──

function createMockProcess() {
  const proc = new EventEmitter() as any;
  proc.stdout = new EventEmitter() as any;
  proc.stderr = new EventEmitter() as any;
  proc.stdout.writable = true;
  proc.stderr.writable = true;
  proc.stdin = { writable: true, write: vi.fn() };
  proc.kill = vi.fn();
  proc.exitCode = null;
  proc.killed = false;
  proc.pid = 12345;
  return proc;
}

// ── Tests ──

describe('ProcessManager createSession — Docker container mode', () => {
  let pm: ProcessManager;

  beforeEach(() => {
    vi.clearAllMocks();
    pm = new ProcessManager();
  });

  it('spawns docker exec when container mode is enabled', async () => {
    mockReadContainerConfig.mockReturnValue({ enabled: true });
    mockEnsureContainer.mockResolvedValue({
      containerId: 'docker-container-abc',
      remoteWorkspaceFolder: '/workspace',
    });
    mockHostToContainerPath.mockReturnValue('/workspace/src');
    const mockProc = createMockProcess();
    mockSpawn.mockReturnValue(mockProc);

    const sessionId = await pm.createSession({
      taskId: 'task-1',
      role: 'coder',
      cwd: '/host/project/src',
      projectRoot: '/host/project',
    });

    expect(sessionId).toBe('test-session-id-123');
    expect(mockReadContainerConfig).toHaveBeenCalledWith('/host/project');
    expect(mockEnsureContainer).toHaveBeenCalledWith('/host/project', undefined);
    expect(mockHostToContainerPath).toHaveBeenCalledWith(
      '/host/project/src', '/host/project', '/workspace'
    );

    // Should spawn docker exec with the right args
    expect(mockSpawn).toHaveBeenCalledWith(
      getToolPath('docker'),
      expect.arrayContaining([
        'exec', '-i',
        '-u', 'node',
        '-w', '/workspace/src',
        'docker-container-abc',
        'claude',
        '-p',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--verbose',
        '--dangerously-skip-permissions',
      ]),
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
  });

  it('exports TEAMAI_SPEC_DIR as the container path of specDir', async () => {
    mockReadContainerConfig.mockReturnValue({ enabled: true });
    mockEnsureContainer.mockResolvedValue({
      containerId: 'container-abc',
      remoteWorkspaceFolder: '/workspace',
    });
    mockHostToContainerPath.mockImplementation((p: string) =>
      p === '/host/project/.teamai/my-task' ? '/workspace/.teamai/my-task' : '/workspace/wt');
    mockSpawn.mockReturnValue(createMockProcess());

    await pm.createSession({
      taskId: 'task-spec-dir',
      role: 'coder',
      cwd: '/host/project/.worktrees/my-task',
      projectRoot: '/host/project',
      specDir: '/host/project/.teamai/my-task',
    });

    expect(mockSpawn).toHaveBeenCalledWith(
      getToolPath('docker'),
      expect.arrayContaining(['-e', 'TEAMAI_SPEC_DIR=/workspace/.teamai/my-task']),
      expect.any(Object),
    );
  });

  it('runs container sessions with git ignoring ctime, and leaves host sessions alone', async () => {
    mockReadContainerConfig.mockReturnValue({ enabled: true });
    mockEnsureContainer.mockResolvedValue({ containerId: 'container-abc', remoteWorkspaceFolder: '/workspace' });
    mockHostToContainerPath.mockReturnValue('/workspace/src');
    mockSpawn.mockImplementation(() => createMockProcess());
    const session = { taskId: 'task-git', role: 'coder' as const, cwd: '/host/project', projectRoot: '/host/project' };

    await pm.createSession(session);
    expect(mockSpawn.mock.calls[0][1]).toEqual(expect.arrayContaining([
      '-e', 'GIT_CONFIG_COUNT=1',
      '-e', 'GIT_CONFIG_KEY_0=core.trustctime',
      '-e', 'GIT_CONFIG_VALUE_0=false',
    ]));

    mockReadContainerConfig.mockReturnValue({ enabled: false });
    await pm.createSession(session);
    expect(mockSpawn.mock.calls[1][2].env.GIT_CONFIG_KEY_0).toBe(process.env.GIT_CONFIG_KEY_0);
  });

  it('includes env flags when env is provided', async () => {
    mockReadContainerConfig.mockReturnValue({ enabled: true });
    mockEnsureContainer.mockResolvedValue({
      containerId: 'container-abc',
      remoteWorkspaceFolder: '/workspace',
    });
    mockHostToContainerPath.mockReturnValue('/workspace/src');
    const mockProc = createMockProcess();
    mockSpawn.mockReturnValue(mockProc);

    await pm.createSession({
      taskId: 'task-2',
      role: 'planner',
      cwd: '/host/project',
      projectRoot: '/host/project',
      env: { ANTHROPIC_API_KEY: 'sk-xxx', MODEL: 'claude-4' },
    });

    expect(mockSpawn).toHaveBeenCalledWith(
      getToolPath('docker'),
      expect.arrayContaining([
        '-e', 'ANTHROPIC_API_KEY=sk-xxx',
        '-e', 'MODEL=claude-4',
      ]),
      expect.any(Object),
    );
  });

  it('falls back to direct claude spawn when container mode is disabled', async () => {
    mockReadContainerConfig.mockReturnValue({ enabled: false });
    const mockProc = createMockProcess();
    mockSpawn.mockReturnValue(mockProc);

    await pm.createSession({
      taskId: 'task-3',
      role: 'coder',
      cwd: '/host/project/src',
      projectRoot: '/host/project',
    });

    expect(mockEnsureContainer).not.toHaveBeenCalled();
    expect(mockSpawn).toHaveBeenCalledWith(
      getToolPath('claude'),
      expect.arrayContaining(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json']),
      expect.objectContaining({ cwd: '/host/project/src' }),
    );
  });

  // ScheduleWakeup is an interactive-session tool with no counterpart in
  // this pipeline (every session here runs headless -p) — nothing in the
  // orchestrator listens for it, only the subtask_wakeup-st<id>.json file
  // does. Every spawned session must have it disallowed so a coder can't
  // call it, get an apparently-successful result, and end its session
  // believing a resume was scheduled when nothing will actually resume it.
  it('disallows the ScheduleWakeup tool on both the container and host spawn paths', async () => {
    mockReadContainerConfig.mockReturnValue({ enabled: true });
    mockEnsureContainer.mockResolvedValue({
      containerId: 'docker-container-abc',
      remoteWorkspaceFolder: '/workspace',
    });
    mockHostToContainerPath.mockReturnValue('/workspace/src');
    mockSpawn.mockReturnValue(createMockProcess());

    await pm.createSession({
      taskId: 'task-4',
      role: 'coder',
      cwd: '/host/project/src',
      projectRoot: '/host/project',
    });

    expect(mockSpawn).toHaveBeenCalledWith(
      getToolPath('docker'),
      expect.arrayContaining(['--disallowedTools', 'ScheduleWakeup']),
      expect.any(Object),
    );

    vi.clearAllMocks();
    mockReadContainerConfig.mockReturnValue({ enabled: false });
    mockSpawn.mockReturnValue(createMockProcess());

    await pm.createSession({
      taskId: 'task-5',
      role: 'coder',
      cwd: '/host/project/src',
      projectRoot: '/host/project',
    });

    expect(mockSpawn).toHaveBeenCalledWith(
      getToolPath('claude'),
      expect.arrayContaining(['--disallowedTools', 'ScheduleWakeup']),
      expect.any(Object),
    );
  });

  it('includes --permission-mode when container mode is disabled and permissionMode is set', async () => {
    mockReadContainerConfig.mockReturnValue({ enabled: false });
    const mockProc = createMockProcess();
    mockSpawn.mockReturnValue(mockProc);

    await pm.createSession({
      taskId: 'task-4',
      role: 'general',
      cwd: '/project',
      projectRoot: '/project',
      permissionMode: 'someMode',
    });

    expect(mockSpawn).toHaveBeenCalledWith(
      getToolPath('claude'),
      expect.arrayContaining(['--permission-mode', 'someMode']),
      expect.any(Object),
    );
  });

  it('skips --permission-mode when container mode is enabled (uses --dangerously-skip-permissions instead)', async () => {
    mockReadContainerConfig.mockReturnValue({ enabled: true });
    mockEnsureContainer.mockResolvedValue({
      containerId: 'cont-xyz',
      remoteWorkspaceFolder: '/workspace',
    });
    mockHostToContainerPath.mockReturnValue('/workspace');
    const mockProc = createMockProcess();
    mockSpawn.mockReturnValue(mockProc);

    await pm.createSession({
      taskId: 'task-5',
      role: 'coder',
      cwd: '/project/src',
      projectRoot: '/project',
      permissionMode: 'bypassPermissions',
    });

    // Should NOT include --permission-mode
    const spawnCall = mockSpawn.mock.calls[0];
    const spawnArgs = spawnCall[1] as string[];
    expect(spawnArgs).not.toContain('--permission-mode');
    expect(spawnArgs).toContain('--dangerously-skip-permissions');
  });

  it('includes model flag when specified', async () => {
    mockReadContainerConfig.mockReturnValue({ enabled: true });
    mockEnsureContainer.mockResolvedValue({
      containerId: 'cont-xyz',
      remoteWorkspaceFolder: '/workspace',
    });
    mockHostToContainerPath.mockReturnValue('/workspace');
    const mockProc = createMockProcess();
    mockSpawn.mockReturnValue(mockProc);

    await pm.createSession({
      taskId: 'task-6',
      role: 'coder',
      cwd: '/project',
      projectRoot: '/project',
      model: 'deepseek/deepseek-v4',
    });

    expect(mockSpawn).toHaveBeenCalledWith(
      getToolPath('docker'),
      expect.arrayContaining(['--model', 'deepseek/deepseek-v4']),
      expect.any(Object),
    );
  });
});

// ── containerSessionOpts ────────────────────────────────────────────────

describe('containerSessionOpts', () => {
  it('returns projectRoot and permissionMode: bypassPermissions', () => {
    const result = containerSessionOpts('/my/project');
    expect(result).toEqual({
      projectRoot: '/my/project',
      permissionMode: 'bypassPermissions',
    });
  });

  it('returns bypassPermissions regardless of project path', () => {
    const result = containerSessionOpts('/some/other/path');
    expect(result.permissionMode).toBe('bypassPermissions');
    expect(result.projectRoot).toBe('/some/other/path');
  });
});
