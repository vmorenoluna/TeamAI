import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';

import { EventEmitter } from 'events';
const created: string[] = [];
const emitters = new Map<string, EventEmitter>();
vi.mock('../../src/lib/process-manager', () => ({
  processManager: {
    createSession: vi.fn(async () => 'sess-' + created.length),
    sendMessage: vi.fn((_id: string, msg: string) => { created.push(msg); }),
    killSession: vi.fn(),
    getSessionEmitter: vi.fn((id: string) => {
      if (!emitters.has(id)) emitters.set(id, new EventEmitter());
      return emitters.get(id);
    }),
  },
}));
vi.mock('../../src/lib/command-templates', () => ({
  renderCommand: (_name: string, args: string) => args,
}));

import {
  writeScopeReport, listPendingScopeReports, readScopeRejections, runScopeArbitration,
  integrateHeldSubtasks, writeScopeBudgetFailReport, scopeReportPath,
  describePlannerVerdicts, formatScopeBudgetExhaustedLine,
  type ScopeArbitrationDeps, type ScopeReport, type ScopeExhausted,
} from '../../src/lib/orchestrator/scope-arbitration';
import { RateLimitError } from '../../src/lib/orchestrator/rate-limit';
import { SessionExitedError, SessionKilledError } from '../../src/lib/orchestrator/errors';
import { processManager } from '../../src/lib/process-manager';
import { writeCompletionSummary } from '../../src/lib/orchestrator/qa-feedback';
import type { TaskPipeline } from '../../src/lib/orchestrator/types';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();

let root: string;
let repo: string;
let spec: string;
let verdictsToWrite: unknown;
let sessions: number;

function commitFile(rel: string, content: string, msg = 'c') {
  mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  writeFileSync(path.join(repo, rel), content);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', msg);
}

function plan(subtasks: unknown[]) {
  writeFileSync(path.join(spec, 'plan.json'), JSON.stringify({ subtasks }, null, 2));
}
const st = (id: number, files: string[], extra: Record<string, unknown> = {}) =>
  ({ id, title: 't' + id, description: '', files, acceptance_criteria: [], ...extra });

function makePipeline(): TaskPipeline {
  return { taskId: 't', specPath: spec, worktreePath: repo, branch: 'feat' } as unknown as TaskPipeline;
}

let completed: number[];
function makeDeps(): ScopeArbitrationDeps {
  return {
    projectRoot: repo,
    sessionOpts: (role, cwd, taskId) => ({ taskId, role, cwd }),
    waitForCompletion: async () => {
      sessions++;
      if (verdictsToWrite !== undefined) {
        const v = typeof verdictsToWrite === 'function' ? (verdictsToWrite as () => unknown)() : verdictsToWrite;
        if (v !== null) writeFileSync(path.join(spec, 'scope_verdicts.json'), JSON.stringify(v));
      }
      // The planner's own plan.json edits must be ignored
      writeFileSync(path.join(spec, 'plan.json'), JSON.stringify({ subtasks: [] }));
    },
    toAgentPath: async p => p,
    planWriteLock: { current: Promise.resolve() },
    savePipelineState: vi.fn(),
    execGit: async (args, cwd) => { execFileSync('git', args, { cwd, stdio: 'pipe' }); },
    execGitCapture: async (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }),
    tryCherryPickWithRecovery: async (_p, _l, ref) => {
      try { git(repo, 'cherry-pick', `feat..${ref}`); return true; } catch { return false; }
    },
    verifySubtaskDeliverables: async () => 'ok',
    filesAlreadyChangedOnBranch: async () => false,
    completeSubtask: async (_p, s, _c, _pre, ids) => { ids.push(s.id); completed.push(s.id); return true; },
  };
}

/** Files in the temp repo may be checked out with CRLF (core.autocrlf); compare LF-normalised. */
const readRepoFile = (name: string) => readFileSync(path.join(repo, name), 'utf-8').split(String.fromCharCode(13, 10)).join(String.fromCharCode(10));
const log = () => readFileSync(path.join(spec, 'output.log'), 'utf-8');
const cfg = { maxScopeStall: 2, maxScopeReplans: 6 };

