import { spawn, execFile, ChildProcess } from 'child_process';
import crossSpawn from 'cross-spawn';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { EventEmitter } from 'events';
import path from 'path';
import { warn as logWarn, log } from './logger';
import { getToolPath } from './tool-checker';
import { containerGitEnvFlags } from './container-git-env';
import { getDockerEngineProblem, setDockerEngineProblem, DOCKER_COMMAND_TIMEOUT_MS, type DockerEngineProblem, type DockerAvailabilityCache } from './container-engine';
import { assertNotApiProcess } from './process-role';
import { logToOutput } from './orchestrator/helpers';

const execFileAsync = (file: string, args: string[], opts: { timeout?: number } = {}) =>
  new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(file, args, { encoding: 'utf-8', timeout: opts.timeout ?? 300_000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr })); else resolve({ stdout, stderr });
    });
  });

export type ContainerState = 'stopped' | 'starting' | 'running' | 'restarting' | 'generating' | 'validating';

export interface ValidationStep {
  name: string;
  command: string;
  status: 'pending' | 'running' | 'passed' | 'failed';
  output?: string;
  error?: string;
}

interface ContainerRecord {
  projectRoot: string;
  state: ContainerState;
  containerId: string | null;
  remoteWorkspaceFolder: string | null;
  startPromise: Promise<void> | null;
  eventWatcher: ChildProcess | null;
  validationSteps: ValidationStep[];
  validationPromise: Promise<boolean> | null;
  /** Workspace trust has been recorded in this container (see _trustWorkspaceInContainer). */
  trusted: boolean;
}

/** What the pipeline needs to know about a project's container validation. */
export interface ValidationStatus {
  /** 'unknown' = never validated (or the definition has changed since). */
  status: 'passed' | 'failed' | 'unknown';
  failedStep?: string;
  error?: string;
  validatedAt?: string;
}

export interface ContainerInfo {
  containerId: string;
  remoteWorkspaceFolder: string;
}

/**
 * The host's GitHub token, for provisioning steps that run `gh` inside the
 * container. The host's `gh` usually keeps its login in the OS keyring, which a
 * container cannot read, so a freshly built container has no GitHub login of
 * its own. Returns '' when `gh` is missing or not logged in.
 */
export async function getHostGithubToken(): Promise<string> {
  try {
    const { stdout } = await execFileAsync(getToolPath('gh'), ['auth', 'token'], { timeout: 10_000 });
    return stdout.trim();
  } catch {
    return '';
  }
}

/**
 * Environment for `devcontainer up`. A GH_TOKEN the user already exported wins;
 * otherwise the host `gh` login is forwarded so a project's devcontainer.json can
 * pass it into its lifecycle commands (e.g. via remoteEnv `${localEnv:GH_TOKEN}`).
 */
export async function devcontainerUpEnv(
  base: Record<string, string | undefined> = process.env,
): Promise<Record<string, string | undefined>> {
  if (base.GH_TOKEN || base.GITHUB_TOKEN) return base;
  const token = await getHostGithubToken();
  return token ? { ...base, GH_TOKEN: token } : base;
}

function devcontainerBin(): string {
  const custom = getToolPath('devcontainer');
  if (custom !== 'devcontainer') return custom;
  const ext = process.platform === 'win32' ? '.cmd' : '';
  const local = path.join(/* turbopackIgnore: true */ process.cwd(), 'node_modules', '.bin', `devcontainer${ext}`);
  return existsSync(local) ? local : `devcontainer${ext}`;
}


// Check if Docker is available and running.
// Positive results are cached for the process lifetime (Docker disappearing
// mid-session is rare and handled by Defect 1's container liveness check).
// Negative results expire after 60s — Docker Desktop may not have finished
// starting when the server boots (common after a machine reboot). Without
// TTL, a single failed check at startup permanently disables container mode.
// The probe is async so a slow `docker info` never blocks the shared Node
// event loop; the cache lives on `global` so every module instance shares it.
const DOCKER_AVAILABLE_NEGATIVE_TTL_MS = 60_000;

function dockerCache(): DockerAvailabilityCache {
  return global.__dockerAvailability ??= { value: null, checkedAt: 0, inFlight: null };
}

/** @internal Reset the docker-available cache (used in tests) */
export function _resetDockerAvailableCache(): void {
  const cache = dockerCache();
  cache.value = null;
  cache.checkedAt = 0;
  cache.inFlight = null;
  setDockerEngineProblem(null);
}

