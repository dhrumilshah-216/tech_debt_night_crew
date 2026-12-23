import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { jsonObjectSchema, tool } from "@future-agi/omega-core";
import type { WorkItem } from "../supervisor/queue.js";
import { runTirionWorker } from "./tirion-worker.js";

const tempDirs: string[] = [];

function createFixtureRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "nightcrew-tirion-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(path.join(dir, "index.ts"), "export const x = 1;\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Tirion Coding Worker", () => {
  it("creates an isolated branch, runs mocked Tirion, and captures changed files", async () => {
    const repoPath = createFixtureRepo();
    const workItem: WorkItem = {
      id: "wi-1",
      sessionId: "s1",
      idempotencyKey: "sonar:K1",
      title: "Fix unused variable",
      priorityRank: 10,
      status: "IN_PROGRESS",
      ownerId: "w1",
      leaseExpiresAt: Date.now() + 60_000,
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const mockTirion = tool({
      name: "mock_tirion",
      description: "Mock Tirion",
      inputSchema: jsonObjectSchema({}, { additionalProperties: true }),
      annotations: { readOnly: false, idempotent: false },
      async execute() {
        writeFileSync(path.join(repoPath, "index.ts"), "export const x = 2;\n");
        return { exitCode: 0, timedOut: false, durationMs: 12 };
      }
    });

    const result = await runTirionWorker({
      sessionId: "s1",
      workItem,
      repoPath,
      branchName: "nightcrew/s1",
      acceptanceCriteria: ["Update x to 2"],
      operationId: "op-t1",
      tirionTool: mockTirion
    });

    assert.equal(result.status, "COMPLETED");
    assert.equal(result.branchName, "nightcrew/s1");
    assert.deepEqual(result.changedFiles, ["index.ts"]);
    const currentBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoPath })
      .toString("utf8")
      .trim();
    assert.equal(currentBranch, "nightcrew/s1");
  });
});
