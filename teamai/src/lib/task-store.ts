import type { Dirent } from 'fs';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, appendFileSync, rmSync, unlinkSync, renameSync, statSync } from 'fs';

export function isRetryableError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err
    && ((err as { code: string }).code === 'EPERM' || (err as { code: string }).code === 'EBUSY');
}
import { readdir, stat } from 'fs/promises';
import { join, resolve } from 'path';
import { isMissing, readTextIfExists } from './fs-async';
import { slugify } from './utils';
import { warn as logWarn } from './logger';
import { PHASE_ARTIFACTS } from './orchestrator/artifacts';
import { appEvents } from './app-events';
import { assertNotApiProcess } from './process-role';
import { withBoardLock } from './board-lock';

type MergeStrategy = 'local-merge' | 'pull-request';

/**
 * Atomically write JSON to a file: write to a .tmp file, then rename.
 * Prevents corruption if the process crashes mid-write.
 *
 * On Windows, the OS may hold a brief file lock after a prior operation
 * (especially under antivirus scanners).  We retry with a capped spin so
 * we never block the event loop for more than a few milliseconds per
 * attempt.  Windows locks typically release in under 5 ms; total worst-
 * case blocking is ~14 ms across 3 retries (2 ms → 4 ms → 8 ms).
 */
function atomicWriteJson(filePath: string, data: unknown, retries = 3): void {
  const tmpPath = filePath + '.tmp';
  writeFileSync(tmpPath, JSON.stringify(data, null, 2));
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      if (attempt === retries - 1 || !isRetryableError(err)) throw err;
      // Windows may hold a file lock briefly — retry after a capped delay.
      // Exponential backoff with a smaller base than before (was 10 ms ×
      // 2^attempt, up to 70 ms total) to avoid blocking the event loop.
      const delay = Math.min(10, 2 * (2 ** attempt)); // 2 ms, 4 ms, 8 ms
      const waitUntil = Date.now() + delay;
      while (Date.now() < waitUntil) { /* busy-wait — capped */ }
    }
  }
}

