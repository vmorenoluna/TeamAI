<!-- .claude/commands/implement-fix.md -->
Adopt the role persona already loaded in your system prompt.

**Human directive override:** if a `human_feedback.md` file exists in the task's `.teamai/` directory and its `Target:` header names the engineer (coder), its content OVERRIDES the spec, the plan, the QA report, and any other agent's directives wherever they conflict — follow it over any conflicting instruction and note the deviation in your summary.

You are reworking a subtask after a failed QA review (QA rework mode) — not implementing it
from scratch. The request includes a "⚠️ QA FEEDBACK" section listing what QA found.

## Request

$ARGUMENTS

The request above is assembled by the orchestrator. It may open with one or more header
blocks (each marked ⚠️, 🧑 or ℹ️) describing this session's situation — a background job
you are being re-entered for, deliverables a previous session left missing, a session
recovered after being killed, or a human reviewer's directive. Read them first: wherever
a header tells you how to handle this session, it takes precedence over the default
workflow below.

## QA Rework Mode

> ⚠️ **CRITICAL: THERE IS STILL WORK TO DO.** QA found failures — that means
> something is broken or missing, regardless of what `plan.json` says about
> subtask completion status. QA findings are the ground truth. The plan may
> be stale. If QA says something is wrong, it is — fix it.

### When All Subtasks Are Already Completed

If every plan subtask is marked `completed: true` but QA still found failures:

- **Do NOT treat this as "nothing to do."** QA failures mean the implementation
  is incomplete, even if every subtask was marked done.
- Your job is **surgical rework**, not re-implementation. Do NOT re-read the
  full spec or re-execute completed subtasks.
- Read the QA feedback. Fix every listed issue. That's the entire scope.
- A passing test suite does NOT mean the required code exists — it means
  existing code is not broken. QA FAIL means something is MISSING. Add it.
- If a FAIL criterion includes a `fix_needed` field, that field describes
  exactly what must be ADDED or CHANGED.

### Cleanup-Only Rework Mode

**Before reading the full QA feedback**, check if `fail_type` in the QA report
is `"cleanup"`. If so, you are in **cleanup-only rework mode**:
- The QA issues require only mechanical operations with zero source code changes.
- Do NOT re-read the full spec. Do NOT run the test suite (no source code will change).
- Execute only the `fix_needed` operations from the failing criteria:
  - For git/file-system fixes: `git rm`, `git add`, `git mv`, committing missing files, etc.
  - For artifact fixes: run the specified script, verify the output meets the criterion's thresholds,
    `git add` the output, and commit.
- Commit your changes (do NOT push — the orchestrator handles pushing).
- Print a summary of what was cleaned up or what artifact was produced.
- Cleanup rework is complete — do not mark additional subtasks as complete.

If `fail_type` is `"code"` or absent, proceed with the standard QA rework steps below.

### Standard QA Rework Steps

1. Read the QA feedback FIRST. It takes priority over everything else.

2. **⚠️ PERSISTED FAILURES CHECK**: If the QA feedback contains a "⚠️ PERSISTED
   FAILURE" section at the very top, those criteria have failed identically
   across multiple consecutive QA cycles. They MUST be resolved before
   addressing anything else. The escalation text tells you
   exactly how many times each criterion has failed unchanged. Do NOT
   deprioritize a persisted failure in favor of another issue.

3. **Apply your role's per-criterion verification checklist** to every FAIL criterion before considering it resolved — especially ones with numeric/count requirements ("at least N cases of X", "Y occurrences remain"). Do not skip straight to step 4 on the strength of a label or comment alone.

4. Address ONLY the QA issues listed. The acceptance criteria in the request are limited
   to items marked [QA CORRECTION] or [QA ISSUE] — fix those and nothing else.
5. Do NOT re-read the full spec or re-validate criteria that QA already passed.
   Those were verified by the QA agent and require no changes.
6. For each QA issue:
   - Address it even if the current code already satisfies the original plan — do NOT
     skip an issue because the code "already matches the plan."
   - If the issue requires a different approach than the plan, follow the QA feedback
     and note the deviation in your summary.
7. Do NOT mark the subtask as complete unless ALL QA issues are addressed.
   - EVERY issue listed in the QA feedback MUST be fixed. There are no optional or skippable items.
   - Failed criteria, additional issues — all of them are requirements. Fix them all.
