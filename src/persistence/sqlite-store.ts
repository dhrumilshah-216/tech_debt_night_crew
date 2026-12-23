import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type IssueStatus =
  | "DISCOVERED"
  | "PRIORITIZED"
  | "IN_PROGRESS"
  | "FIX_PENDING"
  | "VERIFYING"
  | "VERIFIED"
  | "FAILED"
  | "NEEDS_HUMAN_REVIEW";

export type SessionStatus = "RUNNING" | "COMPLETED" | "INTERRUPTED" | "FAILED";

export interface SessionRecord {
  readonly id: string;
  readonly repoPath: string;
  readonly branch: string;
  readonly status: SessionStatus;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly lastCheckpointAt: string | null;
  readonly lastDiscoveryAt: string | null;
}

export interface CreateSessionInput {
  readonly id: string;
  readonly repoPath: string;
  readonly branch: string;
  readonly status?: SessionStatus;
  readonly startedAt?: string;
}

export interface IssueRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly externalKey: string;
  readonly title: string;
  readonly severity: string;
  readonly priority: string;
  readonly status: IssueStatus;
  readonly retryCount: number;
  readonly maxRetries: number;
  readonly branchName: string | null;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertIssueInput {
  readonly id: string;
  readonly sessionId: string;
  readonly externalKey: string;
  readonly title: string;
  readonly severity: string;
  readonly priority: string;
  readonly status?: IssueStatus;
  readonly retryCount?: number;
  readonly maxRetries?: number;
  readonly branchName?: string | null;
  readonly lastError?: string | null;
}

export interface OperationRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly issueId: string | null;
  readonly agent: string;
  readonly operationType: string;
  readonly status: string;
  readonly payloadJson: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateOperationInput {
  readonly id: string;
  readonly sessionId: string;
  readonly issueId?: string | null;
  readonly agent: string;
  readonly operationType: string;
  readonly status: string;
  readonly payloadJson?: string | null;
}

export interface RetryMetadata {
  readonly issueId: string;
  readonly retryCount: number;
  readonly maxRetries: number;
  readonly lastError: string | null;
  readonly updatedAt: string;
}

export class NightCrewSqliteStore {
  private readonly db: DatabaseSync;
  private closed = false;

  private constructor(db: DatabaseSync) {
    this.db = db;
    this.initSchema();
  }

  static open(databasePath: string): NightCrewSqliteStore {
    if (databasePath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
    }
    const db = new DatabaseSync(databasePath);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    return new NightCrewSqliteStore(db);
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        repo_path TEXT NOT NULL,
        branch TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        last_checkpoint_at TEXT,
        last_discovery_at TEXT
      );

      CREATE TABLE IF NOT EXISTS issues (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        external_key TEXT NOT NULL,
        title TEXT NOT NULL,
        severity TEXT NOT NULL,
        priority TEXT NOT NULL,
        status TEXT NOT NULL,
        retry_count INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 3,
        branch_name TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(session_id, external_key)
      );

      CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        issue_id TEXT REFERENCES issues(id) ON DELETE CASCADE,
        agent TEXT NOT NULL,
        operation_type TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_issues_session_status ON issues(session_id, status);
      CREATE INDEX IF NOT EXISTS idx_operations_session_issue ON operations(session_id, issue_id);
    `);
  }

  transaction<T>(fn: () => T): T {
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

  createSession(input: CreateSessionInput): SessionRecord {
    const startedAt = input.startedAt ?? new Date().toISOString();
    const status = input.status ?? "RUNNING";
    this.db
      .prepare(
        `INSERT INTO sessions (id, repo_path, branch, status, started_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(input.id, input.repoPath, input.branch, status, startedAt);
    return this.getSession(input.id)!;
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, repo_path, branch, status, started_at, ended_at, last_checkpoint_at, last_discovery_at
         FROM sessions WHERE id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      id: row.id as string,
      repoPath: row.repo_path as string,
      branch: row.branch as string,
      status: row.status as SessionStatus,
      startedAt: row.started_at as string,
      endedAt: (row.ended_at as string | null) ?? null,
      lastCheckpointAt: (row.last_checkpoint_at as string | null) ?? null,
      lastDiscoveryAt: (row.last_discovery_at as string | null) ?? null
    };
  }

  updateSession(
    id: string,
    patch: Partial<Pick<SessionRecord, "status" | "endedAt" | "lastCheckpointAt" | "lastDiscoveryAt">>
  ): void {
    const current = this.getSession(id);
    if (!current) throw new Error(`Session not found: ${id}`);
    this.db
      .prepare(
        `UPDATE sessions
         SET status = ?, ended_at = ?, last_checkpoint_at = ?, last_discovery_at = ?
         WHERE id = ?`
      )
      .run(
        patch.status ?? current.status,
        patch.endedAt !== undefined ? patch.endedAt : current.endedAt,
        patch.lastCheckpointAt !== undefined ? patch.lastCheckpointAt : current.lastCheckpointAt,
        patch.lastDiscoveryAt !== undefined ? patch.lastDiscoveryAt : current.lastDiscoveryAt,
        id
      );
  }

  upsertIssue(input: UpsertIssueInput): IssueRecord {
    const now = new Date().toISOString();
    const status = input.status ?? "DISCOVERED";
    const retryCount = input.retryCount ?? 0;
    const maxRetries = input.maxRetries ?? 3;
    this.db
      .prepare(
        `INSERT INTO issues (
           id, session_id, external_key, title, severity, priority, status,
           retry_count, max_retries, branch_name, last_error, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, external_key) DO UPDATE SET
           title = excluded.title,
           severity = excluded.severity,
           priority = excluded.priority,
           updated_at = excluded.updated_at`
      )
      .run(
        input.id,
        input.sessionId,
        input.externalKey,
        input.title,
        input.severity,
        input.priority,
        status,
        retryCount,
        maxRetries,
        input.branchName ?? null,
        input.lastError ?? null,
        now,
        now
      );
    return this.getIssue(input.id)!;
  }

  getIssue(id: string): IssueRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, session_id, external_key, title, severity, priority, status,
                retry_count, max_retries, branch_name, last_error, created_at, updated_at
         FROM issues WHERE id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapIssue(row) : undefined;
  }

  listIssues(sessionId: string, status?: IssueStatus): IssueRecord[] {
    const rows = status
      ? (this.db
          .prepare(
            `SELECT id, session_id, external_key, title, severity, priority, status,
                    retry_count, max_retries, branch_name, last_error, created_at, updated_at
             FROM issues WHERE session_id = ? AND status = ? ORDER BY created_at ASC`
          )
          .all(sessionId, status) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT id, session_id, external_key, title, severity, priority, status,
                    retry_count, max_retries, branch_name, last_error, created_at, updated_at
             FROM issues WHERE session_id = ? ORDER BY created_at ASC`
          )
          .all(sessionId) as Record<string, unknown>[]);
    return rows.map((r) => this.mapIssue(r));
  }

  updateIssueState(
    id: string,
    status: IssueStatus,
    options?: { readonly branchName?: string | null; readonly lastError?: string | null }
  ): void {
    const now = new Date().toISOString();
    const current = this.getIssue(id);
    if (!current) throw new Error(`Issue not found: ${id}`);
    this.db
      .prepare(
        `UPDATE issues
         SET status = ?, branch_name = ?, last_error = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        status,
        options?.branchName !== undefined ? options.branchName : current.branchName,
        options?.lastError !== undefined ? options.lastError : current.lastError,
        now,
        id
      );
  }

  recordRetry(issueId: string, errorMessage: string): RetryMetadata {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE issues
         SET retry_count = retry_count + 1, last_error = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(errorMessage, now, issueId);
    if (res.changes === 0) throw new Error(`Issue not found: ${issueId}`);
    const updated = this.getIssue(issueId)!;
    return {
      issueId: updated.id,
      retryCount: updated.retryCount,
      maxRetries: updated.maxRetries,
      lastError: updated.lastError,
      updatedAt: updated.updatedAt
    };
  }

  recordOperation(input: CreateOperationInput): OperationRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO operations (id, session_id, issue_id, agent, operation_type, status, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.id,
        input.sessionId,
        input.issueId ?? null,
        input.agent,
        input.operationType,
        input.status,
        input.payloadJson ?? null,
        now,
        now
      );
    return this.getOperation(input.id)!;
  }

  getOperation(id: string): OperationRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, session_id, issue_id, agent, operation_type, status, payload_json, created_at, updated_at
         FROM operations WHERE id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      id: row.id as string,
      sessionId: row.session_id as string,
      issueId: (row.issue_id as string | null) ?? null,
      agent: row.agent as string,
      operationType: row.operation_type as string,
      status: row.status as string,
      payloadJson: (row.payload_json as string | null) ?? null,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string
    };
  }

  listOperations(sessionId: string, issueId?: string): OperationRecord[] {
    const rows = issueId
      ? (this.db
          .prepare(
            `SELECT id, session_id, issue_id, agent, operation_type, status, payload_json, created_at, updated_at
             FROM operations WHERE session_id = ? AND issue_id = ? ORDER BY created_at ASC`
          )
          .all(sessionId, issueId) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT id, session_id, issue_id, agent, operation_type, status, payload_json, created_at, updated_at
             FROM operations WHERE session_id = ? ORDER BY created_at ASC`
          )
          .all(sessionId) as Record<string, unknown>[]);
    return rows.map((row) => ({
      id: row.id as string,
      sessionId: row.session_id as string,
      issueId: (row.issue_id as string | null) ?? null,
      agent: row.agent as string,
      operationType: row.operation_type as string,
      status: row.status as string,
      payloadJson: (row.payload_json as string | null) ?? null,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string
    }));
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }

  private mapIssue(row: Record<string, unknown>): IssueRecord {
    return {
      id: row.id as string,
      sessionId: row.session_id as string,
      externalKey: row.external_key as string,
      title: row.title as string,
      severity: row.severity as string,
      priority: row.priority as string,
      status: row.status as IssueStatus,
      retryCount: row.retry_count as number,
      maxRetries: row.max_retries as number,
      branchName: (row.branch_name as string | null) ?? null,
      lastError: (row.last_error as string | null) ?? null,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string
    };
  }
}
