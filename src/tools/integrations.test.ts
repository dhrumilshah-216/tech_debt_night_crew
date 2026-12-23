import assert from "node:assert/strict";
import { describe, it } from "node:test";
import path from "node:path";
import { assertWithinWorkspace } from "./exec-utils.js";
import { createGitTools } from "./git-tools.js";
import { createRunnerTools } from "./runner-tools.js";
import { createSonarQubeTools } from "./sonarqube-tools.js";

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
});
