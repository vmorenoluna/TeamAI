/**
 * Shared types for the orchestrator module.
 *
 * All pipeline interfaces and QA report types live here to prevent
 * duplication and type drift across the phase runners and helpers.
 */
import type { PipelinePhase } from '@/constants/phases';
import type { AgentSession } from '../process-manager';

// ── Merge strategy ────────────────────────────────────────────────────────

export type MergeStrategy = 'local-merge' | 'pull-request';

// ── Pipeline ──────────────────────────────────────────────────────────────

export interface TaskPipeline {
  taskId: string;
  /** Set by cancelPipeline: the pipeline was cancelled and its in-flight run must stop at the next safe point. */
  cancelled?: boolean;
  /** Short human-readable task title (task.title) — used for PR titles. */
  title: string;
  description: string;
  phase: PipelinePhase;
  specPath: string;
  worktreePath: string;
  branch: string;
  qaAttempt: number;
  /** Total completed QA round-trips for this task, preserved across spec revisions. */
  qaRoundCount?: number;
  /** Consecutive QA rounds without progress (see qa-progress.ts). Capped by maxQaAttempts. */
  qaStallCount?: number;
  /** Agent-verdict QA rounds since the last reset, used to judge progress. */
  qaRoundHistory?: QaRoundRecord[];
  /** Scope-arbitration re-plans this task has used (hard cap maxScopeReplans; see scope-progress.ts). */
  scopeReplanCount?: number;
  /** Per-subtask consecutive scope-arbitration rounds without progress. Key = subtask ID. */
  scopeStallCounts?: Record<number, number>;
  /** Per-subtask scope-arbitration rounds since the last reset, used to judge progress. Key = subtask ID. */
  scopeRoundHistory?: Record<number, ScopeRoundRecord[]>;
  maxQaAttempts: number;
  /** Hard cap on total QA rounds; defaults to 3 * maxQaAttempts when absent. */
  maxQaRounds?: number;
  specRevision: number;
  qaRevision: number;
  mergeStrategy?: MergeStrategy;
  sessionId?: string;
  /** Per-subtask counter of consecutive files_to_create failures. Key = subtask ID, value = count. */
  deliverableFailCounts?: Record<number, number>;
  /** Per-subtask counter of stall-detector kills recovered from (session
   *  killed with killReason 'stalled', then retried with a fresh session).
   *  Key = subtask ID, value = count. Capped by maxStallRecoveries — once
   *  exceeded, the subtask fails with a clear reason instead of retrying
   *  forever against a command that's genuinely, repeatedly too slow. */
  stallRecoveryCounts?: Record<number, number>;
  /** ISO timestamp — wakeup scheduled until this time (ADR 002) */
  wakeupUntil?: string;
  /** Subtask ID that triggered the wakeup (ADR 002) */
  wakeupSubtaskId?: number;
  /** Background command the engineer was running (informational) (ADR 002) */
  wakeupCommand?: string;
  /** Artifact the engineer should verify on re-entry (ADR 002) */
  wakeupArtifact?: string;
  /**
   * Path (relative to the worktree) to the background job's own progress
   * log, if the coder provided one. Lets the periodic sweep
   * (recovery.ts sweepStalledTasks) detect a dead background process from
   * its real output — the log going stale — and end the wait early
   * instead of blindly waiting out the full `wakeupUntil` window.
   */
  wakeupProgressPath?: string;
  /** Consecutive wakeup attempts for the current subtask (ADR 002) */
  wakeupAttemptCount?: number;
  /**
   * mtime (epoch ms) of `wakeupArtifact` at the moment the current wakeup
   * cycle was (re)scheduled, or null if the artifact didn't exist yet.
   * Lets a wakeup re-entry session that ends WITHOUT writing a fresh
   * wakeup file be verified rather than blindly trusted: if the artifact's
   * mtime hasn't advanced past this value, nothing was actually produced
   * during this cycle — the coder likely ran out of turns mid-monitoring
   * without reaching its own "reschedule if still running" instruction,
   * not that the job genuinely finished.
   */
  wakeupArtifactMtimeAtSchedule?: number | null;
  /**
   * Worktree HEAD SHA when the current wakeup cycle was scheduled. The
   * background job was started against that revision; if the branch is
   * rebased onto a moved base (or gains commits) while the task is paused,
   * evidence the job produces describes the OLD revision. The re-entry
   * prompt compares this against the current HEAD so the coder knows to
   * relaunch instead of committing evidence for a revision the branch no
   * longer is.
   */
  wakeupHeadAtSchedule?: string;
  /** Consecutive implement passes that ended with one or more subtasks
   *  still `!completed` in plan.json — an unmet dependency, a repeated
   *  scope violation, etc. Bounded by maxImplementRetries: below
   *  the cap, implement is retried immediately without ever reaching QA
   *  (cheap — QA is an expensive full review that would only confirm what
   *  plan.json already shows); at the cap, the task fails outright instead
   *  of burning a QA attempt on a review that was doomed before it
   *  started. Reset to 0 whenever a pass completes with nothing left
   *  incomplete. */
  incompleteImplementPassCount?: number;
  /** Map of FAIL criterion text → number of consecutive QA cycles it has appeared unchanged.
   *  Used by the orchestrator to escalate persisted failures in the rework prompt. */
  persistedCriterionFailCounts?: Record<string, number>;
  /** Map of normalized file + issue description → consecutive QA-cycle count. */
  persistedAdditionalIssueCounts?: Record<string, number>;
  /** Handle for a pending rate-limit or wakeup setTimeout — cleared by cancelPipeline. */
  pendingTimer?: ReturnType<typeof setTimeout>;
}

