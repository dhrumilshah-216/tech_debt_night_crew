import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { NightCrewSqliteStore } from "../persistence/sqlite-store.js";
import {
  InvalidStateTransitionError,
  SupervisorQueue,
  WorkItemOwnershipError
} from "./queue.js";

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "nightcrew-queue-"));
  tempDirs.push(dir);
  return path.join(dir, "nightcrew.db");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SupervisorQueue", () => {
  it("prevents duplicate live work items via idempotencyKey", () => {
    const dbPath = createTempDbPath();
    const store = NightCrewSqliteStore.open(dbPath);
    store.createSession({ id: "s1", repoPath: "/repo", branch: "main" });
    store.close();

    const queue = SupervisorQueue.open(dbPath);
    const first = queue.enqueue({
      id: "wi-1",
      sessionId: "s1",
      idempotencyKey: "sonar:KEY1",
      title: "Fix null check"
    });
    const dup = queue.enqueue({
      id: "wi-2",
      sessionId: "s1",
      idempotencyKey: "sonar:KEY1",
      title: "Fix null check duplicate"
    });

    assert.equal(dup.id, first.id);
    assert.equal(queue.get("wi-2"), undefined);
    queue.close();
  });

  it("enforces atomic claims and single-worker ownership", () => {
    const dbPath = createTempDbPath();
    const store = NightCrewSqliteStore.open(dbPath);
    store.createSession({ id: "s1", repoPath: "/repo", branch: "main" });
    store.close();

    const queue = SupervisorQueue.open(dbPath);
    queue.enqueue({ id: "wi-1", sessionId: "s1", idempotencyKey: "k1", title: "Task 1", priorityRank: 1 });
    queue.prioritize("wi-1");

    const claimedA = queue.claimNext("s1", "worker-A", 60_000, 1000);
    assert.equal(claimedA?.ownerId, "worker-A");
    assert.equal(claimedA?.status, "IN_PROGRESS");

    const claimedB = queue.claimNext("s1", "worker-B", 60_000, 1001);
    assert.equal(claimedB, undefined);

    assert.throws(
      () => queue.transition("wi-1", "worker-B", "VERIFYING"),
      WorkItemOwnershipError
    );

    const verified = queue.transition("wi-1", "worker-A", "VERIFYING");
    assert.equal(verified.status, "VERIFYING");
    const done = queue.transition("wi-1", "worker-A", "VERIFIED");
    assert.equal(done.status, "VERIFIED");

    assert.throws(
      () => queue.prioritize("wi-1"),
      InvalidStateTransitionError
    );
    queue.close();
  });

  it("handles bounded retries and dead-lettering", () => {
    const dbPath = createTempDbPath();
    const store = NightCrewSqliteStore.open(dbPath);
    store.createSession({ id: "s1", repoPath: "/repo", branch: "main" });
    store.close();

    const queue = SupervisorQueue.open(dbPath);
    queue.enqueue({ id: "wi-r", sessionId: "s1", idempotencyKey: "kr", title: "Flaky", maxRetries: 2 });
    queue.prioritize("wi-r");

    queue.claimNext("s1", "w1", 10_000, 1000);
    const retry1 = queue.recordFailureAndRetry("wi-r", "w1", "test failed 1");
    assert.equal(retry1.status, "PRIORITIZED");
    assert.equal(retry1.retryCount, 1);

    queue.claimNext("s1", "w2", 10_000, 2000);
    const dead = queue.recordFailureAndRetry("wi-r", "w2", "test failed 2");
    assert.equal(dead.status, "FAILED");
    assert.equal(dead.retryCount, 2);
    queue.close();
  });

  it("recovers expired leases across restart", () => {
    const dbPath = createTempDbPath();
    const store = NightCrewSqliteStore.open(dbPath);
    store.createSession({ id: "s1", repoPath: "/repo", branch: "main" });
    store.close();

    const q1 = SupervisorQueue.open(dbPath);
    q1.enqueue({ id: "wi-exp", sessionId: "s1", idempotencyKey: "kexp", title: "Expired" });
    q1.prioritize("wi-exp");
    q1.claimNext("s1", "crashed-worker", 5_000, 10_000);
    q1.close();

    const q2 = SupervisorQueue.open(dbPath);
    const recovered = q2.recoverExpiredLeases("s1", 20_000);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].status, "PRIORITIZED");
    assert.equal(recovered[0].ownerId, null);
    assert.equal(recovered[0].retryCount, 1);

    const reclaimed = q2.claimNext("s1", "new-worker", 5_000, 20_001);
    assert.equal(reclaimed?.ownerId, "new-worker");
    q2.close();
  });

  it("does not reopen VERIFIED or exhausted FAILED tasks on duplicate enqueue", () => {
    const dbPath = createTempDbPath();
    const store = NightCrewSqliteStore.open(dbPath);
    store.createSession({ id: "s1", repoPath: "/repo", branch: "main" });
    store.close();

    const queue = SupervisorQueue.open(dbPath);
    queue.enqueue({ id: "wi-v", sessionId: "s1", idempotencyKey: "k-verified", title: "Done" });
    queue.prioritize("wi-v");
    queue.claimNext("s1", "w1", 10_000, 1000);
    queue.transition("wi-v", "w1", "VERIFYING");
    queue.transition("wi-v", "w1", "VERIFIED");

    const reEnqueued = queue.enqueue({
      id: "wi-v-dup",
      sessionId: "s1",
      idempotencyKey: "k-verified",
      title: "Done again"
    });
    assert.equal(reEnqueued.id, "wi-v");
    assert.equal(reEnqueued.status, "VERIFIED");
    assert.equal(queue.get("wi-v-dup"), undefined);
    queue.close();
  });
});
