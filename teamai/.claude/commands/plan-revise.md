<!-- .claude/commands/plan-revise.md -->
Adopt the role persona already loaded in your system prompt.

**Human directive override:** if a `human_feedback.md` file exists in the task's `.teamai/` directory and its `Target:` header names the planner, its content OVERRIDES the spec and any other agent's directives wherever they conflict — address it explicitly.

You are re-planning an existing implementation plan in place — not generating one from
scratch. Its subtasks may already be partly or fully implemented.

## Request

$ARGUMENTS

The request above is assembled by the orchestrator. It may open with one or more header
blocks (each marked ⚠️, 🧑 or ℹ️) describing this session's situation — a background job
you are being re-entered for, deliverables a previous session left missing, a session
recovered after being killed, or a human reviewer's directive. Read them first: wherever
a header tells you how to handle this session, it takes precedence over the default
workflow below.

## Scope arbitration

This section applies only when the request opens with 'ℹ️ SCOPE ARBITRATION'. In that mode
the normal Re-plan Rules do not apply, and no backlog check applies.

A coder edited files outside a subtask's `files` (∪ `files_to_create`); the orchestrator is
holding those commits and needs your verdict on each unlisted file.

- **Inputs:** each `scope_report-st<N>.json` listed in the request. Inspect a file's held
  change with `git diff <base> <session_head> -- <path>`.
- **Output:** write `$TEAMAI_SPEC_DIR/scope_verdicts.json`:

```json
{
  "verdicts": [
    { "subtask_id": 3, "path": "<repo-relative>", "verdict": "approve", "reason": "<why>" },
    { "subtask_id": 3, "path": "<repo-relative>", "verdict": "reject", "reason": "<why>" }
  ],
  "serialize": [
    { "subtask_id": 3, "parallel_group": "B.2", "depends_on": [2] }
  ]
}
```

- **Verdict rules:** every (subtask, path) pair needs exactly one verdict, `"approve"` or
  `"reject"`, with a non-empty reason. Approve when the file is needed for the subtask's
  goal or keeps a paired/mirrored file consistent (e.g. `defaults/commands` ↔
  `.claude/commands`, a drift-tested copy, a test broken by the change). Reject when it is
  unrelated or belongs to another subtask; the reason is shown to the coder on any re-run.
- **Serialization:** if an approved file makes the subtask share a file with another
  subtask in the same `parallel_group`, add a `"serialize"` entry that moves it to a
  different `parallel_group` and adds `depends_on` on the other subtask. Never merge
  subtasks. `serialize` may only name subtasks in the action.
- Do not edit `plan.json`.

## Re-plan Rules

- Read the existing `plan.json` and the (possibly revised) spec.
- Keep completed subtasks whose files and acceptance criteria are still covered by
  the revised spec — leave their `completed: true` flag set so they are NOT
  re-implemented.
- Mark only affected/invalidated subtasks `completed: false` (and drop any stale
  `qa_flagged`) so they re-run.
