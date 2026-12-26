import { existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import type { TaskStore } from '../task-store';
import type { PlanSubtask, QaReport } from './types';
import { warn } from '../logger';

/**
 * Second-tier subtask attribution, tried between explicit `subtask_ids`
 * (the QA agent's own, authoritative signal — see qa-review.md's Subtask
 * Attribution rule) and the blind description-text fuzzy match below. The
 * QA agent doesn't always populate `subtask_ids` despite the instruction
 * (confirmed live: a report can leave it empty on every single criterion
 * and issue), and when that happens the fuzzy fallback is known to miss a
 * criterion that references a subtask by number or label instead of
 * reusing the plan's own acceptance-criteria wording (e.g. "AC-11
 * (CS-10/CS-11)", or a meta-issue like "plan.json marks subtask 11 as
 * completed: true") — the exact gap `subtask_ids` was introduced to close.
 *
 * Two patterns, both requiring an exact match (no fuzziness) to keep the
 * false-positive rate low:
 *  - "subtask 11" / "subtasks 11 and 12" — a direct numeric id reference,
 *    checked against real subtask ids.
 *  - Any "LABEL-N" token (e.g. "CS-10", "REQ-5") that also appears
 *    verbatim in a subtask's own title — plans commonly title a subtask
 *    after the constraint/requirement id it implements ("CS-10: ..."),
 *    and QA prose citing that same id is a far more reliable signal than
 *    description-text token overlap.
 */
function extractReferencedSubtaskIds(text: string, subtasks: PlanSubtask[]): number[] {
  const ids = new Set<number>();
  const validIds = new Set(subtasks.map(s => s.id));

  for (const m of text.matchAll(/\bsubtasks?\s+(\d+)\b/gi)) {
    const id = Number(m[1]);
    if (validIds.has(id)) ids.add(id);
  }

  for (const m of text.matchAll(/\b([A-Za-z]{1,8}-\d+)\b/g)) {
    const token = m[1].toLowerCase();
    for (const s of subtasks) {
      if (s.title?.toLowerCase().includes(token)) ids.add(s.id);
    }
  }

  return [...ids];
}

/**
 * The files QA says need changing, unioned over every FAIL criterion and
 * additional issue; null when QA didn't say (any failing item lacks a
 * `files_to_fix` array, or there are none). An empty array is an explicit
 * statement that no file needs to change.
 */
export function collectFilesToFix(report: QaReport): string[] | null {
  const items = [
    ...(report.criteria ?? []).filter(c => c.status === 'FAIL'),
    ...(report.additional_issues ?? report.issues ?? []),
  ];
  if (items.length === 0 || items.some(i => !Array.isArray(i.files_to_fix))) return null;
  return [...new Set(items.flatMap(i => i.files_to_fix!.map(f => f.trim().replace(/\\/g, '/'))))].filter(Boolean);
}

/**
 * The `files_to_create` paths a rework must freshly (re)commit. Freshness exists
 * to reject stale evidence the rework was meant to produce, so only the
 * deliverables QA said need fixing count. `filesToFix` null = QA didn't say, so
 * every deliverable is relevant; an empty array = QA asserts no file needs to
 * change, so none is required to be fresh.
 *
 * @internal — exported for unit tests only. Not part of the public API.
 */
export function relevantDeliverables(filesToCreate: string[], filesToFix: string[] | null): string[] {
  if (filesToFix === null) return filesToCreate;
  const fix = new Set(filesToFix);
  return filesToCreate.filter(f => fix.has(f));
}

/** Re-open a subtask QA failed and record what its rework has to re-commit. */
function sendBack(subtask: PlanSubtask, filesToFix: string[] | null, since: number): void {
  subtask.qa_flagged = true;
  subtask.completed = false;
  const files = relevantDeliverables(subtask.files_to_create ?? [], filesToFix);
  if (files.length > 0) subtask.rework = { since, files };
  else delete subtask.rework;
}

/**
 * Write QA feedback for bouncing back to implement, and re-open the subtasks it
 * names. `since` (epoch seconds) is when QA raised these findings: pass the
 * original time when replaying an earlier report, so work already done for it
 * still counts.
 */
export function writeQaFeedback(
  specPath: string,
  report: QaReport,
  persistedCriterionFailCounts?: Record<string, number>,
  persistedAdditionalIssueCounts?: Record<string, number>,
  since: number = Math.floor(Date.now() / 1000),
): void {
  const feedbackPath = path.join(specPath, 'qa_feedback.md');
  let content = `# QA Feedback\n\n`;

  // Persisted FAIL criteria escalation: inject at the very top so the coder
  // sees it before anything else. These are criteria that have failed
  // identically across 2+ consecutive QA cycles.
  if (persistedCriterionFailCounts) {
    const escalated = Object.entries(persistedCriterionFailCounts)
      .filter(([, count]) => count >= 2)
      .map(([name, count]) => ({ name, count }));
    if (escalated.length > 0) {
      content += `## ⚠️ PERSISTED FAILURES — RESOLVE THESE FIRST ⚠️\n\n`;
      content += `The following criteria have failed **identically** across multiple consecutive QA cycles.\n\n`;
      for (const { name, count } of escalated) {
        content += `> **"${name}"** — this exact criterion has failed **${count} times in a row**.\n`;
        content += `> Before considering it resolved, enumerate every case, verify each assertion direction (not comments/labels), and confirm the count meets the requirement.\n\n`;
      }
      content += `---\n\n`;
    }
  }

  if (persistedAdditionalIssueCounts) {
    const escalated = Object.entries(persistedAdditionalIssueCounts).filter(([, count]) => count >= 2);
    if (escalated.length > 0) {
      content += `## ⚠️ PERSISTED ADDITIONAL ISSUES — RESOLVE THESE FIRST ⚠️\n\n`;
      content += `The following additional issues have recurred unchanged across consecutive QA cycles and MUST be resolved:\n\n`;
      for (const [key, count] of escalated) {
        content += `> **${key}** — this exact issue has recurred **${count} times in a row**.\n\n`;
      }
      content += `---\n\n`;
    }
  }

  content += `## ⚠️ IMPORTANT: QA Feedback OVERRIDES the plan\n\n`;
  content += `The issues listed below represent the latest requirements. `;
  content += `Where QA feedback and the plan's acceptance criteria conflict, **follow the QA feedback**. `;
  content += `The plan may be outdated — QA findings are the ground truth.\n\n`;
  content += `## Overall: ${report.overall}\n\n`;
  if (report.fail_type) {
    content += `**fail_type**: ${report.fail_type}\n\n`;
  }
  if (report.criteria) {
    content += `## Failed Criteria\n\n`;
    for (const c of report.criteria) {
      if (c.status === 'FAIL') {
        const name = c.criterion || c.name || 'Unknown criterion';
        const fix = c.fix_needed ? ` → Fix: ${c.fix_needed}` : '';
        content += `- **${name}**: ${c.notes || c.evidence || 'No details provided'}${fix}\n`;
      }
    }
  }
  if (report.additional_issues || report.issues) {
    const issues = (report.additional_issues ?? report.issues)!;
    content += `\n## Additional Issues\n\n`;
    for (const issue of issues) {
      const desc = issue.description || issue.message || JSON.stringify(issue);
      const file = issue.file ? ` (${issue.file})` : '';
      const fix = issue.fix_needed ? ` → Fix: ${issue.fix_needed}` : '';
      content += `- ${desc}${file}${fix}\n`;
    }
  }
  const filesToFix = collectFilesToFix(report);
  if (filesToFix) {
    content += `\n## Files to fix\n\n`;
    content += filesToFix.length > 0
      ? filesToFix.map(f => `- ${f}\n`).join('')
      : `(none — QA asserts no file needs to change)\n`;
  }
  writeFileSync(feedbackPath, content);

  // Patch plan.json subtask acceptance criteria from QA findings
  const planPath = path.join(specPath, 'plan.json');
  if (existsSync(planPath)) {
    try {
      const plan = JSON.parse(readFileSync(planPath, 'utf-8'));
      if (plan.subtasks) {
        let modified = false;
        if (report.criteria) {
          for (const c of report.criteria) {
            if (c.status === 'FAIL' && c.fix_needed) {
              const criterionName = c.criterion || c.name || '';
              // Tier 1: explicit subtask_ids from the QA agent (see
              // QaCriterion.subtask_ids) — exact id lookup, no guessing.
              const explicitIds = (c.subtask_ids ?? []).filter(id => typeof id === 'number');
              // Tier 2: number/label references in the criterion's own text
              // (see extractReferencedSubtaskIds) — tried only when the QA
              // agent left subtask_ids empty despite the instruction.
              const referencedIds = explicitIds.length === 0
                ? extractReferencedSubtaskIds(`${criterionName} ${c.fix_needed}`, plan.subtasks)
                : [];
              const targetedIds = explicitIds.length > 0 ? explicitIds : referencedIds;
              const targeted = targetedIds.length > 0
                ? plan.subtasks.filter((s: PlanSubtask) => targetedIds.includes(s.id))
                : null;
              for (const subtask of targeted ?? plan.subtasks) {
                if (targeted) {
                  // Tier 1/2 id match: flag unconditionally, no text matching needed.
                  // completed=false makes plan.json's own record of "is this
                  // subtask actually done" trustworthy on its own — the
                  // orchestrator's qa_flagged-driven re-dispatch (implement.ts's
                  // selectSubtasks) still reads qa_flagged, but this field is
                  // what a NEXT retry falls back to if qa_feedback.md/qa_flagged
                  // ever gets lost before that retry runs (e.g. an intervening
                  // implement-phase failure that never reaches QA again) —
                  // without it, a subtask QA just failed can still read as
                  // "completed": true forever, with nothing left to correct it.
                  if (!subtask.acceptance_criteria) subtask.acceptance_criteria = [];
                  subtask.acceptance_criteria.push(`[QA CORRECTION: ${c.fix_needed}]`);
                  sendBack(subtask, filesToFix, since);
                  modified = true;
                  continue;
                }
                // Tier 3: fuzzy text matching against acceptance_criteria, for QA
                // reports written before subtask_ids existed. Prone to false
                // negatives (criterion label ≠ acceptance-criteria wording) and
                // false positives (generic phrasing overlap) — see ADR on
                // subtask attribution. Kept only for backward compatibility.
                if (!subtask.acceptance_criteria) continue;
                const idx = subtask.acceptance_criteria.findIndex(
                  (ac: string) => {
                    const acLower = ac.toLowerCase();
                    const critLower = criterionName.toLowerCase();
                    // Primary: direct substring match
                    if (acLower.includes(critLower)) return true;
                    // Secondary: token-overlap scoring — match if ≥50% of criterion-name tokens
                    // (minus common stopwords) appear in the acceptance criterion text
                    const STOP_WORDS = new Set(['the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been',
                      'of', 'in', 'to', 'for', 'on', 'at', 'by', 'with', 'from', 'as', 'into', 'through',
                      'and', 'or', 'not', 'no', 'but', 'if', 'then', 'else', 'when', 'than', 'so',
                      'that', 'this', 'these', 'those', 'it', 'its', 'has', 'have', 'had', 'do', 'does',
                      'should', 'must', 'shall', 'will', 'can', 'may', 'would', 'could', 'might']);
                    const critTokens = critLower.split(/\s+/).filter(w => w.length > 1 && !STOP_WORDS.has(w));
                    if (critTokens.length === 0) return false;
                    const matchCount = critTokens.filter(cw => acLower.includes(cw)).length;
                    return matchCount >= Math.ceil(critTokens.length / 2);
                  }
                );
                if (idx >= 0) {
                  subtask.acceptance_criteria[idx] += ` [QA CORRECTION: ${c.fix_needed}]`;
                  sendBack(subtask, filesToFix, since);
                  modified = true;
                }
              }
            }
          }
        }
        const issues = report.additional_issues || report.issues;
        if (issues) {
          for (const issue of issues) {
            const desc = issue.description || issue.message || '';
            const fix = issue.fix_needed || '';
            if (!desc && !fix) continue;
            // Tier 1: explicit subtask_ids (needed for meta-issues about the
            // plan itself, e.g. "subtask 11 is incorrectly marked complete" —
            // these have no source `file` the filename matcher below could
            // ever key off).
            const explicitIds = (issue.subtask_ids ?? []).filter(id => typeof id === 'number');
            // Tier 2: number/label references in the issue's own text (see
            // extractReferencedSubtaskIds) — the same fallback used for
            // criteria above, tried before the file-overlap fallback.
            const referencedIds = explicitIds.length === 0
              ? extractReferencedSubtaskIds(`${desc} ${fix}`, plan.subtasks)
              : [];
            const targetedIds = explicitIds.length > 0 ? explicitIds : referencedIds;
            if (targetedIds.length > 0) {
              for (const subtask of plan.subtasks) {
                if (!targetedIds.includes(subtask.id)) continue;
                if (!subtask.acceptance_criteria) subtask.acceptance_criteria = [];
                subtask.acceptance_criteria.push(`[QA ISSUE: ${desc}${fix ? ` → Fix: ${fix}` : ''}]`);
                sendBack(subtask, filesToFix, since);
                modified = true;
              }
              continue;
            }
            // Tier 3: match by filename overlap against subtask.files, for
            // QA reports written before subtask_ids existed.
            for (const subtask of plan.subtasks) {
              if (!subtask.files || !Array.isArray(subtask.files)) continue;
              if (issue.file && subtask.files.some((f: string) => {
                const issueBase = issue.file!.replace(/^.*[\\/]/, '');
                const fileBase = f.replace(/^.*[\\/]/, '');
                return fileBase === issueBase || f.endsWith(issue.file!) || issue.file!.endsWith(f);
              })) {
                if (!subtask.acceptance_criteria) subtask.acceptance_criteria = [];
                subtask.acceptance_criteria.push(`[QA ISSUE: ${desc}${fix ? ` → Fix: ${fix}` : ''}]`);
                sendBack(subtask, filesToFix, since);
                modified = true;
              }
            }
          }
        }
        if (modified) {
          try {
            writeFileSync(planPath, JSON.stringify(plan, null, 2));
          } catch (err) {
            // The qa_feedback.md written above is the primary channel, but a
            // failed plan.json patch silently drops subtask-level targeting —
            // surface it instead of swallowing.
            warn('qa-feedback', `Failed to patch plan.json with QA feedback at ${planPath}`, err);
          }
        }
      }
    } catch { /* best-effort */ }
  }
}

/** Why a `failed` task failed — see Task.failureReason in task-store.ts for
 *  the full distinction between these eight. */
export type FailureReason =
  | 'qa-attempts-exhausted'
  | 'qa-incomplete'
  | 'spec-revision-exhausted'
  | 'implement-failure'
  | 'session-crashed'
  | 'wakeup-exhausted'
  | 'subtask-blocked'
  | 'run-error'
  | 'backlog-check-incomplete';

/** Write a completion summary when the task fails — a QA-attempt budget, a
 *  spec-revision budget, or an implement-phase retry/verification cap was
 *  exhausted, the QA reviewer never reached a PASS/FAIL verdict before its
 *  own budget ran out ('qa-incomplete' — distinct from 'qa-attempts-exhausted'
 *  because no actual FAIL was ever found; see qa-review.ts's overall !== PASS
 *  && overall !== FAIL routing), or the coder session crashed outside any of
 *  those caps. `detail` carries the raw error for 'session-crashed', which
 *  has no qa_report.json to fall back on (unlike the other reasons, which
 *  all write one — real or synthetic — before calling this). */
export function writeCompletionSummary(
  specPath: string,
  taskId: string,
  taskStore: TaskStore,
  reason: FailureReason,
  counters: {
    qaAttempt: number;
    qaRoundCount?: number;
    qaStallCount?: number;
    maxQaAttempts?: number;
    maxQaRounds?: number;
    specRevision?: number;
  },
  detail?: string,
): void {
  const summaryPath = path.join(specPath, 'completion_summary.md');
  let content = `# Completion Summary\n\n`;
  if (reason === 'spec-revision-exhausted') {
    const rounds = counters.qaRoundCount ?? counters.qaAttempt;
    content += `Task failed after ${counters.specRevision ?? '?'} spec revisions ` +
      `(${rounds} total QA rounds) — the spec revision budget was exhausted ` +
      `without QA ever passing. This usually means the approach itself needs ` +
      `to be redesigned, not just re-implemented.\n\n`;
  } else if (reason === 'implement-failure') {
    content += `Task failed during implementation — a retry or verification cap ` +
      `was exceeded before the change ever reached QA. This did NOT go through ` +
      `a normal QA review; see the report below for the specific cause (scope ` +
      `violation, missing deliverable, stalled session, push failure, or an ` +
      `unmet subtask dependency).\n\n`;
  } else if (reason === 'session-crashed') {
    content += `Task failed because the coder session exited unexpectedly` +
      (detail ? `: ${detail}` : '') +
      `. This did NOT go through a normal QA review — the session process ` +
      `exited or was killed (e.g. an app/server restart, an OS-level kill, ` +
      `or a crash) before it could finish its work.\n\n`;
  } else if (reason === 'wakeup-exhausted') {
    content += `Task failed because a background process the agent scheduled a wakeup for ` +
      `never finished producing its expected artifact` +
      (detail ? `: ${detail}` : '.') +
      ` This did NOT go through a normal QA review — the phase's wakeup attempt budget was ` +
      `exhausted before the job's output ever showed up. See the report below for the expected ` +
      `artifact and background command.\n\n`;
  } else if (reason === 'subtask-blocked') {
    content += `Task failed because a coder subtask reported it could not proceed` +
      (detail ? `: ${detail}` : '.') +
      ` This did NOT go through a normal QA review — the coder explicitly declared the ` +
      `subtask blocked (a defect in an earlier subtask, an unmet precondition, or similar) ` +
      `rather than retrying, so the orchestrator failed the task immediately instead of ` +
      `burning further retry attempts on a conclusion the coder had already reached.\n\n`;
  } else if (reason === 'run-error') {
    content += `Task failed because a phase run stopped with an error` +
      (detail ? `: ${detail}` : '.') +
      ` This is an orchestrator/session error, not a QA verdict on the work — the run threw ` +
      `before it could finish. The orchestrator log in the Terminal tab has the full error.\n\n`;
  } else if (reason === 'backlog-check-incomplete') {
    content += `Task failed because an agent session never produced a backlog check the ` +
      `orchestrator could accept` + (detail ? `: ${detail}` : '.') +
      ` Every session that can file tickets must judge every open ticket in its snapshot ` +
      `(backlog_check-<unit>.json); the follow-up sessions allowed for completing it were ` +
      `used up. Retry to run that phase again.\n\n`;
  } else if (reason === 'qa-incomplete') {
    const rounds = counters.qaRoundCount ?? counters.qaAttempt;
    content += `Task failed after ${rounds} QA round(s) in which the reviewer never reached ` +
      `a PASS/FAIL verdict — the report below is still "IN_PROGRESS" (or otherwise ` +
      `unresolved) because the QA session ran out of its own attempt budget before ` +
      `finishing every acceptance criterion. **This is not a report of code defects** — ` +
      `no criterion actually failed; QA simply didn't finish reviewing. See the QA tab ` +
      `for whichever criteria it did verify before running out of budget.\n\n`;
  } else if (reason === 'qa-attempts-exhausted' && detail === 'stall') {
    const rounds = counters.qaRoundCount ?? counters.qaAttempt;
    content += `Task failed after ${counters.qaStallCount ?? counters.maxQaAttempts ?? counters.qaAttempt} ` +
      `consecutive QA rounds without progress (${rounds} QA rounds in total).\n\n`;
  } else if (reason === 'qa-attempts-exhausted' && detail === 'rounds') {
    const rounds = counters.qaRoundCount ?? counters.qaAttempt;
    content += `Task failed after ${rounds} QA rounds — the hard cap of ` +
      `${counters.maxQaRounds ?? rounds} total QA rounds was reached.\n\n`;
  } else {
    content += `Task failed after ${counters.qaAttempt} QA attempts.\n\n`;
  }

  const planPath = path.join(specPath, 'plan.json');
  if (existsSync(planPath)) {
    try {
      const plan = JSON.parse(readFileSync(planPath, 'utf-8'));
      if (plan.subtasks) {
        content += `## Plan Subtasks\n\n`;
        for (const s of plan.subtasks) {
          const done = s.completed ? 'COMPLETED' : 'NOT COMPLETED';
          content += `- [${s.completed ? 'x' : ' '}] **${s.title}** — ${done}\n`;
        }
      }
    } catch { /* skip */ }
  }

  const reportPath = path.join(specPath, 'qa_report.json');
  let qaReportAvailable = false;
  if (existsSync(reportPath)) {
    try {
      const report = JSON.parse(readFileSync(reportPath, 'utf-8'));
      qaReportAvailable = true;
      content += `\n## Last QA Report\n\n`;
      content += `Overall: **${report.overall}**\n\n`;
      if (report.criteria) {
        content += `| Criterion | Status | Notes |\n`;
        content += `|-----------|--------|-------|\n`;
        for (const c of report.criteria) {
          const name = c.criterion || c.name || '-';
          content += `| ${name} | ${c.status} | ${c.notes || c.evidence || '-'} |\n`;
        }
      }
      if (report.additional_issues || report.issues) {
        const issues = report.additional_issues || report.issues;
        content += `\n### Issues\n\n`;
        for (const issue of issues) {
          const desc = issue.description || issue.message || JSON.stringify(issue);
          content += `- ${desc}\n`;
        }
      }
      if (report.spec_concerns && report.spec_concerns.length > 0) {
        content += `\n### Spec Concerns\n\n`;
        for (const sc of report.spec_concerns) {
          content += `- **${sc.issue}**: ${sc.reasoning}` +
            (sc.suggested_fix ? ` — *Suggested fix:* ${sc.suggested_fix}` : '') + `\n`;
        }
      }
    } catch { /* skip */ }
  }

  if (reason && reason !== 'session-crashed' && !qaReportAvailable) {
    warn('qa-feedback', `Expected qa_report.json for ${reason} failure but it was missing or invalid at ${reportPath}`);
  }

  content += `\n---\n*Generated automatically on ${new Date().toISOString()}*\n`;
  writeFileSync(summaryPath, content);
  taskStore.update(taskId, { completionSummary: content, failureReason: reason });
}