function probeDocker(cache: DockerAvailabilityCache): Promise<boolean> {
  const wasCachedNegative = cache.value === false;
  const self: { probe?: Promise<boolean> } = {};
  const probe = (async () => {
    let available: boolean;
    let problem: DockerEngineProblem = null;
    try {
      const { stdout } = await execFileAsync(getToolPath('docker'), ['info', '--format', '{{.OSType}}'], { timeout: DOCKER_COMMAND_TIMEOUT_MS });
      const osType = String(stdout ?? '').trim().toLowerCase();
      problem = osType === 'windows' ? 'windows' : null;
      available = problem === null;
      if (problem && getDockerEngineProblem() !== 'windows') {
        logWarn('container',
          'Docker is serving Windows containers, which container mode does not support (it needs Linux containers). ' +
          'Switch Docker Desktop to Linux containers to use container mode; running without a container.');
      }
    } catch (err) {
      available = false;
      // execFile sets `killed` when it stopped the process itself, i.e. on timeout.
      if ((err as { killed?: boolean }).killed) problem = 'unresponsive';
      // Only log on first failure to avoid spamming every 60s on retry
      if (!wasCachedNegative) logWarn('container', 'docker info check failed', err);
    }
    // A reset while the probe was running orphans it — don't repopulate the cache.
    if (cache.inFlight === self.probe) {
      setDockerEngineProblem(problem);
      cache.value = available;
      cache.checkedAt = available ? 0 : Date.now();
      if (available && wasCachedNegative) log('container', 'Docker is now available — container mode re-enabled');
    }
    return available;
  })().finally(() => {
    if (cache.inFlight === self.probe) cache.inFlight = null;
  });
  self.probe = probe;
  cache.inFlight = probe;
  return probe;
}

/** Whether Docker is available. Never rejects; concurrent callers share one probe. */
export async function checkDockerAvailable(opts: { force?: boolean } = {}): Promise<boolean> {
  const cache = dockerCache();
  if (!opts.force) {
    if (cache.value === true) return true;
    if (cache.value === false && (Date.now() - cache.checkedAt) < DOCKER_AVAILABLE_NEGATIVE_TTL_MS) return false;
  }
  return cache.inFlight ?? probeDocker(cache);
}

/**
 * Synchronous view of the availability cache. Returns false while nothing is
 * cached and starts a background probe (when empty, or negative and expired) so
 * a later call sees the result.
 */
export function getCachedDockerAvailable(): boolean {
  const cache = dockerCache();
  if (cache.value === true) return true;
  if (cache.value === false && (Date.now() - cache.checkedAt) < DOCKER_AVAILABLE_NEGATIVE_TTL_MS) return false;
  void checkDockerAvailable();
  return false;
}

export function readContainerConfig(projectRoot: string): { enabled: boolean; explicit: boolean } {
  const cfgPath = path.join(projectRoot, '.teamai', 'container.json');
  if (existsSync(cfgPath)) {
    try { return { ...JSON.parse(readFileSync(cfgPath, 'utf-8')), explicit: true }; } catch (err) { logWarn('container', 'Failed to parse container config, using defaults', err); }
  }
  // Default: auto-enable when Docker is available, opt-out otherwise
  return { enabled: getCachedDockerAvailable(), explicit: false };
}

/**
 * Read the remoteUser from a project's .devcontainer/devcontainer.json.
 * Falls back to 'node' if the file doesn't exist or parsing fails.
 */
export function readContainerRemoteUser(projectRoot: string): string {
  const devCfgPath = path.join(projectRoot, '.devcontainer', 'devcontainer.json');
  if (existsSync(devCfgPath)) {
    try {
      const cfg = JSON.parse(readFileSync(devCfgPath, 'utf-8'));
      if (cfg.remoteUser) return cfg.remoteUser;
    } catch (err) { logWarn('container', 'Failed to parse devcontainer.json', err); }
  }
  return 'node';
}

// Translate a host absolute path into the equivalent path inside the container.
// hostProjectRoot (host) maps to containerWorkspace (container).
export function hostToContainerPath(
  hostPath: string,
  hostProjectRoot: string,
  containerWorkspace: string,
): string {
  // Normalize Windows paths to POSIX before computing relative path
  const normalize = (p: string) => p.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '');
  const rel = path.posix.relative(normalize(hostProjectRoot), normalize(hostPath));
  return `${containerWorkspace}/${rel}`;
}

export class ContainerManager extends EventEmitter {
  private records = new Map<string, ContainerRecord>();

  /**
   * When true, ensureContainer() only hands out a container whose current
   * setup has passed validation (running it first if needed) and throws
   * ContainerValidationError otherwise. Off by default so the lifecycle can be
   * exercised in isolation; the shared singleton turns it on.
   */
  constructor(private readonly options: { enforceValidation?: boolean } = {}) {
    super();
  }