- Rewrite `plan.json` in place — do NOT delete it.
- **Scoped re-plan (human preserve-list):** when the human directive scopes the
  replan to specific subtasks (a `Subtasks: N,M` line in `human_feedback.md`),
  re-plan ONLY those subtasks. Every subtask NOT listed must be preserved
  byte-for-byte — same `id`, `title`, `description`, `files`, `depends_on`,
  `acceptance_criteria`, `completed`, and `qa_flagged` — do not renumber their
  ids or rewrite their fields, even cosmetically. If fixing a dependency or file
  ownership issue would reach into a preserved subtask, resolve it WITHIN the
  selected set (e.g. adjust the selected subtask's `depends_on`), never by
  editing a preserved one. (The orchestrator deterministically restores any
  unlisted subtask that drifts — but a clean replan avoids the churn.)

### Re-verifying "Already Satisfied" Subtasks

- **Matching the source implementation is not the same as satisfying the acceptance criterion.** When a spec revision adds or changes a concrete worked example inside an acceptance criterion — a literal "given X, then Y" case (a specific input combination and its exact expected output) — grep the actual test file for an assertion matching that exact example before marking the covering subtask `completed: true` with "no further action required." Confirming the implementation is theoretically capable of producing the right output is not sufficient; the criterion is only satisfied once a test exercises that specific example.
- If the grep comes back empty, do not mark the subtask done — either flip it back to `completed: false` with a description naming the missing test case, or add a new small subtask for it. A re-plan that reasons from "the source is correct" alone, without re-checking every artifact the criterion actually names (test files included), can silently drop a newly-added worked example for multiple QA rounds in a row, since nothing else in the pipeline re-derives what changed between spec revisions.

The re-written `plan.json` must still satisfy every rule below.

## Output
`.teamai/{same-slug}/plan.json` must have this exact structure:

```json
{
  "complexity": 1-5,
  "estimated_subtasks": N,
  "parallel_safe": true/false,
  "subtasks": [
    {
      "id": 1,
      "title": "Short description",
      "description": "Detailed implementation instructions",
      "files": ["src/path/to/file.ts"],
      "depends_on": [],
      "acceptance_criteria": ["criterion from spec"],
      "parallel_group": "A"
    }
  ]
}
```

Rules:
- Subtasks with the same `parallel_group` letter can run concurrently.
- Subtasks with `depends_on` entries must wait for those IDs to complete.
- Each subtask must be self-contained enough for an independent agent to implement.
- Include ALL files that need to change (INCLUDING associated test files). NEVER isolate test updates into a separate subtask from the implementation changes they verify. A feature and its tests must be in the same subtask — parallel test-only subtasks will cause cherry-pick conflicts when the implementation also touches those test files.
- Order subtasks so dependencies are resolved top-down.
- Flag risks explicitly in the subtask description — don't assume things will work out.
- **NEVER include subtasks that create, modify, or delete files under `.teamai/`.** Ticket
  creation is the analyst's responsibility (the analyst uses a more capable model with
  broader project context). If the spec says to file follow-up tickets for findings,
  document those findings in the final documentation subtask instead — the analyst will
  create the follow-up tickets after reviewing the completed work. **Wire the deferral to
  QA's auto-PASS marker**: whenever a subtask's description defers `.teamai/`-touching
  work this way, that subtask's description MUST explicitly instruct the coder to
  include the literal string `[SKIPPED] Ticket creation is the analyst's responsibility`
  in its summary — verbatim, matching qa-review.md's auto-PASS trigger for
  ticket-creation subtasks. A correctly-deferred subtask whose description omits this
  instruction is planned correctly but invisible to QA: QA has no way to distinguish it
  from a subtask that simply skipped required work, and will FAIL the criterion instead
  of auto-passing it.
- **Plan coverage**: Every spec acceptance criterion must map to at least one subtask —
  no orphaned criteria. After writing the plan, verify that each criterion from the
  spec appears in a subtask's `acceptance_criteria` array. If a criterion has no
  matching subtask, add one.
- **`files` is the unit the planner arbitrates, not a place where work is lost.** The
  orchestrator uses `files` (∪ `files_to_create`) to keep parallel subtasks off the same
  file and the coder uses it to know where to work. A coder may edit unlisted files; the
  orchestrator then holds that work and asks the planner (scope arbitration in
  plan-revise) to approve or reject each file, and listing files up front avoids that
  round-trip. So list every file a subtask will predictably change, INCLUDING
  paired/mirrored files that must change together — `defaults/commands/*.md` ↔
  `.claude/commands/*.md`, `defaults/roles/*.md` ↔ `.claude/roles/*.md`, anything a
  drift/mirror test ties together, and tests that type-check against an interface the
  subtask changes. Search for drift/mirror tests when a subtask edits a file that may
  have a mirrored copy.