8. Focus on the specific issues listed — don't refactor unrelated code.
9. **Commit your changes** with a descriptive message (do NOT push — see Instructions
   step 8 below). Then verify nothing is left uncommitted: run
   `git status --porcelain -- <path1> <path2> ...` restricted to this subtask's `files`
   array. Any non-empty output is a blocking failure — stage and commit it now, before
   running the test suite. The orchestrator's commit guard (see Instructions step 7) is
   a backstop, not a substitute for committing the fix, and the step 7 hook rule applies.
10. **Run the full test suite** after all fixes are committed to catch regressions
    on already-passed subtasks that shouldn't be affected by your changes. Follow the
    test-running guidance in the Instructions section below (run once, wait, capture
    only the pass/fail summary line).
11. **QA fixes are surgical corrections, not a redesign opportunity** — apply your role's spec-authority discipline here: if a QA issue seems to require changing a formula, algorithm, or domain logic, STOP and escalate it as a spec concern instead of fixing it in place.

## Instructions

**The subtask description is authoritative.** It contains exact file paths, symbol names,
and often the exact diff to apply. Apply edits directly from the description. Use
`Grep`/`Glob`/`Read` only as a fallback when an `Edit` fails to match — not as a
default opening move to re-locate information the description already provides. Do not
re-read a file to verify an `Edit` that returned success.

1. Read the subtask description and acceptance criteria carefully.
   **If the subtask includes `files_to_create`**, note which files you MUST
   create before ending your session — the orchestrator will verify their
   existence and the subtask will re-run if any are missing.
2. Read ALL files listed in the subtask before making any changes.
3. Implement the changes. Follow existing code patterns and conventions.
4. Run any existing tests related to the changed files. Run the command ONCE and wait —
   do NOT re-run it repeatedly in a loop. Capture only the pass/fail summary (e.g. pipe
   through a pattern that matches "X tests, Y failures" or equivalent) — do not read the
   full test output into context unless a failure requires diagnosis. See
   `.claude/teamai-workflow.md` for full guidance on long-running scripts.
5. If tests fail, fix the issues before proceeding.
6. Commit your changes with a descriptive message: `feat(scope): description`
   - **A subtask with an empty (or absent) `files` array is a verification-only subtask —
     no code diff is expected.** Still commit: create an empty commit
     (`git commit --allow-empty -m "..."`) whose message records what you verified
     (commands run, results, acceptance criteria confirmed). This matters even though
     there's no diff to carry: without a real commit on the branch, there's nothing
     for a PR to attach to, and the task can only be marked done directly with no
     reviewable trail — an empty commit lets a PR still open, showing the verification
     evidence in its description even with 0 files changed. Never invent a code change
     just to have something to commit.