  private _newRecord(projectRoot: string, state: ContainerState): ContainerRecord {
    return {
      projectRoot, state,
      containerId: null, remoteWorkspaceFolder: null,
      startPromise: null, eventWatcher: null,
      validationSteps: [], validationPromise: null,
      trusted: false,
    };
  }

  async ensureContainer(projectRoot: string, logFile?: string): Promise<ContainerInfo> {
    assertNotApiProcess('ContainerManager.ensureContainer');
    const info = await this._ensureRunning(projectRoot, logFile);
    if (this.options.enforceValidation) await this._requireValid(projectRoot, info);
    return info;
  }

  private async _ensureRunning(projectRoot: string, logFile?: string): Promise<ContainerInfo> {
    let record = this.records.get(projectRoot);

    if (!record || record.state === 'stopped') {
      // Register the record (with its startPromise) before the first await so
      // concurrent callers join it instead of starting a second scan/devcontainer up.
      record = this._newRecord(projectRoot, 'starting');
      this.records.set(projectRoot, record);
      record.startPromise = this._scanAndStart(record, logFile);
    }

    if (record.state === 'starting' || record.state === 'restarting') {
      await record.startPromise;
    }

    if (record.state !== 'running' || !record.containerId || !record.remoteWorkspaceFolder) {
      throw new Error(`Container for ${projectRoot} is not available (state: ${record.state})`);
    }

    // A container reached without going through _doStart (adopted from a Docker
    // scan after a server restart, or by getRunningContainer) has not had its
    // workspace trusted by us, and a start whose trust write failed never set
    // the flag. Record trust now; a failure throws and leaves the flag unset,
    // so every later call retries instead of handing out an untrusted container.
    if (!record.trusted) {
      await this._trustWorkspaceInContainer(record.containerId, record.projectRoot, record.remoteWorkspaceFolder, logFile);
      record.trusted = true;
    }

    return { containerId: record.containerId, remoteWorkspaceFolder: record.remoteWorkspaceFolder };
  }

  /**
   * Before running devcontainer up, check if the container is already running
   * (e.g. after a server restart that cleared the in-memory record) and adopt it.
   */
  private async _scanAndStart(record: ContainerRecord, logFile?: string): Promise<void> {
    const existing = await this._findRunningContainer(record.projectRoot);
    if (existing) {
      record.containerId = existing.containerId;
      record.remoteWorkspaceFolder = existing.remoteWorkspaceFolder;
      record.state = 'running';
      record.startPromise = null;
      this._watchEvents(record);
      return;
    }
    this._emit(record, 'starting');
    await this._doStart(record, logFile);
  }

  async getState(projectRoot: string): Promise<ContainerState> {
    const existing = this.records.get(projectRoot);
    if (existing) return existing.state;
    // No in-memory record — check Docker directly for an existing devcontainer
    try {
      // Normalize Windows drive letter to lowercase — Docker stores it lowercase
      // (e.g. cookie has "C:\..." but devcontainer label is "c:\...")
      const normalized = projectRoot.replace(/^([A-Z]):/, (_, d) => `${d.toLowerCase()}:`);
      const label = `devcontainer.local_folder=${normalized}`;
      // Use execFile to bypass shell quoting (backslashes in Windows paths break a shell-based exec)
      const out = (await execFileAsync(getToolPath('docker'), [
        'ps', '-a',
        '--filter', `label=${label}`,
        '--format', '{{.Status}}',
      ], { timeout: DOCKER_COMMAND_TIMEOUT_MS })).stdout.trim();
      if (out.includes('Up')) return 'running';   // container is up
      // Any other output (Exited, Created, etc.) means it's not running — treat as stoppable
      if (out) return 'stopped';
    } catch (err) { logWarn('container', 'Docker status check failed', err); }
    return 'stopped';
  }

  // Find a running devcontainer via Docker labels — used as fallback
  // when the in-memory record was lost (e.g. after a server restart).
  private async _findRunningContainer(projectRoot: string): Promise<ContainerInfo | null> {
    try {
      const normalized = projectRoot.replace(/^([A-Z]):/, (_, d) => `${d.toLowerCase()}:`);
      const label = `devcontainer.local_folder=${normalized}`;
      const containerId = (await execFileAsync(getToolPath('docker'), [
        'ps', '--filter', `label=${label}`, '--format', '{{.ID}}',
      ], { timeout: DOCKER_COMMAND_TIMEOUT_MS })).stdout.trim();
      if (!containerId) return null;

      const mountsJson = (await execFileAsync(getToolPath('docker'), [
        'inspect', containerId, '--format', '{{json .Mounts}}',
      ], { timeout: DOCKER_COMMAND_TIMEOUT_MS })).stdout.trim();
      const mounts: Array<{ Source: string; Destination: string }> = JSON.parse(mountsJson);

      const normalizedRoot = projectRoot.replace(/\\/g, '/').toLowerCase();
      const workspaceMount = mounts.find(m =>
        m.Source.replace(/\\/g, '/').toLowerCase() === normalizedRoot
      );
      if (!workspaceMount) return null;

      return { containerId, remoteWorkspaceFolder: workspaceMount.Destination };
    } catch { return null; }
  }

