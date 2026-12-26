/**
 * files_to_fix: QA's structured list of the files a rework must change.
 * collectFilesToFix aggregates it; writeQaFeedback records on each re-opened
 * subtask what its rework must re-commit (`rework`), which is all the implement
 * phase's deliverable freshness rule reads.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, utimesSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { collectFilesToFix, writeQaFeedback } from '../../src/lib/orchestrator/qa-feedback';
import { reconcileSubtaskCompletionFromDeliverables } from '../../src/lib/orchestrator/implement';
import type { PlanSubtask, QaReport } from '../../src/lib/orchestrator/types';

describe('files_to_fix', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'files-to-fix-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('unions files_to_fix across FAIL criteria and additional issues, normalising separators', () => {
    const report: QaReport = {
      overall: 'FAIL',
      criteria: [
        { criterion: 'A', status: 'FAIL', files_to_fix: ['a.log', 'dir\\b.log'] },
        { criterion: 'B', status: 'PASS' },
        { criterion: 'C', status: 'FAIL', files_to_fix: ['a.log'] },
      ],
      additional_issues: [{ description: 'x', files_to_fix: ['c.log'] }],
    };
    expect(collectFilesToFix(report)).toEqual(['a.log', 'dir/b.log', 'c.log']);
  });

  it('is [] when QA explicitly lists no file for every failing item', () => {
    const report: QaReport = { overall: 'FAIL', criteria: [{ criterion: 'A', status: 'FAIL', files_to_fix: [] }] };
    expect(collectFilesToFix(report)).toEqual([]);
  });

  it('is null (unspecified) when any failing item omits the field, or nothing failed', () => {
    expect(collectFilesToFix({
      overall: 'FAIL',
      criteria: [
        { criterion: 'A', status: 'FAIL', files_to_fix: ['a.log'] },
        { criterion: 'B', status: 'FAIL' },
      ],
    })).toBeNull();
    expect(collectFilesToFix({ overall: 'FAIL', criteria: [] })).toBeNull();
  });

  const subtask = (): PlanSubtask => ({
    id: 5, title: 'Add rule', description: '', files: [], acceptance_criteria: [],
    files_to_create: ['rule.txt', 'fixture.txt'], completed: true,
  });
  const writePlan = () => writeFileSync(join(dir, 'plan.json'), JSON.stringify({ subtasks: [subtask()] }));
  const readSubtask = (): PlanSubtask => JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf-8')).subtasks[0];
  const failing = (files_to_fix?: string[]): QaReport => ({
    overall: 'FAIL',
    criteria: [{ criterion: 'A', status: 'FAIL', fix_needed: 'fix', subtask_ids: [5], files_to_fix }],
  });

  it('records on a re-opened subtask which deliverables must be re-committed, and since when', () => {
    writePlan();
    writeQaFeedback(dir, failing(['rule.txt', 'other.txt']), undefined, undefined, 1000);
    expect(readSubtask()).toMatchObject({
      qa_flagged: true, completed: false, rework: { since: 1000, files: ['rule.txt'] },
    });
  });

  it('records every deliverable when QA did not say which files to fix', () => {
    writePlan();
    writeQaFeedback(dir, failing(), undefined, undefined, 1000);
    expect(readSubtask().rework).toEqual({ since: 1000, files: ['rule.txt', 'fixture.txt'] });
  });

  it('records no requirement when no deliverable needs to change', () => {
    writePlan();
    writeQaFeedback(dir, failing([]), undefined, undefined, 1000);
    expect(readSubtask().rework).toBeUndefined();
  });

  // Feedback given after the fix landed (here: to the planner, about other
  // subtasks) must not make that fix look stale.
  it('still counts a fix made before later human feedback', async () => {
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    const git = (args: string[], date?: number) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: repo, encoding: 'utf-8',
      env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: `@${date} +0000` } : {}) },
    });
    const commit = (file: string, body: string, date: number) => {
      writeFileSync(join(repo, file), body);
      git(['add', file]);
      git(['commit', '-qm', body], date);
    };
    git(['init', '-q']);
    commit('rule.txt', 'v1', 1_000_000);
    commit('fixture.txt', 'v1', 1_000_000);

    writePlan();
    writeQaFeedback(dir, failing(['rule.txt']), undefined, undefined, 2_000_000);
    const capture = async (args: string[]) => git(args);
    const reworked = [readSubtask()];
    expect(await reconcileSubtaskCompletionFromDeliverables(reworked, repo, dir, capture)).toBe(false);

    commit('rule.txt', 'v2', 3_000_000);
    const feedback = join(dir, 'human_feedback.md');
    writeFileSync(feedback, '# Human Review Feedback\nTarget: planner\nSubtasks: 1\n\nWiden scope\n');
    utimesSync(feedback, 4_000_000, 4_000_000);

    expect(await reconcileSubtaskCompletionFromDeliverables(reworked, repo, dir, capture)).toBe(true);
  });
});
