import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { NightCrewSqliteStore } from "../persistence/sqlite-store.js";
import { SupervisorQueue } from "../supervisor/queue.js";
import { createSonarQubeTools } from "../tools/sonarqube-tools.js";
import { discoverIssues } from "./scout.js";
import { planWorkItems } from "./planner.js";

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

describe("Scout and Planner", () => {
  it("discovers repo commands, deduplicates SonarQube findings, and plans with security gating", async () => {
    const dir = createTempDir("nightcrew-sp-");
    const dbPath = path.join(dir, "nightcrew.db");
    const repoDir = path.join(dir, "repo");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "fixture", scripts: { test: "node --test", build: "tsc" } })
    );

    const store = NightCrewSqliteStore.open(dbPath);
    store.createSession({ id: "s1", repoPath: repoDir, branch: "main" });
    store.close();

    const prevToken = process.env.SONAR_TOKEN;
    process.env.SONAR_TOKEN = "mock-token";
    const queue = SupervisorQueue.open(dbPath);

    try {
      const { fetchSonarIssues } = createSonarQubeTools(async (url) => {
        if (url.includes("/api/issues/search")) {
          return new Response(
            JSON.stringify({
              total: 2,
              issues: [
                { key: "K1", message: "Unused var", severity: "MINOR", type: "CODE_SMELL", component: "a.ts" },
                { key: "K2", message: "SQLi risk", severity: "CRITICAL", type: "VULNERABILITY", component: "b.ts" }
              ]
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ projectStatus: { status: "OK" } }), { status: 200 });
      });

      const discovery = await discoverIssues({
        sessionId: "s1",
        repoPath: repoDir,
        projectKey: "proj",
        queue,
        fetchSonarIssuesTool: fetchSonarIssues
      });

      assert.equal(discovery.repoMetadata.commands.test, "npm test");
      assert.equal(discovery.repoMetadata.commands.build, "npm run build");
      assert.equal(discovery.findings.length, 2);
      assert.equal(discovery.enqueued.length, 2);

      const planned = planWorkItems({
        queue,
        findings: discovery.findings,
        workItems: discovery.enqueued
      });

      assert.equal(planned.length, 2);
      const sec = planned.find((p) => p.workItem.idempotencyKey === "sonar:K2");
      const smell = planned.find((p) => p.workItem.idempotencyKey === "sonar:K1");
      assert.equal(sec?.requiresHumanReview, true);
      assert.equal(sec?.workItem.status, "NEEDS_HUMAN_REVIEW");
      assert.equal(smell?.requiresHumanReview, false);
      assert.equal(smell?.workItem.status, "PRIORITIZED");
    } finally {
      queue.close();
      if (prevToken === undefined) delete process.env.SONAR_TOKEN;
      else process.env.SONAR_TOKEN = prevToken;
    }
  });

  it("discovers and plans repository audit findings when SonarCloud returns zero issues", async () => {
    const dir = createTempDir("nightcrew-audit-");
    const dbPath = path.join(dir, "nightcrew.db");
    const repoDir = path.join(dir, "repo");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(path.join(repoDir, "src", "tools"), { recursive: true });
    mkdirSync(path.join(repoDir, "src", "agents"), { recursive: true });
    writeFileSync(path.join(repoDir, "src", "tools", "git-tools.ts"), "export function f() { return 'checkout'; }\n");
    writeFileSync(path.join(repoDir, "src", "agents", "tirion-worker.ts"), "export function t() {}\n");
    writeFileSync(path.join(repoDir, "src", "agents", "verifier.ts"), "export function v() {}\n");

    const store = NightCrewSqliteStore.open(dbPath);
    store.createSession({ id: "s2", repoPath: repoDir, branch: "main" });
    store.close();

    const prevToken = process.env.SONAR_TOKEN;
    process.env.SONAR_TOKEN = "mock-token";
    const queue = SupervisorQueue.open(dbPath);

    try {
      const { fetchSonarIssues } = createSonarQubeTools(async () =>
        new Response(JSON.stringify({ total: 0, issues: [], projectStatus: { status: "OK" } }), { status: 200 })
      );

      const discovery = await discoverIssues({
        sessionId: "s2",
        repoPath: repoDir,
        projectKey: "proj",
        queue,
        fetchSonarIssuesTool: fetchSonarIssues
      });

      assert.equal(discovery.findings.length, 3);
      const planned = planWorkItems({
        queue,
        findings: discovery.findings,
        workItems: discovery.enqueued
      });
      assert.equal(planned.length, 3);
      assert.ok(planned.every((p) => p.workItem.status === "PRIORITIZED"));
    } finally {
      queue.close();
      if (prevToken === undefined) delete process.env.SONAR_TOKEN;
      else process.env.SONAR_TOKEN = prevToken;
    }
  });
});