beforeEach(() => {
  created.length = 0; emitters.clear(); vi.mocked(processManager.killSession).mockClear(); sessions = 0; completed = []; verdictsToWrite = undefined;
  root = mkdtempSync(path.join(os.tmpdir(), 'scope-arb-'));
  repo = path.join(root, 'repo'); spec = path.join(root, 'spec');
  mkdirSync(repo); mkdirSync(spec);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@t'); git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'commit.gpgsign', 'false');
  commitFile('a.ts', 'a\n'); commitFile('b.ts', 'b\n'); commitFile('x.md', 'x\n');
  git(repo, 'checkout', '-q', '-b', 'feat');
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** Subtask branch off feat editing the given files; returns session head. */
function heldBranch(name: string, edits: Record<string, string | Buffer>): string {
  git(repo, 'checkout', '-q', '-b', name, 'feat');
  for (const [f, c] of Object.entries(edits)) writeFileSync(path.join(repo, f), c);
  git(repo, 'add', '-A'); git(repo, 'commit', '-m', 'work');
  const head = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'feat');
  return head;
}

async function report(id: number, over: Partial<Omit<ScopeReport, 'unlisted'>> & { unlisted: string[] }): Promise<ScopeReport> {
  const base = git(repo, 'rev-parse', 'feat');
  return writeScopeReport(makeDeps(), {
    specPath: spec, cwd: repo, subtaskId: id, base,
    sessionHead: over.session_head ?? git(repo, 'rev-parse', 'feat'), heldRef: over.held_ref ?? null,
    declaredFiles: over.declared_files ?? ['a.ts'], unlistedPaths: over.unlisted,
  });
}

describe('scope report', () => {
  it('records numstat, null for binary, notes reason; ignores unknown notes and removes notes file', async () => {
    const head = heldBranch('feat-st1', { 'b.ts': 'b\nb2\n', 'bin.dat': Buffer.from([0, 1, 2, 0, 255]) });
    writeFileSync(path.join(spec, 'scope_notes-st1.json'), JSON.stringify({
      files: [{ path: 'b.ts', reason: 'X' }, { path: 'zzz.ts', reason: 'ignored' }],
    }));
    const r = await report(1, { unlisted: ['b.ts', 'bin.dat'], session_head: head, held_ref: 'feat-st1' });
    expect(r.unlisted[0]).toMatchObject({ path: 'b.ts', insertions: 1, deletions: 0, coder_reason: 'X' });
    expect(r.unlisted[1]).toMatchObject({ path: 'bin.dat', insertions: null, deletions: null, coder_reason: null });
    expect(JSON.stringify(r)).not.toContain('zzz');
    expect(existsSync(path.join(spec, 'scope_notes-st1.json'))).toBe(false);
    expect(listPendingScopeReports(spec).map(x => x.subtask_id)).toEqual([1]);
    expect(existsSync(scopeReportPath(spec, 1) + '.tmp')).toBe(false);
  });

  it('logs and deletes malformed notes', async () => {
    writeFileSync(path.join(spec, 'scope_notes-st2.json'), '{nope');
    await report(2, { unlisted: ['b.ts'] });
    expect(log()).toContain('[SCOPE] Ignoring malformed scope_notes-st2.json');
    expect(existsSync(path.join(spec, 'scope_notes-st2.json'))).toBe(false);
  });
});

describe('runScopeArbitration', () => {
  const verdicts = (v: unknown[], serialize: unknown[] = []) => ({ verdicts: v, serialize });
  const ap = (id: number, p: string) => ({ subtask_id: id, path: p, verdict: 'approve', reason: 'needed' });
  const rj = (id: number, p: string) => ({ subtask_id: id, path: p, verdict: 'reject', reason: 'unrelated' });

  async function setupHeld() {
    plan([st(1, ['a.ts'])]);
    const head = heldBranch('feat-st1', { 'a.ts': 'a2\n', 'b.ts': 'b2\n' });
    await report(1, { unlisted: ['b.ts'], session_head: head, held_ref: 'feat-st1' });
  }

  it('starts one planner session with the arbitration header, maps it, ignores plan edits (approve -> integrate without re-run)', async () => {
    await setupHeld();
    verdictsToWrite = verdicts([ap(1, 'b.ts')]);
    const pipeline = makePipeline(); const deps = makeDeps();
    const res = await runScopeArbitration(pipeline, deps, cfg);
    expect(res.status).toBe('applied');
    expect(sessions).toBe(1);
    expect(created[0]).toMatch(/^ℹ️ SCOPE ARBITRATION/);
    expect(created[0]).toContain(scopeReportPath(spec, 1));
    expect(created[0]).toContain('scope_verdicts.json');
    expect(created[0]).not.toContain('BACKLOG CHECK');
    expect(JSON.parse(readFileSync(path.join(spec, 'session_map.json'), 'utf-8'))['scope-replan']).toBeTruthy();
    const written = JSON.parse(readFileSync(path.join(spec, 'plan.json'), 'utf-8'));
    expect(written.subtasks[0].files).toEqual(['a.ts', 'b.ts']);
    expect(pipeline.scopeReplanCount).toBe(1);
    expect(pipeline.scopeRoundHistory![1][0].approved).toEqual(['1:b.ts']);
    expect(log()).toContain('[SCOPE-REPLAN] Applied 1 approval(s), 0 rejection(s), 0 serialization(s)');

    const out = await integrateHeldSubtasks(pipeline, deps, res as never, []);
    expect(out.completed).toEqual([1]);
    expect(readRepoFile('b.ts')).toBe('b2\n');
    expect(log()).toContain('[SCOPE-REPLAN] Subtask 1 integrated without a re-run');
    expect(existsSync(scopeReportPath(spec, 1))).toBe(false);
    expect(git(repo, 'branch', '--list', 'feat-st1')).toBe('');
  });

  it('reject drops the path (held_ref) and records rejections; rejected-only change re-runs', async () => {
    plan([st(1, ['a.ts'])]);
    const head = heldBranch('feat-st1', { 'b.ts': 'b2\n' });
    await report(1, { unlisted: ['b.ts'], session_head: head, held_ref: 'feat-st1' });
    verdictsToWrite = verdicts([rj(1, 'b.ts')]);
    const pipeline = makePipeline(); const deps = makeDeps();
    const res = await runScopeArbitration(pipeline, deps, cfg);
    const out = await integrateHeldSubtasks(pipeline, deps, res as never, []);
    expect(out.completed).toEqual([]);
    expect(readRepoFile('b.ts')).toBe('b\n');
    expect(readScopeRejections(spec)).toEqual({ '1': [{ path: 'b.ts', reason: 'unrelated' }] });
    expect(log()).toContain('[VERIFY] Subtask 1 ended without touching any of its assigned files — no edit was made:');
    expect(log()).toContain('[VERIFY] Subtask 1 rejected — will re-run');
    expect(JSON.parse(readFileSync(path.join(spec, 'plan.json'), 'utf-8')).subtasks[0].completed).toBeUndefined();
    expect(log()).not.toContain('integrated without a re-run');
  });

  it('reject drops the path in place (no held_ref) while keeping listed work', async () => {
    plan([st(1, ['a.ts'])]);
    const base = git(repo, 'rev-parse', 'feat');
    writeFileSync(path.join(repo, 'a.ts'), 'a2\n'); writeFileSync(path.join(repo, 'b.ts'), 'b2\n');
    writeFileSync(path.join(repo, 'new.ts'), 'n\n');
    git(repo, 'add', '-A'); git(repo, 'commit', '-m', 'work');
    const head = git(repo, 'rev-parse', 'HEAD');
    await writeScopeReport(makeDeps(), { specPath: spec, cwd: repo, subtaskId: 1, base, sessionHead: head, heldRef: null, declaredFiles: ['a.ts'], unlistedPaths: ['b.ts', 'new.ts'] });
    verdictsToWrite = verdicts([rj(1, 'b.ts'), rj(1, 'new.ts')]);
    const pipeline = makePipeline(); const deps = makeDeps();
    const res = await runScopeArbitration(pipeline, deps, cfg);
    const out = await integrateHeldSubtasks(pipeline, deps, res as never, []);
    expect(readRepoFile('b.ts')).toBe('b\n');
    expect(existsSync(path.join(repo, 'new.ts'))).toBe(false);
    expect(readRepoFile('a.ts')).toBe('a2\n');
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('chore(scope): drop changes rejected by the planner for subtask 1');
    expect(out.completed).toEqual([1]);
  });

  describe('invalid verdicts', () => {
    const cases: Array<[string, () => unknown]> = [
      ['missing file', () => null],
      ['unparseable', () => 'x'],
      ['missing verdict for a pair', () => verdicts([ap(1, 'b.ts')])],
      ['several verdicts', () => verdicts([ap(1, 'b.ts'), rj(1, 'b.ts'), ap(1, 'x.md')])],
      ['bad verdict value', () => verdicts([{ subtask_id: 1, path: 'b.ts', verdict: 'maybe', reason: 'r' }, ap(1, 'x.md')])],
      ['empty reason', () => verdicts([{ ...ap(1, 'b.ts'), reason: ' ' }, ap(1, 'x.md')])],
      ['pair not in action', () => verdicts([ap(1, 'b.ts'), ap(1, 'x.md'), ap(1, 'nope.ts')])],
      ['serialize names subtask not in action', () => verdicts([ap(1, 'b.ts'), ap(1, 'x.md')], [{ subtask_id: 2, parallel_group: 'Z' }])],
      ['depends_on non-existent id', () => verdicts([ap(1, 'b.ts'), ap(1, 'x.md')], [{ subtask_id: 1, parallel_group: 'Z', depends_on: [99] }])],
      ['depends_on itself', () => verdicts([ap(1, 'b.ts'), ap(1, 'x.md')], [{ subtask_id: 1, parallel_group: 'Z', depends_on: [1] }])],
      ['cycle', () => verdicts([ap(1, 'b.ts'), ap(1, 'x.md')], [{ subtask_id: 1, parallel_group: 'Z', depends_on: [2] }])],
      ['shared file in same group', () => verdicts([ap(1, 'b.ts'), ap(1, 'x.md')])],
    ];
    it.each(cases)('%s leaves plan/hold intact, +1 stall per session, no new round record', async (name, v) => {
      plan([
        st(1, ['a.ts'], { parallel_group: 'B' }),
        st(2, ['x.md'], { parallel_group: 'B', depends_on: name === 'cycle' ? [1] : [] }),
      ]);
      const head = heldBranch('feat-st1', { 'b.ts': 'b2\n', 'x.md': 'x2\n' });
      await report(1, { unlisted: ['b.ts', 'x.md'], session_head: head, held_ref: 'feat-st1' });
      const before = readFileSync(path.join(spec, 'plan.json'), 'utf-8');
      verdictsToWrite = v;
      // plan.json edits by the mock planner must not leak: restore comparison against recorded bytes
      const pipeline = makePipeline(); const deps = makeDeps();
      const mockWait = deps.waitForCompletion;
      deps.waitForCompletion = async id => { await mockWait(id); writeFileSync(path.join(spec, 'plan.json'), before); };
      const res = await runScopeArbitration(pipeline, deps, cfg);
      expect(res.status).toBe('exhausted');
      expect(readFileSync(path.join(spec, 'plan.json'), 'utf-8')).toBe(before);
      expect(existsSync(scopeReportPath(spec, 1))).toBe(true);
      expect(git(repo, 'branch', '--list', 'feat-st1')).not.toBe('');
      expect(log()).toContain('[SCOPE-REPLAN] Invalid scope verdicts:');
      expect(pipeline.scopeStallCounts![1]).toBe(2); // one per invalid session
      expect(pipeline.scopeRoundHistory![1]).toHaveLength(1);
    });
  });

  it('AC20: approve + serialize puts subtask 3 in group B.2 depending on 2', async () => {
    plan([st(2, ['b.ts'], { parallel_group: 'B' }), st(3, ['a.ts'], { parallel_group: 'B' })]);
    const head = heldBranch('feat-st3', { 'x.md': 'x2\n' });
    await report(3, { unlisted: ['x.md'], session_head: head, held_ref: 'feat-st3' });
    verdictsToWrite = verdicts([ap(3, 'x.md')], [{ subtask_id: 3, parallel_group: 'B.2', depends_on: [2] }]);
    const res = await runScopeArbitration(makePipeline(), makeDeps(), cfg);
    expect(res.status).toBe('applied');
    const s3 = JSON.parse(readFileSync(path.join(spec, 'plan.json'), 'utf-8')).subtasks[1];
    expect(s3.files).toEqual(expect.arrayContaining(['x.md']));
    expect(s3.parallel_group).toBe('B.2');
    expect(s3.depends_on).toEqual(expect.arrayContaining([2]));
    expect(log()).toContain('1 serialization(s)');
  });

  it('invalid then retry: applied by the second session; two invalid sessions exhaust the default 2', async () => {
    await setupHeld();
    let n = 0;
    verdictsToWrite = () => (++n === 1 ? null : verdicts([ap(1, 'b.ts')]));
    const pipeline = makePipeline();
    const res = await runScopeArbitration(pipeline, makeDeps(), { maxScopeStall: 3, maxScopeReplans: 6 });
    expect(res.status).toBe('applied');
    expect(sessions).toBe(2);
    expect(pipeline.scopeReplanCount).toBe(2);
    expect(pipeline.scopeRoundHistory![1]).toHaveLength(1);

    sessions = 0;
    verdictsToWrite = null;
    expect((await runScopeArbitration(makePipeline(), makeDeps(), cfg)).status).toBe('exhausted');
    expect(sessions).toBe(2);
  });

  it('a rate-limited planner session is free: budgets are restored and the re-entry is not a repeated round', async () => {
    await setupHeld();
    const pipeline = makePipeline();
    const limited = { ...makeDeps(), waitForCompletion: async () => { throw new RateLimitError(Math.floor(Date.now() / 1000) + 60); } };
    await expect(runScopeArbitration(pipeline, limited, cfg)).rejects.toBeInstanceOf(RateLimitError);
    expect(pipeline.scopeReplanCount).toBe(0);
    expect(pipeline.scopeStallCounts).toEqual({ 1: 0 });
    expect(pipeline.scopeRoundHistory![1]).toEqual([]);
    expect(log()).toContain('rate-limited');

    verdictsToWrite = verdicts([ap(1, 'b.ts')]);
    const res = await runScopeArbitration(pipeline, makeDeps(), cfg);
    expect(res.status).toBe('applied');
    expect(sessions).toBe(1);
    expect(pipeline.scopeReplanCount).toBe(1);
  });

  it('a rate limit after an invalid verdict file also restores the entry budgets', async () => {
    await setupHeld();
    const pipeline = makePipeline();
    let n = 0;
    const deps = {
      ...makeDeps(),
      waitForCompletion: async () => {
        if (++n === 1) return; // invalid: no verdicts file written
        throw new RateLimitError(Math.floor(Date.now() / 1000) + 60);
      },
    };
    await expect(runScopeArbitration(pipeline, deps, { maxScopeStall: 3, maxScopeReplans: 6 })).rejects.toBeInstanceOf(RateLimitError);
    expect(pipeline.scopeReplanCount).toBe(0);
    expect(pipeline.scopeStallCounts).toEqual({ 1: 0 });
    expect(pipeline.scopeRoundHistory![1]).toEqual([]);
  });

  it('arbitrates a new file after an approved one instead of failing on the stall budget', async () => {
    plan([st(1, ['a.ts'])]);
    const first = heldBranch('feat-st1', { 'b.ts': 'b2\n' });
    await report(1, { unlisted: ['b.ts'], session_head: first, held_ref: 'feat-st1' });
    verdictsToWrite = verdicts([ap(1, 'b.ts')]);
    const pipeline = makePipeline();
    expect((await runScopeArbitration(pipeline, makeDeps(), cfg)).status).toBe('applied');

    const second = heldBranch('feat-st1-next', { 'x.md': 'x2\n' });
    await report(1, { unlisted: ['x.md'], session_head: second, held_ref: 'feat-st1-next' });
    verdictsToWrite = verdicts([rj(1, 'x.md')]);
    expect((await runScopeArbitration(pipeline, makeDeps(), cfg)).status).toBe('applied');
    expect(sessions).toBe(2);
    expect(pipeline.scopeStallCounts).toEqual({ 1: 0 });
  });

  it('exhausts on a repeating report (stall) without starting a session, and on the rounds cap', async () => {
    plan([st(1, ['a.ts'])]);
    const head = heldBranch('feat-st1', { 'b.ts': 'b2\n' });
    await report(1, { unlisted: ['b.ts'], session_head: head, held_ref: 'feat-st1' });
    const pipeline = makePipeline();
    pipeline.scopeStallCounts = { 1: 1 };
    pipeline.scopeRoundHistory = { 1: [{ round: 1, failed: ['1:b.ts'], approved: [] }] };
    pipeline.scopeReplanCount = 1;
    const res = await runScopeArbitration(pipeline, makeDeps(), cfg);
    expect(res).toMatchObject({ status: 'exhausted', budget: 'stall', subtaskIds: [1], files: ['b.ts'] });
    expect(sessions).toBe(0);

    const p2 = makePipeline();
    p2.scopeReplanCount = 6;
    const res2 = await runScopeArbitration(p2, makeDeps(), cfg);
    expect(res2).toMatchObject({ status: 'exhausted', budget: 'rounds' });
    expect(sessions).toBe(0);
    expect(p2.scopeReplanCount).toBe(6);

    writeScopeBudgetFailReport(spec, res as never);
    const qa = JSON.parse(readFileSync(path.join(spec, 'qa_report.json'), 'utf-8'));
    expect(qa.overall).toBe('FAIL');
    expect(qa.criteria[0].criterion).toBe('Scope arbitration budget');
    expect(qa.criteria[0].notes).toMatch(/stall[\s\S]*1[\s\S]*b\.ts/);
  });

  it('returns none without reports', async () => {
    plan([st(1, ['a.ts'])]);
    expect(await runScopeArbitration(makePipeline(), makeDeps(), cfg)).toEqual({ status: 'none', actionStarted: false });
  });
});

describe('planner session outcome logging', () => {
  const verdicts = (v: unknown[]) => ({ verdicts: v, serialize: [] });
  const ap = (id: number, p: string) => ({ subtask_id: id, path: p, verdict: 'approve', reason: 'needed' });
  const LOGP = () => path.join(spec, 'output-scope-replan.log');
  const outcomeLines = () => log().split('\n').filter(l => /Planner session \d+ of round \d+ \(subtask\(s\) 1\):/.test(l));
  const startLines = () => log().split('\n').filter(l => /Planner session \d+ of round \d+ \(subtask\(s\) 1\) starting/.test(l));

  async function setupHeld() {
    plan([st(1, ['a.ts'])]);
    const head = heldBranch('feat-st1', { 'a.ts': 'a2\n', 'b.ts': 'b2\n' });
    await report(1, { unlisted: ['b.ts'], session_head: head, held_ref: 'feat-st1' });
  }
  const withWait = (fn: (id: string) => Promise<void>): ScopeArbitrationDeps => ({ ...makeDeps(), waitForCompletion: fn });

  it('AC1 valid', async () => {
    await setupHeld();
    verdictsToWrite = verdicts([ap(1, 'b.ts')]);
    const pipeline = makePipeline();
    const res = await runScopeArbitration(pipeline, makeDeps(), cfg);
    expect(res.status).toBe('applied');
    const l = log();
    expect(l).toContain(`[SCOPE-REPLAN] Planner session 1 of round 1 (subtask(s) 1) starting — log: ${LOGP()}`);
    expect(l).toContain(`[SCOPE-REPLAN] Planner session 1 of round 1 (subtask(s) 1): produced a valid scope_verdicts.json — log: ${LOGP()}`);
    expect(l.indexOf('starting')).toBeLessThan(l.indexOf('produced a valid'));
    expect(pipeline.scopeRoundHistory![1][0].plannerOutcome).toBe('valid');
  });

  it('AC2 missing', async () => {
    await setupHeld();
    const res = await runScopeArbitration(makePipeline(), makeDeps(), cfg);
    expect(res.status).toBe('exhausted');
    expect(log()).toContain(': wrote no scope_verdicts.json — the session completed without writing it — log: ');
    expect(log()).toContain('[SCOPE-REPLAN] Invalid scope verdicts: scope_verdicts.json is missing');
  });

  it('AC3 unparseable and invalid', async () => {
    await setupHeld();
    verdictsToWrite = 'x';
    await runScopeArbitration(makePipeline(), makeDeps(), cfg);
    expect(log()).toContain(': wrote a scope_verdicts.json that is not parseable or has no verdicts array — log: ');
    rmSync(path.join(spec, 'output.log'));
    verdictsToWrite = verdicts([]);
    const p = makePipeline();
    await runScopeArbitration(p, makeDeps(), cfg);
    expect(log()).toContain(': produced scope_verdicts.json, but it is invalid: no verdict for subtask 1 ');
    expect(p.scopeRoundHistory![1][0].plannerOutcome).toBe('invalid');
  });

  it('AC4 rate-limited: same instance, outcome line before the #135 line, budgets restored', async () => {
    await setupHeld();
    const pipeline = makePipeline();
    const err = new RateLimitError(Math.floor(Date.now() / 1000) + 60);
    await expect(runScopeArbitration(pipeline, withWait(async () => { throw err; }), cfg)).rejects.toBe(err);
    const l = log();
    const o = l.indexOf(`wrote no scope_verdicts.json — usage or rate limit reached (resets ${new Date(err.resetsAt * 1000).toISOString()})`);
    const r = l.indexOf('Planner session was rate-limited — round not counted against the budgets');
    expect(o).toBeGreaterThan(-1);
    expect(r).toBeGreaterThan(o);
    expect(pipeline.scopeReplanCount).toBe(0);
    expect(pipeline.scopeStallCounts).toEqual({ 1: 0 });
    expect(pipeline.scopeRoundHistory![1]).toEqual([]);
  });

  it('AC5 killed: same instance, stall text, state saved after plannerOutcome set', async () => {
    await setupHeld();
    const pipeline = makePipeline();
    const err = new SessionKilledError('SIGTERM', 'stalled', 'idle');
    const deps = withWait(async () => { throw err; });
    const seen: unknown[] = [];
    (deps.savePipelineState as ReturnType<typeof vi.fn>).mockImplementation(p => { seen.push(p.scopeRoundHistory?.[1]?.[0]?.plannerOutcome); });
    await expect(runScopeArbitration(pipeline, deps, cfg)).rejects.toBe(err);
    expect(log()).toContain('the session was killed (signal SIGTERM, stall detector: idle)');
    expect(seen[seen.length - 1]).toBe('killed');

    const err2 = new SessionKilledError('SIGKILL');
    await expect(runScopeArbitration(makePipeline(), withWait(async () => { throw err2; }), cfg)).rejects.toBe(err2);
    expect(log()).toContain('the session was killed (signal SIGKILL) — log: ');
  });

  it('AC6 exited non-zero', async () => {
    await setupHeld();
    const err = new SessionExitedError(1);
    await expect(runScopeArbitration(makePipeline(), withWait(async () => { throw err; }), cfg)).rejects.toBe(err);
    expect(log()).toContain('wrote no scope_verdicts.json — the session exited with code 1 — log: ');
  });

  it('AC7 session error from createSession and waitForCompletion', async () => {
    await setupHeld();
    const err = new Error('spawn ENOENT');
    vi.mocked(processManager.createSession).mockRejectedValueOnce(err);
    await expect(runScopeArbitration(makePipeline(), makeDeps(), cfg)).rejects.toBe(err);
    expect(log()).toContain('wrote no scope_verdicts.json — the session failed: spawn ENOENT');
    expect(processManager.killSession).not.toHaveBeenCalled();

    const boom = new Error('boom');
    await expect(runScopeArbitration(makePipeline(), withWait(async () => { throw boom; }), cfg)).rejects.toBe(boom);
    expect(log()).toContain('the session failed: boom');
  });

  it('AC8 error result capture, truncation, is_error false, no emitter', async () => {
    await setupHeld();
    const emitting = (result: unknown, isError = true) => withWait(async id => {
      emitters.get(id)!.emit('event', { sessionId: id, event: { type: 'result', is_error: isError, subtype: 'error_during_execution', result } });
    });
    await runScopeArbitration(makePipeline(), emitting('Claude AI usage\n  limit reached'), cfg);
    expect(log()).toContain('the session completed without writing it (the session ended with an error result: error_during_execution: Claude AI usage limit reached) — log: ');

    rmSync(path.join(spec, 'output.log'));
    await runScopeArbitration(makePipeline(), emitting('y'.repeat(300)), cfg);
    expect(log()).toContain(`error_during_execution: ${'y'.repeat(200)}…)`);
    expect(log()).not.toContain('y'.repeat(201));

    rmSync(path.join(spec, 'output.log'));
    await runScopeArbitration(makePipeline(), emitting('fine', false), cfg);
    expect(log()).not.toContain('ended with an error result');

    rmSync(path.join(spec, 'output.log'));
    const pm = processManager as unknown as { getSessionEmitter?: unknown };
    const saved = pm.getSessionEmitter;
    delete pm.getSessionEmitter;
    try { await runScopeArbitration(makePipeline(), makeDeps(), cfg); } finally { pm.getSessionEmitter = saved; }
    expect(log()).toContain('the session completed without writing it — log: ');
  });

  it('AC8 listener is detached after the session', async () => {
    await setupHeld();
    verdictsToWrite = verdicts([ap(1, 'b.ts')]);
    await runScopeArbitration(makePipeline(), makeDeps(), cfg);
    expect([...emitters.values()].every(e => e.listenerCount('event') === 0)).toBe(true);
  });

  it('AC9 one start and one outcome line per session', async () => {
    await setupHeld();
    let n = 0;
    verdictsToWrite = () => (++n === 1 ? null : verdicts([ap(1, 'b.ts')]));
    await runScopeArbitration(makePipeline(), makeDeps(), { maxScopeStall: 3, maxScopeReplans: 6 });
    expect(startLines()).toHaveLength(2);
    const out = outcomeLines();
    expect(out).toHaveLength(2);
    expect(out[0]).toContain('Planner session 1 of round 1 (subtask(s) 1): wrote no');
    expect(out[1]).toContain('Planner session 2 of round 1 (subtask(s) 1): produced a valid');
  });

  it('a throwing logToOutput does not mask the original error', async () => {
    await setupHeld();
    const err = new SessionExitedError(2);
    const logDir = path.join(spec, 'output.log');
    mkdirSync(logDir); // appending to a directory makes every log write throw
    await expect(runScopeArbitration(makePipeline(), withWait(async () => { throw err; }), cfg)).rejects.toBe(err);
  });

  it('AC10 exhausted after bad sessions', async () => {
    await setupHeld();
    const res = await runScopeArbitration(makePipeline(), makeDeps(), cfg);
    expect(res.status).toBe('exhausted');
    expect((res as ScopeExhausted).planner).toEqual({ sessions: ['missing', 'missing'], earlierRounds: 0, earlierValidRounds: 0 });
    writeScopeBudgetFailReport(spec, res as ScopeExhausted);
    const qa = JSON.parse(readFileSync(path.join(spec, 'qa_report.json'), 'utf-8'));
    expect(qa.criteria[0].notes).toContain(
      `The planner never produced a valid verdict in this round: 2 session(s) ended missing, missing. There were no earlier scope-arbitration rounds. Planner log: ${LOGP()}`);

    // AC12
    await writeCompletionSummary(spec, 't', { update: vi.fn() } as never, 'implement-failure', { qaAttempt: 0 } as never);
    expect(readFileSync(path.join(spec, 'completion_summary.md'), 'utf-8')).toContain('The planner never produced a valid verdict in this round');
  });

  describe('AC11 exhausted on entry', () => {
    const run = async (rec: Record<string, unknown>, replans = 1) => {
      plan([st(1, ['a.ts'])]);
      const head = heldBranch('feat-st1', { 'b.ts': 'b2\n' });
      await report(1, { unlisted: ['b.ts'], session_head: head, held_ref: 'feat-st1' });
      const pipeline = makePipeline();
      pipeline.scopeStallCounts = { 1: 1 };
      pipeline.scopeRoundHistory = { 1: [{ round: 1, failed: ['1:b.ts'], approved: [], ...rec }] };
      pipeline.scopeReplanCount = replans;
      const res = await runScopeArbitration(pipeline, makeDeps(), cfg);
      expect(sessions).toBe(0);
      return res as ScopeExhausted;
    };
    it('legacy record without approvals', async () => {
      const res = await run({});
      expect(res.planner).toEqual({ sessions: [], earlierRounds: 1, earlierValidRounds: 0 });
      writeScopeBudgetFailReport(spec, res);
      expect(JSON.parse(readFileSync(path.join(spec, 'qa_report.json'), 'utf-8')).criteria[0].notes).toContain(
        'No planner session ran in this round: the budget was already spent when the round began. It produced a valid verdict in 0 of 1 earlier round(s).');
    });
    it('plannerOutcome valid', async () => {
      expect((await run({ plannerOutcome: 'valid' })).planner!.earlierValidRounds).toBe(1);
    });
    it('legacy approved', async () => {
      expect((await run({ approved: ['1:b.ts'] }, 6)).planner!.earlierValidRounds).toBe(1);
    });
  });

  it('AC13 notes unchanged without planner', () => {
    writeScopeBudgetFailReport(spec, { status: 'exhausted', budget: 'stall', subtaskIds: [1], files: ['b.ts'] });
    expect(JSON.parse(readFileSync(path.join(spec, 'qa_report.json'), 'utf-8')).criteria[0].notes).toBe(
      'The stall budget (consecutive rounds that touched an unapproved file again or got no valid planner verdict) was exhausted. Subtask(s) 1 keep changing files outside their plan `files`: b.ts');
  });

  it('AC14 formatScopeBudgetExhaustedLine', () => {
    const planner = { sessions: ['missing' as const], earlierRounds: 0, earlierValidRounds: 0 };
    const line = formatScopeBudgetExhaustedLine({ status: 'exhausted', budget: 'stall', subtaskIds: [1], files: [], planner }, spec);
    expect(line).toContain('[SCOPE-BUDGET] Scope arbitration stall budget exhausted for subtask(s) 1 — ');
    expect(line).toContain(describePlannerVerdicts(planner, spec));
    expect(line.endsWith('— advancing to failed\n')).toBe(true);
    expect(formatScopeBudgetExhaustedLine({ status: 'exhausted', budget: 'rounds', subtaskIds: [1, 2], files: [] }, spec))
      .toBe('\n[SCOPE-BUDGET] Scope arbitration rounds budget exhausted for subtask(s) 1, 2 — advancing to failed\n');
  });
});