export interface Task {
  id: string;
  title: string;
  description: string;
  /** Canonical slug (BUG-13): set at creation, unique among task dirs.
   *  Used for the task directory, branch, and (by default) worktree names.
   *  Legacy tasks (created before this field) fall back to
   *  slugify(description). */
  slug?: string;
  /** Override for the worktree *directory* name only — distinct from
   *  `slug`, which keeps deriving the task directory and branch name. Set
   *  when the canonical `<slug>` worktree path can't be reclaimed (e.g. a
   *  file locked open by an external process like an IDE indexer or an
   *  antivirus scanner) and the pipeline relocates to `<slug>-r2`, `-r3`,
   *  etc. instead of fighting for the original path. Always resolve a
   *  task's worktree directory name via resolveWorktreeDirName() rather
   *  than reading `slug` directly. */
  worktreeDirName?: string;
  phase: string;
  /** Conventional-Commits type for the ticket-history commit subject
   *  (feat/fix/refactor/chore/docs). Falls back to 'feat' when unset —
   *  e.g. tasks created before this field existed. */
  taskType?: string;
  branch?: string;
  dependencies?: string[];     // IDs of tasks this task depends on
  /** ID of the task whose work makes this one unnecessary, set by a
   *  `[SUPERSEDES]` directive (orchestrator/backlog-check.ts). Auto mode
   *  never starts a superseded task while its superseder is alive, and the
   *  superseded task is deleted once the superseder reaches `done`. If the
   *  superseder is deleted without completing, the mark is inert. */
  supersededBy?: string;
  /** ID of the task whose agent filed this ticket during its own pipeline
   *  run (backlog-check.ts). Set only on agent-filed tickets: their spec
   *  phase is told the description is an unverified claim. */
  reportedBy?: string;
  /** Which agent filed it, e.g. "the coder agent (Subtask 3)" — shown to the
   *  analyst who specs it. Set together with `reportedBy`. */
  reportedByAgent?: string;
  rateLimitedUntil?: string;   // ISO timestamp — set when pipeline is paused by API rate limit
  wakeupUntil?: string;        // ISO timestamp — set when implement phase is paused for background process (ADR 002)
  wakeupSubtaskId?: number;    // Subtask ID that triggered the wakeup (ADR 002)
  source?: string;             // 'ideation' | 'competitor-analysis' — source of roadmap item
  competitiveContext?: string; // competitor context from roadmap item
  platform?: string;            // platform info from PR creation
  prUrl?: string;               // URL of the created Pull Request
  mergeStrategy?: MergeStrategy; // chosen merge strategy for awaiting-review tasks
  completionSummary?: string;   // summary of what was completed when task fails
  /** Why a `failed` task failed — distinguishes "ran out of QA-attempt budget
   *  on a genuine code defect" ('qa-attempts-exhausted') from "the QA
   *  reviewer never reached a PASS/FAIL verdict before its own attempt
   *  budget ran out" ('qa-incomplete' — no defect was ever found, QA simply
   *  didn't finish) from "ran out of spec-revision budget without QA ever
   *  passing" (the latter usually means the approach itself needs a
   *  redesign, not another implement pass) from "an implement-phase retry
   *  cap was exceeded before QA ever ran" from "the coder session crashed
   *  outside any of those caps (e.g. an app restart)" from "a spec/plan/
   *  qa-review session's background wakeup cycle never produced its
   *  expected artifact within the attempt cap" (ADR 002, generalized beyond
   *  implement — see orchestrator/wakeup.ts) from "a coder subtask explicitly
   *  declared itself blocked on a defect it had already root-caused, instead
   *  of being silently retried until an unrelated cap eventually caught it"
   *  (see implement.ts's subtask_blocked-st<ID>.json handling) from "a phase run threw an error before reaching any verdict" ('run-error'). Undefined for
   *  legacy failed tasks written before this field existed. */
  failureReason?: 'qa-attempts-exhausted' | 'qa-incomplete' | 'spec-revision-exhausted' | 'implement-failure' | 'session-crashed' | 'wakeup-exhausted' | 'subtask-blocked' | 'run-error' | 'backlog-check-incomplete';
  /** Why a task landed on `awaiting-review` when that was NOT a genuine QA
   *  pass — spec phase producing no spec.md/spec_summary.md, a no-op spec
   *  revision, a rolled-back approval attempt. Mirrors `failureReason`'s
   *  role for `failed`: a cheap, persisted signal the kanban card can show
   *  without reading events.jsonl per task. Set/cleared by updatePhase()
   *  from the `awaitingReviewReason` passed in `eventExtra`. Undefined for
   *  a genuine "QA passed, pick a merge strategy" landing, or once the task
   *  leaves `awaiting-review`. */
  awaitingReviewReason?: string;
  /** The phase the task was in when it moved to `failed`. Persisted so the
   *  Retry dialog can offer to resume exactly there (e.g. `create-pr`,
   *  `merge`) instead of only the agent phases — re-running Implement/QA to
   *  recover from a `gh` timeout wastes tokens. Set by updatePhase() on the
   *  transition into `failed`; cleared on any transition out of it. */
  failedPhase?: string;
  /** Set while auto mode has given up auto-merging this `pr-open` task (the
   *  merge failed MAX_MERGE_FAILURES times); holds the last error. Drives the
   *  "Retry merge" affordance. Cleared when polling restarts or the task
   *  leaves `pr-open`. */
  autoMergeStalled?: string;
  subtaskProgress?: { completed: number; total: number } | null;  // computed at load time from plan.json
  autoProcessed?: boolean;      // set to true when auto mode marks the task as done (PR auto-merged)
  autoReviewed?: boolean;       // set to true when user marks the auto-done task as manually reviewed
  isPaused?: boolean;            // set to true when user pauses the task (session killed, stays in current phase)
  /** Latest role-refinement analysis outcome — drives the inline card on the
   *  failed task without a directory scan on every render (Role Refinement
   *  Assistant). 'none' is the absent default. */
  refinementStatus?: 'none' | 'analyzing' | 'suggested' | 'no-gap';
  /** Newest role-refinement suggestion record for this task. */
  refinementSuggestionId?: string;
  /** Retry-loop guard — how many times Apply & Retry has re-run this task after a refinement (Phase 3). */
  refinementRetryCount?: number;
  /** Set by the watcher when auto-analysis escalates to a human (a refinement
   *  was applied but the task failed the same way, or the retry-loop cap was
   *  hit). Drives the escalation banner on the failed-task card. */
  refinementEscalated?: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * TaskStore is instantiated per project. The project path determines
 * where .teamai/ lives.
 */
export class TaskStore {
  private specsDir: string;
  private projectRoot: string;

