/**
 * Which kind of container engine Docker is serving, as far as container mode is concerned.
 *
 * Container mode needs Linux containers: it runs `sh -c`, uses POSIX paths under /workspaces and a
 * devcontainer remoteUser, none of which exist in a Windows container. (macOS has no containers of its own:
 * Docker on a Mac serves Linux containers from a VM, which is supported.)
 *
 * Kept apart from container-manager so the orchestrator can ask "why is container mode unusable?" without
 * depending on the whole manager. Shared on `global` like the Docker availability cache, so every module
 * instance sees the same answer.
 */
/**
 * How long a Docker CLI query may take before the engine counts as unresponsive. A healthy but loaded Docker
 * Desktop can need 30s or more for `docker info`, so this only has to catch a hung engine.
 */
export const DOCKER_COMMAND_TIMEOUT_MS = 60_000;

/** Why container mode cannot use an engine; null when it can, or nothing is known (e.g. not running at all). */
export type DockerEngineProblem = 'windows' | 'unresponsive' | null;

declare global {
  var __dockerEngineProblem: DockerEngineProblem | undefined;
}

/** 'windows': serving Windows containers. 'unresponsive': the probe timed out. */
export function getDockerEngineProblem(): DockerEngineProblem {
  return global.__dockerEngineProblem ?? null;
}

export function setDockerEngineProblem(problem: DockerEngineProblem): void {
  global.__dockerEngineProblem = problem;
}

/** container-manager's probe cache, declared here so it can be read without depending on the manager. */
export interface DockerAvailabilityCache {
  value: boolean | null;
  checkedAt: number;
  inFlight: Promise<boolean> | null;
}

declare global {
  var __dockerAvailability: DockerAvailabilityCache | undefined;
}

/** The availability probe still waiting on Docker, if any. */
export function dockerProbeInFlight(): Promise<boolean> | null {
  return global.__dockerAvailability?.inFlight ?? null;
}

/** What to tell the user when Docker could not be used (other than the Windows-containers case). */
export function dockerUnavailableMessage(): { problem: string; remedy: string } {
  return getDockerEngineProblem() === 'unresponsive'
    ? {
        problem: `Docker did not answer within ${DOCKER_COMMAND_TIMEOUT_MS / 1000}s`,
        remedy: 'Wait for Docker Desktop to finish starting, or restart it,',
      }
    : { problem: 'Docker is not running', remedy: 'Start Docker Desktop' };
}