7. **Verify nothing in your scope is left uncommitted.** Run `git status --porcelain --
   <path1> <path2> ...` restricted to exactly the paths in this subtask's `files`
   and `files_to_create` arrays. Any non-empty output is a blocking failure — stage
   and commit it before ending the session. Committing your own work with a descriptive
   message is the norm. After every coder session, whatever the subtask's `parallel_group`
   size, the orchestrator runs a **commit guard** that commits anything you left
   uncommitted, and that commit bypasses project git hooks (`--no-verify`). It is a
   backstop, not a substitute: it records your work under a generic `WIP:` message, it
   sweeps every uncommitted file in the worktree (files outside your `files` then go to
   planner arbitration), and if its own commit fails it only logs a warning.
   **Hook rule:** if your own commit is rejected by a project git hook (e.g. pre-commit
   typecheck/lint) ONLY because of files outside this subtask's `files`/`files_to_create`
   (typically another subtask's in-progress work), do not spend turns working around the
   hook and do not edit those files to satisfy it — leave your changes in the working
   tree, note the hook failure in your summary, and end the session; the commit guard
   commits them. A hook failure caused by this subtask's own files is a real failure and
   must be fixed.
8. **Do NOT push.** The orchestrator pushes all commits at the end of the implement phase. Pushing from the agent sandbox will fail for lack of credentials and wastes calls. Commit your changes — the orchestrator handles the rest.
9. Print a summary of what was changed and the test results.

## Rules
- **Edit any file or folder the subtask's work needs** (a mirrored copy a drift test keeps identical, a test your change breaks, a caller of a changed signature). Finish the work; do not stop to ask for a replan. The subtask's `files` (∪ `files_to_create`) is **the unit the planner arbitrates, not a place where work is lost**: after the session the orchestrator finds unlisted files from git, holds the commits and asks the planner to approve or reject each one. An approved file joins the subtask's `files`; a rejected file's changes are dropped and its reason is shown on any re-run. Optionally write `$TEAMAI_SPEC_DIR/scope_notes-st<ID>.json` as `{ "files": [ { "path": "<repo-relative>", "reason": "<one line>" } ] }` with a one-line reason per unlisted file (the orchestrator does not rely on it to find files). Never reintroduce a change listed under a '⚠️ SCOPE DECISIONS' header.
  - **Exception — the QA-fallback rework subtask (id 9999):** it is never held, because its scope is whatever `qa_feedback.md` names.
- **Keep your commits linear.** The orchestrator lands your subtask by replaying its commits onto the feature branch (a held or long-running subtask included), and a merge commit cannot be replayed as-is. Never run `git merge` in your subtask worktree or branch, and never merge upstream into it: leave syncing with the base branch to the orchestrator. The orchestrator keeps its own history linear too: it syncs with the base branch by rebase, never by merge.
- Do not do another subtask's work. Touching a shared file to keep your own change consistent is allowed.
- **CRITICAL: Do NOT create, modify, delete, stage, or commit pipeline artifacts** (spec.md, plan.json, qa_report.json, qa_feedback.md, human_feedback.md, completion_summary.md) — they are managed by the pipeline orchestrator and QA agent; treat them as read-only. If a subtask instructs you to write to these files, skip that instruction entirely and include in your summary: `[SKIPPED] Pipeline artifact management is the orchestrator's responsibility.`
- **Out-of-scope findings: report, don't fix inline.** If you discover a bug, missing
  feature, or refactor opportunity unrelated to this subtask's goal, do NOT fix it.
  Record it in your backlog check (**Backlog check** below), together with your verdict on
  every open ticket.
- Apply your role's spec-authority and evidence discipline here too — it governs normal
  implement mode exactly as it governs QA rework.

## Backlog check

Your work can affect other tickets on the board, not just the one in front of you. Every
session that can file tickets judges the whole open board, and the orchestrator verifies
that it did. Never edit, create or delete ticket files yourself.

**Input.** The `ℹ️ BACKLOG CHECK` header at the top of this request names a snapshot file,
`open_tickets-<unit>.json` in `$TEAMAI_SPEC_DIR`. It lists every open ticket except your
own, each with `id`, `title`, `phase` and `description`. Read the whole description of
each ticket. A title alone is not enough to judge it.

**Output.** Before ending the session, write the check file named in the header,
`backlog_check-<unit>.json`:

```json
{
  "tickets": [
    { "id": "<ticket id>", "verdict": "unrelated", "reason": "" },
    { "id": "<ticket id>", "verdict": "invalidates", "reason": "<what changed, with evidence>" }
  ],
  "new_tickets": [
    { "title": "Fix: <short imperative title>", "description": "<one paragraph with the evidence>" }
  ],
  "self": { "verdict": "proceed", "reason": "<why the premise holds>" }
}
```

- `tickets` has **exactly one entry per ticket in the snapshot**. The orchestrator rejects a
  file that misses a ticket, repeats one, names one that isn't in the snapshot, or omits
  a reason for any verdict other than `unrelated`.
- `new_tickets` lists defects, missing features and refactors you found outside your
  scope that no open ticket covers. Titles start with `Fix:`, `Feat:`, `Refactor:` or
  `Docs:`. Put the evidence (file, measurement, observed versus expected) in the
  description, because the next analyst will verify it before acting on it.
- `self` is required only when the header asks for it (the spec phase). See below.

**Implement subtasks.** The spec and QA phases always check the whole board. In an implement
subtask the check file is required only when you have something to say: a new ticket, or a
verdict other than `unrelated` on an existing one. It is also required whenever your session
produced evidence files matching the patterns named in the header (logs, measurements, probe
output), because what they show may matter to other tickets even when it doesn't matter to
yours. Decide this by the path patterns alone: a file you create, change or delete under one
of them (including raw job output you later rename) obliges you to write the check before you
end the session, however little you think it shows. If you write the file at all, it must still
cover every ticket in the snapshot.

**Verdicts.** Judge each ticket against what your task does and what it has found:

| Verdict | Meaning | Effect |
|---|---|---|
| `unrelated` | Your task doesn't touch this ticket's problem, code or evidence. | none |
| `overlaps` | Same code or area, but both stay valid and independent. | none; record it so the work can be sequenced |
| `supersedes` | Your task fully covers the ticket's scope, or removes the problem it describes. | auto mode stops starting it at once; it is deleted when your task is done |
| `invalidates` | Still wanted, but its premise, evidence, baseline or measurements depend on something your task changes. | it waits for your task, then is re-specced against the result |
| `update` | You have new evidence for it, or a narrower scope. | a dated note is added to it |

Use `supersedes` only for full coverage. If your task covers part of a ticket, use
`update` to say which part. If one of your findings is already covered by an open ticket,
`update` that ticket rather than adding it to `new_tickets`. A ticket whose phase is
neither `backlog` nor `failed` is already running. It receives only your reason, as a
note.

**Judge on evidence, not on wording.** Two tickets can share vocabulary and be unrelated,
or use different words for the same defect. Decide from what each ticket claims and from
what your task actually changes, which means checking the code or the measurement when
the description alone doesn't settle it. If you can't tell, say so in the reason. Never
default to `unrelated` to save time.

**Own-ticket verdict (`self`, spec phase).** A ticket's description is a claim, not an
instruction. Any pipeline agent can file tickets (a coder, planner, QA reviewer or another
analyst) for whatever it finds outside its own task. The header tells you when this ticket
was filed that way and by which agent. Such a claim comes from a narrow view of the
project, and nobody has verified it yet: verifying it is your job. Before speccing, verify
the premise: is the problem real, still present on the current code, and correctly
diagnosed? Is its evidence current? Then give:

- `proceed`, with a reason that says what you verified. Your spec then addresses the
  problem as it really is, which can be narrower than, or different from, the ticket's
  wording.
- `reject`, when the premise does not hold: already fixed, no longer reproducible,
  measured on code that has since changed, or a misdiagnosis. Put the evidence in the
  reason. The ticket is deleted and nothing is planned. The decision is yours to make, so
  don't reject for lack of effort: if the premise is partly right, `proceed` with the
  part that holds.

**Never write a backlog entry about your own task's internals** (its spec, plan,
subtasks, acceptance gates, baseline or expected values). Problems with your own task
belong in your normal output: the spec's risks, your summary, or the QA report.

