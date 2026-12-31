import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';

const { mockSpawn, mockWarn } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
  mockWarn: vi.fn(),
}));

vi.mock('../../src/lib/command-templates', () => ({ readCommandTemplate: vi.fn() }));
vi.mock('../../src/lib/logger', () => ({ log: vi.fn(), warn: mockWarn, error: vi.fn(), info: vi.fn() }));
vi.mock('child_process', () => ({
  spawn: mockSpawn,
  execFile: vi.fn(),
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
  ChildProcess: class MockChildProcess {},
}));
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('../../src/lib/container-manager', () => ({
  readContainerConfig: vi.fn(() => ({ enabled: false })),
  readContainerRemoteUser: vi.fn(() => 'node'),
  containerManager: { ensureContainer: vi.fn(), getRunningContainer: vi.fn(async () => null) },
  hostToContainerPath: vi.fn((p: string) => p),
}));

import { ProcessManager } from '../../src/lib/process-manager';

const originalPlatform = process.platform;
function setPlatform(value: string) {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

interface FakeProc {
  kill: ReturnType<typeof vi.fn>;
  exitCode: number | null;
  signalCode: string | null;
  pid: number | undefined;
}

describe('ProcessManager.killSession — process tree', () => {
  let pm: ProcessManager;
  let proc: FakeProc;
  let taskkill: EventEmitter;
  const id = 'sess-1';

  function addSession(overrides: Partial<FakeProc> = {}) {
    proc = { kill: vi.fn(), exitCode: null, signalCode: null, pid: 4242, ...overrides };
    (pm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
      id,
      process: proc,
      taskId: 't',
      role: 'coder',
      cwd: '/x',
      status: 'running',
      lastOutputAt: 0,
      toolInFlight: false,
    });
    return pm.getSession(id)!;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    pm = new ProcessManager();
    taskkill = new EventEmitter();
    mockSpawn.mockReturnValue(taskkill);
  });

  afterEach(() => {
    vi.useRealTimers();
    setPlatform(originalPlatform);
  });

  it('win32: issues taskkill with the session pid before SIGTERM, then SIGTERMs after it closes', async () => {
    setPlatform('win32');
    addSession();
    pm.killSession(id);
    expect(mockSpawn).toHaveBeenCalledWith(
      'taskkill',
      ['/pid', '4242', '/t', '/f'],
      expect.objectContaining({ windowsHide: true }),
    );
    expect(proc.kill).not.toHaveBeenCalled();
    taskkill.emit('close', 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(proc.kill).toHaveBeenCalledTimes(1);
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it.each(['linux', 'darwin'])('%s: sends SIGTERM synchronously, no taskkill, no group kill', (platform) => {
    setPlatform(platform);
    addSession();
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    pm.killSession(id);
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
    killSpy.mockRestore();
  });

  it.each(['win32', 'linux'])('%s: SIGKILL fallback after 5s when still running', async (platform) => {
    setPlatform(platform);
    addSession();
    pm.killSession(id);
    taskkill.emit('close', 0); // win32 arms the fallback once the tree kill has finished
    await vi.advanceTimersByTimeAsync(5_000);
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('win32: a slow taskkill is not overtaken by the SIGKILL fallback', async () => {
    setPlatform('win32');
    addSession();
    pm.killSession(id);
    pm.killSession(id); // a repeat call must not arm the fallback early
    await vi.advanceTimersByTimeAsync(60_000);
    expect(proc.kill).not.toHaveBeenCalled();

    taskkill.emit('close', 0);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(proc.kill).not.toHaveBeenCalledWith('SIGKILL');
    await vi.advanceTimersByTimeAsync(1);
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('no SIGKILL when the process exited before 5s', async () => {
    setPlatform('linux');
    addSession();
    pm.killSession(id);
    proc.exitCode = 0;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(proc.kill).not.toHaveBeenCalledWith('SIGKILL');
  });

  it('unknown id does not throw or spawn taskkill', () => {
    setPlatform('win32');
    expect(() => pm.killSession('nope')).not.toThrow();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it.each([
    ['exitCode 0', { exitCode: 0 }],
    ['signalCode SIGTERM', { signalCode: 'SIGTERM' }],
    ['pid undefined', { pid: undefined }],
  ])('win32 with %s: no throw, no taskkill, marked killed', (_n, overrides) => {
    setPlatform('win32');
    const s = addSession(overrides);
    expect(() => pm.killSession(id)).not.toThrow();
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(s.wasExplicitlyKilled).toBe(true);
  });

  it('taskkill error: warns once and still sends SIGTERM', async () => {
    setPlatform('win32');
    addSession();
    pm.killSession(id);
    taskkill.emit('error', new Error('ENOENT'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn.mock.calls[0][0]).toBe('process-manager');
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('taskkill close 128: no warn', async () => {
    setPlatform('win32');
    addSession();
    pm.killSession(id);
    taskkill.emit('close', 128);
    await vi.advanceTimersByTimeAsync(0);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('taskkill close 1: one warn containing the code', async () => {
    setPlatform('win32');
    addSession();
    pm.killSession(id);
    taskkill.emit('close', 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(String(mockWarn.mock.calls[0][1])).toContain('1');
  });

  it('two killSession calls spawn taskkill once', () => {
    setPlatform('win32');
    addSession();
    pm.killSession(id);
    pm.killSession(id);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it('bookkeeping is synchronous, before taskkill settles', () => {
    setPlatform('win32');
    const s = addSession();
    pm.killSession(id, 'stalled', 'tool');
    expect(s.wasExplicitlyKilled).toBe(true);
    expect(s.killReason).toBe('stalled');
    expect(s.stallKind).toBe('tool');
    expect(s.status).toBe('done');
  });
});