  /**
   * In-memory id → directory index (BUG-16). Built lazily on first lookup;
   * revalidated via the specs-dir mtime, which changes whenever a task
   * directory is added or removed. Content edits inside an existing dir
   * don't move tasks between dirs, so they can't stale the mapping.
   */
  private _dirIndex: Map<string, string> | null = null;
  private _dirIndexMtimeMs = -1;

  constructor(projectPath: string) {
    this.projectRoot = projectPath;
    this.specsDir = join(projectPath, '.teamai');
    mkdirSync(this.specsDir, { recursive: true });
  }

  /**
   * Notify listeners (the WebSocket layer, via server.ts) that a task
   * mutated, regardless of which field changed or which code path wrote
   * it. Emitted from every write method so every UI surface refreshes on
   * any orchestrator-driven state change — not only agent-work phase
   * transitions (those already broadcast their own richer 'phase-change'
   * event). Purely a "go re-fetch" signal: unlike phase-change, it carries
   * no data and is never treated as recovery-authoritative.
   */
  private _emitUpdated(taskId: string): void {
    appEvents.emit('task-updated', { taskId, projectRoot: this.projectRoot });
  }

  private _invalidateIndex(): void {
    this._dirIndex = null;
    this._dirIndexMtimeMs = -1;
  }