// ── QA report types ───────────────────────────────────────────────────────

export interface QaCriterion {
  /** Stable acceptance-criterion ID (e.g. "AC3"), used to match criteria across QA rounds. */
  id?: string;
  status?: string;
  criterion?: string;
  name?: string;
  fix_needed?: string;
  notes?: string;
  evidence?: string;
  /** plan.json subtask id(s) that own the fix for this FAIL criterion, as
   *  determined by the QA agent (see qa-review.md's "Subtask Attribution"
   *  step). Authoritative for rework dispatch in qa-feedback.ts — takes
   *  priority over the fuzzy criterion-text/acceptance_criteria matcher,
   *  which exists only as a fallback for reports written before this field
   *  existed. Absent/empty means the QA agent couldn't attribute the
   *  criterion to a specific subtask (falls through to the fuzzy matcher). */
  subtask_ids?: number[];
  /** Repo-relative paths this FAIL needs changed. Empty array = QA asserts no
   *  file needs to change (e.g. re-running produces identical output); absent
   *  = QA didn't say. See collectFilesToFix in qa-feedback.ts. */
  files_to_fix?: string[];
}

/** One agent-verdict QA round, reduced to the keys needed to judge progress. */
export interface QaRoundRecord {
  round: number;
  failedCriteria: string[];
  passedCriteria: string[];
  failedIssues: string[];
}

export interface QaIssue {
  description?: string;
  message?: string;
  file?: string;
  fix_needed?: string;
  /** @deprecated Severity is no longer used — all additional_issues are mandatory. */
  severity?: string;
  /** plan.json subtask id(s) this issue is about — see QaCriterion.subtask_ids.
   *  Required for issues that reference a subtask by number in free text
   *  (e.g. "plan.json marks subtask 11 as completed: true") rather than by
   *  a source file, since the file-based matcher in qa-feedback.ts cannot
   *  attribute those. */
  subtask_ids?: number[];
  /** Same meaning as QaCriterion.files_to_fix. */
  files_to_fix?: string[];
}

export interface SpecConcern {
  issue: string;
  reasoning: string;
  suggested_fix?: string;
}

export interface QaReport {
  overall?: string;
  criteria?: QaCriterion[];
  additional_issues?: QaIssue[];
  issues?: QaIssue[];
  spec_concerns?: SpecConcern[];
  head_at_review?: string;
  /** The spec version this QA report was produced against (1 = initial spec). */
  spec_revision?: number;
  /** `ORCHESTRATOR_FAIL_TYPE` marks a report the orchestrator itself wrote when it gave up on a
   *  task (retry cap, gate, push failure…): there are no QA findings in it to carry into a retry. */
  fail_type?: string;
  /** When true, the QA phase skips re-running and advances to awaiting-review. */
  locked?: boolean;
  /** Human reviewer identifier — "manual override" triggers QA skip. */
  reviewedBy?: string;
}

// -- Plan subtask shape (plan.json) ------------------------------------

export interface PlanSubtask {
  id: number;
  title: string;
  description: string;
  files: string[];
  acceptance_criteria: string[];
  parallel_group?: string;
  completed?: boolean;
  qa_flagged?: boolean;
  /** Recorded when the subtask is sent back for changes: each of `files` (a subset
   *  of `files_to_create`) must be committed at or after `since` (epoch seconds).
   *  The only source of the deliverable freshness rule. Cleared with `qa_flagged`. */
  rework?: { since: number; files: string[] };
  depends_on?: number[];
  /** Files or directories this subtask must create on disk.
   *  Verified after the session ends -- subtask stays incomplete if any are missing. */
  files_to_create?: string[];
  /** Run-only gate (full test suite, benchmark, build): `files` lists what the
   *  subtask MAY edit if the run turns up a failure, not what it is expected
   *  to edit. Exempts the subtask from the "ended without touching any of its
   *  assigned files" no-op check. Files outside the subtask's `files` are held and
   *  arbitrated by the planner, as for any other subtask. */
  verify_only?: boolean;
}

// ── Session options ─────────────────────────────────────────────────────

/** Return type for sessionOpts builder — used by processManager.createSession() */
export type SessionOptsResult = {
  taskId: string;
  role: AgentSession['role'];
  cwd: string;
  [key: string]: unknown;
};

/** `QaReport.fail_type` of a failure the orchestrator synthesized rather than QA found. */
export const ORCHESTRATOR_FAIL_TYPE = 'orchestrator';

/** How one scope-arbitration planner session ended. */
export type PlannerSessionOutcomeKind =
  | 'valid' | 'invalid' | 'missing' | 'unparseable'
  | 'rate-limited' | 'killed' | 'exited-nonzero' | 'session-error';

/** One scope-arbitration round for a subtask (keys are "<subtaskId>:<path>"). */
export interface ScopeRoundRecord {
  round: number;
  /** Unlisted files the subtask touched this round. */
  failed: string[];
  /** Files rejected in an earlier round that are no longer touched. */
  passed: string[];
  /** Files the planner approved (recorded once the verdict is applied). */
  approved: string[];
  /** Outcome of the round's last planner session (absent on records persisted before it existed; ignored by progress assessment). */
  plannerOutcome?: PlannerSessionOutcomeKind;
}
