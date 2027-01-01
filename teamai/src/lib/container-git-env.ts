/**
 * Git settings for every command run inside a dev container, passed as environment variables so
 * nothing is written to the repository's or the user's git config (the latter is bind-mounted
 * from the host).
 *
 * `core.trustctime=false`: on a Windows host the project reaches the container over a 9p share,
 * where a file's ctime can change after git has written it. Git then takes its own freshly written
 * file for a local edit, and a rebase stops with "Your local changes to the following files would
 * be overwritten by merge". mtime and size are still compared.
 */
export const CONTAINER_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.trustctime',
  GIT_CONFIG_VALUE_0: 'false',
};

/** `docker exec` arguments that set CONTAINER_GIT_ENV. */
export function containerGitEnvFlags(): string[] {
  return Object.entries(CONTAINER_GIT_ENV).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
}
