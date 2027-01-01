import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import { ESLint } from 'eslint';
import { existsSync } from 'fs';
import { closeClaudeTrap, createClaudeTrap } from '../utils/claude-trap';

/** Launches `claude` by bare name, as ProcessManager does. */
function launch(path: string, ...args: string[]) {
  const env = { ...process.env };
  delete env.Path;
  return spawnSync('claude', args, { env: { ...env, PATH: path }, encoding: 'utf-8' });
}

describe('claude trap', () => {
  it('is the claude a bare-name spawn finds, and reports the launch', () => {
    const trap = createClaudeTrap();
    expect(launch(trap.path, '--model', 'x').status).toBe(1);
    expect(closeClaudeTrap(trap.dir)).toContain('claude --model x');
    expect(existsSync(trap.dir)).toBe(false);
  }, 60_000);

  it('answers --version probes without reporting them', () => {
    const trap = createClaudeTrap();
    expect(launch(trap.path, '--version').stdout).toContain('test-trap');
    expect(closeClaudeTrap(trap.dir)).toBeNull();
  }, 60_000);
});

describe('claude stub lint rule', () => {
  async function ruleIds(code: string): Promise<(string | null)[]> {
    const [result] = await new ESLint().lintText(code, { filePath: 'tests/unit/sample.test.ts' });
    return result.messages.map(m => m.ruleId);
  }

  it.each([
    "writeFileSync(join(dir, 'claude.cmd'), '');",
    "writeFileSync(join(dir, 'claude'), '');",
  ])('rejects a hand-written stub: %s', async (code) => {
    expect(await ruleIds(`declare const dir: string; declare function join(...p: string[]): string; declare function writeFileSync(p: string, d: string): void; ${code}`))
      .toContain('no-restricted-syntax');
  }, 60_000);

  it('allows other uses of the name', async () => {
    expect(await ruleIds("export const tool = 'claude';")).not.toContain('no-restricted-syntax');
  }, 60_000);
});
