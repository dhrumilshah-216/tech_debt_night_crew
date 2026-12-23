# Architecture Overview

Tech Debt Night Crew combines **Omega Core 1.5.0** workflow durability with a deterministic **SQLite** supervisor queue.

## Core Components

| Component | Module | Responsibility |
| :--- | :--- | :--- |
| **SQLite Persistence** | [`src/persistence/sqlite-store.ts`](../src/persistence/sqlite-store.ts) | Durable storage for sessions, issues, operations, and retry metadata. |
| **Supervisor Queue** | [`src/supervisor/queue.ts`](../src/supervisor/queue.ts) | Atomic task claiming, worker leases, idempotency keys, and bounded retries. |
| **Crash Reconciliation** | [`src/supervisor/reconciliation.ts`](../src/supervisor/reconciliation.ts) | Reclaims expired leases and reconciles Git state on startup. |
| **Durable Workflow Runner** | [`src/workflow/durable-runner.ts`](../src/workflow/durable-runner.ts) | `AgentWorkflowRunner` with `SqliteWorkflowRunStore` and per-run tool journaling. |
| **Scout & Planner** | [`src/agents/scout.ts`](../src/agents/scout.ts), [`src/agents/planner.ts`](../src/agents/planner.ts) | Repository inspection, SonarQube discovery, and risk-aware prioritization. |
| **Tirion Worker** | [`src/agents/tirion-worker.ts`](../src/agents/tirion-worker.ts) | Headless fix execution on isolated `nightcrew/<session-id>` branches. |
| **Verifier** | [`src/agents/verifier.ts`](../src/agents/verifier.ts) | Automated test/build/lint checks and SonarQube verification. |
| **Night Crew Supervisor** | [`src/supervisor/night-crew-supervisor.ts`](../src/supervisor/night-crew-supervisor.ts) | 6-hour autonomous loop and session artifact generation. |
| **CLI Entrypoint** | [`src/cli.ts`](../src/cli.ts) | `start`, `resume`, and `status` commands with `--duration-minutes`. |

## Session Artifacts (`runs/<session-id>/`)

- `events.jsonl` — Append-only ISO 8601 execution event log.
- `checkpoint.json` — Atomic latest cycle checkpoint.
- `summary.json` — Machine-readable session summary.
- `report.md` — Human-readable morning report with commit hashes and verification results.
