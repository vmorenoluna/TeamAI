import { spawn, ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { tmpdir } from 'os';
import * as pty from 'node-pty';
import { readFileSync, existsSync, appendFileSync, writeFileSync, unlinkSync } from 'fs';
import { containerManager, readContainerConfig, readContainerRemoteUser, hostToContainerPath } from './container-manager';
import { getToolPath } from './tool-checker';
import { CONTAINER_GIT_ENV } from './container-git-env';
import { log, warn } from './logger';
import { assertNotApiProcess } from './process-role';
import { killWindowsProcessTree } from './process-tree';
import { ChildRegistry } from '../engine/child-registry';
import { readCommandTemplate } from './command-templates';


export interface TerminalSession {
  id: string;
  ptyProcess: pty.IPty;
  role: string;
  model?: string;
  projectPath: string;
  /** Recent PTY output replayed when the terminal page reconnects. */
  outputBuffer: string;
}

/** Keep enough output to restore a long conversation after route navigation. */
export const TERMINAL_OUTPUT_BUFFER_LIMIT = 200_000;

/**
 * How long after a session's process 'exit' the session is pruned if 'close'
 * (stdio fully drained) has not fired. 'close' normally prunes sooner; this is
 * the safety net for a stdio pipe held open by a grandchild process.
 */
export const SESSION_PRUNE_FALLBACK_MS = 30_000;

/**
 * node-pty's Windows backend (ConPTY) calls CreateProcess directly on `file`
 * with no PATH/PATHEXT resolution and no ability to launch .cmd/.bat scripts
 * at all. getToolPath('claude') normally returns the bare string "claude"
 * (it only returns a resolved path when the user has configured a custom
 * tool path in Settings), and npm's global install of the Claude CLI on
 * Windows is a .cmd shim — so pty.spawn(claudeBin, ...) fails with "File not
 * found" either way. child_process.spawn (used elsewhere in this file for
 * pipeline sessions) has its own Windows PATHEXT resolution built in; pty.spawn
 * does not, so terminal sessions need the same resolution done explicitly by
 * routing through cmd.exe, the same way an interactive Windows terminal would
 * resolve and run "claude". macOS/Linux installs are real executables or
 * shebang scripts the OS loader resolves directly, so this is a no-op there.
 */
function resolvePtyTarget(file: string, args: string[]): { file: string; args: string[] } {
  if (process.platform !== 'win32') {
    return { file, args };
  }
  // /d skips AutoRun scripts, /s preserves a quoted path containing spaces —
  // the same flags Node's own child_process uses for this exact rerouting.
  return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', file, ...args] };
}

/**
 * True if a parsed stdout event is an assistant message dispatching at
 * least one tool call. The CLI's stream-json protocol emits this event the
 * moment a tool is invoked, then nothing further until that tool's result
 * comes back as part of the next event — so this is the signal that
 * explains an otherwise-suspicious stdout gap.
 */
function isToolDispatchEvent(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false;
  const e = event as { type?: unknown; message?: { content?: unknown } };
  if (e.type !== 'assistant') return false;
  const content = e.message?.content;
  if (!Array.isArray(content)) return false;
  return content.some((b: unknown) => !!b && typeof b === 'object' && (b as { type?: unknown }).type === 'tool_use');
}

export interface AgentSession {
  id: string;
  process: ChildProcess;
  taskId: string;
  role: 'analyst' | 'planner' | 'coder' | 'qa-reviewer' | 'merger' | 'general';
  cwd: string;
  /** The project root this session belongs to. Set from createSession opts. */
  projectRoot?: string;
  status: 'running' | 'idle' | 'done' | 'error';
  /** Last time (epoch ms) the session produced stdout output. Used for stall detection. */
  lastOutputAt: number;
  /**
   * True when the most recent stdout event was an assistant message
   * dispatching a tool call whose result hasn't arrived yet. The CLI emits
   * nothing while a tool executes — a single Bash call (a cold `sbt
   * compile`/`sbt test`, a slow network request) can legitimately produce
   * no output for many minutes. Stall detection uses this to apply a much
   * more generous timeout while a tool is genuinely running, vs. a tight
   * one when the session is idle (no tool in flight, no new message —
   * silence there really is suspicious). See getStalledSessions.
   */
  toolInFlight: boolean;
  /**
   * Set by killSession's optional `reason` param. Lets a consumer of the
   * resulting SessionKilledError (see waitForCompletion) distinguish a
   * stall-detector kill (recoverable — the coder gets a chance to react)
   * from a deliberate stop (stopTask/cancelPipeline — must never trigger an
   * automatic retry). Undefined for any kill that doesn't pass a reason.
   */
  killReason?: 'stalled';
  /**
   * Set alongside `killReason` by killSession's optional `stallKind` param
   * when `reason` is `'stalled'`. Records WHICH of the two stall thresholds
   * actually fired (see getStalledSessions) so a consumer of the resulting
   * SessionKilledError can report the real cause instead of assuming one —
   * a session idle between tool calls for just over 15 minutes and a session
   * whose tool call has been running for 30+ minutes are very different
   * situations and must not be described identically.
   */
  stallKind?: 'idle' | 'tool';
  /**
   * Set unconditionally by killSession, regardless of `reason` — records
   * that OUR code initiated the termination, as opposed to the process
   * dying on its own. Exists because the child's exit event's `signal`
   * field is not a reliable way to detect this: in container mode the
   * immediate child is `docker exec`, and Docker delivers SIGTERM to the
   * process INSIDE the container, then reports its own exit purely via a
   * `128 + signal` exit code (e.g. 143 for SIGTERM) with `signal: null` on
   * the host-side `docker exec` process — Node never sees a real signal, so
   * a deliberate kill was silently misclassified as a generic
   * SessionExitedError crash, and none of SessionKilledError's downstream
   * handling (e.g. stall-recovery retry) ever ran under Docker.
   */
  wasExplicitlyKilled?: boolean;
  /** True once a Windows process-tree kill has been issued for this session (at most one). */
  treeKillIssued?: boolean;
  /** True once that tree kill has finished, successfully or not. */
  treeKillSettled?: boolean;
  /**
   * Per-session EventEmitter scoped to this session only.
   * Used by {@link waitForCompletion} to avoid piling listeners
   * on the global {@link processManager} emitter (BUG-20 / T29).
   */
  events: EventEmitter;
}

/**
 * Resolve the role persona text to inject as a session's system prompt, or
 * null when there is nothing to inject. Looks in
 * `<projectRoot>/.claude/roles/<role>.md` first (the per-project,
 * user-customizable copy), then falls back to the TeamAI-shipped
 * `defaults/roles/<role>.md`. Only the five pipeline roles have role files —
 * 'general' sessions have none, so they get nothing injected.
 */
export function readRoleSystemPrompt(
  projectRoot: string | undefined,
  role: AgentSession['role'],
): string | null {
  if (!projectRoot || role === 'general') return null;
  const candidates = [
    join(projectRoot, '.claude', 'roles', `${role}.md`),
    join(process.cwd(), 'defaults', 'roles', `${role}.md`),
  ];
  for (const file of candidates) {
    try {
      if (existsSync(file)) {
        const content = readFileSync(file, 'utf-8');
        if (content.trim()) return content;
      }
    } catch { /* fall through to the next candidate */ }
  }
  return null;
}

export class ProcessManager extends EventEmitter {
  private sessions: Map<string, AgentSession> = new Map();
  private terminalSessions: Map<string, TerminalSession> = new Map();
  /** Live agent/PTY child PIDs on disk, so a new engine can reap orphans. */
  private childRegistry = new ChildRegistry();

  /**
   * Spawn a new Claude CLI subprocess for an agent session.
   * When projectRoot is provided and container mode is enabled, the session
   * runs via `docker exec` inside the project's devcontainer.
   */
  async createSession(opts: {
    taskId: string;
    role: AgentSession['role'];
    cwd: string;
    model?: string;
    permissionMode?: string;
    env?: Record<string, string>;
    /** Host path of the task's `.teamai/{slug}/` directory. Exported to the
     *  session as TEAMAI_SPEC_DIR (container path in container mode). */
    specDir?: string;
    projectRoot?: string;
    logFile?: string;   // append formatted agent output here for cross-phase persistence
  }): Promise<string> {
    assertNotApiProcess('ProcessManager.createSession');
    const id = randomUUID();

    const claudeArgs = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      // ScheduleWakeup is an interactive-session tool (Claude Code's own
      // /loop dynamic mode) with no counterpart in this pipeline — every
      // session spawned here runs headless (-p), and nothing in the
      // orchestrator listens for it. The only real resume mechanism is the
      // subtask_wakeup-st<id>.json file (see coder.md). A tool call that
      // appears to succeed but is actually a no-op is a worse trap than one
      // that errors outright, so remove it from the session entirely rather
      // than relying on prose alone to keep it unused.
      '--disallowedTools', 'ScheduleWakeup',
    ];

    if (opts.model) claudeArgs.push('--model', opts.model);

    // Inject the role persona as a system prompt instead of telling the agent
    // to "read and adopt" .claude/roles/{role}.md as its first action. The old
    // flow cost every session a Read tool round-trip plus a re-adoption turn;
    // the system prompt is already in context before the first turn and is the
    // always-in-effect instruction layer. Mirrors createTerminalSession, which
    // has always passed the role this way. Only the five pipeline roles have
    // role files — 'general' sessions (insights, ideation, roadmap, changelog,
    // GitHub) get nothing injected and keep any role-adoption step their own
    // command template defines.
    const rolePrompt = readRoleSystemPrompt(opts.projectRoot, opts.role);
    if (rolePrompt) claudeArgs.push('--append-system-prompt', rolePrompt);

    let proc: ChildProcess;

    if (opts.projectRoot && readContainerConfig(opts.projectRoot).enabled) {
      const { containerId, remoteWorkspaceFolder } =
        await containerManager.ensureContainer(opts.projectRoot, opts.logFile);

      const containerCwd = hostToContainerPath(opts.cwd, opts.projectRoot, remoteWorkspaceFolder);
      const containerEnv: Record<string, string | undefined> = { ...CONTAINER_GIT_ENV, ...(opts.env ?? {}) };
      if (opts.specDir) {
        containerEnv.TEAMAI_SPEC_DIR = hostToContainerPath(opts.specDir, opts.projectRoot, remoteWorkspaceFolder);
      }
      const envFlags = Object.entries(containerEnv).flatMap(([k, v]) => ['-e', `${k}=${v}`]);

      // In container mode use --dangerously-skip-permissions (safe inside isolated container)
      claudeArgs.push('--dangerously-skip-permissions');

      const remoteUser = readContainerRemoteUser(opts.projectRoot);
      proc = spawn(getToolPath('docker'), [
        'exec', '-i',
        '-u', remoteUser,            // use the devcontainer's remoteUser from devcontainer.json
        '-w', containerCwd,
        ...envFlags,
        containerId,
        'claude',
        ...claudeArgs,
      ], { stdio: ['pipe', 'pipe', 'pipe'] });
    } else {
      if (opts.permissionMode) claudeArgs.push('--permission-mode', opts.permissionMode);

      const claudePath = getToolPath('claude');
      proc = spawn(claudePath, claudeArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...(opts.env ?? {}), ...(opts.specDir ? { TEAMAI_SPEC_DIR: opts.specDir } : {}) },
        cwd: opts.cwd,
      });
    }

    // Catch spawn errors (ENOENT when Claude CLI is not installed, etc.)
    // to prevent uncaught exceptions from crashing the server.
    proc.on('error', (err) => {
      warn('process-manager', `Session ${id} spawn failed — ${err.message}`);
      this.emit('error', { sessionId: id, error: err.message });
      const session = this.sessions.get(id);
      if (session) session.status = 'error';
    });

    // Per-session EventEmitter so waitForCompletion doesn't pile listeners
    // on the global processManager emitter (BUG-20 / T29).
    const sessionEvents = new EventEmitter();

    // Parse NDJSON from stdout line by line
    const { logFile } = opts;
    let buffer = '';
    const now = Date.now();
    if (proc.stdout) {
    proc.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      const session = this.sessions.get(id);
      for (const line of lines) {
        if (line.trim()) {
          try {
            const event = JSON.parse(line);
            this.emit('event', { sessionId: id, event });
            sessionEvents.emit('event', { sessionId: id, event });
            if (logFile) this._appendToLog(logFile, event);
            if (session) session.toolInFlight = isToolDispatchEvent(event);
          } catch {
            this.emit('raw', { sessionId: id, data: line });
            sessionEvents.emit('raw', { sessionId: id, data: line });
          }
        }
      }
      // Update heartbeat on output
      if (session) session.lastOutputAt = Date.now();
    });

    }
    if (proc.stderr) {
    proc.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      if (logFile) {
        // Full date-time (YYYY-MM-DDTHH:MM:SS), not just HH:MM:SS — a task
        // whose logs span multiple days (retries, QA bounces) needs the
        // date to sort correctly. See _appendToLog for the matching write.
        const ts = new Date().toISOString().slice(0, 19);
        try {
          appendFileSync(logFile, `[${ts}] [STDERR] ${text}`);
        } catch (err) {
          // Guarded like _appendToLog — an uncaught throw in a stream
          // 'data' listener would crash the whole process.
          warn('process-manager', `Failed to append stderr to log for session ${id}`, err);
        }
      }
      this.emit('error', { sessionId: id, error: text });
    });

    }
    // The entry this call registers, so pruning never removes a replacement.
    const created: AgentSession = {
      id,
      process: proc,
      taskId: opts.taskId,
      role: opts.role,
      cwd: opts.cwd,
      projectRoot: opts.projectRoot,
      status: 'running',
      lastOutputAt: now,
      toolInFlight: false,
      events: sessionEvents,
    };
    let pruneTimer: ReturnType<typeof setTimeout> | undefined;
    // 'close' fires once the process has ended and its stdio is drained (also
    // after 'error' on spawn failure), so no late stdout is lost by pruning.
    proc.on('close', () => {
      if (pruneTimer) clearTimeout(pruneTimer);
      // 'close' follows 'error' on spawn failure too, so the entry never leaks.
      this.childRegistry.remove(id);
      this._pruneSession(id, created);
    });
    proc.on('exit', (code, signal) => {
      if (buffer.trim()) {
        try {
          const event = JSON.parse(buffer);
          this.emit('event', { sessionId: id, event });
          sessionEvents.emit('event', { sessionId: id, event });
        } catch {
          this.emit('raw', { sessionId: id, data: buffer });
          sessionEvents.emit('raw', { sessionId: id, data: buffer });
        }
      }
      const session = this.sessions.get(id);
      if (session) session.status = code === 0 ? 'done' : 'error';
      this.emit('exit', { sessionId: id, code, signal });
      sessionEvents.emit('exit', { sessionId: id, code, signal });
      // Never prune synchronously here: 'exit' listeners (waitForCompletion)
      // read the session via getSession(). 'close' normally prunes first.
      pruneTimer = setTimeout(() => this._pruneSession(id, created), SESSION_PRUNE_FALLBACK_MS);
      pruneTimer.unref();
    });

    this.sessions.set(id, created);
    if (proc.pid !== undefined) this.childRegistry.add({ pid: proc.pid, sessionId: id, kind: 'agent' });

    return id;
  }

  /**
   * Drop a finished session from the map and release its per-session
   * listeners. No-op when the map entry is no longer this session.
   */
  private _pruneSession(id: string, session: AgentSession): void {
    if (this.sessions.get(id) !== session) return;
    this.sessions.delete(id);
    session.events.removeAllListeners();
  }

  private _appendToLog(logFile: string, event: Record<string, unknown>): void {
    try {
      let text = '';
      if (event.type === 'system' && event.subtype === 'init') {
        text = `◆ Session started — ${event.model}\n`;
      } else if (event.type === 'assistant') {
        const blocks: Record<string, unknown>[] = (event.message as Record<string, unknown>)?.content as Record<string, unknown>[] ?? [];
        for (const b of blocks) {
          if (b.type === 'text' && b.text) text += b.text;
          else if (b.type === 'tool_use') text += `▶ ${b.name}\n`;
        }
        // A model/client-version incompatibility (e.g. a model newer than the
        // installed claude-code) surfaces as ordinary assistant text, not a
        // process failure — the session still exits 0 with a normal-looking
        // "result" event, so nothing else flags it and the phase just looks
        // like the agent silently did nothing. This is especially opaque in
        // container mode: the container's claude-code is whatever
        // postCreateCommand installed once at container creation and can go
        // stale silently — getToolPath()/tools.json give no visibility into
        // it at all, since container sessions hardcode "claude" for
        // `docker exec` rather than resolving through the host tool-path
        // config. Flag it loudly here with the actual fix instead of letting
        // it read like an ordinary (if unhelpful) reply.
        if (/does not support this model/i.test(text)) {
          text = `⚠ MODEL INCOMPATIBLE — the claude CLI here can't use the configured model:\n${text}\n` +
            'Container-mode session: the container\'s claude-code was installed once at creation ' +
            'and is likely outdated — exec into the container and run:\n' +
            '  npm install -g @anthropic-ai/claude-code@latest\n' +
            'Host session: run `claude update`.\n';
        }
      } else if (event.type === 'result') {
        const cost = typeof event.total_cost_usd === 'number' ? ` — $${event.total_cost_usd.toFixed(4)}` : '';
        text = event.subtype === 'success'
          ? `\n✓ Done${cost} (${event.duration_ms}ms)\n`
          : `\n✗ Failed: ${event.result ?? 'unknown error'}\n`;
      } else if (event.type === 'error') {
        text = `\n⚠ ${event.error}\n`;
      }
      if (text) {
        // YYYY-MM-DDTHH:MM:SS — see the stderr handler above for why the
        // date matters, not just the time.
        const ts = new Date().toISOString().slice(0, 19);
        appendFileSync(logFile, `[${ts}] ${text}`);
      }
    } catch { /* best-effort */ }
  }

  /**
   * Send a message to an existing session.
   */
  sendMessage(sessionId: string, content: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || !session.process.stdin?.writable) {
      throw new Error(`Session ${sessionId} not available`);
    }
    const msg = { type: 'user', message: { role: 'user', content } };
    session.process.stdin.write(JSON.stringify(msg) + '\n');
  }

  /**
   * Kill a session's subprocess.
   *
   * @param reason When set to 'stalled' (only sweepStalledTasks' stall-detector kill
   * does this), the resulting SessionKilledError carries the same reason so
   * runSubtaskSession can offer the coder a recovery retry instead of
   * failing the task outright. Omit for a deliberate stop (stopTask /
   * cancelPipeline) — those must never trigger an automatic retry.
   * @param stallKind Only meaningful alongside reason 'stalled' — which
   * threshold fired (idle >15min vs tool-in-flight >30min). The caller
   * already knows this (it's `session.toolInFlight` at kill time); pass it
   * through rather than letting a downstream consumer guess or hardcode one.
   */
  killSession(sessionId: string, reason?: 'stalled', stallKind?: 'idle' | 'tool'): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.wasExplicitlyKilled = true;
      if (reason) session.killReason = reason;
      if (stallKind) session.stallKind = stallKind;
      session.status = session.status === 'error' ? 'error' : 'done';
      // SIGKILL fallback after a grace period if the process ignores SIGTERM
      // Use exitCode instead of process.killed (killed is set synchronously by SIGTERM below)
      const armSigkillFallback = () => setTimeout(() => {
        try {
          const s = this.sessions.get(sessionId);
          if (s && s.process.exitCode === null) {
            s.process.kill('SIGKILL');
          }
        } catch (err) {
          warn('process-manager', `SIGKILL fallback for session ${sessionId} failed`, err);
        }
      }, 5_000);
      const proc = session.process;
      const alive = proc.exitCode === null && proc.signalCode === null;
      try {
        if (process.platform === 'win32') {
          // process.kill only ends the direct child on Windows, so its tool
          // subprocesses would leak. Kill the whole tree first (taskkill /t needs
          // the root still alive), then SIGTERM once it settles.
          const pid = proc.pid;
          if (alive && pid !== undefined && !session.treeKillIssued) {
            session.treeKillIssued = true;
            void killWindowsProcessTree(pid).then(() => {
              try {
                if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM');
              } catch (err) {
                warn('process-manager', `SIGTERM for session ${sessionId} failed`, err);
              }
              // Armed only now: killing the root while taskkill is still walking
              // the tree (it can take well over 5 s) would orphan its descendants.
              session.treeKillSettled = true;
              armSigkillFallback();
            });
          } else if (!session.treeKillIssued || session.treeKillSettled) {
            armSigkillFallback();
          }
        } else {
          // POSIX needs no tree/group kill: the native CLI reaps its own foreground
          // and run_in_background tool processes on SIGTERM, tool shells run in
          // their own process group so a group kill would not reach them anyway,
          // and deliberately detached wakeup jobs (`nohup ... & disown`) must survive.
          proc.kill('SIGTERM');
          armSigkillFallback();
        }
      } catch (err) {
        warn('process-manager', `Failed to kill session ${sessionId}`, err);
      }
    }
  }

  getSession(id: string): AgentSession | undefined {
    return this.sessions.get(id);
  }

  getAllSessions(): AgentSession[] {
    return Array.from(this.sessions.values());
  }

  /**
   * Return sessions whose child process has exited (exitCode !== null) or was
   * killed (process.killed === true).  Sessions are pruned when their process
   * closes, so this only returns sessions whose process ended but whose
   * 'close' has not fired yet (within SESSION_PRUNE_FALLBACK_MS), or stale
   * references left after a server crash or unexpected shutdown.
   */
  getStaleSessions(): AgentSession[] {
    const stale: AgentSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.process.exitCode !== null || session.process.killed) {
        stale.push(session);
      }
    }
    return stale;
  }

  /**
   * Remove a stale session from the in-memory map.  Does not attempt to kill
   * the child process (assumed already dead).
   */
  removeStaleSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /**
   * Return sessions that have produced no output for longer than the
   * applicable threshold. These sessions may be stalled/hung and need
   * intervention (#8).
   *
   * Two thresholds, not one: a session with a tool call in flight
   * (`toolInFlight`) is expected to be silent for as long as that single
   * command takes — a cold compile, a full test run, a slow network call.
   * A session that is idle (no tool running, and hasn't sent a new message)
   * has no such excuse; silence there is a genuine stall signal and should
   * be caught quickly.
   *
   * @param resolveThresholds Called per-session to resolve the (idle, tool)
   *   timeout in milliseconds for that specific session. Receives the session
   *   so the caller can look up per-project config (e.g. pipeline.json
   *   idleStallMinutes / toolStallMinutes). Called once per running session,
   *   so it must be fast (no I/O — pre-resolve the config before calling).
   */
  getStalledSessions(
    resolveThresholds: (session: AgentSession) => { idleMs: number; toolMs: number },
  ): AgentSession[] {
    const now = Date.now();
    const stalled: AgentSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.status !== 'running') continue;
      const { idleMs, toolMs } = resolveThresholds(session);
      const threshold = session.toolInFlight ? toolMs : idleMs;
      if (now - session.lastOutputAt > threshold) {
        stalled.push(session);
      }
    }
    return stalled;
  }

  /** Per-session EventEmitter — scoped to avoid listener pile-up on the global emitter. */
  getSessionEmitter(sessionId: string): EventEmitter | undefined {
    return this.sessions.get(sessionId)?.events;
  }

  // ── PTY terminal sessions ──────────────────────────────────────────────────

  createTerminalSession(opts: {
    projectPath: string;
    role: string;
    model?: string;
  }): string {
    assertNotApiProcess('ProcessManager.createTerminalSession');
    const id = randomUUID();
    const roleFile = join(opts.projectPath, '.claude', 'roles', opts.role);
    // Read content inline to avoid Windows path issues with --append-system-prompt-file
    const roleContent = existsSync(roleFile) ? readFileSync(roleFile, 'utf-8') : '';
    if (roleContent) {
      log(`terminal ${id}`, `Role persona loaded from ${roleFile} (${roleContent.length} chars)`);
    } else {
      warn(`terminal ${id}`, `Role file not found or empty: ${roleFile} — starting without role persona`);
    }

    // Every terminal session — regardless of role, and regardless of whether
    // the target project customizes its role files — can file a kanban
    // ticket. The instructions are the create-task command itself, rendered
    // from TeamAI's defaults, so the .md stays the single source of truth.
    // Rendered before anything is spawned or written: a failure here leaves
    // no half-started session behind.
    const createTaskCliPath = join(process.cwd(), 'defaults', 'create-task-cli.mjs');
    const ticketSection =
      '## Creating kanban tickets\n\n' +
      'When you file a kanban ticket, follow these instructions (the same ones `/create-task` runs):\n\n' +
      readCommandTemplate('create-task');
    const systemPrompt = roleContent ? `${roleContent}\n\n${ticketSection}` : ticketSection;

    // `--model` goes first so it can never be lost behind the (large) prompt.
    const args: string[] = [];
    if (opts.model) args.push('--model', opts.model);

    // On Windows the CLI is launched via `cmd.exe /c` (see resolvePtyTarget),
    // and cmd.exe terminates the command line at the first newline — the
    // multi-line prompt would be truncated and every argument after it
    // (including --model) silently dropped, so the session fell back to the
    // CLI's default model with a cut-off role persona. Hand the prompt over
    // as a file instead; the argv then holds no newlines or quotes.
    let promptFile: string | undefined;
    if (process.platform === 'win32') {
      promptFile = join(tmpdir(), `teamai-terminal-${id}-prompt.md`);
      writeFileSync(promptFile, systemPrompt, 'utf-8');
      args.push('--append-system-prompt-file', promptFile);
    } else {
      args.push('--append-system-prompt', systemPrompt);
    }

    const claudeBin = getToolPath('claude');
    const { file: ptyFile, args: ptyArgs } = resolvePtyTarget(claudeBin, args);
    const ptyProcess = pty.spawn(ptyFile, ptyArgs, {
      name: 'xterm-color',
      cols: 120,
      rows: 40,
      cwd: opts.projectPath,
      // TEAMAI_CREATE_TASK_CLI is what the rendered create-task command reads
      // to find the CLI (the template has no per-session path substitution),
      // without hard-coding TeamAI's install location into a file that ships
      // with every project.
      env: { ...process.env, TEAMAI_CREATE_TASK_CLI: createTaskCliPath } as Record<string, string>,
    });

    this.childRegistry.add({ pid: ptyProcess.pid, sessionId: id, kind: 'terminal' });
    this.terminalSessions.set(id, {
      id,
      ptyProcess,
      role: opts.role,
      model: opts.model,
      projectPath: opts.projectPath,
      outputBuffer: '',
    });

    ptyProcess.onData((data) => {
      const session = this.terminalSessions.get(id);
      if (session) {
        session.outputBuffer += data;
        if (session.outputBuffer.length > TERMINAL_OUTPUT_BUFFER_LIMIT) {
          session.outputBuffer = session.outputBuffer.slice(-TERMINAL_OUTPUT_BUFFER_LIMIT);
        }
      }
      this.emit('terminal-data', { sessionId: id, data });
    });

    ptyProcess.onExit(() => {
      this.childRegistry.remove(id);
      if (promptFile) {
        try { unlinkSync(promptFile); } catch { /* already gone */ }
      }
      this.terminalSessions.delete(id);
      this.emit('terminal-exit', { sessionId: id });
    });
    return id;
  }

  getTerminalOutput(sessionId: string): string {
    return this.terminalSessions.get(sessionId)?.outputBuffer ?? '';
  }

  writeToTerminal(sessionId: string, data: string): void {
    this.terminalSessions.get(sessionId)?.ptyProcess.write(data);
  }

  resizeTerminal(sessionId: string, cols: number, rows: number): void {
    this.terminalSessions.get(sessionId)?.ptyProcess.resize(cols, rows);
  }

  killTerminalSession(sessionId: string): void {
    const s = this.terminalSessions.get(sessionId);
    if (s) {
      s.ptyProcess.kill();
      this.terminalSessions.delete(sessionId);
      this.childRegistry.remove(sessionId);
    }
  }

  getTerminalSessions(): TerminalSession[] {
    return Array.from(this.terminalSessions.values());
  }
}

/**
 * Returns the container-related session options for createSession().
 * When projectRoot is provided and container mode is enabled in
 * .teamai/container.json, the session runs inside the devcontainer with
 * --dangerously-skip-permissions. On the host, --permission-mode bypassPermissions
 * tells Claude to skip interactive permission prompts.
 *
 * This is the single source of truth for container session configuration,
 * used by both the orchestrator (ticket pipelines) and standalone commands
 * (roadmap, ideation, changelog, insights, GitHub issues).
 */
export function containerSessionOpts(projectRoot: string): {
  projectRoot: string;
  permissionMode: 'bypassPermissions';
} {
  return { projectRoot, permissionMode: 'bypassPermissions' };
}

// Store on global so server.ts and Next.js server actions share the same instance
// across module contexts (Next.js loads server actions in a separate module graph).
declare global {
  var __processManager: ProcessManager | undefined;
}

export const processManager: ProcessManager =
  global.__processManager ?? (global.__processManager = new ProcessManager());