  private _ensureIndex(): Map<string, string> {
    let mtimeMs = -1;
    try { mtimeMs = statSync(this.specsDir).mtimeMs; } catch { /* dir missing */ }
    if (this._dirIndex && mtimeMs === this._dirIndexMtimeMs) return this._dirIndex;

    const index = new Map<string, string>();
    if (existsSync(this.specsDir)) {
      for (const d of readdirSync(this.specsDir, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const taskPath = join(this.specsDir, d.name, 'task.json');
        if (!existsSync(taskPath)) continue;
        try {
          const task = JSON.parse(readFileSync(taskPath, 'utf-8'));
          if (task?.id) index.set(task.id, join(this.specsDir, d.name));
        } catch { /* unreadable task.json — skip */ }
      }
    }
    this._dirIndex = index;
    this._dirIndexMtimeMs = mtimeMs;
    return index;
  }

  /**
   * Async twin of _ensureIndex, sharing the same cache. The specs-dir mtime is
   * sampled BEFORE readdir and the index is built into a local Map that is only
   * assigned once complete, so a sync reader never sees a half-built index and
   * a change during the build is caught by the next lookup's mtime check.
   * Missing entries are skipped; any other fs failure rejects.
   */
  private async _ensureIndexAsync(): Promise<Map<string, string>> {
    let mtimeMs = -1;
    try {
      mtimeMs = (await stat(this.specsDir)).mtimeMs;
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    if (this._dirIndex && mtimeMs === this._dirIndexMtimeMs) return this._dirIndex;

    const index = new Map<string, string>();
    let entries: Dirent[];
    try {
      entries = await readdir(this.specsDir, { withFileTypes: true });
    } catch (err) {
      if (!isMissing(err)) throw err;
      entries = [];
    }
    for (const d of entries) {
      if (!d.isDirectory()) continue;
      const raw = await readTextIfExists(join(this.specsDir, d.name, 'task.json'));
      if (raw === null) continue;
      try {
        const task = JSON.parse(raw);
        if (task?.id) index.set(task.id, join(this.specsDir, d.name));
      } catch { /* unparseable task.json — skip */ }
    }
    this._dirIndex = index;
    this._dirIndexMtimeMs = mtimeMs;
    return index;
  }

  /** Async twin of _readTaskAt: null if missing/unparseable, rejects on other read failures. */
  private async _readTaskAtAsync(dir: string): Promise<Task | null> {
    const raw = await readTextIfExists(join(dir, 'task.json'));
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as Task;
    } catch {
      return null;
    }
  }

  /** Read a task.json from an indexed dir; null if missing/unparseable. */
  private _readTaskAt(dir: string): Task | null {
    try {
      return JSON.parse(readFileSync(join(dir, 'task.json'), 'utf-8')) as Task;
    } catch {
      return null;
    }
  }

  create(id: string, title: string, description: string, source?: string, competitiveContext?: string, taskType?: string): Task {
    assertNotApiProcess('TaskStore.create');
    // Under the board lock (board-lock.ts): a ticket must not appear between
    // an overlap check's board comparison and its writes.
    return withBoardLock(this.specsDir, () => this._create(id, title, description, source, competitiveContext, taskType));
  }

  private _create(id: string, title: string, description: string, source?: string, competitiveContext?: string, taskType?: string): Task {
    // Canonical unique slug (BUG-13): two tasks whose titles share a 40-char
    // prefix must not share a directory (and later a branch/worktree).
    // A title of only symbols slugifies to hyphens — fall back to 'task'.
    const base = slugify(title).replace(/^-+$/, '') || 'task';
    let slug = base;
    for (let n = 2; existsSync(join(this.specsDir, slug)); n++) {
      slug = `${base}-${n}`;
    }
    const dir = join(this.specsDir, slug);
    mkdirSync(dir, { recursive: true });

    const task: Task = {
      id,
      title,
      description,
      slug,
      phase: 'backlog',
      source,
      competitiveContext,
      taskType: taskType || undefined,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    atomicWriteJson(join(dir, 'task.json'), task);
    this._invalidateIndex();
    this._emitUpdated(id);
    return task;
  }

  update(id: string, fields: Partial<Omit<Task, 'id' | 'createdAt'>>): void {
    assertNotApiProcess('TaskStore.update');
    const task = this.getById(id);
    if (!task) throw new Error(`Task ${id} not found`);
    const updated = { ...task, ...fields, updatedAt: new Date().toISOString() };
    const dir = this.getDirById(id);
    atomicWriteJson(join(dir, 'task.json'), updated);
    this._emitUpdated(id);
  }

  updatePhase(id: string, phase: string, eventExtra?: Record<string, unknown>): void {
    assertNotApiProcess('TaskStore.updatePhase');
    const task = this.getById(id);
    if (!task) throw new Error(`Task ${id} not found`);

    const previousPhase = task.phase;
    task.phase = phase;
    task.updatedAt = new Date().toISOString();

    if (phase === 'failed') {
      // Keep the earlier value on a repeated failed→failed write.
      if (previousPhase !== 'failed') task.failedPhase = previousPhase;
    } else {
      task.failedPhase = undefined;
    }
    if (phase !== 'pr-open') task.autoMergeStalled = undefined;

    // Mirror failureReason's pattern for a failure-parked awaiting-review:
    // persist it on the task record itself (not just the event) so the
    // kanban card can show a "needs attention" indicator without reading
    // events.jsonl per task. A landing with no reason (genuine QA pass) or
    // any transition away from awaiting-review clears a stale value.
    const reason = eventExtra?.awaitingReviewReason;
    task.awaitingReviewReason = phase === 'awaiting-review' && typeof reason === 'string' ? reason : undefined;

    const dir = this.getDirById(id);
    atomicWriteJson(join(dir, 'task.json'), task);

    const event = { phase, timestamp: new Date().toISOString(), ...eventExtra };
    try {
      appendFileSync(join(dir, 'events.jsonl'), JSON.stringify(event) + '\n');
    } catch (err) {
      // task.json is the source of truth for phase and is already written;
      // a failed events.jsonl append must not throw (which would surface as a
      // phase-transition failure) but must be visible, since the audit trail
      // (used by analytics and retry resume) is now incomplete.
      logWarn('task-store', `Failed to append phase event for ${id}`, err);
    }

    // Every finalization path (markTaskDone's PR-merge flow, runMergePhase's
    // direct-merge flow, and any future one) transitions phase through here —
    // recording completion at this single chokepoint, instead of leaving each
    // caller to remember it, guarantees dependency resolution (isTaskCompleted)
    // survives the task directory being deleted or never restored locally,
    // regardless of which flow got the task to 'done'.
    if (phase === 'done') this.markCompletedTask(id);

    this._emitUpdated(id);
  }

  getAll(): Task[] {
    if (!existsSync(this.specsDir)) return [];
    return readdirSync(this.specsDir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => {
        const taskPath = join(this.specsDir, d.name, 'task.json');
        if (!existsSync(taskPath)) return null;
        return JSON.parse(readFileSync(taskPath, 'utf-8')) as Task;
      })
      .filter((t): t is Task => t !== null)
      // Tie-break by id so equal-createdAt tasks have a deterministic order
      // (readdirSync order is filesystem-dependent and unstable).
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  }

  async getAllAsync(): Promise<Task[]> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.specsDir, { withFileTypes: true });
    } catch (err) {
      if (isMissing(err)) return [];
      throw err;
    }
    const tasks = await Promise.all(
      entries
        .filter(d => d.isDirectory())
        .map(async d => {
          const raw = await readTextIfExists(join(this.specsDir, d.name, 'task.json'));
          return raw === null ? null : JSON.parse(raw) as Task;
        }),
    );
    return tasks
      .filter((t): t is Task => t !== null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  }

