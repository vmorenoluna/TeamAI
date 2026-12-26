/**
 * No-change claims: a coder's explicit statement that a subtask needs no further
 * edit (`no_change-st<N>.json` in the spec dir, `{ "reason": "…" }`).
 *
 * The orchestrator cannot tell a correct no-op session from one that did
 * nothing, so it only rejects silent ones. A claim lifts the "must have changed"
 * gates for its subtask — never the ones for a missing or uncommitted
 * deliverable — and QA, which can tell, is handed every claim to verify. Claims
 * last until QA reaches a verdict.
 */
import { existsSync, readFileSync, unlinkSync } from 'fs';
import path from 'path';
import { MAX_SCOPE_ARTIFACT_SUBTASKS, noChangeClaimFile } from './artifacts';

export interface NoChangeClaim {
  subtaskId: number;
  reason: string;
}

/** The subtask's claim; null when there is none, or it gives no reason. */
export function readNoChangeClaim(specPath: string, subtaskId: number): NoChangeClaim | null {
  try {
    const file = path.join(specPath, noChangeClaimFile(subtaskId));
    if (!existsSync(file)) return null;
    const reason: unknown = JSON.parse(readFileSync(file, 'utf-8'))?.reason;
    return typeof reason === 'string' && reason.trim() ? { subtaskId, reason: reason.trim() } : null;
  } catch { return null; }
}

export function listNoChangeClaims(specPath: string): NoChangeClaim[] {
  return Array.from({ length: MAX_SCOPE_ARTIFACT_SUBTASKS }, (_, i) => readNoChangeClaim(specPath, i + 1))
    .filter((c): c is NoChangeClaim => c !== null);
}

export function clearNoChangeClaims(specPath: string): void {
  for (let id = 1; id <= MAX_SCOPE_ARTIFACT_SUBTASKS; id++) {
    try { unlinkSync(path.join(specPath, noChangeClaimFile(id))); } catch { /* none for this subtask */ }
  }
}

/** The QA request header listing the claims to verify; '' when there are none. */
export function noChangeClaimsHeader(specPath: string): string {
  const claims = listNoChangeClaims(specPath);
  if (claims.length === 0) return '';
  return 'ℹ️ NO-CHANGE CLAIMS\n\n' +
    claims.map(c => `- Subtask ${c.subtaskId}: ${c.reason}`).join('\n') + '\n\n';
}
