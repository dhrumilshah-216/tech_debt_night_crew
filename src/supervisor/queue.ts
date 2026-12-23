import { DatabaseSync } from "node:sqlite";
import { NightCrewSqliteStore, type IssueStatus } from "../persistence/sqlite-store.js";

export type QueueIssueStatus = Exclude<IssueStatus, "FIX_PENDING">;

export interface WorkItem {
  readonly id: string;
  readonly sessionId: string;
  readonly idempotencyKey: string;
  readonly title: string;
  readonly priorityRank: number;
  readonly status: QueueIssueStatus;
  readonly ownerId: string | null;
  readonly leaseExpiresAt: number | null;
  readonly retryCount: number;
  readonly maxRetries: number;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EnqueueWorkItemInput {
  readonly id: string;
  readonly sessionId: string;
  readonly idempotencyKey: string;
  readonly title: string;
  readonly priorityRank?: number;
  readonly maxRetries?: number;
}

const VALID_TRANSITIONS: Record<QueueIssueStatus, readonly QueueIssueStatus[]> = {
  DISCOVERED: ["PRIORITIZED", "FAILED", "NEEDS_HUMAN_REVIEW"],
  PRIORITIZED: ["IN_PROGRESS", "FAILED", "NEEDS_HUMAN_REVIEW"],
  IN_PROGRESS: ["VERIFYING", "PRIORITIZED", "FAILED", "NEEDS_HUMAN_REVIEW"],
  VERIFYING: ["VERIFIED", "PRIORITIZED", "FAILED", "NEEDS_HUMAN_REVIEW"],
  FAILED: ["PRIORITIZED", "NEEDS_HUMAN_REVIEW"],
  VERIFIED: [],
  NEEDS_HUMAN_REVIEW: []
};

export class InvalidStateTransitionError extends Error {
  constructor(from: QueueIssueStatus, to: QueueIssueStatus) {
    super(`Invalid state transition from "${from}" to "${to}".`);
    this.name = "InvalidStateTransitionError";
  }
}

export class WorkItemOwnershipError extends Error {
  constructor(id: string, workerId: string) {
    super(`Worker "${workerId}" does not own work item "${id}".`);
    this.name = "WorkItemOwnershipError";
  }
}

export class SupervisorQueue {
  private readonly db: DatabaseSync;
  private readonly store: NightCrewSqliteStore;
  private closed = false;

  private constructor(db: DatabaseSync, store: NightCrewSqliteStore) {
    this.db = db;
    this.store = store;
    this.initSchema();
  }