  getById(id: string): Task | null {
    const dir = this._dirIndex ? this._ensureIndex().get(id) : undefined;
    if (dir) {
      const task = this._readTaskAt(dir);
      if (task?.id === id) return task;
      // Stale entry (task.json deleted/rewritten in place) — rebuild once.
    }
    this._invalidateIndex();
    const freshDir = this._ensureIndex().get(id);
    return freshDir ? this._readTaskAt(freshDir) : null;
  }

  async getByIdAsync(id: string): Promise<Task | null> {
    const dir = this._dirIndex ? (await this._ensureIndexAsync()).get(id) : undefined;
    if (dir) {
      const task = await this._readTaskAtAsync(dir);
      if (task?.id === id) return task;
      // Stale entry (task.json deleted/rewritten in place) — rebuild once.
    }
    this._invalidateIndex();
    const freshDir = (await this._ensureIndexAsync()).get(id);
    return freshDir ? this._readTaskAtAsync(freshDir) : null;
  }

  private _dirNotFoundMessage(id: string, indexed: number): string {
    return `Task directory not found for id ${id} (searched ${resolve(this.specsDir)}; ${indexed} task(s) indexed)`;
  }

  async getDirByIdAsync(id: string): Promise<string> {
    const dir = this._dirIndex ? (await this._ensureIndexAsync()).get(id) : undefined;
    if (dir && (await this._readTaskAtAsync(dir))?.id === id) return dir;
    this._invalidateIndex();
    const freshDir = (await this._ensureIndexAsync()).get(id);
    if (freshDir) return freshDir;
    throw new Error(this._dirNotFoundMessage(id, (await this._ensureIndexAsync()).size));
  }