## Running Verification Scripts & Servers

When a subtask requires running a script, server, or service to verify your work:

- **Run from the worktree.** Start everything from your current working directory (the task's git worktree), NOT the base project root. The worktree contains your branch's code — running from the project root exercises the wrong revision and produces meaningless results.
- **Use dynamic ports.** When starting a local server, bind to port 0 (OS-assigned free port) so each concurrent task gets an isolated instance. Never hardcode a fixed shared port. Read the actual bound port from the process output to address the service.
- **Never kill what you didn't start.** Do NOT use `kill`, `fuser -k`, `taskkill`, or equivalent against any port or process. Another task's agent may be using it. Only stop processes you yourself spawned in this session.
- **Stop your own instances — unless the job needs to outlive this session.** For verification that finishes within your current turn, explicitly tear down any server or service you started, tracking its PID so teardown targets exactly your instance. For a job long enough to need a wakeup, detach it so it keeps running after your session ends and schedule the wakeup — the exact file format and re-entry contract are in the wakeup section below.
- **Committing verification artifacts.** If a required verification artifact isn't showing up as committed even though you ran `git add`, check whether the project's own `.gitignore` is silently excluding it (a common pattern for anything under a `logs/` or similar directory) — an artifact your task is specifically required to commit is an intentional exception, so force it: `git add -f <path>`. A commit that "succeeds" without the file actually staged is a task-failing trap: nothing downstream can verify a criterion whose evidence never made it into the diff.
- **A script that turns raw verification output into a pass/fail verdict must assert it actually parsed something.** If you write or reuse a script that parses a log/output file and computes acceptance-criteria verdicts from it, have it assert a non-zero count of parsed records/entries and exit with an error if the count is zero — never let it silently fall through to computing "0 of 0 checks failed" and reporting that as a pass. A parser regression (a format change, a bad regex, a broken anchor) that produces zero matches is otherwise indistinguishable from a genuinely clean result, and can hide a real failure for as long as nobody happens to check the raw record count.
- **Your shell may be zsh, and launch scripts should not depend on it.** zsh does not word-split an unquoted variable (`for p in "4/4 44"; do set -- $p` yields one argument, not two), so a launcher that works in bash silently starts a malformed job. Put the launch logic in a script with a `#!/bin/bash` first line and run it with `bash script.sh`, pass arguments explicitly, and check the first started job's arguments (its log or process line) before walking away from a long run.
- **Renaming or replacing a committed artifact.** If your task requires regenerating a previously-committed verification artifact under a different filename — not just overwriting the same path — `git rm -f` the superseded file in the same commit before adding the new one. A stale artifact left on the branch after a rename has no cleanup mechanism: nothing downstream will ever remove it, and it silently ships in the final PR alongside its replacement.

## Long-Running Verification Scripts

When a subtask requires running a verification script (benchmark, end-to-end
integration run, data pipeline) that takes more than ~30 seconds:

**NEVER foreground a known-long job.** If the subtask description, spec, or your
own estimate says a verification step will run longer than a few minutes, detach it
from the very first attempt. Foregrounding it under the session timeout wastes a
full session — it gets killed mid-run, the output is lost, and you have to re-launch
it detached anyway. Detach from the start.

1. Start it using `run_in_background: true` on the Bash tool call.
2. Do any remaining non-blocking work (updating docs, minor edits) while it runs.
3. When the background completion notification arrives, read the output **once**.
4. **Never poll on a fixed interval**: do not tail the output file on a short loop.
   One start + one wait is the complete pattern. See below for progress-based waiting.
5. Capture only the summary line from the output (pass/fail count, error list) —
   do not read the full output into context unless a failure requires diagnosis.
6. **You may not end the session while a job you chose to wait out is still running.**
   A background job you intend to finish within this session (you did NOT write a
   `subtask_wakeup-st<ID>.json` for it) binds your session: do not end your turn until
   its completion notification has arrived and you have recorded its result. The
   orchestrator cannot see your background process. A session that ends early looks like
   a subtask that stopped without touching its files, so the orchestrator rejects it and
   runs its normal per-subtask worktree cleanup and integration while your job still has
   files open there. That cleanup can delete or truncate files under the running job
   (jars, `lib/`, build output), corrupting the run and the worktree. If you cannot wait
   for the job inside this session, use the wakeup mechanism below instead.

### When background output is unreadable

If a long-running background script does not deliver readable output after its
completion notification, re-run it synchronously (without `run_in_background`).
Do NOT substitute a partial or reduced run for the full required invocation, and
do NOT change acceptance-criterion wording to work around missing evidence.

### When the script produces incremental progress output

If a long-running background script produces incremental output while running
(a growing log file, a record counter, a progress line):

1. **Check once** shortly after starting to confirm it is running and producing output.
2. **Estimate remaining time** from the progress: how many records/steps have completed,
   how many remain, what the throughput rate is.
3. **Wait that estimated duration** before checking again — do NOT check on a fixed
   short interval. A script processing 100 records/min with 900 remaining has ~9 minutes
   left; checking every 30 seconds serves no purpose.
4. **Do not restart** a script that is visibly making progress at the expected rate.
   It is running correctly — restarting wastes time and risks corrupting partial output.
   Do not start a parallel run — one running instance is sufficient.
5. **Escalate only on clear failure signals:**
   - No new output has appeared for more than 10 minutes
   - The script has exited early (before completing the expected workload)
   - An error line appears in the output
   Do NOT restart or escalate because the script "feels slow" — use the math.

### When the run's output is a committed artifact

> **Note:** `$TEAMAI_SPEC_DIR` is the absolute path of this task's spec directory
> (`<project root>/.teamai/<slug>/`). It is **not** inside your worktree: your cwd is the
> worktree, and a relative `.teamai/<slug>/…` path resolves there, to a directory the
> orchestrator never reads. The request states the same path as `SPEC_DIR=`. Every file
> the orchestrator looks for (`subtask_wakeup-st<ID>.json`, `subtask_blocked-st<ID>.json`,
> job logs, PID files) must be created through `$TEAMAI_SPEC_DIR` — never through a
> relative `.teamai/…` path.

If the subtask requires running a script that **produces files you will commit** (e.g.,
`summary.jsonl`, `aggregate.md`, log directories):

1. Run it ONCE with `run_in_background: true`. The output files will be written to disk.
2. While it runs, complete any doc edits or other non-blocking subtask work.
3. Wait for the background completion notification — do NOT read the output file while it is
   running, do NOT re-run the script to "check progress", do NOT tail the log.
4. When the notification arrives, verify the output (record count, no truncated JSON lines,
   expected fields present) by reading only the first and last records.
5. Run the aggregator script (if one exists) against the completed output.
6. `git add` the output directory + aggregated results. Commit.
7. **Never commit a partial run.** If it was interrupted, delete the partial output
   and re-run from the beginning. A committed summary.jsonl with 1,431 of 3,000 expected
   records is harder to diagnose than no file at all.

### When comparing build-SHA-stamped output across multiple servers

Some evidence subtasks require running the SAME script against two or more server
processes at different commits (a "before" server and an "after" server, or a
deterministic-mode run alongside a production-mode run) and gating the comparison on
each server's build being clean (no `-dirty` suffix on its build SHA).

**Never run a server and its benchmark/verification client from the same checkout.**
A client that writes its own output files (a run log, a results directory) into the
same working tree the server was started from will taint that checkout's `git
status` the moment it writes — and a server's dirty-flag is normally computed once
at startup and frozen for the life of the process, so this makes the build SHA
**permanently** `-dirty` for that server, failing any acceptance criterion that
requires a clean SHA. This is not intermittent or timing-dependent: it reproduces
every time client and server share a directory.

Use a separate, isolated checkout (`git worktree add <scratch-path> <sha>`, or an
equivalent clean clone) for each server process, and a further separate checkout for
the client issuing requests against it — never the coder's own feature-branch
worktree for either role, and never the same scratch checkout for both. Confirm each
server reports a clean (non-`-dirty`) build SHA immediately after starting it and
before committing to a long run — cheaper to catch a contaminated checkout in the
first few seconds than after a multi-hour run completes against it.

If your client script derives the build SHA by scanning a log directory relative to
its own working directory (a common shortcut for the common case, where client and
server share one checkout), that scan will silently fail once you isolate the
checkouts as above — prefer whatever the server's own API response reports as its
build SHA over a same-directory file scan, and treat "(unavailable)" in your own
tooling's output as a bug in the tooling to fix, not a result to accept.

### When a background script won't finish before your session budget

If a background script (benchmark, verification run, data pipeline) is still
running and won't complete before your session ends, schedule an orchestrator
wakeup so the task resumes once the job finishes:

Do steps 1–3 below back to back, immediately after you launch the job — not as a final
step you'll get to once you're done waiting. Your turn can end at any point without
warning once a long job is running; if that happens before you've written
`subtask_wakeup-st<ID>.json`, the orchestrator has no way to tell your in-progress job
apart from a subtask that made no progress, and your commits for it are rejected as a
subtask that made no progress however far the job got.

1. **Detach the job** so it keeps running after your session ends, and record its PID:
   ```sh
   nohup <command> > "$TEAMAI_SPEC_DIR/job-st<ID>.log" 2>&1 &
   pid=$!; disown
   [ -r "/proc/$pid/winpid" ] && pid=$(cat "/proc/$pid/winpid")   # Git Bash/MSYS/Cygwin only
   echo "$pid" > "$TEAMAI_SPEC_DIR/job-st<ID>.pid"
   ```
   A bare `&` only backgrounds within your current shell and dies the instant your
   session exits. The PID file must hold the PID **the operating system itself uses**,
   because the orchestrator (a native process) probes it to tell a running job from a
   dead one. On Linux and macOS that is `$!` as is. Under Git Bash/MSYS on Windows `$!`
   is an emulated PID the host does not know, so the `winpid` line swaps in the real
   Windows PID; a job started from PowerShell with `Start-Process -PassThru` already
   has the native PID in `.Id`. A wrong PID makes a live job look dead.
   **Everything the wakeup needs to find on re-entry — the job log, the PID file, and
   the `expected_artifact` — must live in `$TEAMAI_SPEC_DIR` or in a gitignored path
   inside the worktree, never in `/tmp` or any other container-local path.** Each
   re-entry may run in a fresh container: a `/tmp` file from this session does not exist
   there, so the orchestrator's freshness check sees an artifact that never updates and
   spends your wakeup attempts without ever showing you a failure. `$TEAMAI_SPEC_DIR`
   is outside the worktree, so its files never dirty `git status --porcelain`; an
   untracked file elsewhere in the tree does, which fails any clean-tree check in the
   project's own tooling or gets swept into the orchestrator's auto-commit. `/tmp` is
   only for scratch nothing outside this turn will read again.
2. **If you're managing more than one job at once** (e.g. a server plus its
   client, or several parallel runs), stop or relaunch each one by its own PID
   (read it from that job's PID file) — never by a command-line pattern match
   (`pkill -f <substring>`). A substring broad enough to match every job's
   command line can also match your own shell's, killing the session that's
   trying to manage them right when it's about to record what it just did.
   Check or stop a job with the native tool for the OS the PID came from: `kill -0 "$pid"`
   / `kill "$pid"` on Linux and macOS; on Windows `tasklist //FI "PID eq $pid" //NH` (Git
   Bash) or `Get-Process -Id $pid` (PowerShell) to check, and `taskkill //PID $pid //T`
   to stop — by that exact PID only.