  // Returns the running container info — for use in orchestrator git commands.
  // Falls back to a Docker label scan when the in-memory record is absent (e.g. server restart).
  // Before trusting a cached 'running' record, performs a cheap liveness check to detect
  // containers that died without the event watcher noticing (e.g. Docker Desktop restart, OOM).
  async getRunningContainer(projectRoot: string): Promise<ContainerInfo | null> {
    const r = this.records.get(projectRoot);
    if (r?.state === 'running' && r.containerId && r.remoteWorkspaceFolder) {
      const { containerId, remoteWorkspaceFolder } = r;
      // Liveness check: verify the container is actually still running.
      // docker inspect is a cheap local call (sub-100ms) — well worth avoiding
      // the misdiagnosis of infra failures as git problems downstream.
      if (await this._isContainerAlive(containerId)) {
        return { containerId, remoteWorkspaceFolder };
      }
      // The check awaited Docker: only act on the record we checked, and only if
      // nothing replaced it or restarted its container in the meantime.
      if (this.records.get(projectRoot) === r && r.containerId === containerId) {
        // Container died without the event watcher catching it — transition to stopped
        // and fall through to the scan below. ensureContainer() will handle the restart.
        log('container', `Container for ${projectRoot} is not actually running (stale record) — marking stopped`);
        r.state = 'stopped';
        r.containerId = null;
        r.remoteWorkspaceFolder = null;
        r.eventWatcher?.kill();
        r.eventWatcher = null;
        this._emit(r, 'stopped');
      }
    }
    const info = await this._findRunningContainer(projectRoot);
    if (info) {
      // Populate the record so subsequent calls skip the Docker scan — but never
      // overwrite a record created while the scan ran (e.g. by ensureContainer).
      const current = this.records.get(projectRoot);
      if (!current || current.state === 'stopped') {
        const record = this._newRecord(projectRoot, 'running');
        record.containerId = info.containerId;
        record.remoteWorkspaceFolder = info.remoteWorkspaceFolder;
        this.records.set(projectRoot, record);
      }
    }
    return info;
  }

