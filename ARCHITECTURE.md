# Architecture — Tech Debt Night Crew (`my-night-shift`)

This document describes the **implemented** architecture of Tech Debt Night Crew as verified in the repository source code. It distinguishes between native **Omega Core 1.5.0** / **Tirion** capabilities and custom **Night Crew** application logic.

---

## 1. Project Overview and Design Goals

Tech Debt Night Crew is a TypeScript/Node.js autonomous engineering system built on `@future-agi/omega-core@1.5.0` and Node 22's built-in `node:sqlite`. Its design goals are:

- **Autonomous Overnight Execution:** Run a bounded `DISCOVER → PRIORITIZE → FIX → VERIFY → RECORD → REPEAT` loop (defaulting to 360 minutes / 6 hours via `src/cli.ts`).
- **Crash Resilience:** Persist sessions, work items, worker leases, and operation records in SQLite (`NightCrewSqliteStore`, `SupervisorQueue`) so interrupted sessions can be reconciled and resumed.
- **Safety & Governance:** Prevent direct commits/merges to `main`/`master`, restrict file operations to the configured workspace, bound command execution with timeouts and output caps, and route security-sensitive or ambiguous items to `NEEDS_HUMAN_REVIEW`.
- **Auditability:** Emit append-only `events.jsonl`, atomic `checkpoint.json`, `summary.json`, and `report.md` artifacts per session under `runs/<session-id>/`.

---

## 2. System Architecture

Night Crew follows a centralized orchestration architecture. The Supervisor coordinates specialized agents, while execution tools and persistent storage support the maintenance lifecycle.

```mermaid
flowchart TB

    CLI(["START / RESUME / STATUS"])

    subgraph NIGHTCREW["NIGHT CREW"]
        direction TB

        SUP(("SUPERVISOR"))

        subgraph AGENTS["AGENT TEAM"]
            direction LR
            S(("SCOUT"))
            P(("PLANNER"))
            W(("CODING<br/>WORKER"))
            V(("VERIFIER"))
        end

        Q[("TASK QUEUE")]

        SUP --> S
        SUP --> P
        SUP --> W
        SUP --> V

        S --> Q
        P <--> Q
        W <--> Q
        V --> Q
    end

    subgraph TOOLS["EXECUTION ENVIRONMENT"]
        direction LR
        T["TIRION"]
        G[("GIT")]
        SQ[("SONARQUBE")]
        LC["TESTS & BUILD"]
    end

    subgraph DATA["PERSISTENT STATE"]
        direction LR
        DB[("SQLITE")]
        O["OMEGA<br/>DURABLE RUNNER"]
        R["SESSION<br/>REPORTS"]
    end

    CLI --> SUP

    W --> T
    W --> G

    S --> SQ
    V --> SQ
    V --> LC
    V --> G

    Q --> DB
    SUP --> O
    SUP --> R
    O --> DB

    classDef entry fill:#172554,stroke:#60a5fa,color:#fff,stroke-width:2px
    classDef supervisor fill:#4c1d95,stroke:#a78bfa,color:#fff,stroke-width:3px
    classDef agents fill:#164e63,stroke:#22d3ee,color:#fff,stroke-width:2px
    classDef tools fill:#27272a,stroke:#a1a1aa,color:#fff
    classDef data fill:#14532d,stroke:#4ade80,color:#fff

    class CLI entry
    class SUP supervisor
    class S,P,W,V agents
    class T,G,SQ,LC tools
    class Q,DB,O,R data
```

**Lifecycle:** Discover → Prioritize → Fix → Verify → Record → Repeat.

The Supervisor also handles retries and restart reconciliation, while Omega provides durable workflow and task-journaling capabilities.


### Architecture Layers

| Layer | Responsibility |
|---|---|
| CLI | Starts, resumes, and monitors Night Crew sessions. |
| Supervisor | Coordinates agents, manages execution, retries, and recovery. |
| Specialized Agents | Discover, prioritize, implement, and verify maintenance tasks. |
| Execution & Analysis | Integrates Tirion, Git, local checks, and SonarQube Cloud. |
| Persistence & Reporting | Stores task state, workflow data, checkpoints, events, and reports. |