  getDirById(id: string): string {
    const dir = this._dirIndex ? this._ensureIndex().get(id) : undefined;
    // Verify the indexed dir still holds THIS task — a dir can be recycled
    // (deleted + re-created for another task) within one mtime tick.
    if (dir && this._readTaskAt(dir)?.id === id) return dir;
    this._invalidateIndex();
    const freshDir = this._ensureIndex().get(id);
    if (freshDir) return freshDir;
    throw new Error(this._dirNotFoundMessage(id, this._ensureIndex().size));
  }

  /**
   * Record that a task reached done before its task directory is removed.
   * Dependencies reference task IDs, while completed task directories are
   * intentionally deleted after finalization; this small durable index keeps
   * dependency checks correct across that cleanup and server restarts.
   */
  markCompletedTask(id: string): void {
    assertNotApiProcess('TaskStore.markCompletedTask');
    const path = join(this.specsDir, 'completed-task-ids.json');
    let ids: string[] = [];
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf-8'));
      if (Array.isArray(parsed)) ids = parsed.filter((value): value is string => typeof value === 'string');
    } catch { /* missing or malformed index — rebuild from this completion */ }
    if (!ids.includes(id)) {
      ids.push(id);
      atomicWriteJson(path, ids);
    }
  }

  /** Whether a task that may no longer have a local directory was completed. */
  isTaskCompleted(id: string): boolean {
    try {
      const parsed = JSON.parse(readFileSync(join(this.specsDir, 'completed-task-ids.json'), 'utf-8'));
      return Array.isArray(parsed) && parsed.includes(id);
    } catch {
      return false;
    }
  }

  delete(id: string): void {
    assertNotApiProcess('TaskStore.delete');
    withBoardLock(this.specsDir, () => this._delete(id));
  }

  private _delete(id: string): void {
    const dir = this.getDirById(id);
    // Clean up any stale .tmp file that might remain from a failed atomic write
    try { const tmpPath = join(dir, 'task.json.tmp'); if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* best-effort */ }
    rmSync(dir, { recursive: true, force: true });
    this._invalidateIndex();
    this._emitUpdated(id);
  }

  // Remove pipeline artifacts at or after a given level so the pipeline can re-run from there.
  // level: 'spec' | 'plan' | 'qa'
  clearArtifacts(id: string, level: 'spec' | 'plan' | 'qa'): void {
    assertNotApiProcess('TaskStore.clearArtifacts');
    const dir = this.getDirById(id);
    const files = PHASE_ARTIFACTS[level];
    for (const f of files) {
      const p = join(dir, f);
      if (existsSync(p)) unlinkSync(p);
    }
    this._emitUpdated(id);
  }

  getDirBySlug(slug: string): string {
    return join(this.specsDir, slug);
  }

  /**
   * Read the raw task.json file for the given task without parsing.
   * Returns the raw file content or null if not found. Used for
   * atomic writes that need to read-back before modifying.
   */
  readRawTaskJson(id: string): string | null {
    try {
      const dir = this.getDirById(id);
      const path = join(dir, 'task.json');
      if (!existsSync(path)) return null;
      return readFileSync(path, 'utf-8');
    } catch {
      return null;
    }
  }

  getEvents(taskId: string): Array<{ phase: string; timestamp: string; [key: string]: unknown }> {
    const dir = this.getDirById(taskId);
    const eventsPath = join(dir, 'events.jsonl');
    if (!existsSync(eventsPath)) return [];
    return readFileSync(eventsPath, 'utf-8')
      .split('\n')
      .filter(line => line.trim())
      .map(line => JSON.parse(line));
  }

  async getEventsAsync(taskId: string): Promise<Array<{ phase: string; timestamp: string; [key: string]: unknown }>> {
    const dir = await this.getDirByIdAsync(taskId);
    const raw = await readTextIfExists(join(dir, 'events.jsonl'));
    if (raw === null) return [];
    return raw
      .split('\n')
      .filter(line => line.trim())
      .map(line => JSON.parse(line));
  }
}
