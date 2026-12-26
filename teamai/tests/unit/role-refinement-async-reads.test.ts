import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

type Rule = (path: string, op: 'readFile' | 'readdir') => NodeJS.ErrnoException | null;
const state: { rule: Rule | null } = { rule: null };

vi.mock('fs/promises', async () => {
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  return {
    ...actual,
    readFile: (async (path: string, ...rest: unknown[]) => {
      const err = state.rule?.(String(path), 'readFile');
      if (err) throw err;
      return (actual.readFile as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
    }) as typeof actual.readFile,
    readdir: (async (path: string, ...rest: unknown[]) => {
      const err = state.rule?.(String(path), 'readdir');
      if (err) throw err;
      return (actual.readdir as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
    }) as typeof actual.readdir,
  };
});

import {
  DEFAULT_ROLE_REFINEMENT_CONFIG,
  getRoleRefinementConfig,
  getRoleRefinementConfigAsync,
  getSuggestionAsync,
  listSuggestions,
  listSuggestionsAsync,
  suggestionsForTaskAsync,
} from '@/lib/role-refinement';

function errno(code: string): NodeJS.ErrnoException {
  const e = new Error(code) as NodeJS.ErrnoException;
  e.code = code;
  return e;
}

let root: string;
let teamai: string;
let dir: string;

function rec(id: string, createdAt: string, extra: Record<string, unknown> = {}) {
  return { id, createdAt, updatedAt: createdAt, status: 'suggested', sourceTaskIds: [], model: 'm', ...extra };
}
function put(name: string, content: unknown) {
  writeFileSync(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
}

beforeEach(() => {
  state.rule = null;
  root = mkdtempSync(join(tmpdir(), 'rr-async-'));
  teamai = join(root, '.teamai');
  dir = join(teamai, 'role-refinements');
  mkdirSync(dir, { recursive: true });
});
afterEach(() => {
  state.rule = null;
  rmSync(root, { recursive: true, force: true });
});

describe('getRoleRefinementConfigAsync', () => {
  it('AC1: missing file → fresh copy of defaults', async () => {
    const cfg = await getRoleRefinementConfigAsync(root);
    expect(cfg).toEqual(DEFAULT_ROLE_REFINEMENT_CONFIG);
    expect(cfg).not.toBe(DEFAULT_ROLE_REFINEMENT_CONFIG);
  });

  it.each([
    ['merge', JSON.stringify({ mode: 'auto', maxAutoAnalysesPerDay: 7 })],
    ['bogus mode', JSON.stringify({ mode: 'bogus', autoApply: true })],
    ['invalid json', 'not json'],
    ['null', 'null'],
  ])('AC2: %s matches sync reader', async (_n, content) => {
    writeFileSync(join(teamai, 'role-refinement.json'), content);
    const a = await getRoleRefinementConfigAsync(root);
    expect(a).toEqual(getRoleRefinementConfig(root));
  });

  it('AC2: merge values', async () => {
    writeFileSync(join(teamai, 'role-refinement.json'), JSON.stringify({ mode: 'auto', maxAutoAnalysesPerDay: 7 }));
    expect(await getRoleRefinementConfigAsync(root)).toEqual({
      ...DEFAULT_ROLE_REFINEMENT_CONFIG, mode: 'auto', maxAutoAnalysesPerDay: 7,
    });
  });

  it('AC3: rejects on EISDIR (config is a directory)', async () => {
    mkdirSync(join(teamai, 'role-refinement.json'));
    await expect(getRoleRefinementConfigAsync(root)).rejects.toMatchObject({ code: 'EISDIR' });
  });

  it('AC3: rejects on EACCES', async () => {
    state.rule = (p, op) => (op === 'readFile' && p.endsWith('role-refinement.json') ? errno('EACCES') : null);
    await expect(getRoleRefinementConfigAsync(root)).rejects.toMatchObject({ code: 'EACCES' });
  });
});

describe('listSuggestionsAsync', () => {
  function fixture() {
    put('a1.json', rec('a1', '2026-01-01T00:00:00Z'));
    put('a2.json', rec('a2', '2026-03-01T00:00:00Z'));
    put('b.json', rec('b', '2026-02-01T00:00:00Z'));
    put('a.json', rec('a', '2026-02-01T00:00:00Z'));
    const { model: _m, ...noModel } = rec('nm', '2025-12-01T00:00:00Z');
    put('nm.json', noModel);
    put('x.analysis.json', rec('x', '2027-01-01T00:00:00Z'));
    put('y.json.tmp', rec('y', '2027-01-01T00:00:00Z'));
    put('bad.json', '{nope');
    put('noid.json', { createdAt: '2027-01-01T00:00:00Z' });
  }

  it('AC4: missing directory → []', async () => {
    rmSync(dir, { recursive: true });
    expect(await listSuggestionsAsync(root)).toEqual([]);
  });

  it('AC4: ENOTDIR when directory is a regular file → []', async () => {
    rmSync(dir, { recursive: true });
    writeFileSync(dir, 'x');
    expect(await listSuggestionsAsync(root)).toEqual([]);
  });

  it('AC5: valid records, ordered, model backfilled, equals sync', async () => {
    fixture();
    const res = await listSuggestionsAsync(root);
    expect(res.map(r => r.id)).toEqual(['a2', 'a', 'b', 'a1', 'nm']);
    expect(res[4].model).toBeNull();
    expect(res).toEqual(listSuggestions(root));
  });

  it('AC6: rejects on readdir EACCES', async () => {
    state.rule = (_p, op) => (op === 'readdir' ? errno('EACCES') : null);
    await expect(listSuggestionsAsync(root)).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('AC6: rejects on per-file EIO', async () => {
    fixture();
    state.rule = (p, op) => (op === 'readFile' && p.endsWith('b.json') ? errno('EIO') : null);
    await expect(listSuggestionsAsync(root)).rejects.toMatchObject({ code: 'EIO' });
  });

  it('AC6: skips a listed file that vanished (ENOENT)', async () => {
    fixture();
    state.rule = (p, op) => (op === 'readFile' && p.endsWith('b.json') ? errno('ENOENT') : null);
    const res = await listSuggestionsAsync(root);
    expect(res.map(r => r.id)).toEqual(['a2', 'a', 'a1', 'nm']);
  });
});

describe('suggestionsForTaskAsync', () => {
  it('AC7: filters by sourceTaskIds in list order', async () => {
    put('r1.json', rec('r1', '2026-01-01T00:00:00Z', { sourceTaskIds: ['t1'] }));
    put('r2.json', rec('r2', '2026-02-01T00:00:00Z', { sourceTaskIds: ['t1', 't2'] }));
    put('r3.json', rec('r3', '2026-03-01T00:00:00Z', { sourceTaskIds: ['t2'] }));
    const res = await suggestionsForTaskAsync(root, 't1');
    expect(res.map(r => r.id)).toEqual(['r2', 'r1']);
  });
});

describe('getSuggestionAsync', () => {
  it('AC8: found (normalized), missing, invalid JSON, EIO', async () => {
    const { model: _m, ...noModel } = rec('f', '2026-01-01T00:00:00Z');
    put('f.json', noModel);
    put('bad.json', '{nope');
    expect(await getSuggestionAsync(root, 'f')).toEqual({ ...noModel, model: null });
    expect(await getSuggestionAsync(root, 'missing')).toBeNull();
    expect(await getSuggestionAsync(root, 'bad')).toBeNull();
    state.rule = (p, op) => (op === 'readFile' && p.endsWith('f.json') ? errno('EIO') : null);
    await expect(getSuggestionAsync(root, 'f')).rejects.toMatchObject({ code: 'EIO' });
  });
});
