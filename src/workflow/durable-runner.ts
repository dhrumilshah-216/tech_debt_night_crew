import {
  AgentWorkflowRunner,
  OmegaRuntime,
  SqliteOmegaDurableTaskJournalStore,
  SqliteWorkflowRunStore,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunInput,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStepResult,
  type WorkflowRunRecord
} from "@future-agi/omega-core";

export interface DurableWorkflowOptions {
  readonly databasePath: string;
  readonly runtime: OmegaRuntime;
  readonly workflow: AgentWorkflow;
  readonly input: AgentWorkflowRunInput;
  readonly runId: string;
  readonly ownerId: string;
  readonly claimLeaseMs?: number;
}

export class WorkflowOwnershipError extends Error {
  constructor(runId: string, currentOwner: string) {
    super(`Workflow run "${runId}" is currently owned by "${currentOwner}".`);
    this.name = "WorkflowOwnershipError";
  }
}

const DEFAULT_CLAIM_LEASE_MS = 300_000;

function isLeaseActive(record: WorkflowRunRecord | undefined, ownerId: string, nowMs: number): boolean {
  if (!record || record.status !== "waiting") return false;
  const meta = record.metadata as Record<string, unknown> | undefined;
  const currentOwner = typeof meta?.ownerId === "string" ? meta.ownerId : undefined;
  const leaseExpiresAt = typeof meta?.leaseExpiresAt === "number" ? meta.leaseExpiresAt : 0;
  return currentOwner !== undefined && currentOwner !== ownerId && leaseExpiresAt > nowMs;
}

function buildPartialRunOutput(
  runId: string,
  workflowId: string,
  traceId: string,
  startedAt: string,
  steps: readonly AgentWorkflowStepResult[],
  checkpoints: readonly AgentWorkflowCheckpoint[]
): AgentWorkflowRunOutput {
  return {
    id: runId,
    workflowId,
    traceId,
    status: "waiting",
    startedAt,
    endedAt: new Date().toISOString(),
    output: null,
    supersteps: checkpoints.length,
    steps: [...steps],
    checkpoints: [...checkpoints]
  } as unknown as AgentWorkflowRunOutput;
}

export async function runDurableWorkflow(options: DurableWorkflowOptions): Promise<AgentWorkflowRunOutput> {
  const { databasePath, runtime, workflow, input, runId, ownerId, claimLeaseMs = DEFAULT_CLAIM_LEASE_MS } = options;
  const runStore = await SqliteWorkflowRunStore.open(databasePath);
  const journalStore = await SqliteOmegaDurableTaskJournalStore.open(databasePath);

  try {
    const existing = await runStore.get(runId);
    if (isLeaseActive(existing, ownerId, Date.now())) {
      const meta = existing!.metadata as Record<string, unknown>;
      throw new WorkflowOwnershipError(runId, String(meta.ownerId));
    }

    const startedAt = new Date().toISOString();
    const checkpoints: AgentWorkflowCheckpoint[] = [];

    const runner = new AgentWorkflowRunner({
      runtime,
      journal: { store: journalStore, runId },
      durability: "sync",
      onCheckpoint: async (checkpoint, ctx) => {
        checkpoints.push(checkpoint);
        await runStore.save({
          workflow,
          input,
          run: buildPartialRunOutput(
            runId,
            ctx.workflowId,
            ctx.traceId,
            startedAt,
            [],
            checkpoints
          ),
          metadata: {
            ownerId,
            leaseExpiresAt: Date.now() + claimLeaseMs
          }
        });
      }
    });

    const output = await runner.run(workflow, input);
    await runStore.save({
      workflow,
      input,
      run: { ...output, id: runId },
      metadata: { ownerId, leaseExpiresAt: 0 }
    });
    return output;
  } finally {
    journalStore.close();
    runStore.close();
  }
}

export async function resumeDurableWorkflow(options: DurableWorkflowOptions): Promise<AgentWorkflowRunOutput> {
  const { databasePath, runtime, workflow, input, runId, ownerId, claimLeaseMs = DEFAULT_CLAIM_LEASE_MS } = options;
  const runStore = await SqliteWorkflowRunStore.open(databasePath);
  const journalStore = await SqliteOmegaDurableTaskJournalStore.open(databasePath);

  try {
    const record = await runStore.get(runId);
    if (!record) {
      throw new Error(`Workflow run "${runId}" not found.`);
    }
    if (isLeaseActive(record, ownerId, Date.now())) {
      const meta = record.metadata as Record<string, unknown>;
      throw new WorkflowOwnershipError(runId, String(meta.ownerId));
    }

    const previousCheckpoints = [...(record.run.checkpoints ?? [])];
    const latestCheckpoint = previousCheckpoints[previousCheckpoints.length - 1];
    if (!latestCheckpoint) {
      throw new Error(`Workflow run "${runId}" has no checkpoints to resume from.`);
    }
    const previousSteps = [...(record.run.steps ?? [])];

    // Claim ownership before resuming
    await runStore.save({
      workflow,
      input,
      run: { ...record.run, id: runId, status: "waiting" },
      createdAt: record.createdAt,
      metadata: {
        ...(record.metadata ?? {}),
        ownerId,
        leaseExpiresAt: Date.now() + claimLeaseMs
      }
    });

    const runner = new AgentWorkflowRunner({
      runtime,
      journal: { store: journalStore, runId },
      durability: "sync",
      onCheckpoint: async (checkpoint, ctx) => {
        previousCheckpoints.push(checkpoint);
        await runStore.save({
          workflow,
          input,
          run: buildPartialRunOutput(
            runId,
            ctx.workflowId,
            ctx.traceId,
            record.startedAt,
            previousSteps,
            previousCheckpoints
          ),
          createdAt: record.createdAt,
          metadata: {
            ownerId,
            leaseExpiresAt: Date.now() + claimLeaseMs
          }
        });
      }
    });

    const output = await runner.resume(workflow, input, {
      checkpoint: latestCheckpoint,
      runId,
      previousSteps,
      previousCheckpoints
    });

    await runStore.save({
      workflow,
      input,
      run: { ...output, id: runId },
      createdAt: record.createdAt,
      metadata: { ownerId, leaseExpiresAt: 0 }
    });
    return output;
  } finally {
    journalStore.close();
    runStore.close();
  }
}
