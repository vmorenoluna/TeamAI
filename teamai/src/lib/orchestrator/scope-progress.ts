/**
 * Scope-arbitration progress assessment — pure helpers (no I/O) that decide whether a
 * scope re-plan round counts as a stall, and whether the stall / round budgets are spent.
 */
import { budgetExhausted } from './progress-budget';
import type { ScopeRoundRecord } from './types';

/** Key for a file a subtask touched outside its assigned `files`. */
export function scopeFileKey(subtaskId: number, filePath: string): string {
  return `${subtaskId}:${filePath.trim().replace(/\\/g, '/')}`;
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

/**
 * Round record for the subtask's current pass. `approved` stays empty until the planner's
 * verdict is applied.
 */
export function buildScopeRoundRecord(opts: {
  subtaskId: number;
  scopeReplanCount: number;
  unlistedFiles: string[];
}): ScopeRoundRecord {
  const failed = sortedUnique(opts.unlistedFiles.map(f => scopeFileKey(opts.subtaskId, f)));
  return { round: opts.scopeReplanCount + 1, failed, approved: [] };
}

/**
 * A round stalls only when the subtask touches again a file it touched in an earlier round
 * and was never approved for: the planner rejected it, or never ruled on it. A first round,
 * or new files after an approval, are fresh questions for the planner; the total-rounds cap
 * bounds a coder that keeps finding new ones. `history` is this subtask's earlier rounds only.
 */
export function assessScopeProgress(
  history: ScopeRoundRecord[],
  current: ScopeRoundRecord,
): { progress: boolean; reason: string } {
  const touchedBefore = new Set(history.flatMap(r => r.failed));
  const approved = new Set(history.flatMap(r => r.approved));
  const again = current.failed.filter(k => touchedBefore.has(k) && !approved.has(k));
  if (again.length > 0) return { progress: false, reason: `touched again without approval: ${again.join(', ')}` };
  return { progress: true, reason: 'no unapproved file touched again' };
}

export function scopeBudgetExhausted(state: {
  stall: number;
  rounds: number;
  maxStall: number;
  maxRounds: number;
}): 'stall' | 'rounds' | null {
  return budgetExhausted(state);
}
