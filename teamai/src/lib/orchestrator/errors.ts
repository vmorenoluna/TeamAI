/**\n * Structured error types for orchestrator pipeline failures (T14).\n *\n * Replaces plain `new Error(...)` throws with typed errors that carry\n * machine-readable `code` properties.  Message strings are preserved\n * verbatim so existing test assertions (`rejects.toThrow('...')`) and\n * log output remain compatible.\n *\n * Usage:\n *   throw new TaskStateError('Task abc not found', 'TASK_NOT_FOUND');\n *\n * Catch sites can discriminate:\n *   if (err instanceof TaskStateError) { ... }\n *   if (err instanceof RateLimitError) { ... }  // existing, in rate-limit.ts\n */

import { dockerUnavailableMessage } from '../container-engine';

// ── Base class ─────────────────────────────────────────────────────────────

/**\n * Base class for all orchestrator errors.\n * Carries a machine-readable `code` for programmatic handling.\n */
export class OrchestratorError extends Error {
  constructor(message: string, public readonly code: string) {
    super(message);
    this.name = 'OrchestratorError';
  }
}

// ── Task state errors ──────────────────────────────────────────────────────

/** Thrown when an operation targets a task that doesn't exist. */
export class TaskNotFoundError extends OrchestratorError {
  constructor(taskId: string) {
    super(`Task ${taskId} not found`, 'TASK_NOT_FOUND');
    this.name = 'TaskNotFoundError';
  }
}

/** Thrown when a task is already running and can't be started again. */
export class TaskAlreadyRunningError extends OrchestratorError {
  constructor(taskId: string) {
    super(`Task ${taskId} is already running — wait for the current pipeline to finish.`, 'TASK_ALREADY_RUNNING');
    this.name = 'TaskAlreadyRunningError';
  }
}

/** Thrown when an operation is attempted in the wrong pipeline phase. */
export class PhaseTransitionError extends OrchestratorError {
  constructor(_taskId: string, currentPhase: string, requiredPhase: string, operation: string) {
    super(
      `cannot ${operation} a task in ${currentPhase} — must be ${requiredPhase}`,
      'INVALID_PHASE_TRANSITION',
    );
    this.name = 'PhaseTransitionError';
  }
}

// ── Pipeline configuration errors ──────────────────────────────────────────

/** Thrown when pipeline configuration is invalid or missing. */
export class PipelineConfigError extends OrchestratorError {
  constructor(message: string, code = 'PIPELINE_CONFIG_INVALID') {
    super(message, code);
    this.name = 'PipelineConfigError';
  }
}

// ── Worktree errors ────────────────────────────────────────────────────────

/** Thrown when a worktree operation fails or would be dangerous. */
export class WorktreeError extends OrchestratorError {
  constructor(message: string, code = 'WORKTREE_ERROR') {
    super(message, code);
    this.name = 'WorktreeError';
  }
}

// ── Git / push errors ──────────────────────────────────────────────────────

/** Thrown when a git push or verification step fails. */
export class PushVerificationError extends OrchestratorError {
  constructor(message: string, code = 'PUSH_FAILED') {
    super(message, code);
    this.name = 'PushVerificationError';
  }
}

/**
 * Thrown when a git operation on the worktree failed with a stale/held
 * index.lock (another git process still holding the worktree's index).
 * Not a content error — deterministically recoverable by retrying after a
 * short backoff.
 */
export class StaleLockError extends OrchestratorError {
  constructor(message: string) {
    super(message, 'STALE_LOCK');
    this.name = 'StaleLockError';
  }
}

// ── Session errors ─────────────────────────────────────────────────────────

/** Thrown when a Claude CLI session exits with a non-zero code. */
export class SessionExitedError extends OrchestratorError {
  constructor(public readonly exitCode: number) {
    super(`Session exited with code ${exitCode}`, 'SESSION_EXITED_NONZERO');
    this.name = 'SessionExitedError';
  }
}

/** Thrown when container mode is enabled but Docker is not available. */
export class ContainerDockerMissingError extends OrchestratorError {
  constructor(projectRoot: string) {
    const { problem, remedy } = dockerUnavailableMessage();
    super(
      `Container mode is enabled for ${projectRoot} but ${problem}. ${remedy} and try again, or disable container mode in Settings.`,
      'CONTAINER_DOCKER_MISSING',
    );
    this.name = 'ContainerDockerMissingError';
  }
}

/**
 * Thrown when container mode is explicitly enabled but Docker serves Windows containers. Container mode needs
 * Linux containers (it relies on `sh`, POSIX paths and a devcontainer remoteUser).
 */
export class ContainerEngineUnsupportedError extends OrchestratorError {
  constructor(projectRoot: string) {
    super(
      `Container mode is enabled for ${projectRoot} but Docker is serving Windows containers, which container mode does not support. ` +
      'Switch Docker Desktop to Linux containers, or disable container mode in Settings.',
      'CONTAINER_ENGINE_UNSUPPORTED',
    );
    this.name = 'ContainerEngineUnsupportedError';
  }
}

/** Thrown when a Claude CLI session was terminated by a signal (SIGTERM/SIGKILL).
 *  A killed session is never a successful completion — this error propagates
 *  through the pipeline so the task advances to 'failed' rather than hanging
 *  forever in a deadlocked state. Defect 7.
 *
 *  `reason` distinguishes a stall-detector kill ('stalled', recoverable —
 *  runSubtaskSession offers the coder a retry) from a deliberate stop
 *  (undefined — must never trigger an automatic retry). Populated from the
 *  killed session's own `killReason` in waitForCompletion's onExit handler.
 *
 *  `stallKind` (only meaningful when reason is 'stalled') distinguishes
 *  which of the two stall thresholds actually fired — 'idle' (session sat
 *  silent for >2min with no tool running) vs 'tool' (a single tool call ran
 *  for >30min with no output). A consumer must not assume the tool-in-flight
 *  case just because reason is 'stalled': the two are very different
 *  situations and any message shown to the coder must say which one it was.
 *  Populated from the killed session's own `stallKind` alongside `reason`. */
export class SessionKilledError extends OrchestratorError {
  constructor(public readonly signal: string, public readonly reason?: 'stalled', public readonly stallKind?: 'idle' | 'tool') {
    super(`Session killed by signal ${signal}`, 'SESSION_KILLED');
    this.name = 'SessionKilledError';
  }
}

/** Thrown inside a running phase when its pipeline was cancelled (moved or stopped) so the run unwinds at a safe point. */
export class PipelineCancelledError extends OrchestratorError {
  constructor(taskId: string) {
    super(`Pipeline for task ${taskId} was cancelled`, 'PIPELINE_CANCELLED');
    this.name = 'PipelineCancelledError';
  }
}

/** Thrown when a cancelled run did not settle in time, so the worktree must not be removed yet. */
export class PipelineCancelTimeoutError extends OrchestratorError {
  constructor(taskId: string) {
    super(
      `The previous run of task ${taskId} is still finishing a git or sensor step. Wait a moment and retry the action.`,
      'CANCEL_SETTLE_TIMEOUT',
    );
    this.name = 'PipelineCancelTimeoutError';
  }
}
