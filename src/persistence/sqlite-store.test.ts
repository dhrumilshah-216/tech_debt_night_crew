import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { NightCrewSqliteStore } from "./sqlite-store.js";

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "nightcrew-sqlite-"));
  tempDirs.push(dir);
  return path.join(dir, "nightcrew.db");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("NightCrewSqliteStore", () => {
  it("persists sessions, issues, states, retries, and operations across close and reopen", () => {
    const dbPath = createTempDbPath();
    const store1 = NightCrewSqliteStore.open(dbPath);

    store1.createSession({
      id: "sess-1",
      repoPath: "/repo",
      branch: "nightcrew/sess-1"
    });
    store1.upsertIssue({
      id: "iss-1",
      sessionId: "sess-1",
      externalKey: "sonar:AY123",
      title: "Remove unused import",
      severity: "MINOR",
      priority: "Medium"
    });
    store1.updateIssueState("iss-1", "IN_PROGRESS", { branchName: "nightcrew/sess-1" });
    const retry = store1.recordRetry("iss-1", "lint failed");
    assert.equal(retry.retryCount, 1);

    store1.recordOperation({
      id: "op-1",
      sessionId: "sess-1",
      issueId: "iss-1",
      agent: "tirion",
      operationType: "apply_fix",
      status: "SUCCEEDED",
      payloadJson: JSON.stringify({ files: ["src/index.ts"] })
    });
    store1.close();

    const store2 = NightCrewSqliteStore.open(dbPath);
    const session = store2.getSession("sess-1");
    assert.equal(session?.status, "RUNNING");

    const issues = store2.listIssues("sess-1", "IN_PROGRESS");
    assert.equal(issues.length, 1);
    assert.equal(issues[0].retryCount, 1);
    assert.equal(issues[0].lastError, "lint failed");

    const ops = store2.listOperations("sess-1", "iss-1");
    assert.equal(ops.length, 1);
    assert.equal(ops[0].status, "SUCCEEDED");
    store2.close();
  });

  it("rolls back failed transactions atomically", () => {
    const dbPath = createTempDbPath();
    const store = NightCrewSqliteStore.open(dbPath);
    store.createSession({ id: "sess-tx", repoPath: "/repo", branch: "main" });

    assert.throws(() => {
      store.transaction(() => {
        store.upsertIssue({
          id: "iss-tx",
          sessionId: "sess-tx",
          externalKey: "sonar:TX1",
          title: "Should rollback",
          severity: "MAJOR",
          priority: "High"
        });
        throw new Error("simulated crash");
      });
    }, /simulated crash/);

    assert.equal(store.getIssue("iss-tx"), undefined);
    store.close();
  });
});