**Execution flow:** Discover → Prioritize → Fix → Verify → Record → Repeat.

The Night Crew Supervisor handles application-level coordination and recovery. Omega provides the durable workflow and task-journaling layer. They are separate components with different responsibilities.
---

## 3. Component Responsibilities

| Component | Source | Responsibilities |
| :--- | :--- | :--- |
| **Scout** | `src/agents/scout.ts` | Inspects `package.json` for `build`/`test`/`lint` scripts, fetches open SonarQube issues via `fetch_sonar_issues`, runs deterministic `auditRepository()` checks (`audit:git-unsafe-checkout`, `audit:tirion-missing-branch-guard`, `audit:verifier-missing-fresh-sonar`), and enqueues normalized findings into `SupervisorQueue`. |
| **Planner** | `src/agents/planner.ts` | Evaluates `DISCOVERED` work items. Flags `SECURITY_HOTSPOT` or `BLOCKER`/`CRITICAL` `VULNERABILITY` findings as `NEEDS_HUMAN_REVIEW`. Assigns numeric priority ranks (`BLOCKER`: 10, `CRITICAL`: 20, `MAJOR`: 40, `MINOR`: 70, `INFO`: 90) and attaches acceptance criteria. |
| **Coding Worker (Tirion)** | `src/agents/tirion-worker.ts` | Switches to isolated branch `nightcrew/<session-id>` via `git_create_branch`, builds a focused prompt from the issue and acceptance criteria, invokes `run_tirion_headless`, and validates that all modified files remain inside `repoPath`. |
| **Verification Agent** | `src/agents/verifier.ts` | Executes allowlisted local checks (`npm`, `npx`, `node`, `tsc`) via `run_check_command`. For `audit:` items, returns `NEEDS_HUMAN_REVIEW` (`qualityGateStatus: "NOT_APPLICABLE"`). For SonarQube items, queries `fetch_sonar_issues` and classifies outcomes as `VERIFIED`, `FAILED_TESTS`, `ISSUE_NOT_RESOLVED`, `NEW_ISSUES`, or `NEEDS_HUMAN_REVIEW`. |
| **Supervisor** | `src/supervisor/night-crew-supervisor.ts` | Validates Git on startup, runs `reconcileOnRestart`, drives the bounded 6-hour loop, claims tasks from `SupervisorQueue`, coordinates Scout → Planner → Tirion → Verifier → `git_commit`, enforces per-item and global retry limits, and writes `runs/<session-id>/` artifacts. |

---

## 4. End-to-End Execution Workflow

1. **Startup & Reconciliation:** `runNightCrewSession` validates the Git repository (`assertValidGitRepository`), opens/updates the session in `NightCrewSqliteStore`, and runs `reconcileOnRestart`.
2. **DISCOVER:** `discoverIssues` inspects `package.json` scripts, queries SonarQube Cloud, runs `auditRepository`, and idempotently enqueues findings into `SupervisorQueue`.
3. **PRIORITIZE:** `planWorkItems` flags security-sensitive items for human review and transitions eligible `DISCOVERED` items to `PRIORITIZED`.
4. **FIX:** `queue.claimNext` atomically claims the highest-priority item with a worker lease. `runTirionWorker` checks out `nightcrew/<session-id>` and runs Tirion headlessly.
5. **VERIFY:** `verifyFix` runs local checks and queries SonarQube. If `VERIFIED` and files changed, `git_commit` commits with `[op:<operationId>]` in the commit message.
6. **RECORD:** Appends structured events to `events.jsonl` and atomically updates `checkpoint.json`.
7. **REPEAT:** Loops until `maxDurationMs` expires, `AbortSignal` triggers, or `globalRetries >= globalMaxRetries`. If no work is available, sleeps for `min(pollIntervalMs, remainingMs)`.

---

## 5. Tirion Integration and Isolated Git Branch Workflow