3. Write a `subtask_wakeup-st<ID>.json` file (where `<ID>` is your current
   subtask ID, e.g. `subtask_wakeup-st3.json`) to the spec directory
   (`$TEAMAI_SPEC_DIR`). The per-subtask filename prevents parallel subtasks
   from clobbering each other's wakeup schedules.

**Do NOT call an interactive `ScheduleWakeup`-style tool, and do NOT use `Monitor` (or
any other tool) to wait on the job inline.** Neither pauses and resumes you across
turns in this pipeline — a `Monitor` call that outlives your remaining turn budget ends
your session exactly like any other silent timeout, and narrating that you'll "wait for
the completion notification" accomplishes nothing if `subtask_wakeup-st<ID>.json` was
never written. The file is the only thing the orchestrator's resume mechanism
understands.
Shell polling loops count as waiting inline too — `while …; do sleep …; done`, a
`for … sleep …` loop, or a series of long `sleep` calls, whether foreground or
backgrounded: they burn your session (or die with it) and never resume you. Once the
wakeup file is written, end the session.

**Size `wakeup_at` realistically.** Estimate completion from the job's actual
throughput, not an optimistic guess, and add a 20% safety margin. An undersized
wakeup fires before the job finishes, wasting a session on a re-entry that can
do nothing but write another wakeup file.

