import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { jsonObjectSchema, tool } from "@future-agi/omega-core";
import { NightCrewSqliteStore } from "../persistence/sqlite-store.js";
import { SupervisorQueue, type WorkItem } from "../supervisor/queue.js";
import { reconcileOnRestart } from "../supervisor/reconciliation.js";
import { createSonarQubeTools } from "../tools/sonarqube-tools.js";
import { verifyFix } from "./verifier.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeWorkItem(id = "wi-1", key = "sonar:K1"): WorkItem {
  return {
    id,
    sessionId: "s1",
    idempotencyKey: key,
    title: "Fix issue",
    priorityRank: 10,
    status: "VERIFYING",
    ownerId: "w1",
    leaseExpiresAt: Date.now() + 60_000,
    retryCount: 0,
    maxRetries: 3,
    lastError: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

describe("Verification Agent and Crash Reconciliation", () => {
  it("classifies VERIFIED, FAILED_TESTS, ISSUE_NOT_RESOLVED, and NEW_ISSUES", async () => {
    const prevToken = process.env.SONAR_TOKEN;
    process.env.SONAR_TOKEN = "mock";
    try {
      const passCheck = tool({
        name: "check_pass",
        description: "Pass",
        inputSchema: jsonObjectSchema({}, { additionalProperties: true }),
        annotations: { readOnly: true, idempotent: true },
        async execute() {
          return { exitCode: 0, timedOut: false };
        }
      });
      const triggerPass = tool({
        name: "trigger_pass",
        description: "Trigger Pass",
        inputSchema: jsonObjectSchema({}, { additionalProperties: true }),
        annotations: { readOnly: true, idempotent: true },
        async execute() {
          return {};
        }
      });
      const failCheck = tool({
        name: "check_fail",
        description: "Fail",
        inputSchema: jsonObjectSchema({}, { additionalProperties: true }),
        annotations: { readOnly: true, idempotent: true },
        async execute() {
          return { exitCode: 1, timedOut: false };
        }
      });

      const { fetchSonarIssues: sonarClean } = createSonarQubeTools(async () =>
        new Response(JSON.stringify({ total: 0, issues: [], projectStatus: { status: "OK" } }), { status: 200 })
      );
      const { fetchSonarIssues: sonarUnresolved } = createSonarQubeTools(async () =>
        new Response(
          JSON.stringify({ total: 1, issues: [{ key: "K1" }], projectStatus: { status: "OK" } }),
          { status: 200 }
        )
      );
      const { fetchSonarIssues: sonarNew } = createSonarQubeTools(async () =>
        new Response(
          JSON.stringify({ total: 1, issues: [{ key: "K_NEW" }], projectStatus: { status: "OK" } }),
          { status: 200 }
        )
      );

      const wi = makeWorkItem();
      const baseline = new Set(["sonar:K1"]);

      const r1 = await verifyFix({
        workItem: wi,
        projectKey: "p",
        checkCommands: [{ command: "npm", args: ["test"] }],
        baselineIssueKeys: baseline,
        runCheckTool: passCheck,
        triggerAnalysisTool: triggerPass,
        fetchSonarIssuesTool: sonarClean
      });
      assert.equal(r1.outcome, "VERIFIED");

      const r2 = await verifyFix({
        workItem: wi,
        projectKey: "p",
        checkCommands: [{ command: "npm", args: ["test"] }],
        baselineIssueKeys: baseline,
        runCheckTool: failCheck,
        triggerAnalysisTool: triggerPass,
        fetchSonarIssuesTool: sonarClean
      });
      assert.equal(r2.outcome, "FAILED_TESTS");

      const r3 = await verifyFix({
        workItem: wi,
        projectKey: "p",
        checkCommands: [{ command: "npm", args: ["test"] }],
        baselineIssueKeys: baseline,
        runCheckTool: passCheck,
        triggerAnalysisTool: triggerPass,
        fetchSonarIssuesTool: sonarUnresolved
      });
      assert.equal(r3.outcome, "ISSUE_NOT_RESOLVED");

      const r4 = await verifyFix({
        workItem: wi,
        projectKey: "p",
        checkCommands: [{ command: "npm", args: ["test"] }],
        baselineIssueKeys: baseline,
        runCheckTool: passCheck,
        triggerAnalysisTool: triggerPass,
        fetchSonarIssuesTool: sonarNew
      });
      assert.equal(r4.outcome, "NEW_ISSUES");
    } finally {
      if (prevToken === undefined) delete process.env.SONAR_TOKEN;
      else process.env.SONAR_TOKEN = prevToken;
    }
  });

  it("reconciles committed operations and flags ambiguous dirty worktree operations idempotently", async () => {
    const dir = createTempDir("nightcrew-rec-");
    const dbPath = path.join(dir, "nightcrew.db");
    const repoPath = path.join(dir, "repo");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(repoPath, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoPath });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoPath });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoPath });
    writeFileSync(path.join(repoPath, "a.ts"), "export const a = 1;\n");
    execFileSync("git", ["add", "."], { cwd: repoPath });
    execFileSync("git", ["commit", "-m", "init\n\n[op:op-committed]"], { cwd: repoPath });

    // Dirty uncommitted change for ambiguous op
    writeFileSync(path.join(repoPath, "a.ts"), "export const a = 2;\n");

    const store = NightCrewSqliteStore.open(dbPath);
    store.createSession({ id: "s1", repoPath, branch: "nightcrew/s1" });
    store.upsertIssue({
      id: "wi-amb",
      sessionId: "s1",
      externalKey: "sonar:K1",
      title: "Ambiguous",
      severity: "MAJOR",
      priority: "High"
    });
    store.close();

    const queue = SupervisorQueue.open(dbPath);
    queue.enqueue({ id: "wi-amb", sessionId: "s1", idempotencyKey: "sonar:K1", title: "Ambiguous" });
    queue.prioritize("wi-amb");
    queue.close();

    const store2 = NightCrewSqliteStore.open(dbPath);
    store2.recordOperation({
      id: "op-committed",
      sessionId: "s1",
      agent: "tirion",
      operationType: "GIT_COMMIT",
      status: "STARTED"
    });
    store2.recordOperation({
      id: "op-dirty",
      sessionId: "s1",
      issueId: "wi-amb",
      agent: "tirion",
      operationType: "APPLY_FIX",
      status: "STARTED"
    });
    store2.close();

    const summary1 = await reconcileOnRestart({ sessionId: "s1", repoPath, databasePath: dbPath });
    assert.equal(summary1.reconciledCompletedOps, 1);
    assert.equal(summary1.flaggedAmbiguousItems, 1);

    // Idempotent second run
    const summary2 = await reconcileOnRestart({ sessionId: "s1", repoPath, databasePath: dbPath });
    assert.equal(summary2.flaggedAmbiguousItems, 0);

    const qCheck = SupervisorQueue.open(dbPath);
    assert.equal(qCheck.get("wi-amb")?.status, "NEEDS_HUMAN_REVIEW");
    qCheck.close();
  });
});
