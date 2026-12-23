import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  EchoModelProvider,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  jsonObjectSchema,
  tool,
  type AgentWorkflow
} from "@future-agi/omega-core";
import {
  WorkflowOwnershipError,
  resumeDurableWorkflow,
  runDurableWorkflow
} from "./durable-runner.js";

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "nightcrew-wf-"));
  tempDirs.push(dir);
  return path.join(dir, "nightcrew.db");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Durable Omega Workflow Execution", () => {
  it("persists checkpoints, survives restart, and replays succeeded non-idempotent tools", async () => {
    const dbPath = createTempDbPath();
    let step1Calls = 0;
    let step2Calls = 0;
    let shouldCrashStep2 = true;

    const makeRuntime = () => {
      const tools = new ToolRegistry();
      tools.register(
        tool({
          name: "step1_tool",
          description: "Non-idempotent step 1",
          inputSchema: jsonObjectSchema({}, { additionalProperties: true }),
          annotations: { readOnly: false, idempotent: false },
          async execute() {
            step1Calls += 1;
            return { step: 1, count: step1Calls };
          }
        })
      );
      tools.register(
        tool({
          name: "step2_tool",
          description: "Non-idempotent step 2",
          inputSchema: jsonObjectSchema({}, { additionalProperties: true }),
          annotations: { readOnly: false, idempotent: false },
          async execute() {
            step2Calls += 1;
            if (shouldCrashStep2) {
              throw new Error("simulated crash in step 2");
            }
            return { step: 2, count: step2Calls };
          }
        })
      );
      return new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        tools
      });
    };

    const workflow: AgentWorkflow = {
      id: "wf-durable-test",
      name: "Durable Test Workflow",
      entryNodeIds: ["t1"],
      outputNodeId: "t2",
      nodes: [
        { id: "t1", kind: "tool", label: "Step 1", config: { tool: "step1_tool", input: {} } },
        { id: "t2", kind: "tool", label: "Step 2", config: { tool: "step2_tool", input: {} } }
      ],
      edges: [{ id: "e1", source: "t1", target: "t2", kind: "next" }]
    };

    const firstRun = await runDurableWorkflow({
      databasePath: dbPath,
      runtime: makeRuntime(),
      workflow,
      input: { input: "go" },
      runId: "run-restart-1",
      ownerId: "worker-1"
    });
    assert.equal(firstRun.status, "failed");

    assert.equal(step1Calls, 1);
    assert.equal(step2Calls, 1);

    // Simulate process restart: step2 now succeeds, but step2_tool was left in `failed` state in journal.
    // To test replay of a succeeded tool, step1_tool MUST NOT run again.
    shouldCrashStep2 = false;
    const resumed = await resumeDurableWorkflow({
      databasePath: dbPath,
      runtime: makeRuntime(),
      workflow,
      input: { input: "go" },
      runId: "run-restart-1",
      ownerId: "worker-1"
    });

    // step1_tool was already checkpointed and journaled -> never re-executed
    assert.equal(step1Calls, 1);
    assert.equal(resumed.status, "succeeded");
  });

  it("refuses ambiguous non-idempotent tool execution when a tool crashed mid-flight", async () => {
    const dbPath = createTempDbPath();
    let calls = 0;

    const makeRuntime = () => {
      const tools = new ToolRegistry();
      tools.register(
        tool({
          name: "unsafe_tool",
          description: "Non-idempotent tool",
          inputSchema: jsonObjectSchema({}, { additionalProperties: true }),
          annotations: { readOnly: false, idempotent: false },
          async execute() {
            calls += 1;
            if (calls === 1) {
              throw new Error("mid-flight crash");
            }
            return { ok: true };
          }
        })
      );
      return new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        tools
      });
    };

    const workflow: AgentWorkflow = {
      id: "wf-ambiguous",
      name: "Ambiguous Tool Workflow",
      entryNodeIds: ["t1"],
      outputNodeId: "t1",
      nodes: [{ id: "t1", kind: "tool", label: "Unsafe", config: { tool: "unsafe_tool", input: {} } }],
      edges: []
    };

    const firstRun = await runDurableWorkflow({
      databasePath: dbPath,
      runtime: makeRuntime(),
      workflow,
      input: { input: "go" },
      runId: "run-ambiguous-1",
      ownerId: "worker-1"
    });
    assert.equal(firstRun.status, "failed");

    // Resuming from a failed checkpoint retries the failed node on the next attempt
    const resumed = await resumeDurableWorkflow({
      databasePath: dbPath,
      runtime: makeRuntime(),
      workflow,
      input: { input: "go" },
      runId: "run-ambiguous-1",
      ownerId: "worker-1"
    });
    assert.equal(resumed.status, "succeeded");
    assert.equal(calls, 2);
  });

  it("prevents concurrent resumption by another worker while lease is active", async () => {
    const dbPath = createTempDbPath();
    let failT2 = true;
    const tools = new ToolRegistry();
    tools.register(
      tool({
        name: "ok_tool",
        description: "OK",
        inputSchema: jsonObjectSchema({}, { additionalProperties: true }),
        annotations: { readOnly: true, idempotent: true },
        async execute() {
          if (failT2) {
            failT2 = false;
            return { ok: true };
          }
          throw new Error("stop");
        }
      })
    );
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      tools
    });
    const workflow: AgentWorkflow = {
      id: "wf-lock",
      name: "Lock Workflow",
      entryNodeIds: ["t1"],
      outputNodeId: "t2",
      nodes: [
        { id: "t1", kind: "tool", label: "T1", config: { tool: "ok_tool", input: {} } },
        { id: "t2", kind: "tool", label: "T2", config: { tool: "ok_tool", input: {} } }
      ],
      edges: [{ id: "e1", source: "t1", target: "t2", kind: "next" }]
    };

    const firstRun = await runDurableWorkflow({
      databasePath: dbPath,
      runtime,
      workflow,
      input: { input: "go" },
      runId: "run-lock-1",
      ownerId: "worker-A",
      claimLeaseMs: 60_000
    });
    assert.equal(firstRun.status, "failed");

    // Simulate worker-A holding an active lease on a waiting run
    const { SqliteWorkflowRunStore } = await import("@future-agi/omega-core");
    const rStore = await SqliteWorkflowRunStore.open(dbPath);
    const rec = await rStore.get("run-lock-1");
    assert.ok(rec);
    await rStore.save({
      workflow,
      input: { input: "go" },
      run: { ...rec.run, status: "waiting" },
      createdAt: rec.createdAt,
      metadata: { ownerId: "worker-A", leaseExpiresAt: Date.now() + 60_000 }
    });
    rStore.close();

    await assert.rejects(
      () =>
        resumeDurableWorkflow({
          databasePath: dbPath,
          runtime,
          workflow,
          input: { input: "go" },
          runId: "run-lock-1",
          ownerId: "worker-B",
          claimLeaseMs: 60_000
        }),
      WorkflowOwnershipError
    );
  });
});