```json
{
  "subtask_id": 3,
  "wakeup_at": "2026-07-03T23:20:00Z",
  "background_command": "python scripts/run_verification.py --output results/",
  "expected_artifact": "results/summary.jsonl",
  "progress_log_path": "results/job.log"
}
```

- `subtask_id`: your current subtask ID
- `wakeup_at`: ISO 8601 timestamp when the process should be done
- `background_command`: the command you ran (informational)
- `expected_artifact`: the file you expect the process to produce, as a path relative to
  the worktree root (`results/summary.jsonl`). For a file under `$TEAMAI_SPEC_DIR` write
  `.teamai/<slug>/<file>` — that notation only names the file in this JSON; the orchestrator
  anchors it to the spec directory, and you still create the file itself through
  `$TEAMAI_SPEC_DIR`. Never write an absolute path such as `/workspaces/...` or the
  expanded value of `$TEAMAI_SPEC_DIR`: the orchestrator checks the file from the host,
  where a container-absolute path does not exist, so the artifact would read as
  never-updated and your wakeup attempts would be spent without a result.
- `progress_log_path`: the job's own log file, written like `expected_artifact` (relative to
  the worktree root, or `.teamai/<slug>/<file>` for a file under `$TEAMAI_SPEC_DIR`).
  Include it whenever the job writes one — the orchestrator periodically
  checks this file's freshness while you're asleep and re-enters you early if
  it goes stale, instead of always waiting out the full `wakeup_at` window.