- **Native Tirion CLI:** Invoked headlessly by `runTirionHeadless` (`src/tools/runner-tools.ts`) using `process.env.TIRION_BIN ?? "tirion"` with `["--headless", "--prompt", prompt]`, `shell: false`, bounded output (64 KB), and a default 120s timeout.
- **Git Branch Isolation (`src/tools/git-tools.ts`):**
  - `git_create_branch` refuses `main`, `master`, or empty names, and refuses checkout if `git status --porcelain` reports any modified or untracked files.
  - `git_commit` refuses to commit on `main`/`master`, validates all file paths with `assertWithinWorkspace`, and embeds `[op:<operationId>]` in the commit message for idempotent reconciliation.

---

## 6. Omega Orchestration, Configuration, Tools, Skills, and Approvals

- **Native Omega Core 1.5.0:**
  - `src/workflow/durable-runner.ts` uses `OmegaRuntime` and `AgentWorkflowRunner` directly (because `OmegaApp.runWorkflow()` does not forward a per-run `journal` option).
  - Configured with `SqliteWorkflowRunStore.open(databasePath)`, `SqliteOmegaDurableTaskJournalStore.open(databasePath)`, `durability: "sync"`, and `onCheckpoint` callbacks.
- **Scaffolded Omega Specs (Root):**
  - `omega.agent.json` defines the `my-night-shift` agent spec (`model: "echo"`, `sandbox.mode: "docker"`, `guardrails: ["no-secrets", "approval-for-external-actions"]`, `handoffs: ["human-reviewer"]`).
  - `omega.workflow.json` defines a 4-node graph (`input` → `agent` → `approval` → `final`).
  - `tools.ts`, `skills.ts`, and `omega.capabilities.json` contain the `omega init` scaffold stubs (`approval_request`, `search_docs`, `create_ticket`, `approval-aware-execution`).

---

## 7. Verification Pipeline and SonarQube Integration

- **Local Checks:** `verifyFix` runs `npm test` and `npm run build` (when detected in `package.json`) via `run_check_command` (allowlisted to `npm`, `npx`, `node`, `tsc`).
- **SonarQube Cloud (`src/tools/sonarqube-tools.ts`):**
  - `fetch_sonar_issues` reads `SONAR_TOKEN` and `SONAR_HOST_URL` (default `https://sonarcloud.io`) from `process.env` and queries `/api/issues/search` and `/api/qualitygates/project_status` with a 15s timeout.
  - **Important:** `verifyFix` performs a read-only query against existing SonarQube state; fresh SonarQube analysis (`triggerAnalysisTool`) is optional and **not** triggered by `runNightCrewSession`.

---

## 8. Persistence Model

- **SQLite (`src/persistence/sqlite-store.ts`, `src/supervisor/queue.ts`):**
  - `sessions`: Session ID, repo path, branch, status (`RUNNING` | `COMPLETED` | `INTERRUPTED` | `FAILED`), timestamps.
  - `issues` & `work_items`: Issue inventory, `idempotency_key`, `priority_rank`, `status` (`DISCOVERED`, `PRIORITIZED`, `IN_PROGRESS`, `VERIFYING`, `VERIFIED`, `FAILED`, `NEEDS_HUMAN_REVIEW`), `owner_id`, `lease_expires_at`, `retry_count`, `max_retries`.
  - `operations`: Audit trail of enqueue, claim, transition, retry, dead-letter, and lease-recovery events.
- **Session Artifacts (`runs/<session-id>/`):**
  - `events.jsonl`: Append-only ISO 8601 JSONL event log.
  - `checkpoint.json`: Atomically written (`.tmp` + `renameSync`) cycle checkpoint.
  - `summary.json`: Atomically written machine-readable `NightCrewSummary`.
  - `report.md`: Human-readable report with per-item attempts, checks, session-scoped Git commits (`--fixed-strings --grep [op:op-<sessionId>-`), and uncommitted changes.

---

## 9. Interruption Recovery, Reconciliation, and Retry Limits

