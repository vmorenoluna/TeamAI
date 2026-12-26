@.claude/teamai-workflow.md
# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

TeamAI is an Electron desktop app that orchestrates multi-agent Claude Code CLI workflows. It replaces manual CLI usage with a native desktop UI that spawns and manages Claude CLI subprocesses, enabling parallel agent sessions (planner, coder, qa-reviewer, etc.) for automated software development pipelines.

All source code lives in the `teamai/` subdirectory. Run all commands from there.

## Commands

```bash
cd teamai
npm run dev                # Dev server (React HMR on :3002)
npm run build              # Production build (Next.js)
npm run build:server       # Bundle server.ts with esbuild
npm run build:electron     # Run both build + build:server
npm run start              # Start production server (:3000)
npm run electron:dev       # Launch Electron in dev mode (connects to :3002)
npm run electron:start     # Launch Electron in production (:3000, auto-builds first via prehook)
npm run lint               # ESLint check
```

Run the process manager test script:
```bash
cd teamai
npx tsx scripts/test-process-manager.ts
```

> **Talking to the test server from a script or test?** Don't hardcode `localhost:3001` — import `getTestServerUrl()` from `teamai/scripts/servers.ts` (which reads the `PORT` literal from `playwright.config.ts`).
>
> **Talking to the dev server (npm run dev or electron:dev) from a script or test?** Don't hardcode `localhost:3002` — import `getDevServerUrl()` from the same `teamai/scripts/servers.ts` (which reads the `PORT` literal from `package.json`'s `dev` script).

### Pre-Commit Testing

**Before every commit, run the full test suite:**

```bash
cd teamai && npm run precommit
```

This runs `test:all` which chains: **typecheck → lint → unit + integration tests → E2E tests → changelog test**. CI runs the same suite as `test:all:coverage` (vitest coverage collected alongside a single E2E run; the coverage HTML report is uploaded as a build artifact). The pre-commit hook (`./.husky/pre-commit`) runs a fast subset automatically (typecheck + lint-staged + vitest), but does NOT run E2E or changelog tests — those must be run manually before pushing.

Individual test commands:

```bash
cd teamai
npm run typecheck        # tsc --noEmit
npm run lint             # eslint --max-warnings 0
npm run test:unit        # vitest run --exclude "tests/integration/**"
npm run test:integration # vitest run tests/integration
npm run test             # vitest run (unit + integration)
npm run test:e2e         # playwright test (full suite, ~30 min)
npm run test:e2e:smoke   # playwright test (5 critical specs, ~2 min)
npm run test:changelog   # bash tests/unit/changelog-parsing.test.sh
npm run test:all         # typecheck + lint + vitest + playwright + changelog
npm run test:all:coverage # test:all with vitest coverage (one E2E run) — this is the CI gate command
npm run precommit        # alias for test:all with a banner
```

> **Windows note:** npm scripts run under `cmd.exe` on Windows, which does not
> strip single quotes the way a POSIX shell does. Glob arguments passed to a
> script's CLI flags (e.g. `--exclude`) must use double quotes, not single
> quotes, or the quote characters end up as part of the literal glob and
> silently match nothing.

Vitest runs via `vitest.workspace.ts`, not a single `vitest.config.ts`: the integration tests that create real git worktrees (`worktree-commondir-patching`, `worktree-unpushed-commits`, `create-pr-conflict`, `crash-recovery`) run in their own single-worker `worktree-serial` project so no two of them ever call `git worktree add` concurrently with each other; everything else runs in the `default` project at normal parallelism.

