import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { jsonObjectSchema, tool } from "@future-agi/omega-core";
import { createSonarQubeTools } from "../tools/sonarqube-tools.js";
import { assertValidGitRepository, runNightCrewSession } from "./night-crew-supervisor.js";

const tempDirs: string[] = [];

function createFixtureRepo(): { dir: string; repoPath: string; dbPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "nightcrew-e2e-"));
  tempDirs.push(dir);
  const repoPath = path.join(dir, "repo");
  mkdirSync(repoPath, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoPath });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoPath });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoPath });
  writeFileSync(path.join(repoPath, "package.json"), JSON.stringify({ name: "fx", scripts: { test: "echo ok" } }));
  writeFileSync(path.join(repoPath, "index.ts"), "export const x = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repoPath });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoPath });
  return { dir, repoPath, dbPath: path.join(dir, "nightcrew.db") };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Autonomous Night Crew Supervisor", () => {
  it("runs accelerated DISCOVER -> PRIORITIZE -> FIX -> VERIFY -> RECORD -> REPEAT cycle and writes artifacts", async () => {
    const { dir, repoPath, dbPath } = createFixtureRepo();
    const runsDir = path.join(dir, "runs", "s-e2e");
    const prevToken = process.env.SONAR_TOKEN;
    process.env.SONAR_TOKEN = "mock-token";

    let fixed = false;
    try {
      const { fetchSonarIssues } = createSonarQubeTools(async () => {
        if (!fixed) {
          return new Response(
            JSON.stringify({
              total: 1,
              issues: [{ key: "K1", message: "Fix x", severity: "MAJOR", type: "CODE_SMELL", component: "index.ts" }],
              projectStatus: { status: "OK" }
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({ total: 0, issues: [], projectStatus: { status: "OK" } }),
          { status: 200 }
        );
      });

      const mockCheck = tool({
        name: "mock_check",
        description: "Mock check",
        inputSchema: jsonObjectSchema({}, { additionalProperties: true }),
        annotations: { readOnly: true, idempotent: true },
        async execute() {
          return { exitCode: 0, timedOut: false };
        }
      });

      const mockTirion = tool({
        name: "mock_tirion",
        description: "Mock Tirion",
        inputSchema: jsonObjectSchema({}, { additionalProperties: true }),
        annotations: { readOnly: false, idempotent: false },
        async execute() {
          writeFileSync(path.join(repoPath, "index.ts"), "export const x = 2;\n");
          fixed = true;
          return { exitCode: 0, timedOut: false, durationMs: 5 };
        }
      });

      const summary = await runNightCrewSession({
        sessionId: "s-e2e",
        repoPath,
        projectKey: "proj",
        databasePath: dbPath,
        runsDir,
        maxDurationMs: 150,
        pollIntervalMs: 30,
        fetchSonarIssuesTool: fetchSonarIssues,
        runCheckTool: mockCheck,
        tirionTool: mockTirion
      });

      assert.equal(summary.status, "COMPLETED");
      assert.equal(summary.verifiedCount, 1);
      assert.ok(summary.cycles >= 1);

      assert.ok(existsSync(path.join(runsDir, "events.jsonl")));
      assert.ok(existsSync(path.join(runsDir, "checkpoint.json")));
      assert.ok(existsSync(path.join(runsDir, "summary.json")));
      assert.ok(existsSync(path.join(runsDir, "report.md")));

      const report = readFileSync(path.join(runsDir, "report.md"), "utf8");
      assert.match(report, /Verified:\*\* 1/);

      const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoPath })
        .toString("utf8")
        .trim();
      assert.equal(branch, "nightcrew/s-e2e");
    } finally {
      if (prevToken === undefined) delete process.env.SONAR_TOKEN;
      else process.env.SONAR_TOKEN = prevToken;
    }
  });

  it("validates Git repository on startup and fails fast when uninitialized or git is unavailable", async () => {
    const { repoPath } = createFixtureRepo();
    await assertValidGitRepository(repoPath);

    const nonGitDir = mkdtempSync(path.join(tmpdir(), "nightcrew-nongit-"));
    tempDirs.push(nonGitDir);

    await assert.rejects(
      () =>
        runNightCrewSession({
          sessionId: "s-nongit",
          repoPath: nonGitDir,
          projectKey: "proj",
          databasePath: path.join(nonGitDir, "nightcrew.db")
        }),
      /not a valid Git repository/
    );

    await assert.rejects(
      () =>
        runNightCrewSession({
          sessionId: "s-nogitbin",
          repoPath,
          projectKey: "proj",
          databasePath: path.join(nonGitDir, "nightcrew2.db"),
          gitCommand: "nonexistent-git-binary-xyz"
        }),
      /Git executable "nonexistent-git-binary-xyz" is unavailable/
    );
  });
});
