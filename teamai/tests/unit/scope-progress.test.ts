// @vitest-environment node

import { describe, it, expect } from 'vitest';
import { assessScopeProgress, buildScopeRoundRecord, scopeBudgetExhausted } from '../../src/lib/orchestrator/scope-progress';
import type { ScopeRoundRecord } from '../../src/lib/orchestrator/types';

const rec = (round: number, failed: string[], approved: string[] = []): ScopeRoundRecord =>
  ({ round, failed, approved });

describe('assessScopeProgress', () => {
  it('a first round does not stall', () => {
    expect(assessScopeProgress([], rec(1, ['3:a.ts'])).progress).toBe(true);
  });

  it('a new file after an approved one does not stall', () => {
    expect(assessScopeProgress([rec(1, ['3:a.ts'], ['3:a.ts'])], rec(2, ['3:b.ts'])).progress).toBe(true);
  });

  it('a new file after a rejected one does not stall', () => {
    expect(assessScopeProgress([rec(1, ['3:a.ts'])], rec(2, ['3:b.ts'])).progress).toBe(true);
  });

  it('an approved file touched again does not stall', () => {
    expect(assessScopeProgress([rec(1, ['3:a.ts'], ['3:a.ts'])], rec(2, ['3:a.ts'])).progress).toBe(true);
  });

  it('a rejected file touched again stalls, even rounds later and next to new files', () => {
    const history = [rec(1, ['3:a.ts']), rec(2, ['3:b.ts'], ['3:b.ts'])];
    const r = assessScopeProgress(history, rec(3, ['3:a.ts', '3:c.ts']));
    expect(r).toEqual({ progress: false, reason: 'touched again without approval: 3:a.ts' });
  });
});

describe('buildScopeRoundRecord', () => {
  it('numbers the round from scopeReplanCount and keys files by subtask', () => {
    const r = buildScopeRoundRecord({ subtaskId: 3, scopeReplanCount: 2, unlistedFiles: ['b.ts', 'a.ts', 'a.ts'] });
    expect(r).toEqual({ round: 3, failed: ['3:a.ts', '3:b.ts'], approved: [] });
  });
});

describe('scopeBudgetExhausted', () => {
  it('reports stall, rounds or null', () => {
    expect(scopeBudgetExhausted({ stall: 2, rounds: 1, maxStall: 2, maxRounds: 6 })).toBe('stall');
    expect(scopeBudgetExhausted({ stall: 0, rounds: 6, maxStall: 2, maxRounds: 6 })).toBe('rounds');
    expect(scopeBudgetExhausted({ stall: 1, rounds: 5, maxStall: 2, maxRounds: 6 })).toBe(null);
  });
});