> **Git-hook env leak, not a filesystem race:** running `git worktree add` inside these tests could fail with `'.../index.lock': No such file or directory` — this looked like a Windows filesystem race (and the retry-with-cleanup mitigation in `tests/utils/git-worktree.ts` helps with genuine transient races), but the real cause was that `git commit`'s pre-commit hook sets `GIT_INDEX_FILE` (and friends) pointing at the *outer* repo's `.git`, and every child process the hook's `npx vitest run` spawns inherits it — including `git init`/`git worktree add` in the completely unrelated temp repos these tests create, which then resolve the wrong repository. `tests/global-setup.ts` and `tests/vitest-setup.ts` strip `GIT_INDEX_FILE`/`GIT_DIR`/`GIT_WORK_TREE`/etc. from `process.env` at test-run startup so this can't reproduce there. Only ever reproduced when triggered via a real `git commit` (the env vars aren't set otherwise), which is why isolated manual `vitest run` attempts wouldn't show it.

> **Always use `npm run test:e2e` (or `test:e2e:smoke`), never `npx playwright test` directly.**
> The `pretest:e2e` and `pretest:e2e:smoke` hooks run port 3001 cleanup which
> prevents orphaned server processes from blocking subsequent test runs.
> The smoke suite covers the 5 most critical areas (sidebar, task detail,
> kanban, settings, workflow) and completes in ~2 minutes — ideal for
> pre-commit verification.

### Build & Start Pre-Hooks

Several npm scripts use `pre<name>` hooks to auto-run prerequisite steps:

| Command | Pre-hook (`pre<name>`) |
|---|---|
| `npm run electron:start` | `preelectron:start` → `npm run build:electron` (builds Next.js + server first) |
| `npm run test:e2e` | `pretest:e2e` → `node scripts/clear-port-3001.mjs` |
| `npm run test:e2e:smoke` | `pretest:e2e:smoke` → `node scripts/clear-port-3001.mjs` |

Shared build step (`build:electron`):
```bash
npm run build:electron     # equivalent to: npm run build && npm run build:server
```

This script is reused by `preelectron:start`, `electron:build`, `electron:build:mac`,
`electron:build:linux`, and `electron:build:all` — keeping the build pipeline
definition in one place.

## Architecture

### Main Process

TeamAI runs as two Node processes (ADR 011, `teamai/adr/011-engine-child-process.md`):

- **API server** (`server.ts`, `TEAMAI_PROCESS_ROLE=api`): Next.js pages and server actions plus the WebSocket. It owns no pipeline state in memory.
- **Engine** (`engine.ts` → `src/engine/engine-main.ts`, `TEAMAI_PROCESS_ROLE=engine`): a child process forked by the API server (`startEngine()` in `src/engine/engine-host.ts`). It owns the `processManager`, `getOrchestrator()`, auto mode (`setAutoModeState`, the tick loop, CI polling), `runInBackground()` and its result registry, `containerManager`, terminals and the role-refinement watcher, and runs the boot sequence (recovery, auto-resume, sweeps). A slow pipeline phase therefore can never block a page render, a server action or the WebSocket.

**`processManager`, `getOrchestrator`, `runInBackground`, `setAutoModeState` and `containerManager` are engine-only.** Never import them into server actions, pages, components or `server.ts`. Server actions reach them through `engineCall('<area>.<method>', [params])` from `src/engine/engine-client.ts` (`engineNotify` for fire-and-forget); the logic lives in `src/engine/handlers/` (`tasks`, `orchestrator`, `background`, `auto-mode`, `terminals`, `sessions`, `containers`, `role-refinement`, merged in `handlers/index.ts`). `src/app/actions/*` files are thin wrappers that validate input, call the engine and `revalidatePath`. `engine-client.ts` imports only `protocol.ts` and types, so using it never loads the engine into the API process.

**The engine is the only writer of task state** (`TaskStore` writes, `events.jsonl`, pipeline artifacts). The API process only reads `.teamai/` from disk. `src/lib/process-role.ts` enforces the boundary: `getProcessRole()` returns `api | engine`, or `undefined` when no role is set (tests, scripts), and `assertNotApiProcess(what)` throws `EngineBoundaryError` when engine-only work is attempted from the API process.

**IPC:** `src/engine/protocol.ts` defines the messages (`call`/`notify`/`shutdown` to the engine; `ready`/`result`/`event` back). Engine events (`phase-change`, `action-result`, `agent-event`, `terminal-data`, `task-updated`, …) are re-emitted on `appEvents` in the API process, and `server.ts` broadcasts them over the WebSocket (`src/engine/ws-relay.ts`). If the engine crashes it is restarted and the agents it left behind are reaped; calls in flight fail with `EngineUnavailableError` and the user retries.

**Cancellation:** `cancelPipeline` marks the pipeline `cancelled`; it does not wait for the in-flight phase. A cancelled run throws `PipelineCancelledError` at safe points: session spawn (via `sessionOpts`) and explicit `throwIfCancelled` checkpoints in merge / create-pr / rebase / reconcile. Every takeover (`moveTaskToPhase`, `runTask`, `approveTask`, `rejectTask`, `stopTask`, `restartCurrentPhase`) first awaits `awaitCancelledRun(taskId)` (timeout 5 min, `PipelineCancelTimeoutError`), so a worktree is never removed under a running git sequence. A cancelled run never writes task state: `advancePhase`, `persistAndEmitPhase`, `savePipelineState`, `writeCompletionSummary` and rate-limit/wakeup scheduling are no-ops, and `_handleRunFailure` returns `'superseded'`. Any new entry point that registers a pipeline must call `awaitCancelledRun` first.

### ProcessManager (`src/lib/process-manager.ts`)
Core engine. Extends `EventEmitter` and manages a `Map<string, AgentSession>`. Each session spawns a `claude -p --input-format stream-json --output-format stream-json` subprocess with piped stdio. Output is buffered and parsed line-by-line as NDJSON, then re-emitted as typed events (`event`, `error`, `exit`).

Key methods: `createSession(taskId, role, cwd)`, `writeToSession(id, data)`, `killSession(id)` (SIGTERM, then SIGKILL after 5 s). On Windows, `killSession` ends the session's whole process tree (`taskkill /t /f`); on POSIX it only sends SIGTERM, because the CLI ends its own tool processes and detached wakeup jobs must survive.

The `processManager` singleton exists only in the engine process; the API server never sees a session object. Agent output reaches the UI as forwarded `agent-event` / `agent-error` events carrying the session's task and project.

Sessions are removed from the map when their process closes (30 s fallback after exit).

### Multi-Agent Pipeline
Defined in `defaults/roles/` (analyst, planner, coder, qa-reviewer, merger) and `defaults/commands/` (spec, spec-revise, spec-summary, plan, plan-revise, implement, implement-fix, qa-review, resolve-cherry-pick, resolve-rebase, roadmap, ideation, changelog, create-task, role-refinement-analysis). Each session gets its role persona injected as a system prompt (`--append-system-prompt` in `process-manager.ts`) before the first turn; the command template for the session's work mode supplies the task instructions.

**One command per work mode, rendered by the orchestrator.** Each distinct kind of pipeline work has its own command — a fresh spec vs. a revision (`spec` / `spec-revise`), a fresh plan vs. a re-plan (`plan` / `plan-revise`), a subtask vs. QA rework (`implement` / `implement-fix`), plus the narrow follow-ups (`spec-summary` for a spec that ended without its summary, `resolve-cherry-pick` for a parallel subtask's integration conflict) — chosen by the orchestrator from on-disk state, so the agent never has to infer its mode from a marker. Sections several commands need verbatim (wakeup contract, coder rules, plan.json rules) live once under `defaults/commands/_shared/` and are pulled in with `<!-- @include _shared/<name>.md -->`. Pipeline sessions do NOT invoke commands as slash commands: `src/lib/command-templates.ts` renders the template (includes expanded, `$ARGUMENTS` substituted) and the rendered text is the session's message. Claude Code only expands a slash command at the very start of a message (the orchestrator prepends header blocks), and a worktree session only sees its branch's committed `.claude/commands/` — rendering from TeamAI's own defaults guarantees every session gets this version's instructions, including tasks already in flight across an upgrade. `tests/unit/agent-prompt-routing.test.ts` pins which mode each pipeline state selects; `tests/unit/command-contract-coverage.test.ts` pins the contract rules each mode's instructions must carry. Non-pipeline sessions (terminal, ideation, roadmap, role refinement) and the terminal ticket instruction also render from `command-templates.ts`, and `tests/unit/no-inline-command-instructions.test.ts` fails on inline copies of command text. Design: `teamai/adr/009-per-mode-agent-commands.md`.

#### Commands vs. roles — responsibilities

The two file sets are deliberately asymmetric:

- **Commands** (`defaults/commands/`) are TeamAI's **orchestration contract**. They own — strictly — what the pipeline depends on to work *mechanically*: artifact paths and schemas (`spec.md`, `plan.json`, `qa_report.json`, `files_to_create`, the `subtask_wakeup-*.json` schema including `progress_log_path`), the output formats the orchestrator parses (`qa_report.json`'s `fail_type` / `criteria` / `additional_issues` / `spec_concerns`, the `backlog_check-<unit>.json` verdict file every ticket-capable session writes against its `open_tickets-<unit>.json` snapshot — `_shared/backlog-effects.md`, verified and applied under the board lock by `orchestrator/backlog-check.ts`), and execution-environment rules (run from the worktree, dynamic ports, never kill another agent's processes, don't push — the orchestrator does). They are force-synced from `defaults/` into each project at startup (customized copies are overwritten), and the result is surfaced as an informational banner rather than a click-to-sync prompt. `role-refinement-analysis` is also a force-synced command, but it is TeamAI-internal tooling (the Role Refinement Assistant's failure post-mortem) rather than a pipeline phase — like the other commands, users cannot customize it.
- **Roles** (`defaults/roles/`) are **persona + practice** — who the agent is, how it reasons, and the project's own conventions. This includes analysis-discipline guardrails (no delegated analysis, spec executability, resolving conditionals, evidence currency, unverified predictions) even though they matter to every project: the test for "belongs in a command" is *mechanical reliance* (does the orchestrator or another phase parse/depend on this exact behavior), not *how many phases care* or *how universally true it is*. A rule every analyst should follow, on every project, is still a role rule if nothing downstream mechanically depends on it. Roles never carry work-mode workflow (spec revision, re-plan, QA rework, conflict resolution): a role file is loaded identically in every mode, so a rule for one mode lives in that mode's command. Roles are scaffolded once and then never auto-synced, because they are the part users customize (persona / tone / domain knowledge) to fit their project.

**Invariant: rewriting a role — even radically — must never break TeamAI.** Anything the orchestrator or another phase mechanically relies on (parses, branches on, or requires to exist in a specific shape) belongs in a command, never a role — everything else, including guardrails that apply to every project, defaults to the role. `tests/unit/guardrail-coverage.test.ts` enforces both directions of this boundary: verification-environment rules (mechanical) are pinned to the commands and asserted absent from every role, while analysis-discipline rules (no delegated analysis, spec executability, evidence currency) are pinned to `defaults/roles/analyst.md`, not `defaults/commands/spec.md`; work-mode workflow and the artifacts it touches (re-plan, QA rework, `files_to_create`, wakeup files, `backlog_check-<unit>.json`) are pinned to the commands and asserted absent from every role. Note the asymmetric guarantee: a command-hosted guardrail reaches every session automatically (rendered from TeamAI's own defaults), but a role-hosted one only reaches newly-scaffolded projects — an existing project's already-customized role needs a manual edit to pick up a new role guardrail.

### Renderer
React application in `src/app/`. shadcn/ui components go in `src/components/ui/`. Path alias `@/*` maps to `src/*`. Tailwind CSS 4. Terminal output renders via xterm.js (dependency already installed).

The `UnifiedTerminal` component (`src/components/unified-terminal.tsx`) uses **deferred initialisation**: it waits for the container to reach a usable height (≥20px) via `ResizeObserver` + `requestAnimationFrame` + `setTimeout` retry before fitting the terminal and marking it ready (`termReady`). A single React effect (deps: `[interleavedOutput, termReady, selectedSessionIds]`) handles ALL terminal writes — the initial content is written after `termReady` becomes true, guaranteeing the parsed log output is available from React's render cycle. This avoids timing races between the async xterm init callbacks and React's hydration/lifecycle.

### Data-Flow Pattern: Props Over Async Fetch

**Components must never `useEffect` + async-fetch their own state on mount.** An ESLint rule (`local/no-async-fetch-on-mount`) enforces this.

Antipattern (state resets on refresh):
```tsx
const [enabled, setEnabled] = useState(false);
useEffect(() => { fetchState().then(s => setEnabled(s.enabled)); }, []);
```

Correct pattern — pass initial state as a prop:
```tsx
// Parent component
const state = getSomeState();
return <Button initialEnabled={state.enabled} />;

// Child component
function Button({ initialEnabled }: { initialEnabled: boolean }) {
  const [enabled, setEnabled] = useState(initialEnabled); // survives refresh
}
```

Why: phase-change events trigger UI re-renders that re-mount components. Any component using `useState(literal)` + async-fetch-on-mount will briefly show the wrong default on every refresh.

Mutations rely on the server action's `revalidatePath` — client code does not call `router.refresh()` after a mutation (`useServerMutation` no longer does). WebSocket-driven views re-sync through `usePhaseSync`'s `onResync` callback, which also runs a full re-sync when the WebSocket reconnects, so a dropped event cannot leave a card or phase stale.

## Key Design Decisions

- **NDJSON streaming**: Claude CLI outputs newline-delimited JSON; the buffer parser in ProcessManager handles chunks that split across multiple `data` events.
- **Git worktree isolation**: Each pipeline task will run in its own git worktree so parallel agents don't conflict (planned, not yet implemented).
- **node-pty** is installed for PTY support but not yet used — future terminal emulation feature.- **Multi-project**: The app manages multiple target codebases. Each has its own `.teamai/` state directory and `.claude/` config.

### Auto Mode

Auto mode (`src/lib/auto-mode.ts`) automatically advances tasks through the pipeline without manual intervention: picks backlog tasks, auto-approves at `awaiting-review`, creates PRs, polls CI, and auto-merges. Enabled per-project via the UI toggle (`AutoModeButton`). Auto mode runs in the engine process: `setAutoModeState()`, the tick loop and CI polling are engine-only, and the server action reaches them through the `auto-mode.*` handlers (`src/engine/handlers/auto-mode.ts`). The API process reads state with `getAutoModeState()` (`src/lib/auto-mode-state.ts`), which only reads `.teamai/auto-mode.json` and the task store from disk, so layouts and pages render the toggle without a round trip.

**State persistence:** Auto-mode state (`enabled`, `maxParallel`) is persisted to `.teamai/auto-mode.json` on every `setAutoModeState()` call. On engine startup (boot sequence, `src/engine/engine-main.ts`; so also after an engine restart), `restoreAutoModeStates()` scans all registered projects via `projectStore.getAll()` and re-enables auto mode from disk for any project that had it on. This ensures auto mode survives server restarts — critical because rate-limit pauses can span a dev hot reload, crash, or manual restart. Without persistence, the user would have to manually re-enable auto mode in the UI after every restart.

**Stalled task adoption:** When auto mode is re-enabled, `_adoptStalledTasks()` scans the task store for tasks already in paused phases (`awaiting-review` or `pr-open`) and re-adopts them:
- **`awaiting-review`**: adds to `autoApprovedIds` and immediately calls `approveTask(taskId, 'pull-request')` — the phase-change listener won't fire because the phase isn't changing.
- **`pr-open`**: adds to `autoTrackedIds` and immediately starts CI polling via `_startCIPolling()`.

Without this, re-enabling auto mode only picks up *future* phase-change events — tasks that stalled while auto was off are orphaned because the `onPhaseChange` listener only auto-approves tasks in `autoTrackedIds`/`autoApprovedIds`, and the tick loop only picks `backlog` tasks.

**Tracking sets:**
- `autoTrackedIds` — tasks started by auto mode (for CI polling and done/failed cleanup)
- `autoApprovedIds` — tasks that auto mode has called `approveTask` for but `pr-open` hasn't fired yet (bridges the timing gap)
- `startingIds` — tasks between `resumeTask` call and phase change (prevents duplicate picks during tick loop)

**Tick loop:** Runs every 5 seconds via `setInterval`. Picks oldest backlog tasks (FIFO by `createdAt`) whose dependencies are all `done`, up to `maxParallel` minus active task count. Paused-phase tasks (`awaiting-review`, `pr-open`) count as active slots.

**No merge commits, anywhere.** The orchestrator never creates one: syncing a branch with its base or its own remote is a rebase, the final merge phase fast-forwards the base (`git merge --ff-only`, re-rebasing if the base moved), and auto mode merges PRs by squash or rebase. A merge commit on the feature branch would break the `git cherry-pick` that lands subtask branches onto it. **Deterministic git work is orchestrator code; the merger agent only edits conflicted files.** `src/lib/orchestrator/replay-driver.ts` (`driveReplay`) drives a stopped rebase or cherry-pick: it stages, runs the project's verification (the `post_integration` sensors in `pipeline.json`, falling back to `pre_merge`; with neither configured the merger is told to run the tests itself), continues with hooks bypassed, and skips a commit that became empty. The merger (`resolve-rebase` / `resolve-cherry-pick`) is spawned only for a stop with conflicts or whose verification failed, with the failing output, and is respawned until the stop is clean and verified: there is no attempt cap, a rebase or cherry-pick is expected to succeed. A failure unrelated to the merger's files is declared by the merger in `integration_checks_waiver.md` (logged, then accepted). A merger *session* that fails 5 times in a row (crash, stall, cannot start) throws `MERGER_SESSION_FAILED` after aborting the operation; a rate limit pauses the task like any other session: a rebase is left in progress (the merger's partial resolution included) and resumed, with its current stop re-verified, when the allowance is back, while a cherry-pick is aborted and its subtask branch re-integrated on resume; a user stop aborts the operation. A rebase that fails without conflicts is retried 3 times, then aborted and reported failed. QA and every phase run on the reconciled branch or not at all: a `MERGER_SESSION_FAILED` (or, for the QA precheck's reconcile with the remote branch, a failed rebase, `QA_RECONCILE_FAILED`) fails the phase instead of producing a QA verdict about a branch that is not in its final shape.

**CI polling:** After a PR is created (`pr-open` phase), auto mode polls `gh pr view` every 30 seconds. When all status checks pass, it auto-merges via `gh pr merge --squash` (or `--rebase`, per `autoMergeMethod`; never `--merge`), calls `markTaskDone`, and sets `autoProcessed: true` on the task. The UI shows a "Mark Reviewed" button for auto-processed tasks so the user can acknowledge they reviewed the auto-merged PR.

### Background Server Actions

Next.js runs one client's server actions serially, so a slow action (`git worktree remove`, `gh`, Docker, a pipeline phase) blocks every other click. Slow work in `src/app/actions/` therefore **starts and returns immediately**: the action calls the engine, and the engine handler starts the work through `runInBackground()` (`src/lib/background-actions.ts`, engine-only) and returns an `operationId`; never fire-and-forget with `.catch(logError)` — a swallowed rejection turns a failure into silent success.

- **Result delivery:** when the work settles, `runInBackground` emits `action-result` on the engine's process manager, the engine forwards it over IPC, and `server.ts` broadcasts it over the existing WebSocket as `{type: 'action-result', operationId, action, taskId, ok, error}` (`src/lib/action-result-message.ts`). Settled results are also kept in an in-memory registry **in the engine** (the work settles there), queryable through the `getBackgroundActionResult(operationId)` server action, whose logic is the engine's `background.getResult` handler (`src/engine/handlers/background.ts`). The `isBackgroundPending` duplicate guards (approve / mark-done / stop / delete-worktree) are likewise checked in the engine. The registry is in-memory, so an engine restart loses it; calls in flight at the crash fail with `EngineUnavailableError`.
- **`notify` modes:** `always` for operations a component tracks (success and failure are both reported); `failure-only` for untracked fire-and-forget calls (only a failure is reported).
- **Client side:** `src/lib/background-action-client.ts` is a client-only registry of the operations this tab started. Components call `useBackgroundAction()` (`src/hooks/use-background-action.ts`), whose `start()` tracks the id *before* invoking the action (the result can beat the HTTP response) and resolves with `{ok, error}`. The global `BackgroundActionFailureBanner` (mounted in `layout.tsx`) receives every `action-result`, settles tracked operations, and shows any *unclaimed* failure itself. It recovers missed results (socket gap, reconnect) by polling `getBackgroundActionResult` for still-pending ids. `use-phase-sync` refreshes the UI on `action-result`.
- **Failure and Retry:** a rejected pipeline-phase operation leaves the task in `failed`, so the single Retry action (`retryTask`) resumes it at the recorded phase. This includes approval: if the merge/create-pr phase fails after `approveTask`, the failure goes through `_handleRunFailure` and the task lands in `failed`. Do not add per-operation retry buttons.

### Container Validation Gate

With container mode on, an invalid container setup **always blocks** — it is never a warning. `ContainerManager.ensureContainer()` (the singleton is created with `enforceValidation: true`) only hands out a container whose current setup has passed validation, and throws `ContainerValidationError` (`CONTAINER_INVALID`) otherwise. The orchestrator also runs the same check before a task starts and before each phase (`_requireValidContainer`, next to the Docker-missing gate), so a task never starts in — or spends tokens on — an environment that cannot build the project.

Docker availability is probed asynchronously, warmed at server boot, and read synchronously from a shared `globalThis` cache by `readContainerConfig`.

- **Steps** (`validateContainer`): agent tooling → **native modules** (Node projects: fails when `node_modules` holds native packages only for other platforms — a host-installed tree shared into the container) → install → build → tests, run in the project directory found by `findProjectDir()` (the root, or up to two levels down — `teamai/` here), so a repo with its source in a subdirectory is not validated as an empty "generic" project.
- **Persisted result:** `.teamai/container-validation.json`, keyed by a fingerprint of the devcontainer definition, dependency lockfiles, validation commands and the container id. A passing result is reused until any of those change; a **failed** result is re-run on every start attempt (so fixing the environment unblocks the next attempt without ceremony).
- **Auto mode** pauses picking up work while the persisted result is a failure (`isContainerBlocked`, no Docker call per tick); editing `devcontainer.json` after the failure, or Settings → Container → **Re-validate**, lifts it. A task that has not started stays in the backlog (a gate, not a failure); one already mid-pipeline when the container goes invalid fails with `CONTAINER_INVALID` and can simply be retried once the container is fixed.
- **When it runs:** on first start of a new/changed setup via the gate, and whenever container mode is enabled in Settings (also for a hand-written `devcontainer.json`, not only a generated one).
- **Templates:** the Node devcontainer template shadows `node_modules` with a named volume (`{{PROJECT_PREFIX}}node_modules`) and installs into it on create, so the container never shares the host's platform-specific tree.

### Role Refinement Assistant

The Role Refinement Assistant (`src/lib/role-refinement.ts`) investigates *failed* tasks and decides whether a project's **role prompts** (`.claude/roles/*.md`) are the root cause. When a task fails, a headless analysis agent reads the failure artifacts (QA report, plan, event history) plus the five role files and classifies the cause:

- **Role-prompt gap** — a project convention is missing/misworded in a role file. Produces diffable `edits[]` the user reviews and approves.
- **Contract gap** — the problem is actually in TeamAI's *commands* (`defaults/commands/`), which are force-synced and can't be fixed per-project. Returns a copyable `diagnosis` to bring back to the TeamAI repo — never a role edit.
- **Not a prompt problem** — genuine task difficulty / spec / code issue. Nothing to apply.

**The analysis agent is deliberately NOT a pipeline role.** The session spawns as `role: 'general'` (`process-manager.ts` injects no role persona for `general` — the pipeline roles describe how to develop the project, which is irrelevant to analyzing a failure). Its instructions come from an **internal command**, `defaults/commands/role-refinement-analysis.md` (the classification logic + JSON output contract), force-synced into each project's `.claude/commands/` at startup like the other commands — so users cannot customize it. The model it uses is user-selectable (Settings → Role Refinements → **Analysis model**, default `claude-sonnet-5`).

**Config & state:** `.teamai/role-refinement.json` holds the feature config (`mode: off|manual|auto`, `model`, `autoApply`, `maxAutoAnalysesPerDay`, `recurrenceThreshold`) — persisted like auto-mode. Suggestion records live in `.teamai/role-refinements/<id>.json` (status `analyzing` → `suggested`/`no-gap` → `applied`/`dismissed`/`superseded`), each stamped with the producing `model` and a `signature` dedupe key (sha256 of the sorted FAIL-criterion names + role set).

**Modes:**
- **Off** — feature hidden.
- **Manual** (default) — button only: the failed-task card's **Analyze failure** runs the analysis; every edit requires human approval (editable before/after diff, backup, one-click revert).
- **Auto** — `startRoleRefinementWatcher()` (`src/lib/role-refinement-watcher.ts`, boot-time, independent of auto-mode) turns `failed` phase-changes into auto-triggered analyses when **all** gates pass: mode `auto`, `detectRecurrence()` hits, the `maxAutoAnalysesPerDay` spend cap isn't exhausted, the failure `signature` isn't already covered, and the retry-loop guard is clear. Recurrence fires on any of three signals: persisted criterion (same FAIL-criterion name across QA cycles), repeated task failure (≥ `recurrenceThreshold` `failed` events), or a cross-task cluster (≥2 tasks failed with overlapping FAIL criteria within 7 days). Analyses still land as *suggestions* — no edits are automatic. The Settings nav item shows a pending-count badge.

**Phase 3 — auto-apply + auto-retry (compounded opt-ins):** when an auto analysis resolves to a `suggested` record, `maybeAutoApplyAndRetry()` applies + retries only when **all** of these hold: mode `auto` AND the `autoApply` checkbox AND the pipeline auto-runner (Auto Mode) enabled. The record must also pass `isAutoApplyEligible()`: role-prompt gap, `high` confidence, every edit `append`/`additive` and ≤ `MAX_AUTO_APPEND_CHARS` (1.5 KB). The apply is backed up + revertable like a manual one (`appliedBy: 'auto'`), `refinementRetryCount` is bumped, and the task retries through the shared `task-retry.ts` path. **Retry-loop guard:** a task that fails again with the same signature as an *applied* refinement — or reaches `REFINEMENT_RETRY_LOOP_CAP` (2) retries — is never auto-analyzed/auto-applied again; the watcher escalates instead, stamping `refinementEscalated` on the task and showing an amber "A role refinement was applied but the task failed the same way — human review needed" banner on the failed-task card.

**Key files:** `src/lib/role-refinement.ts` (config, store, signature, recurrence detection, analyzer, apply/dismiss/revert, eligibility), `src/lib/role-refinement-watcher.ts` (boot-time listener, auto gates, auto-apply), `src/lib/task-retry.ts` (shared retry path), `src/components/role-refinement-card.tsx` (inline card + escalation banner), `src/components/role-refinement-settings.tsx` (mode, analysis model, autoApply, spend cap, history), `defaults/commands/role-refinement-analysis.md` (internal analysis command).
### Retry Flow (`retryTask`)

When a task fails (phase = `failed`), the user clicks **Retry** to restart the pipeline from where it left off. The `retryTask` server action in `src/app/actions/tasks.ts` is a thin wrapper that calls `engineCall('tasks.retryTask', …)`; the retry logic lives in the engine handler `retryTask()` in `src/engine/handlers/tasks.ts` (the role-refinement auto-retry calls the same handler). The stalled-auto-merge retry (`retryAutoMerge`, `src/lib/auto-mode.ts`) also runs in the engine.

**Resume phase determination:** `retryTask` reads the task's `events.jsonl` (phase-change history) and calls `getResumePhaseForFailedTask()` in `src/lib/task-utils.ts`. This function:
1. Filters out `backlog`, `failed`, and `done` phases from the event chain
2. Returns the **last real phase** before failure (e.g., `qa-review`, `implement`, `plan`, `spec`)
3. Defaults to `qa-review` if no real phase is found

**Example event chain** → resume phase:
- `backlog → spec → plan → implement → qa-review → failed` → resumes at **`qa-review`**
- `backlog → spec → plan → implement → failed` → resumes at **`implement`**
- `backlog → spec → plan → failed` → resumes at **`plan`**

**Before resuming**, `retryTask` preserves context:
- Snapshots `qa_report.json` → `qa_report_before_failed.json` (so context is preserved if retry fails again)
- Restores `qa_report.json` from snapshot if it was deleted between failure and retry
- Restores `human_feedback.md` from `human_feedback_before_bounce.md` if deleted
- Clears `completionSummary` so the failure indicator disappears from the UI

**After** these steps, `retryTask` calls `orchestrator.moveTaskToPhase(taskId, resumePhase)`, which starts the pipeline from the determined phase. For `qa-review`, `moveTaskToPhase` sets `startPhase = 'implement'` (if plan.json exists), so the pipeline re-runs implement → QA.

### Spec Revision Workflow (Human-Gated)

The spec revision workflow allows a human reviewer to fix the spec itself (rather than the code) when QA detects that the **specification** is the root cause of failures, not the implementation.

**How it works:**

1. **QA detects spec gaps** (Step 6 in `defaults/commands/qa-review.md`): The QA agent distinguishes between implementation bugs (code doesn't match spec) and spec gaps (spec itself is wrong). Spec gaps are reported in `spec_concerns` in `qa_report.json`.

2. **Pipeline bifurcates**: When `spec_concerns` exist in the QA report, `runQaReview` in `src/lib/orchestrator/qa-review.ts` calls `autoReviseSpec` — which auto-revises the spec up to 3 times, then parks the task in `awaiting-review` for a human to decide.

3. **Human sends a change request to the Analyst**: The review panel (`src/components/review-panel.tsx`) shows a purple banner listing each spec concern (issue, reasoning, suggested fix). In **Request Changes**, selecting the **Analyst** target pre-fills the textarea with those concerns; sending it routes through `routeHumanFeedback` (analyst target) → `beginSpecRevision()`:
   - Writes `spec_revision_feedback.md` with the reviewer's directive (or the QA's spec concerns)
   - Snapshots `spec.md` → `spec_revision_before.md` (the pre-revision baseline used by the no-op guard; `spec_v{N}.md` is only written once the revision actually completes)
   - Clears downstream QA artifacts (preserves `plan.json` — the planner re-plans in place)
   - Resets retry counters
   - Advances to `spec` phase → runs spec → plan → implement → QA

4. **Revision-mode spec**: `runSpec` detects `spec_revision_feedback.md` and renders the `spec-revise` command instead of `spec`. It instructs the analyst to read the existing spec + revision feedback, address all concerns, preserve valid parts, and re-validate.

5. **After revision**: The revised spec flows through plan → implement → QA normally. If QA now passes, the task goes to `awaiting-review` for final approval.

**How retry integrates**: Pipeline sessions render their instructions from TeamAI's own `defaults/commands/`, so clicking **Retry** on any previously-failed task works seamlessly: it resumes from the last real phase using the current command templates (with spec-gap detection) on the next run. No manual migration needed.

**Revision counter persistence**: The `specRevision` counter tracks how many times the spec has been revised for a given task (max 3 before falling back to human review). Without persistence, server restarts or pipeline recreation would reset it to 0, causing the next revision to overwrite `spec_v1.md` instead of creating `spec_v{N+1}.md`.

- **Increment**: `autoReviseSpec()` (QA auto-revision) and `routeHumanFeedback()`'s analyst target (human "Request Changes → Analyst") both increment `pipeline.specRevision` in `src/lib/orchestrator/review-actions.ts` before snapshotting.
- **Save**: `savePipelineState()` in `src/lib/orchestrator/pipeline-state.ts` writes `specRevision` to `.pipeline_state.json` alongside other crash-recovery state.
- **Restore**: `_restoreSpecRevision()` in `src/lib/orchestrator.ts` recovers the counter from `.pipeline_state.json` (primary) or by counting existing `spec_v{N}.md` files on disk (fallback). Called from both `restorePipeline()` and `runTask()`'s crash-recovery path (`restorePipelineState`).
- **Guard**: At `specRevision > 3`, `autoReviseSpec` stops revising and advances to `awaiting-review` for human intervention.

### QA Report Issues

QA reports (`qa_report.json`) contain two kinds of issues:
- **`criteria`** — formal pass/fail per spec acceptance criterion. FAIL criteria are always hard blockers.
- **`additional_issues`** — issues found beyond the spec criteria. **Every `additional_issues` entry is a hard blocker.** Any `additional_issues` entry means overall FAIL. There are no severity levels.

**How issues flow through the pipeline:**

1. **QA agent** produces `qa_report.json` with `additional_issues` containing `description`, `file`, and optional `fix_needed`.

2. **`_writeQaFeedback`** (orchestrator.ts) writes `qa_feedback.md` and patches `plan.json`:
   - FAIL criteria → `[QA CORRECTION: fix_needed]` appended to matching subtask acceptance criteria
   - `additional_issues` → `[QA ISSUE: description → Fix: fix_needed]` appended to subtasks matching by file
   - Both set `qa_flagged: true` so only affected subtasks re-run

3. **`runImplement` QA rework mode** sends the engineer a prompt where:
   - `[QA CORRECTION: Fix X]` → `[BLOCKER] Fix X`
   - `[QA ISSUE: desc → Fix: x]` → `desc → Fix: x` (no severity prefix)
   - Non-QA acceptance criteria pass through unchanged

4. **`implement.md`** QA Rework Mode instructs the engineer:
   - ALL issues listed in the QA feedback MUST be fixed. There are no optional or skippable items.
   - Every QA issue is a requirement.

This design ensures the engineer treats every QA finding as mandatory, preventing infinite qa-fix loops where the engineer ignores issues because no severity label told them to.

### Pipeline Workflow Rules

The command templates in `defaults/commands/` enforce cross-cutting guardrails to prevent common anti-patterns; the analyst persona in `defaults/roles/analyst.md` carries the analysis-discipline guardrails that apply universally but aren't orchestration mechanics (see "Commands vs. roles" above). These rules span multiple pipeline phases and are designed to work together.

#### Spec Phase (analyst)

1. **No Delegated Analysis** (`analyst.md` Standards): Investigation and root-cause analysis are pre-spec activities. If the feature request asks the analyst to "investigate", "analyse", or "determine the correct value for" something, the analyst must complete that investigation NOW — read logs, derive formulas, determine thresholds — and embed findings directly into the spec. NEVER delegate analysis to the implement phase via requirements like "determine the correct value" or "analyse why X fails". By the time the spec reaches the engineer, every concrete value, formula, and threshold must already be decided and justified. Before finalizing, the analyst re-checks their own draft for this exact anti-pattern.

12. **Spec Executability** (`analyst.md` Standards): The spec must be self-contained and executable without the analyst's tribal knowledge. No unquantified requirements ("fast enough", "sufficient", "reasonable"), no reference implementations ("do it like module X"), no vague justifications ("obviously", "clearly"). Every requirement must be independently testable by QA without needing the analyst's context.

19. **Evidence Currency** (`analyst.md` Standards): Before treating a cited artifact's numbers (a benchmark run, a job's output log, a prior investigation) as ground truth, the analyst checks whether the code that produced it has changed since — if relevant commits landed after the artifact's timestamp, the evidence is stale and must be re-measured, not embedded as-is. This matters most for calibration tickets whose description was written before a related fix landed elsewhere in the same subsystem.

#### Plan Phase (planner)

3. **Verification Script Subtask Rule** (`plan.md` Rules): When the spec includes an acceptance criterion that requires running a script to produce empirical evidence (benchmark, integration run, data pipeline), the plan MUST include a dedicated subtask for that script run. Never fold it into a documentation subtask. The subtask must specify: (a) the exact command to run, (b) what output artifact to commit, and (c) the specific check to apply to the output (e.g. "section X shows fewer than N failures"). This makes the criterion independently verifiable by QA without relying on the engineer's self-report.

13. **Plan Coverage** (`plan.md` Rules): Every spec acceptance criterion must map to at least one subtask — no orphaned criteria. If two parallel subtasks modify the same file without coordination, add an explicit `depends_on` between them or merge them. Parallel writes to the same file cause merge conflicts that waste engineer sessions. A subtask's `files` is the unit the planner arbitrates, not a place where work is lost, and must include paired/mirrored files (e.g. `defaults/commands` ↔ `.claude/commands`) so collisions are serialized at plan time.

#### Implement Phase (coder)

4. **No Mathematical Substitution** (`coder.md` Guardrails): If an acceptance criterion requires empirical evidence from a script run (benchmark, integration test, data pipeline, verification report), the coder MUST run the script and commit the output. Mathematical or theoretical justification does NOT satisfy an empirical criterion. A claim of "mathematically verified" for a criterion that says "post-fix script exits with < 20 failures" is a FAIL.

5. **Word-Gaming Prevention** (`coder.md` Guardrails): Changing the wording of a claim from "verified" to "expected" or "mathematically estimated" is not a fix — it is an acknowledgement of failure.

6. **Session Budget Awareness** (`coder.md` Guardrails): If a required script takes too long for the session budget, stop and report the blocker explicitly rather than substituting a theoretical claim.

7. **Cleanup-Only Rework Mode** (`implement.md` QA Rework): When `fail_type` is `"cleanup"`, the coder enters cleanup-only mode: no spec re-read, no test suite, execute only mechanical `fix_needed` operations. This covers both git/file-system fixes (git rm, git add) and artifact fixes (run a script, verify output, git add, commit, push).

8. **Incremental Progress Estimation** (`implement.md` Long-Running Scripts): For scripts that produce incremental progress output (growing log, record counter, progress lines), check once to confirm it's running, estimate remaining time from throughput rate, wait that duration before checking again. Do NOT check on a fixed short interval. Do NOT restart a script making expected progress. Do NOT start parallel runs. Only escalate if: no output for 10+ minutes, script exited early, or an error line appears.

9. **Background Output Unreadable** (`implement.md` Long-Running Scripts): If a long-running background script does not deliver readable output after its completion notification, re-run it synchronously (without `run_in_background`). Do NOT substitute a partial or reduced run for the full required invocation, and do NOT change acceptance-criterion wording to work around missing evidence.

14. **Spec Authority** (`coder.md` Guardrails): If the coder believes a formula, algorithm, threshold, or design decision in the spec is wrong, they must flag it in their summary — NOT silently change it. The spec is the contract between analyst and engineer; changing it without revision is a spec bypass. This applies to normal implement mode, not just QA rework. Implement what the spec says, then escalate concerns through the proper pipeline.

20. **Scope Arbitration** (`implement.ts`, `scope-arbitration.ts`, `plan-revise.md`): After each implement session the orchestrator detects files changed outside the subtask's `files` from `git diff` (never the coder's self-report) and writes `scope_report-st<N>.json`. The subtask's commits are held on its own branch (`<branch>-st<N>`, or in place as a fallback) rather than discarded, and the planner arbitrates once per implement pass via `plan-revise` in scope-arbitration mode: approve or reject each file, optionally serializing the subtask against others, recorded in `scope_verdicts.json`. Approved work is integrated without a re-run, or the subtask re-runs once when files were rejected. Arbitration is bounded by `maxScopeStall` (default 2) and `maxScopeReplans` (default 6); exhausting either fails the task, and arbitration does not count toward the 3-pass incomplete cap. A session that touched none of its assigned files is still rejected as a no-op.

#### QA Review Phase (qa-reviewer)

10. **Empirical Evidence Enforcement** (`qa-reviewer.md` Standards): For acceptance criteria requiring empirical evidence from a script run, the QA agent must read the committed output and confirm the results meet the criterion's thresholds. A coder claim of "mathematically verified" or theoretical justification does NOT satisfy an empirical criterion — mark it FAIL.

11. **Extended Cleanup fail_type** (`qa-review.md` Output, `orchestrator.ts`): `fail_type: "cleanup"` covers ALL mechanical fixes with zero source code changes — both git/file-system operations AND script-run-and-commit operations (e.g., the coder substituted math for benchmark output; the fix is to run the script and commit results). The orchestrator routes cleanup failures to implement with cleanup-only rework mode, and writes `fail_type` into `qa_feedback.md` so the coder detects cleanup mode without needing to locate `qa_report.json`.
