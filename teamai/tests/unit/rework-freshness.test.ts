// @vitest-environment node

/**
 * The "a rework must have changed something" gates: what they require, who
 * imposes it, and how a coder's no-change claim lifts it for QA to judge.
 * Deliverable history is a real git repo; no agent runs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';

const { mockSendMessage } = vi.hoisted(() => ({ mockSendMessage: vi.fn() }));

vi.mock('../../src/lib/logger', () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('../../src/lib/process-manager', () => ({
  processManager: {
    on: vi.fn(), off: vi.fn(), emit: vi.fn(),
    createSession: vi.fn(async () => 'session-1'),
    sendMessage: (...args: unknown[]) => mockSendMessage(...args),
    killSession: vi.fn(),
    getSession: vi.fn(), getAllSessions: vi.fn(() => []),
  },
  containerSessionOpts: vi.fn(),
}));

import {
  buildDeliverableReverificationHeader, checkSubtaskScope, cleanQaFlaggedMarkers,
  reconcileSubtaskCompletionFromDeliverables, verifySubtaskDeliverables,
} from '../../src/lib/orchestrator/implement';
import { writeQaFeedback } from '../../src/lib/orchestrator/qa-feedback';
import { resolveQaFlaggedSubtasksOnPass, runQaReview } from '../../src/lib/orchestrator/qa-review';
import { noChangeClaimsHeader, readNoChangeClaim } from '../../src/lib/orchestrator/no-change-claims';
import { PHASE_ARTIFACTS } from '../../src/lib/orchestrator/artifacts';
import { renderCommand } from '../../src/lib/command-templates';
import type { PlanSubtask, QaReport } from '../../src/lib/orchestrator/types';

const OLD = 1_000_000;
const SENT_BACK = 2_000_000;
const FIXED = 3_000_000;

let root: string;
let specPath: string;
let repo: string;

function git(args: string[], date?: number): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd: repo, encoding: 'utf-8',
    env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: `@${date} +0000` } : {}) },
  });
}

function commit(file: string, body: string, date: number): void {
  writeFileSync(join(repo, file), body);
  git(['add', file]);
  git(['commit', '-qm', `${file} ${body}`], date);
}

const capture = async (args: string[]) => git(args);
const deps = () => ({
  projectRoot: repo,
  execGitCapture: capture,
  getPipelineConfig: () => ({ maxImplementRetries: 3 }),
  writeCompletionSummary: vi.fn(),
  advancePhase: vi.fn(),
});
const pipeline = () => ({ taskId: 'task-1', specPath, worktreePath: repo, phase: 'implement' });

const subtask = (over: Partial<PlanSubtask> = {}): PlanSubtask => ({
  id: 5, title: 'Add rule', description: '', files: [], acceptance_criteria: [],
  files_to_create: ['rule.txt', 'fixture.txt'], ...over,
});
const sentBack = (files = ['rule.txt']) => subtask({ qa_flagged: true, completed: false, rework: { since: SENT_BACK, files } });

const verify = (s: PlanSubtask) => verifySubtaskDeliverables(pipeline() as never, deps() as never, s, repo);
const claim = (id = 5, reason = 'fixed by commit abc') =>
  writeFileSync(join(specPath, `no_change-st${id}.json`), JSON.stringify({ reason }));
const output = () => readFileSync(join(specPath, 'output.log'), 'utf-8');
const writePlan = (subtasks: PlanSubtask[]) => writeFileSync(join(specPath, 'plan.json'), JSON.stringify({ subtasks }));
const readPlan = (): PlanSubtask[] => JSON.parse(readFileSync(join(specPath, 'plan.json'), 'utf-8')).subtasks;

function feedbackFile(name: string, body: string, mtime: number): void {
  writeFileSync(join(specPath, name), body);
  utimesSync(join(specPath, name), mtime, mtime);
}

beforeEach(() => {
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), 'rework-freshness-'));
  specPath = join(root, '.teamai', 'task-slug');
  repo = join(root, 'repo');
  mkdirSync(specPath, { recursive: true });
  mkdirSync(repo);
  git(['init', '-q', '-b', 'main']);
  commit('rule.txt', 'v1', OLD);
  commit('fixture.txt', 'v1', OLD);
});

afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('who imposes a freshness requirement', () => {
  const coderFeedback = () =>
    feedbackFile('human_feedback.md', '# Human Review Feedback\nTarget: coder\nSubtasks: 5\n\nRename it\n', FIXED + 1000);

  it('human feedback to the coder adds none: only the files QA named are required', async () => {
    commit('rule.txt', 'v2', FIXED);
    coderFeedback();
    expect(await verify(sentBack())).toBe('ok');
  });

  it('human feedback to the coder removes none: a file QA named is still required', async () => {
    coderFeedback();
    expect(await verify(sentBack())).toBe('incomplete');
  });

  it('a dependent re-opened by reconciliation carries none', async () => {
    const dependency = subtask({ id: 1, files_to_create: ['rule.txt'], completed: false });
    const dependent = subtask({ id: 2, files_to_create: ['later.txt'], depends_on: [1], completed: false });
    feedbackFile('qa_feedback.md', '# QA Feedback\n', FIXED);

    await reconcileSubtaskCompletionFromDeliverables([dependency, dependent], repo, specPath, capture);

    expect(dependent).toMatchObject({ qa_flagged: true });
    expect(dependent.rework).toBeUndefined();
    commit('later.txt', 'v1', OLD);
    expect(await verify(dependent)).toBe('ok');
  });

  it('a subtask flagged before requirements were recorded has none, whatever the feedback files say', async () => {
    feedbackFile('qa_feedback.md', '# QA Feedback\n', FIXED);
    feedbackFile('human_feedback.md', '# Human Review Feedback\nTarget: planner\n\nx\n', FIXED);
    expect(await verify(subtask({ qa_flagged: true }))).toBe('ok');
  });

  it('the requirement ends when the rework completes', () => {
    writePlan([sentBack()]);
    cleanQaFlaggedMarkers(pipeline() as never);
    expect(readPlan()[0]).not.toHaveProperty('rework');
  });

  it('the requirement ends when QA passes', () => {
    writePlan([sentBack()]);
    resolveQaFlaggedSubtasksOnPass(pipeline() as never);
    expect(readPlan()[0]).toMatchObject({ completed: true });
    expect(readPlan()[0]).not.toHaveProperty('rework');
  });
});

describe('no-change claim: deliverables', () => {
  it('rejects an untouched rework that says nothing', async () => {
    expect(await verify(sentBack())).toBe('incomplete');
  });

  it('accepts it with a claim, and logs the reason', async () => {
    claim();
    expect(await verify(sentBack())).toBe('ok');
    expect(output()).toContain('no-change claim, for QA to verify — fixed by commit abc');
  });

  it('covers the case where QA did not name the files, so every deliverable is required', async () => {
    writePlan([subtask({ completed: true })]);
    writeQaFeedback(specPath, {
      overall: 'FAIL', criteria: [{ criterion: 'A', status: 'FAIL', fix_needed: 'fix', subtask_ids: [5] }],
    }, undefined, undefined, SENT_BACK);
    const [reopened] = readPlan();
    expect(reopened.rework?.files).toEqual(['rule.txt', 'fixture.txt']);

    expect(await verify(reopened)).toBe('incomplete');
    claim();
    expect(await verify(reopened)).toBe('ok');
  });

  it('lets reconciliation complete a claimed subtask', async () => {
    claim();
    const s = sentBack();
    expect(await reconcileSubtaskCompletionFromDeliverables([s], repo, specPath, capture)).toBe(true);
    expect(s.completed).toBe(true);
  });

  it.each([
    ['no reason', '{}'],
    ['a blank reason', '{"reason":"  "}'],
    ['malformed JSON', '{'],
  ])('ignores a claim with %s', async (_label, body) => {
    writeFileSync(join(specPath, 'no_change-st5.json'), body);
    expect(await verify(sentBack())).toBe('incomplete');
  });

  it('ignores another subtask\'s claim', async () => {
    claim(6);
    expect(await verify(sentBack())).toBe('incomplete');
  });

  it('does not excuse a missing deliverable', async () => {
    claim();
    rmSync(join(repo, 'rule.txt'));
    expect(await verify(sentBack())).toBe('incomplete');
  });

  it('does not excuse an uncommitted deliverable', async () => {
    claim();
    writeFileSync(join(repo, 'rule.txt'), 'edited, not committed');
    expect(await verify(sentBack())).toBe('incomplete');
  });
});

describe('no-change claim: subtasks that only edit existing files', () => {
  const check = async () => {
    const violations = new Set<number>();
    const head = git(['rev-parse', 'HEAD']).trim();
    await checkSubtaskScope(
      pipeline() as never, deps() as never, subtask({ files: ['rule.txt'], files_to_create: [] }),
      repo, head, join(specPath, 'output-st5.log'), violations,
    );
    return violations;
  };

  it('rejects a session that edits nothing and says nothing', async () => {
    expect(await check()).toEqual(new Set([5]));
  });

  it('accepts it with a claim', async () => {
    claim();
    expect(await check()).toEqual(new Set());
    expect(output()).toContain('made no edit on its no-change claim');
  });
});

describe('telling the agents', () => {
  const header = (s: PlanSubtask) => buildDeliverableReverificationHeader(
    { ...pipeline(), deliverableFailCounts: { 5: 1 } } as never, deps() as never, s, true, '',
  );

  it('a rejected rework is told which files, and how to claim no change', () => {
    const text = header(sentBack());
    expect(text).toContain('attempt 1/3');
    expect(text).toContain('- rule.txt');
    expect(text).toContain('no_change-st5.json');
    expect(header(subtask())).toBe('');
  });

  it.each(['implement', 'implement-fix'])('the %s command documents the claim file', command => {
    expect(renderCommand(command as never, 'request')).toContain('no_change-st<ID>.json');
  });

  it('the qa-review command says what to do with the claims header', () => {
    expect(renderCommand('qa-review', 'request')).toContain('ℹ️ NO-CHANGE CLAIMS');
  });

  it('lists each claim for QA, and nothing when there is none', () => {
    expect(noChangeClaimsHeader(specPath)).toBe('');
    claim(2, 'already done');
    claim(5);
    expect(noChangeClaimsHeader(specPath)).toContain('- Subtask 2: already done\n- Subtask 5: fixed by commit abc');
  });

  it('claims are cleared with the plan they refer to', () => {
    expect(PHASE_ARTIFACTS.plan).toContain('no_change-st5.json');
    expect(PHASE_ARTIFACTS.spec).toContain('no_change-st5.json');
  });
});

describe('no-change claim: QA review', () => {
  async function review(report: QaReport) {
    writePlan([sentBack()]);
    claim();
    const run = {
      ...pipeline(), phase: 'qa-review', title: 't', description: 't', branch: 'feat/t',
      // Not on disk, so the pre-review branch sync is skipped.
      worktreePath: join(root, 'no-worktree'),
      qaAttempt: 0, maxQaAttempts: 3, specRevision: 1, qaRevision: 0,
    };
    let claimSurvivedToNextStep = true;
    const next = vi.fn(async () => { claimSurvivedToNextStep = readNoChangeClaim(specPath, 5) !== null; });
    await runQaReview(run as never, {
      ...deps(),
      getPipelineConfig: () => ({ maxImplementRetries: 3, maxQaAttempts: 3, backlogCheck: false }),
      sessionOpts: () => ({}),
      waitForCompletion: vi.fn(async () => writeFileSync(join(specPath, 'qa_report.json'), JSON.stringify(report))),
      advancePhase: (p: { phase: string }, phase: string) => { p.phase = phase; },
      executePhase: next,
      writeQaFeedback: vi.fn(),
      autoReviseSpec: vi.fn(),
      persistAndEmitPhase: vi.fn(), savePipelineState: vi.fn(), phaseHeader: vi.fn(), rotateOutputLog: vi.fn(),
      toAgentPath: async (p: string) => p,
      gitPush: vi.fn(), execGit: vi.fn(),
    } as never);
    return { request: String(mockSendMessage.mock.calls[0][1]), claimSurvivedToNextStep };
  }

  it('hands QA the claim and discards it once QA passes', async () => {
    const { request } = await review({ overall: 'PASS', criteria: [] });
    expect(request).toContain('- Subtask 5: fixed by commit abc');
    expect(readNoChangeClaim(specPath, 5)).toBeNull();
  });

  it('discards it before the coder runs again after a FAIL', async () => {
    const { claimSurvivedToNextStep } = await review({
      overall: 'FAIL', criteria: [{ criterion: 'A', status: 'FAIL', fix_needed: 'fix', subtask_ids: [5] }],
    });
    expect(claimSurvivedToNextStep).toBe(false);
  });

  it('keeps it when QA reached no verdict and runs again', async () => {
    const { claimSurvivedToNextStep } = await review({ overall: 'IN_PROGRESS', criteria: [] });
    expect(claimSurvivedToNextStep).toBe(true);
    expect(existsSync(join(specPath, 'no_change-st5.json'))).toBe(true);
  });
});