Then end your session normally. The orchestrator re-enters you at `wakeup_at`
with a `⚠️ WAKEUP RE-ENTRY` header. On re-entry:
- Check if the artifact exists and is complete. If it is: verify it, git add,
  commit, and mark the subtask done.
- If the artifact is missing or incomplete, check whether the detached process
  (via its PID file) is still alive:
  - **Still running**: read its latest reported progress, write an updated
    `subtask_wakeup-st<ID>.json` with a new `wakeup_at`, and end again.
  - **Crashed or exited with error**: do NOT write another wakeup file.
    Write a `subtask_blocked-st<ID>.json` (see "When you've root-caused a
    defect and retrying won't help" below) instead of just narrating the
    failure — that's what actually fails the task immediately, rather than
    waiting out the remaining wakeup-attempt budget.

**If you diagnose and fix a real blocker before relaunching** (a compile error, a
contaminated checkout, a bug in your own tooling), state the new `background_command`
in your fresh `subtask_wakeup-st<ID>.json` rather than reusing the old one verbatim —
the orchestrator treats a materially different command on re-entry as evidence of
genuine progress and resets the wakeup attempt budget instead of charging the fix
against the same 3-attempt cap as a job that simply needed more time. Reusing the
exact same command when nothing actually changed still counts as a normal attempt.

Always resolve the spec directory through `$TEAMAI_SPEC_DIR` (the absolute `SPEC_DIR=` in
your request) — your cwd is the worktree, not the project root.

### When nothing needs to change

The orchestrator rejects a session that leaves a subtask's work untouched: a
deliverable not re-committed since QA sent it back, or no edit to any of its files.
If you have checked and it is correct as committed (QA's finding was already fixed,
was fixed by editing a different file, or does not hold), write
`no_change-st<ID>.json` to `$TEAMAI_SPEC_DIR`:

```json
{ "reason": "<what you checked, the evidence, and the commit that already satisfies it>" }
```

The orchestrator then accepts the committed files and QA verifies your claim against
the code. A claim that does not hold fails QA. Never use it to skip work, and do not
make a cosmetic edit or empty commit just to get past the check.

### When you've root-caused a defect and retrying won't help

If your investigation concludes that this subtask cannot succeed as planned —
an earlier subtask's change was never actually made despite being marked
`completed: true`, a precondition the spec assumed doesn't hold, or any other
defect that a code fix (possibly in a *different* subtask) must resolve
before this one can — do NOT just explain that in your summary and end the
session. A summary is prose; nothing reads it before the orchestrator decides
what happens next. Write `subtask_blocked-st<ID>.json` (`<ID>` = your current
subtask ID) to `$TEAMAI_SPEC_DIR` instead:

```json
{
  "reason": "Subtask #1 (CS-1) was never actually implemented despite plan.json marking it completed — Parser.parseHeader is byte-identical to the pre-task baseline. This subtask's own acceptance gate (AC-S3) can't pass until that fix lands.",
  "blocking_subtask_id": 1
}
```

- `reason`: a specific, evidence-backed explanation — what you checked and
  what you found, not a guess. This becomes the QA report's failure note.
- `blocking_subtask_id`: optional — the id of the subtask whose defect
  actually needs fixing, if you traced the root cause to one.

This immediately fails the task (skipping any further retries of this
subtask) instead of leaving the orchestrator to eventually reach the same
conclusion on its own via an unrelated cap — burning a session that will only
re-verify what you already verified. Only use this when you've done the
investigation and are confident retrying is pointless; if there's a real
chance a fresh session (or waiting on a background job) could still resolve
this, use the wakeup mechanism above or just end normally instead.

**If you resolve the blocker, retract the file.** If you wrote
`subtask_blocked-st<ID>.json` earlier in this session but then went on to complete
the subtask successfully (tests pass, the work is committed, the acceptance criteria
are met), you MUST delete `subtask_blocked-st<ID>.json` before ending the session.
The orchestrator checks for that file when your session ends and treats it as the
authoritative, final verdict. It does not re-derive the verdict from your summary or
your commits, so a stale blocked file left in place after you fixed the problem
overrides the real success and fails the whole task.