  static open(databasePath: string): SupervisorQueue {
    const store = NightCrewSqliteStore.open(databasePath);
    store.close();
    const db = new DatabaseSync(databasePath);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    return new SupervisorQueue(db, store);
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS work_items (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        idempotency_key TEXT NOT NULL,
        title TEXT NOT NULL,
        priority_rank INTEGER NOT NULL DEFAULT 100,
        status TEXT NOT NULL,
        owner_id TEXT,
        lease_expires_at INTEGER,
        retry_count INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 3,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_work_items_live_idempotency
        ON work_items(session_id, idempotency_key)
        WHERE status NOT IN ('VERIFIED', 'FAILED', 'NEEDS_HUMAN_REVIEW');

      CREATE INDEX IF NOT EXISTS idx_work_items_claim
        ON work_items(session_id, status, priority_rank ASC, created_at ASC);
    `);
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  enqueue(input: EnqueueWorkItemInput): WorkItem {
    return this.transaction(() => {
      const existing = this.db
        .prepare(
          `SELECT * FROM work_items
           WHERE session_id = ? AND idempotency_key = ?
             AND status NOT IN ('VERIFIED', 'FAILED', 'NEEDS_HUMAN_REVIEW')
           LIMIT 1`
        )
        .get(input.sessionId, input.idempotencyKey) as Record<string, unknown> | undefined;

      if (existing) {
        return this.mapRow(existing);
      }

      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO work_items (
             id, session_id, idempotency_key, title, priority_rank, status,
             retry_count, max_retries, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'DISCOVERED', 0, ?, ?, ?)`
        )
        .run(
          input.id,
          input.sessionId,
          input.idempotencyKey,
          input.title,
          input.priorityRank ?? 100,
          input.maxRetries ?? 3,
          now,
          now
        );

      this.recordOp(input.sessionId, `enqueue:${input.id}:${now}`, "supervisor", "ENQUEUE", "DISCOVERED");
      return this.get(input.id)!;
    });
  }

  prioritize(id: string, priorityRank?: number): WorkItem {
    return this.transaction(() => {
      const item = this.getOrThrow(id);
      this.assertTransition(item.status, "PRIORITIZED");
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE work_items
           SET status = 'PRIORITIZED', priority_rank = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(priorityRank ?? item.priorityRank, now, id);
      this.recordOp(item.sessionId, `prio:${id}:${now}`, "planner", "TRANSITION", "PRIORITIZED");
      return this.get(id)!;
    });
  }

  flagForHumanReview(id: string, reason: string): WorkItem {
    return this.transaction(() => {
      const item = this.getOrThrow(id);
      this.assertTransition(item.status, "NEEDS_HUMAN_REVIEW");
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE work_items
           SET status = 'NEEDS_HUMAN_REVIEW', owner_id = NULL, lease_expires_at = NULL, last_error = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(reason, now, id);
      this.recordOp(item.sessionId, `review:${id}:${Date.now()}`, "planner", "TRANSITION", "NEEDS_HUMAN_REVIEW");
      return this.get(id)!;
    });
  }

  claimNext(sessionId: string, workerId: string, leaseMs: number, nowMs = Date.now()): WorkItem | undefined {
    return this.transaction(() => {
      const candidate = this.db
        .prepare(
          `SELECT * FROM work_items
           WHERE session_id = ?
             AND (
               status = 'PRIORITIZED'
               OR (status IN ('IN_PROGRESS', 'VERIFYING') AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
             )
           ORDER BY priority_rank ASC, created_at ASC
           LIMIT 1`
        )
        .get(sessionId, nowMs) as Record<string, unknown> | undefined;

      if (!candidate) return undefined;

      const item = this.mapRow(candidate);
      const nowIso = new Date(nowMs).toISOString();
      const leaseExpiresAt = nowMs + leaseMs;

      this.db
        .prepare(
          `UPDATE work_items
           SET status = 'IN_PROGRESS', owner_id = ?, lease_expires_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(workerId, leaseExpiresAt, nowIso, item.id);

      this.recordOp(sessionId, `claim:${item.id}:${nowMs}:${workerId}`, workerId, "CLAIM", "IN_PROGRESS");
      return this.get(item.id)!;
    });
  }

  transition(id: string, workerId: string, nextStatus: QueueIssueStatus, errorMessage?: string | null): WorkItem {
    return this.transaction(() => {
      const item = this.getOrThrow(id);
      if (item.ownerId !== workerId) {
        throw new WorkItemOwnershipError(id, workerId);
      }
      this.assertTransition(item.status, nextStatus);

      const now = new Date().toISOString();
      const clearOwner = nextStatus === "VERIFIED" || nextStatus === "FAILED" || nextStatus === "NEEDS_HUMAN_REVIEW" || nextStatus === "PRIORITIZED";

      this.db
        .prepare(
          `UPDATE work_items
           SET status = ?, owner_id = ?, lease_expires_at = ?, last_error = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          nextStatus,
          clearOwner ? null : item.ownerId,
          clearOwner ? null : item.leaseExpiresAt,
          errorMessage !== undefined ? errorMessage : item.lastError,
          now,
          id
        );

      this.recordOp(item.sessionId, `tr:${id}:${nextStatus}:${Date.now()}`, workerId, "TRANSITION", nextStatus);
      return this.get(id)!;
    });
  }

  recordFailureAndRetry(id: string, workerId: string, errorMessage: string): WorkItem {
    return this.transaction(() => {
      const item = this.getOrThrow(id);
      if (item.ownerId !== workerId) {
        throw new WorkItemOwnershipError(id, workerId);
      }

      const nextRetryCount = item.retryCount + 1;
      const deadLetter = nextRetryCount >= item.maxRetries;
      const nextStatus: QueueIssueStatus = deadLetter ? "FAILED" : "PRIORITIZED";
      this.assertTransition(item.status, nextStatus);

      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE work_items
           SET status = ?, retry_count = ?, owner_id = NULL, lease_expires_at = NULL, last_error = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(nextStatus, nextRetryCount, errorMessage, now, id);

      this.recordOp(
        item.sessionId,
        `fail:${id}:${nextRetryCount}:${Date.now()}`,
        workerId,
        deadLetter ? "DEAD_LETTER" : "RETRY_REQUEUE",
        nextStatus
      );
      return this.get(id)!;
    });
  }

  recoverExpiredLeases(sessionId: string, nowMs = Date.now()): WorkItem[] {
    return this.transaction(() => {
      const expired = this.db
        .prepare(
          `SELECT * FROM work_items
           WHERE session_id = ?
             AND status IN ('IN_PROGRESS', 'VERIFYING')
             AND lease_expires_at IS NOT NULL
             AND lease_expires_at <= ?`
        )
        .all(sessionId, nowMs) as Record<string, unknown>[];

      const recovered: WorkItem[] = [];
      const nowIso = new Date(nowMs).toISOString();

      for (const row of expired) {
        const item = this.mapRow(row);
        const nextRetryCount = item.retryCount + 1;
        const deadLetter = nextRetryCount >= item.maxRetries;
        const nextStatus: QueueIssueStatus = deadLetter ? "FAILED" : "PRIORITIZED";

        this.db
          .prepare(
            `UPDATE work_items
             SET status = ?, retry_count = ?, owner_id = NULL, lease_expires_at = NULL, last_error = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(nextStatus, nextRetryCount, "lease expired", nowIso, item.id);

        this.recordOp(
          sessionId,
          `recover:${item.id}:${nowMs}`,
          "supervisor",
          "LEASE_RECOVERY",
          nextStatus
        );
        recovered.push(this.get(item.id)!);
      }

      return recovered;
    });
  }

  get(id: string): WorkItem | undefined {
    const row = this.db.prepare(`SELECT * FROM work_items WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }

  private getOrThrow(id: string): WorkItem {
    const item = this.get(id);
    if (!item) throw new Error(`Work item not found: ${id}`);
    return item;
  }

  private assertTransition(from: QueueIssueStatus, to: QueueIssueStatus): void {
    if (!VALID_TRANSITIONS[from].includes(to)) {
      throw new InvalidStateTransitionError(from, to);
    }
  }

  private recordOp(sessionId: string, id: string, agent: string, operationType: string, status: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO operations (id, session_id, issue_id, agent, operation_type, status, payload_json, created_at, updated_at)
         VALUES (?, ?, NULL, ?, ?, ?, NULL, ?, ?)`
      )
      .run(id, sessionId, agent, operationType, status, now, now);
  }

  private mapRow(row: Record<string, unknown>): WorkItem {
    return {
      id: row.id as string,
      sessionId: row.session_id as string,
      idempotencyKey: row.idempotency_key as string,
      title: row.title as string,
      priorityRank: row.priority_rank as number,
      status: row.status as QueueIssueStatus,
      ownerId: (row.owner_id as string | null) ?? null,
      leaseExpiresAt: (row.lease_expires_at as number | null) ?? null,
      retryCount: row.retry_count as number,
      maxRetries: row.max_retries as number,
      lastError: (row.last_error as string | null) ?? null,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string
    };
  }
}
