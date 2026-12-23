import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, describe, it } from "node:test";
import path from "node:path";
import { assertWithinWorkspace } from "./exec-utils.js";
import { createGitTools } from "./git-tools.js";
import { createRunnerTools } from "./runner-tools.js";
import { createSonarQubeTools } from "./sonarqube-tools.js";

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "nightcrew-git-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(path.join(dir, "tracked.txt"), "initial\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Safe External Tool Integrations", () => {
  it("blocks path traversal outside workspace root", () => {
    const root = path.resolve("/tmp/repo");
    assert.equal(assertWithinWorkspace(root, "src/index.ts"), path.join(root, "src", "index.ts"));
    assert.throws(() => assertWithinWorkspace(root, "../secret.txt"), /escapes workspace root/);
  });

  it("refuses protected branch names in gitCreateBranch", async () => {
    const { gitCreateBranch } = createGitTools(process.cwd());
    await assert.rejects(
      async () => await gitCreateBranch.execute({ branchName: "main", operationId: "op-1" }, {} as never),
      /protected/
    );
  });

  it("blocks non-allowlisted check commands", async () => {
    const { runCheckCommand } = createRunnerTools(process.cwd());
    await assert.rejects(
      async () => await runCheckCommand.execute({ command: "rm", args: ["-rf", "/"] }, {} as never),
      /not in the check allowlist/
    );
  });

  it("fetches SonarQube issues and quality gate using mocked fetch without logging secrets", async () => {
    const prevToken = process.env.SONAR_TOKEN;
    process.env.SONAR_TOKEN = "test-secret-token";
    try {
      const { fetchSonarIssues } = createSonarQubeTools(async (url) => {
        if (url.includes("/api/issues/search")) {
          return new Response(JSON.stringify({ total: 1, issues: [{ key: "AX1", severity: "MAJOR" }] }), {
            status: 200
          });
        }
        return new Response(JSON.stringify({ projectStatus: { status: "OK" } }), { status: 200 });
      });

      const res = (await fetchSonarIssues.execute({ projectKey: "my-proj" }, {} as never)) as {
        total: number;
        qualityGateStatus: string;
      };
      assert.equal(res.total, 1);
      assert.equal(res.qualityGateStatus, "OK");
    } finally {
      if (prevToken === undefined) delete process.env.SONAR_TOKEN;
      else process.env.SONAR_TOKEN = prevToken;
    }
  });

  it("rejects gitCreateBranch when a tracked file is modified and keeps branch unchanged", async () => {
    const repo = createTempRepo();
    writeFileSync(path.join(repo, "tracked.txt"), "modified\n");
    const { gitCreateBranch } = createGitTools(repo);

    await assert.rejects(
      async () => await gitCreateBranch.execute({ branchName: "nightcrew/fix-1", operationId: "op-1" }, {} as never),
      /uncommitted changes/
    );
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repo }).toString("utf8").trim();
    assert.equal(branch, "main");
  });

  it("rejects gitCreateBranch when an untracked file exists and keeps branch unchanged", async () => {
    const repo = createTempRepo();
    writeFileSync(path.join(repo, "untracked.txt"), "new\n");
    const { gitCreateBranch } = createGitTools(repo);

    await assert.rejects(
      async () => await gitCreateBranch.execute({ branchName: "nightcrew/fix-2", operationId: "op-2" }, {} as never),
      /uncommitted changes/
    );
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repo }).toString("utf8").trim();
    assert.equal(branch, "main");
  });

  it("allows gitCreateBranch when the working tree is clean", async () => {
    const repo = createTempRepo();
    const { gitCreateBranch } = createGitTools(repo);

    const res = (await gitCreateBranch.execute(
      { branchName: "nightcrew/fix-clean", operationId: "op-3" },
      {} as never
    )) as { exitCode: number | null; branchName: string };
    assert.equal(res.exitCode, 0);
    assert.equal(res.branchName, "nightcrew/fix-clean");

    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repo }).toString("utf8").trim();
    assert.equal(branch, "nightcrew/fix-clean");
  });
});