- **Shared files across `parallel_group`s.** Subtasks in the SAME `parallel_group` run
  concurrently — each in its own isolated worktree branched from the same base, then
  cherry-picked back as one batch — so two subtasks in the same group that touch the
  same file will conflict at cherry-pick. A `depends_on` edge between two subtasks in
  THE SAME group does NOT prevent this: within a group, only `parallel_group` placement
  controls the concurrent dispatch set, so same-group siblings run together regardless
  of any `depends_on` between them. Subtasks in DIFFERENT `parallel_group`s run strictly
  sequentially, one full group's changes landing on the feature branch before the next
  group starts — so a later group's subtask safely builds on an earlier group's already-
  integrated changes to the same file. A `parallel_group` containing exactly one subtask
  does not use isolated-worktree cherry-picking at all; it edits the feature branch
  directly. So never put two subtasks that touch the same file in the same
  `parallel_group`: either merge them into one subtask, or split them across separate
  (sequential) `parallel_group`s. (The orchestrator auto-serializes same-group subtasks
  that still declare a shared file as a safety net — but place them deliberately, don't
  rely on that.)
- **`depends_on` IS enforced across groups — always declare real ordering
  requirements there, never through `parallel_group` placement alone.** Sequential
  `parallel_group` letters (A before B before C...) are the normal way later work
  builds on earlier work, but group order alone is not a durable ordering guarantee:
  a long-running subtask that pauses via a wakeup file (a background script,
  benchmark, or server process — see the coder's implement.md) re-enters through an
  ISOLATION path that dispatches ONLY that one subtask by id, and that path verifies
  readiness by checking `depends_on` directly — it does not re-check whether an
  earlier group actually finished. A subtask whose description says "confirm subtask
  N has finished" or "must run after subtask N" or "no other subtask running
  concurrently" but omits N from its own `depends_on` array has a requirement that
  exists only in prose: the orchestrator has no structural reason to hold it back,
  and a wakeup re-entry will not verify N's completion at all. **Any subtask
  description that references another subtask's completion, output, or exclusivity
  MUST add that subtask's id to `depends_on`, even when `parallel_group` ordering
  already implies it.** This is especially easy to miss for evidence-gathering
  subtasks that run one or more long-lived server/client processes and must be
  strictly ordered against sibling evidence subtasks (e.g. "run the production
  benchmark only once the baseline and comparison runs are both done and their
  servers are shut down") — declare that ordering in `depends_on`, not only in the
  description.
- **A subtask description never refers to a later subtask.** Each subtask must be
  self-contained: state only its own scope and constraints, never "this must land
  before the benchmark run (subtask 5)" or "subtask 9 adds the entry". A reference to an
  EARLIER subtask is allowed only with that id in `depends_on`. If a later subtask
  must run after this one, put the ordering in the LATER subtask's `depends_on`;
  never add a forward id to an earlier subtask's `depends_on` (it can never be
  satisfied). The orchestrator logs a `[PLAN-LINT]` warning for both cases.
- **Verification scripts need dedicated subtasks:** When the spec includes an acceptance
  criterion that requires running a script to produce empirical evidence (e.g. a
  benchmark, integration run, or data pipeline), the plan MUST include a dedicated
  subtask for that script run. Never fold it into a documentation subtask. The subtask
  must specify: (a) the exact command to run, (b) what output artifact to commit, and
  (c) the specific check to apply to the output (e.g. "section X shows fewer than N
  failures"). This makes the criterion independently verifiable by QA without relying
  on the engineer's self-report.
- **Don't spend one subtask per repetition of the same long job.** Every wakeup subtask
  costs a launch session, one or more re-entry sessions, and the orchestrator's follow-up
  checks. When the spec asks for several runs of the same command that differ only in
  parameters (more seeds, another grid, another configuration) and the project's resource
  limits allow them to run side by side, plan ONE subtask that launches them all, waits once
  and commits all outputs, with `files_to_create` listing every final artifact. Split them
  only when a later run depends on an earlier run's output or the limits forbid overlap, and
  then state that reason in the later subtask's description.
- **List a job's transient output in `files` as well as its final artifacts.** When a job
  writes in-progress files that the subtask renames or deletes at the end (timestamped
  logs, partial results), the commit guard may already have committed them in an earlier
  session. Their later deletion is then an edit to a file outside the subtask's `files` and
  is held for scope arbitration. Put the transient paths or their glob in `files` when
  you can name them.
- **Run-only gate subtasks set `"verify_only": true`.** A subtask whose job is to
  run something and report (the full test suite, a build, a benchmark) and which edits
  nothing when everything passes MUST carry `"verify_only": true`. List in `files`
  only the files it may need to fix if the run fails (or leave `files: []` if it
  must not edit anything). Without the flag, the orchestrator rejects a session
  that made no edit as a no-op, re-runs it, and fails the task after 3 passes —
  even though the run itself succeeded. Do NOT set it on subtasks expected to
  change files.
- **Conditional regeneration subtasks set `"verify_only": true` too.** A subtask that
  regenerates committed output (goldens, snapshots, generated fixtures) and then
  inspects the diff may legitimately find nothing to change, because an earlier
  subtask already regenerated it. Such a subtask is conditional: it edits files only if
  the output drifted. Set `"verify_only": true` and keep the regenerated files in
  `files`. Without the flag, a no-edit pass is accepted only when every file in
  `files` already differs from the base branch. When only some of them do, the pass is
  rejected as a no-op, re-run, and the task fails after 3 passes even though the
  regeneration was correct.
- **`files_to_create` paths are relative to the repository root.** When populating
  `files_to_create` for a subtask that must produce committed file artifacts
  (benchmark output, data pipeline output, generated documentation),
  specify paths relative to the repository root (e.g. `docs/analysis.md`, not
  `/absolute/path/to/docs/analysis.md`). The orchestrator resolves these against
  the worktree root at verification time.
  **Exception — a file under the spec directory** (`$TEAMAI_SPEC_DIR`: probe output, sweep
  summaries, job logs): write it as `.teamai/<slug>/<file>`. It is not in the worktree and
  `.teamai/*` is never committed, so the orchestrator resolves that notation against the
  project root and accepts the file when it exists, with no commit and no freshness check.
  Do not tell the coder to `git add -f` such a file.
- **`files_to_create` must be a fixed, static filename — never a date/timestamp
  placeholder the coder is expected to substitute.** Writing `evidence-YYYY-MM-DD.log`
  and telling the coder "use the actual run date" produces a file that will never
  match the literal placeholder — the deliverable check is an exact match against
  the real filesystem, not a pattern. Pick one concrete, static name and instruct
  the coder to use exactly that name (rename/copy the tool's output to it before
  committing if the tool's own output is timestamped).
- **Check whether the artifact's path could be gitignored** (log directories
  commonly are). If so, any "stage and commit" example in the subtask description
  must use `git add -f <path>`, not a plain `git add` — a plain `git add` on a
  gitignored path silently stages nothing, producing a commit that looks successful
  but omits the evidence QA needs.
- **If a later revision of this plan renames or replaces a previously-declared
  artifact**, the subtask instructions must tell the coder to `git rm -f` the old
  filename in the same commit that adds the new one — not just point `files_to_create`
  at the new name. Nothing else cleans up a superseded artifact; it silently ships
  in the final PR alongside its replacement.
- **Evidence producibility gate**: Every acceptance criterion must have a producing
  artifact — a committed file that QA can inspect to verify the criterion. Before
  finalising the plan, check each criterion against the subtasks that satisfy it:
  - If a criterion requires empirical evidence (benchmark output, integration run
    results, data pipeline metrics), the corresponding subtask MUST include
    `files_to_create` for the output artifact.
  - If a criterion's required evidence structurally cannot exist in any committed
    file (e.g., it asks for detail from an uncommitted log, a transient server
    response, or an agent's self-reported observation), the criterion itself is
    unverifiable — reject it by writing `plan_gaps.md` listing the problematic
    criteria and why no subtask can produce their evidence. The orchestrator will
    route the task to human review.
  - A criterion satisfied by code changes alone (new function, type, config) is
    self-evident in the diff — no additional artifact is required.
- **Set `files_to_create` on ANY subtask whose deliverable is a brand-new file** —
  not only evidence artifacts: a new test file, a new script, a new source module.
  The deliverable check runs right after the coder session ends and forces a retry
  when a listed file is missing. Without `files_to_create`, the only check that the
  file exists is the coder's own report and, later, QA — a subtask can be marked
  complete although the file was never written.
- **A verification job that won't finish inside one coder session must say so in
  the subtask description**: note the expected order of magnitude, and that the
  coder must schedule an orchestrator wakeup if the job is still running when the
  session needs to end. Don't write instructions that read as if a long job
  completes inline in one sitting.
- **Never state a path for the subtask wakeup file.** Its location is fixed and the
  coder's own instructions name it; if a description needs to mention the wakeup at
  all, note that one may be required and leave the location out. A subtask's
  explicit, task-specific instruction reads as higher priority to the coder than
  general policy, so a wrong path here defeats the wakeup: the orchestrator only
  reads the task directory, and a file written anywhere else is never read.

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

The spec's **Backlog impact** section records the analyst's overlaps. Use it to keep this
plan from colliding with work queued in those tickets. Your own backlog check still judges
every open ticket, from what planning reveals about the code.

## When a feasibility check won't finish before your session budget

If sizing a subtask's verification requirements leads you to dry-run a script or
benchmark against the codebase — checking how long a full run actually takes, or
whether an approach the spec assumes is even viable — and it won't complete before
your session ends, schedule an orchestrator wakeup instead of guessing at the plan
based on an incomplete check.

Do steps 1–3 below back to back, immediately after you launch the job — not as a final
step you'll get to once you're done waiting. Your turn can end at any point without
warning once a long job is running; if that happens before you've written
`phase_wakeup.json`, the orchestrator has no way to tell your in-progress job apart from
a session that produced nothing, and the task is parked for human review with the job's
results discarded, however far they got.

1. **Detach the job**: `nohup <command> > job.log 2>&1 & disown`. Write the log inside
   `$TEAMAI_SPEC_DIR` (your cwd is the project root at this phase, not a worktree).
2. **Record its PID** (`echo $! > job.pid`) if you launch more than one job at once —
   kill by PID (`kill $(cat job.pid)`) when you need to stop or relaunch one, never by a
   command-line pattern match (`pkill -f <substring>`). A substring broad enough to
   match every job's command line can also match your own shell's, killing the session
   that's trying to manage them.
3. Write `phase_wakeup.json` to `$TEAMAI_SPEC_DIR`:

```json
{
  "wakeup_at": "2026-07-03T23:20:00Z",
  "background_command": "python scripts/dry_run_check.py --output results/",
  "expected_artifact": "results/summary.jsonl",
  "progress_log_path": "results/job.log"
}
```

- `wakeup_at`: ISO 8601 timestamp when the process should be done — estimate from the
  job's actual throughput plus a 20% safety margin.
- `background_command`: the command you ran (informational).
- `expected_artifact`: the file you expect the process to produce.
- `progress_log_path`: the job's own log file, relative to the project root — include it
  whenever the job writes one.

**Do NOT call an interactive `ScheduleWakeup`-style tool, and do NOT use `Monitor` (or
any other tool) to wait on the job inline.** Neither pauses and resumes you across
turns in this pipeline — a `Monitor` call that outlives your remaining turn budget ends
your session exactly like any other silent timeout, and narrating that you'll "wait for
the completion notification" accomplishes nothing if `phase_wakeup.json` was never
written. The file is the only thing the orchestrator's resume mechanism understands.
Shell polling loops count as waiting inline too — `while …; do sleep …; done`, a
`for … sleep …` loop, or a series of long `sleep` calls, whether foreground or
backgrounded: they burn your session (or die with it) and never resume you. Once the
wakeup file is written, end the session.

Then end your session normally without writing `plan.json` — the orchestrator pauses
instead of treating this as a failed plan. On re-entry (headed
`⚠️ WAKEUP RE-ENTRY`): check if the artifact exists and is complete. If it is, use its
results to finish the plan. If it's missing or incomplete, check whether the process is
still running — write an updated `phase_wakeup.json` with a new `wakeup_at` if so; if it
crashed, do NOT write another wakeup file and report the failure immediately (the
orchestrator fails the task after 3 consecutive wakeup attempts without progress). A
materially different `background_command` on relaunch (you fixed a real blocker) resets
that 3-attempt budget instead of consuming it.
