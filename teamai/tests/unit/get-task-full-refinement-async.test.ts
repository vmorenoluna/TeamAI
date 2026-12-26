// @vitest-environment node

/**
 * AC11: getTaskFull reads the Role Refinement store through the async readers.
 * A suggestions read failure rejects; a config read failure falls back to 'manual'.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  root: '',
  listSuggestionsAsync: vi.fn(),
  getRoleRefinementConfigAsync: vi.fn(),
}));

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    get: vi.fn((name: string) => (name === 'activeProject' ? { value: h.root } : undefined)),
    set: vi.fn(),
    delete: vi.fn(),
  })),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/logger', () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/engine/engine-client', () => ({ engineCall: vi.fn(async () => []) }));
vi.mock('@/lib/orchestrator', () => ({ detectDefaultBranch: vi.fn(async () => 'main') }));
vi.mock('@/lib/process-manager', () => ({
  processManager: {
    on: vi.fn().mockReturnThis(), off: vi.fn().mockReturnThis(), emit: vi.fn(),
    sendMessage: vi.fn(), killSession: vi.fn(), createSession: vi.fn(), getSession: vi.fn(),
    getStaleSessions: vi.fn(() => []),
  },
  containerSessionOpts: (projectRoot: string) => ({ projectRoot, permissionMode: 'bypassPermissions' as const }),
}));
vi.mock('@/lib/role-refinement', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/role-refinement')>();
  return {
    ...actual,
    listSuggestionsAsync: h.listSuggestionsAsync,
    // The real suggestionsForTaskAsync calls the module-internal listSuggestionsAsync,
    // which a module mock cannot intercept; route it through the mocked list.
    suggestionsForTaskAsync: async (root: string, taskId: string) =>
      ((await h.listSuggestionsAsync(root)) as Array<{ sourceTaskIds: string[] }>)
        .filter(s => s.sourceTaskIds.includes(taskId)),
    getRoleRefinementConfigAsync: h.getRoleRefinementConfigAsync,
  };
});

import { mkdirSync, rmSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { getTaskFull } from '@/app/actions/tasks';

const TASK_ID = 'task-x';

beforeAll(() => {
  h.root = join(tmpdir(), `teamai-refinement-async-${randomUUID().slice(0, 8)}`);
  const dir = join(h.root, '.teamai', 'task-x-slug');
  mkdirSync(dir, { recursive: true });
  const now = '2026-01-01T00:00:00.000Z';
  writeFileSync(join(dir, 'task.json'), JSON.stringify({
    id: TASK_ID, title: TASK_ID, description: 'fixture', phase: 'implement', createdAt: now, updatedAt: now,
  }));
  writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ phase: 'backlog', timestamp: now }) + '\n');
});

afterAll(() => {
  if (h.root && existsSync(h.root)) rmSync(h.root, { recursive: true, force: true });
});

beforeEach(() => {
  h.listSuggestionsAsync.mockReset();
  h.getRoleRefinementConfigAsync.mockReset();
});

describe('getTaskFull refinement reads (AC11)', () => {
  it('rejects when the suggestions read rejects', async () => {
    const err = new Error('EIO: suggestions unreadable');
    h.listSuggestionsAsync.mockRejectedValue(err);
    h.getRoleRefinementConfigAsync.mockResolvedValue({ mode: 'auto' });

    await expect(getTaskFull(TASK_ID)).rejects.toBe(err);
  }, 30_000);

  it("resolves with refinementMode 'manual' when the config read rejects", async () => {
    h.listSuggestionsAsync.mockResolvedValue([]);
    h.getRoleRefinementConfigAsync.mockRejectedValue(new Error('EACCES: config unreadable'));

    const full = await getTaskFull(TASK_ID);

    expect(full.refinementMode).toBe('manual');
    expect(full.refinementSuggestions).toEqual([]);
    expect(full.refinementSuggestion).toBeNull();
  }, 30_000);
});