  /** Check whether a container is actually running via docker inspect. */
  private async _isContainerAlive(containerId: string): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync(getToolPath('docker'), [
        'inspect', '--format', '{{.State.Running}}', containerId,
      ], { timeout: DOCKER_COMMAND_TIMEOUT_MS });
      return stdout.trim() === 'true';
    } catch {
      return false;
    }
  }

  private async _doStart(record: ContainerRecord, logFile?: string): Promise<void> {
    // Credential mounts (claude, gitconfig, ssh) are declared in devcontainer.json.
    // postCreateCommand installs claude, playwright-mcp, and gh CLI.
    const args = [
      'up',
      '--workspace-folder', record.projectRoot,
      '--log-format', 'json',
    ];

    try {
      const { containerId, remoteWorkspaceFolder } = await this._spawnDevcontainerUp(args, record.projectRoot, logFile);
      record.containerId = containerId;
      record.remoteWorkspaceFolder = remoteWorkspaceFolder;
      log('container', `Started — id=${containerId} workspace=${remoteWorkspaceFolder}`);
      await this._logContainerClaudeVersion(containerId, record.projectRoot, logFile);
      // The record stays in its starting/restarting state until trust is recorded,
      // so concurrent callers keep waiting on startPromise instead of seeing an
      // untrusted 'running' container.
      await this._trustWorkspaceInContainer(containerId, record.projectRoot, remoteWorkspaceFolder, logFile);
      record.trusted = true;
      record.state = 'running';
      record.startPromise = null;
      this._emit(record, 'running');
      this._watchEvents(record);
    } catch (err) {
      record.state = 'stopped';
      record.containerId = null;
      record.remoteWorkspaceFolder = null;
      record.startPromise = null;
      this._emit(record, 'stopped');
      throw err;
    }
  }

  /**
   * Log the container's actual claude-code version once it comes up.
   *
   * Container-mode sessions hardcode `"claude"` for `docker exec` (see
   * createSession's container branch in process-manager.ts) rather than
   * resolving through getToolPath()/tools.json — the host's tool-path config
   * has no bearing on what's inside the container at all. claude-code there
   * is whatever the project's own postCreateCommand installed once, at
   * container creation (see .devcontainer/postCreate.sh), and can silently
   * go stale as new models ship, later surfacing only as a confusing
   * "does not support this model" failure deep in a task's session log (see
   * the matching detection in ProcessManager._appendToLog). Surfacing the
   * version here, at container start, gives a chance to notice it's stale
   * before a task fails on it.
   *
   * Best-effort: never throws, never blocks/fails container startup.
   */
  private async _logContainerClaudeVersion(containerId: string, projectRoot: string, logFile?: string): Promise<void> {
    try {
      const version = (await execFileAsync(getToolPath('docker'), [
        'exec', containerId, 'claude', '--version',
      ], { timeout: DOCKER_COMMAND_TIMEOUT_MS })).stdout.trim();
      const message = `◆ Container claude-code: ${version}\n`;
      if (logFile) logToOutput(path.dirname(logFile), message);
      this.emit('container-log', { projectRoot, message: message.trim() });
    } catch (err) {
      const message = '⚠ Could not determine the container\'s claude-code version (docker exec failed)\n';
      if (logFile) logToOutput(path.dirname(logFile), message);
      logWarn('container', `Failed to check claude-code version in container ${containerId}`, err);
    }
  }

  /**
   * Pre-accept Claude Code's workspace-trust dialog inside the container.
   *
   * Agent sessions run non-interactively, so nobody can answer the trust
   * dialog. Without a recorded acceptance, Claude Code ignores the project's
   * `permissions.allow` entries from `.claude/settings.local.json` ("Ignoring N
   * permissions.allow entries … this workspace has not been trusted") and every
   * session silently loses its allowlist. Trust is inherited by subdirectories,
   * so marking the remote workspace folder covers the task worktrees under it.
   * `~/.claude.json` lives in the container's own home (only `~/.claude` is
   * bind-mounted), so this never touches the host's configuration.
   * The write runs as the devcontainer's remoteUser, the user agent sessions run
   * as: a plain `docker exec` runs as the image's default user (often root) and
   * would trust a home directory no session ever reads.
   *
   * Not best-effort: a container whose workspace cannot be trusted would run
   * every session without its allowlist, so a failure here fails container
   * startup (the caller's catch marks the container stopped and rethrows). A
   * missing `~/.claude.json` is created; an unreadable or invalid one is an
   * error, never silently overwritten.
   */
  private async _trustWorkspaceInContainer(containerId: string, projectRoot: string, workspaceFolder: string, logFile?: string): Promise<void> {
    const script =
      'const fs=require("fs"),p=require("os").homedir()+"/.claude.json";' +
      'let j={};' +
      'try{j=JSON.parse(fs.readFileSync(p,"utf8"))}catch(e){if(e.code!=="ENOENT")throw e}' +
      'if(!j.projects||typeof j.projects!=="object")j.projects={};' +
      'const w=process.argv[1];j.projects[w]=Object.assign({},j.projects[w],{hasTrustDialogAccepted:true});' +
      'fs.writeFileSync(p,JSON.stringify(j,null,2))';
    try {
      await execFileAsync(getToolPath('docker'), [
        'exec', '-u', readContainerRemoteUser(projectRoot), containerId, 'node', '-e', script, workspaceFolder,
      ], { timeout: DOCKER_COMMAND_TIMEOUT_MS });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const message = `✗ Could not record workspace trust for ${workspaceFolder} in the container: ${detail}\n`;
      if (logFile) logToOutput(path.dirname(logFile), message);
      throw new Error(`Failed to record workspace trust for ${workspaceFolder} in container ${containerId}: ${detail}`, { cause: err });
    }
  }

  private async _spawnDevcontainerUp(args: string[], projectRoot: string, logFile?: string): Promise<ContainerInfo> {
    const env = await devcontainerUpEnv();
    return new Promise((resolve, reject) => {
      // cross-spawn, not child_process.spawn: on Windows the devcontainer CLI
      // is a .cmd shim, which Node (>=18.20/20.12/21.7, CVE-2024-27980) refuses
      // to spawn directly — it throws `spawn EINVAL`. cross-spawn routes .cmd/.bat
      // through cmd.exe with proper metacharacter escaping; on other platforms it
      // behaves identically to child_process.spawn.
      const proc = crossSpawn(devcontainerBin(), args, { stdio: ['ignore', 'pipe', 'pipe'], env: env as NodeJS.ProcessEnv });
      let stdout = '';
      let stderr = '';

      // Parse devcontainer JSON log lines in real-time to stream progress
      const specPath = logFile ? path.dirname(logFile) : undefined;
      const writeToLog = (msg: string) => {
        if (!specPath) return;
        logToOutput(specPath, msg);
      };

      proc.stdout?.on('data', (d: Buffer) => {
        const chunk = d.toString();
        stdout += chunk;
        // Each line is a JSON log entry — extract meaningful progress
        for (const line of chunk.split('\n').filter(Boolean)) {
          try {
            const entry = JSON.parse(line);
            if (entry.message) {
              const formatted = `◆ ${entry.message}\n`.replace(/\n/g, '\r\n');
              writeToLog(formatted);
              this.emit('container-log', { projectRoot, message: entry.message });
            }
          } catch {
            // Not JSON — skip
          }
        }
      });

      proc.stderr?.on('data', (d: Buffer) => {
        const chunk = d.toString();
        stderr += chunk;
        // Forward docker pull/progress lines to the log and WebSocket in real-time
        for (const line of chunk.split('\n').filter(Boolean)) {
          const message = line.replace(/\r/g, '').trim();
          if (message) {
            const formatted = `  ${message}\n`.replace(/\n/g, '\r\n');
            writeToLog(formatted);
            this.emit('container-log', { projectRoot, message });
          }
        }
      });
      proc.on('error', err => reject(new Error(`devcontainer not found: ${err.message}`)));
      proc.on('exit', code => {
        if (code !== 0) return reject(new Error(`devcontainer up failed (exit ${code}):\n${stderr}`));
        // With --log-format json each line is a JSON object; find the result line (has "outcome")
        const resultLine = stdout.trim().split('\n')
          .map(l => { try { return JSON.parse(l); } catch { return null; } })
          .find(o => o && 'outcome' in o);
        if (!resultLine) return reject(new Error(`No result JSON in devcontainer output:\n${stdout}`));
        if (resultLine.outcome !== 'success') {
          return reject(new Error(`devcontainer up outcome: ${resultLine.outcome}\n${stderr}`));
        }
        writeToLog('✓ Devcontainer ready\r\n');
        this.emit('container-log', { projectRoot, message: 'Devcontainer ready' });
        resolve({ containerId: resultLine.containerId, remoteWorkspaceFolder: resultLine.remoteWorkspaceFolder });
      });
    });
  }

  private _watchEvents(record: ContainerRecord): void {
    const watcher = spawn(getToolPath('docker'), [
      'events',
      '--filter', `container=${record.containerId}`,
      '--filter', 'event=die',
      '--format', '{{.Action}}',
    ]);
    record.eventWatcher = watcher;
    watcher.stdout?.on('data', () => this._onContainerDied(record));
    watcher.on('exit', () => {
      if (record.state === 'running') this._onContainerDied(record);
    });
    watcher.on('error', () => {
      if (record.state === 'running') this._onContainerDied(record);
    });
  }

  private _onContainerDied(record: ContainerRecord): void {
    if (record.state !== 'running') return; // single-restart guard

    log('container', `Container for ${record.projectRoot} died — attempting one restart`);
    record.state = 'restarting';
    record.containerId = null;
    record.remoteWorkspaceFolder = null;
    record.eventWatcher?.kill();
    record.eventWatcher = null;
    this._emit(record, 'restarting');

    record.startPromise = this._doStart(record).catch(() => {
      // _doStart sets state = 'stopped' on failure
    });
  }

  // ── Bootstrap & Validation ─────────────────────────────────────────────────

  /**
   * Bootstrap a container for a project: generate devcontainer.json if missing,
   * start the container, and validate it by building + testing the project inside.
   * Called asynchronously from saveContainerConfig when the user enables containers.
   */
  async bootstrapContainer(projectRoot: string): Promise<void> {
    const { analyzeProject, generateDevcontainer } = await import('./devcontainer-generator');

    // ── Step 1: Generate devcontainer.json if missing ────────────────────
    const devCfgPath = path.join(projectRoot, '.devcontainer', 'devcontainer.json');
    if (!existsSync(devCfgPath)) {
      // Emit state directly (no record needed — ensureContainer creates one later)
      this.emit('container-state', { projectRoot, state: 'generating' });

      try {
        const info = analyzeProject(projectRoot);
        this._emitLog(projectRoot, `Detected project type: ${info.type}${info.packageManager ? ` (${info.packageManager})` : ''}`);
        this._emitLog(projectRoot, `Build commands from docs: install="${info.installCommand}" build="${info.buildCommand}" test="${info.testCommand}"`);

        const devCfgDir = path.join(projectRoot, '.devcontainer');
        if (!existsSync(devCfgDir)) mkdirSync(devCfgDir, { recursive: true });
        writeFileSync(devCfgPath, generateDevcontainer(projectRoot, info));
        log('container', `Generated devcontainer.json for ${projectRoot} (type=${info.type})`);
        this._emitLog(projectRoot, `Generated .devcontainer/devcontainer.json for ${info.type} project`);
      } catch (err) {
        logWarn('container', 'Failed to generate devcontainer.json', err);
        this.emit('container-state', { projectRoot, state: 'stopped' });
        return;
      }
    }

    // ── Step 2: Start the container ──────────────────────────────────────
    try {
      await this.ensureContainer(projectRoot);
    } catch (err) {
      logWarn('container', 'Container startup failed during bootstrap', err);
      return;
    }

    // ── Step 3: Validate ─────────────────────────────────────────────────
    // With enforcement on, ensureContainer() above already validated (and threw
    // on failure), so this only covers the non-enforcing configuration.
    if (!this.options.enforceValidation) await this.validateContainer(projectRoot);
  }

  /**
   * Validate a running container by executing agent-tooling, native-module,
   * install, build, and test checks inside it via docker exec. Progress streams
   * via container-log events and the result is persisted (see
   * container-validation.ts); with enforcement on, a failure blocks the
   * pipeline from using the container until it is fixed.
   */
  async validateContainer(projectRoot: string): Promise<boolean> {
    const record = this.records.get(projectRoot);
    if (!record || !record.containerId) {
      logWarn('container', 'Cannot validate — container not running');
      return false;
    }
    // One validation at a time per project: concurrent callers share the result.
    if (record.validationPromise) return record.validationPromise;
    record.validationPromise = this._runValidation(record).finally(() => { record.validationPromise = null; });
    return record.validationPromise;
  }

  /** Re-run validation on demand (Settings → Container → Re-validate). */
  async revalidate(projectRoot: string): Promise<boolean> {
    await this._ensureRunning(projectRoot);
    return this.validateContainer(projectRoot);
  }

  /** The last persisted validation result for a project, without touching Docker. */
  async getValidationStatus(projectRoot: string): Promise<ValidationStatus> {
    const { readValidationRecord } = await import('./container-validation');
    const saved = readValidationRecord(projectRoot);
    if (!saved) return { status: 'unknown' };
    return { status: saved.status, failedStep: saved.failedStep, error: saved.error, validatedAt: saved.validatedAt };
  }

  /**
   * Throw ContainerValidationError unless the container's current setup has
   * passed validation — running validation first when it has not been done for
   * this exact devcontainer definition, lockfile and container (or last failed).
   */
  private async _requireValid(projectRoot: string, info: ContainerInfo): Promise<void> {
    const validation = await import('./container-validation');
    const record = this.records.get(projectRoot);
    if (record?.validationPromise) await record.validationPromise;

    const projectDir = validation.findProjectDir(projectRoot);
    const steps = await this._buildValidationSteps(projectRoot, projectDir);
    const fingerprint = validation.computeFingerprint(projectRoot, projectDir, info.containerId, steps.map(s => s.command));
    const saved = validation.readValidationRecord(projectRoot);
    if (saved?.status === 'passed' && saved.fingerprint === fingerprint) return;

    const passed = await this.validateContainer(projectRoot);
    if (passed) return;
    const failure = validation.readValidationRecord(projectRoot);
    throw new validation.ContainerValidationError(
      validation.describeFailure(failure ?? {}),
      failure?.failedStep,
    );
  }

  private async _buildValidationSteps(projectRoot: string, projectDir: string): Promise<ValidationStep[]> {
    const { nativeModulesCheckCommand } = await import('./container-validation');
    const info = await this._getValidationCommands(projectRoot, projectDir);
    const steps: ValidationStep[] = [
      { name: 'Agent tooling', command: 'claude --version && gh --version && git --version', status: 'pending' },
    ];
    // Before install on purpose: agents run builds and tests against the tree as
    // it is and never run install themselves.
    if (info.type === 'node') {
      steps.push({ name: 'Native modules', command: nativeModulesCheckCommand(), status: 'pending' });
    }
    steps.push(
      { name: 'Install dependencies', command: info.installCommand, status: 'pending' },
      { name: 'Build', command: info.buildCommand, status: 'pending' },
      { name: 'Tests', command: info.testCommand, status: 'pending' },
    );
    return steps;
  }

  private async _runValidation(record: ContainerRecord): Promise<boolean> {
    const projectRoot = record.projectRoot;
    const validation = await import('./container-validation');

    record.state = 'validating';
    this._emit(record, 'validating');
    this._emitLog(projectRoot, 'Validating container — running build and tests…');

    const projectDir = validation.findProjectDir(projectRoot);
    if (projectDir) this._emitLog(projectRoot, `Project found in ./${projectDir}`);
    const steps = await this._buildValidationSteps(projectRoot, projectDir);
    record.validationSteps = steps;
    const fingerprint = validation.computeFingerprint(projectRoot, projectDir, record.containerId!, steps.map(s => s.command));
    const workdir = projectDir ? `${record.remoteWorkspaceFolder}/${projectDir}` : record.remoteWorkspaceFolder!;

    let failed: ValidationStep | null = null;
    for (const step of steps) {
      step.status = 'running';
      this._emitValidation(projectRoot, step);
      this._emitLog(projectRoot, `  ▶ ${step.name}…`);

      try {
        const { stdout } = await execFileAsync(getToolPath('docker'), [
          // As the devcontainer's remoteUser, like agent sessions: running as root
          // leaves root-owned files in node_modules/build output that the real user
          // (and the next install) then cannot touch.
          'exec', '-i', '-u', readContainerRemoteUser(projectRoot), ...containerGitEnvFlags(), '-w', workdir, record.containerId!, 'sh', '-c', step.command,
        ], { timeout: validation.validationStepTimeoutMs(projectRoot, step.name) });
        step.status = 'passed';
        step.output = stdout.slice(-2000); // keep last 2KB for display
        this._emitValidation(projectRoot, step);
        this._emitLog(projectRoot, `  ✓ ${step.name} passed`);
      } catch (err: unknown) {
        const execErr = err as { stderr?: string; stdout?: string; message?: string; killed?: boolean };
        step.status = 'failed';
        step.error = execErr.stderr || execErr.stdout || execErr.message || String(err);
        if (execErr.killed) {
          // The output tail alone reads like a mid-run crash; say what happened.
          const minutes = Math.round(validation.validationStepTimeoutMs(projectRoot, step.name) / 60_000);
          // At the end: failure reports keep only the tail of the error.
          step.error = `${step.error}\n\n${step.name} was stopped after the ${minutes}-minute limit. Raise it with containerValidationTimeoutMinutes in .teamai/pipeline.json if the step is legitimately slower.`;
        }
        step.output = execErr.stdout?.slice(-2000) || '';
        this._emitValidation(projectRoot, step);
        this._emitLog(projectRoot, `  ✗ ${step.name} FAILED`);
        failed = step;
        break; // stop on first failure
      }
    }

    validation.writeValidationRecord(projectRoot, {
      status: failed ? 'failed' : 'passed',
      fingerprint,
      validatedAt: new Date().toISOString(),
      failedStep: failed?.name,
      error: failed?.error?.slice(-2000),
    });

    record.state = 'running'; // the container itself is up either way
    this._emit(record, 'running');
    if (!failed) {
      this._emitLog(projectRoot, '✓ Container validation complete — all steps passed');
      return true;
    }
    this._emitLog(projectRoot, this.options.enforceValidation
      ? `✗ Container validation failed at "${failed.name}" — agents will not run in this container until it passes. Fix .devcontainer/devcontainer.json (or the project setup), then Re-validate.`
      : '✗ Container validation failed — check the logs above for details. The container is running and can be used, but you may need to adjust .devcontainer/devcontainer.json.');
    return false;
  }

  /** Get validation state for the UI to display */
  getValidationSteps(projectRoot: string): ValidationStep[] {
    return this.records.get(projectRoot)?.validationSteps ?? [];
  }

  private async _getValidationCommands(
    projectRoot: string,
    projectDir: string,
  ): Promise<{ type: string; installCommand: string; buildCommand: string; testCommand: string }> {
    try {
      const { analyzeProject } = await import('./devcontainer-generator');
      const info = analyzeProject(path.join(projectRoot, projectDir));
      return {
        type: info.type,
        installCommand: info.installCommand,
        buildCommand: info.buildCommand,
        testCommand: info.testCommand,
      };
    } catch {
      return {
        type: 'node',
        installCommand: 'npm install',
        buildCommand: 'npm run build',
        testCommand: 'npm test',
      };
    }
  }

  /** Emit a log line to the container-log channel */
  private _emitLog(projectRoot: string, message: string): void {
    this.emit('container-log', { projectRoot, message });
  }

  /** Emit a validation step update */
  private _emitValidation(projectRoot: string, step: ValidationStep): void {
    this.emit('container-validation', { projectRoot, step });
  }

  private _emit(record: ContainerRecord, state: ContainerState): void {
    this.emit('container-state', { projectRoot: record.projectRoot, state });
  }
}

declare global {
  var __containerManager: ContainerManager | undefined;
}

export const containerManager: ContainerManager =
  global.__containerManager ?? (global.__containerManager = new ContainerManager({ enforceValidation: true }));