- **Startup Reconciliation (`src/supervisor/reconciliation.ts`):**
  - `reconcileOnRestart` calls `queue.recoverExpiredLeases(sessionId)` to reclaim expired `IN_PROGRESS`/`VERIFYING` items (incrementing `retry_count`, dead-lettering to `FAILED` if `retry_count >= max_retries`, otherwise returning to `PRIORITIZED`).
  - Inspects `git log -n 20 --format=%B` for `[op:<id>]` markers and `git status --porcelain` for dirty worktrees. Interrupted `STARTED` operations without a matching commit are routed to `NEEDS_HUMAN_REVIEW` rather than blindly retried.
- **Retry Limits:** Per-item `maxRetries` (default `3` in `SupervisorQueue`) and session-wide `globalMaxRetries` (default `20` in `runNightCrewSession`).

---

## 10. Safety Boundaries and Human Approval

- **Git:** `main` and `master` are in `PROTECTED_BRANCHES` and blocked in both `git_create_branch` and `git_commit`. Auto-merging is not implemented.
- **Filesystem & Commands:** `assertWithinWorkspace` blocks path traversal outside `repoPath`. `run_check_command` restricts executables to `npm`, `npx`, `node`, `tsc`.
- **Secrets:** `SONAR_TOKEN` is read from `process.env` and never written to logs or artifacts.
- **Human Review:** Security hotspots, critical/blocker vulnerabilities, `audit:` findings, ambiguous Tirion timeouts, and interrupted dirty-worktree operations are routed to `NEEDS_HUMAN_REVIEW`.

---

## 11. Repository Directory Structure

```text
├── src/
│   ├── cli.ts                              # CLI entry point (start | resume | status, --duration-minutes)
│   ├── agents/
│   │   ├── scout.ts                        # Repo inspection, SonarQube discovery, auditRepository()
│   │   ├── planner.ts                      # Risk-aware prioritization and security gating
│   │   ├── tirion-worker.ts                # Headless Tirion execution on isolated branch
│   │   └── verifier.ts                     # Local checks + SonarQube verification
│   ├── persistence/
│   │   └── sqlite-store.ts                 # NightCrewSqliteStore (sessions, issues, operations)
│   ├── supervisor/
│   │   ├── queue.ts                        # SupervisorQueue (leases, retries, state machine)
│   │   ├── reconciliation.ts               # Startup lease & Git reconciliation
│   │   └── night-crew-supervisor.ts        # 6-hour autonomous loop & artifact generation
│   ├── tools/
│   │   ├── exec-utils.ts                   # assertWithinWorkspace(), runBoundedCommand()
│   │   ├── git-tools.ts                    # git_status, git_create_branch, git_commit
│   │   ├── runner-tools.ts                 # run_check_command, run_tirion_headless
│   │   └── sonarqube-tools.ts              # fetch_sonar_issues
│   └── workflow/
│       └── durable-runner.ts               # Direct AgentWorkflowRunner + SQLite checkpointer/journal
├── docs/ARCHITECTURE.md                    # Concise architecture summary
├── omega.agent.json                        # Omega agent spec (echo model scaffold)
├── omega.workflow.json                     # Omega 4-node workflow graph
├── tools.ts / skills.ts                    # Omega init scaffold stubs
├── package.json                            # Scripts & @future-agi/omega-core@1.5.0 dependency
└── PROJECT_SPECIFICATION.md                # Product specification
```

---

## 12. Known Limitations and Unverified Features

- **No Fresh SonarQube Analysis Trigger in Supervisor:** `runNightCrewSession` does not trigger a new SonarQube scan before `verifyFix`; it queries existing SonarQube Cloud state.
- **No `npm test` Script:** Tests are run individually via `npx tsx --test <file>`; there is no unified `test` script in `package.json`.
- **Automated Tests Use Mocks:** All unit/integration tests mock SonarQube HTTP responses and Tirion CLI execution. A live 6-hour unattended run against real SonarQube Cloud and Tirion has not been verified by automated tests.
- **Omega Scaffold Stubs Remain:** `quickstart.ts`, `tools.ts`, and `omega.capabilities.json` still contain `omega init` stubs (`scripts/check-scaffold.ts` blocks `prepack` until removed/replaced).
