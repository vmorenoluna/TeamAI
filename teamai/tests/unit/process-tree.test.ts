import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

const { mockSpawn, mockSpawnSync, mockWarn } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
  mockSpawnSync: vi.fn(),
  mockWarn: vi.fn(),
}));

vi.mock('child_process', () => ({ spawn: mockSpawn, spawnSync: mockSpawnSync }));
vi.mock('../../src/lib/logger', () => ({ log: vi.fn(), warn: mockWarn, error: vi.fn(), info: vi.fn() }));

import { killWindowsProcessTree } from '../../src/lib/process-tree';

describe('killWindowsProcessTree', () => {
  let child: EventEmitter;

  beforeEach(() => {
    vi.clearAllMocks();
    child = new EventEmitter();
    mockSpawn.mockReturnValue(child);
  });

  it('spawns taskkill with exactly the tree-kill args and never spawnSync', async () => {
    const p = killWindowsProcessTree(4242);
    expect(mockSpawn).toHaveBeenCalledWith('taskkill', ['/pid', '4242', '/t', '/f'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    child.emit('close', 0);
    await p;
    expect(mockSpawnSync).not.toHaveBeenCalled();
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('resolves on close with code 128 without warning', async () => {
    const p = killWindowsProcessTree(1);
    child.emit('close', 128);
    await expect(p).resolves.toBeUndefined();
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('resolves on close with another non-zero code and warns once with the code', async () => {
    const p = killWindowsProcessTree(1);
    child.emit('close', 1);
    await expect(p).resolves.toBeUndefined();
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn.mock.calls[0][0]).toBe('process-manager');
    expect(String(mockWarn.mock.calls[0][1])).toContain('1');
  });

  it('resolves on error and warns', async () => {
    const p = killWindowsProcessTree(1);
    child.emit('error', new Error('ENOENT'));
    await expect(p).resolves.toBeUndefined();
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn.mock.calls[0][0]).toBe('process-manager');
  });

  it('resolves when spawn itself throws', async () => {
    mockSpawn.mockImplementation(() => {
      throw new Error('boom');
    });
    await expect(killWindowsProcessTree(1)).resolves.toBeUndefined();
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });
});
