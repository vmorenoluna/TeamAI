// @vitest-environment node

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { CONTAINER_GIT_ENV, containerGitEnvFlags } from '@/lib/container-git-env';

describe('container git settings', () => {
  it('are read by git as configuration', () => {
    const value = execFileSync('git', ['config', '--get', 'core.trustctime'], {
      cwd: tmpdir(), encoding: 'utf-8', env: { ...process.env, ...CONTAINER_GIT_ENV },
    });
    expect(value.trim()).toBe('false');
  });

  it('are passed to docker exec as -e pairs', () => {
    expect(containerGitEnvFlags()).toEqual([
      '-e', 'GIT_CONFIG_COUNT=1',
      '-e', 'GIT_CONFIG_KEY_0=core.trustctime',
      '-e', 'GIT_CONFIG_VALUE_0=false',
    ]);
  });
});
