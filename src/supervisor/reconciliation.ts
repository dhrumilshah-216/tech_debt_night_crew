import { NightCrewSqliteStore } from "../persistence/sqlite-store.js";
import { SupervisorQueue } from "./queue.js";
import { runBoundedCommand } from "../tools/exec-utils.js";

export interface ReconciliationSummary {
  readonly recoveredExpiredLeases: number;
  readonly reconciledCompletedOps: number;
  readonly flaggedAmbiguousItems: number;
}

export async function reconcileOnRestart(options: {
  readonly sessionId: string;
  readonly repoPath: string;
  readonly databasePath: string;
  readonly nowMs?: number;
}): Promise<ReconciliationSummary> {
  const queue = SupervisorQueue.open(options.databasePath);
  const store = NightCrewSqliteStore.open(options.databasePath);

  try {
    const recovered = queue.recoverExpiredLeases(options.sessionId, options.nowMs ?? Date.now());

    const statusRes = await runBoundedCommand({
      command: "git",
      args: ["status", "--porcelain"],
      cwd: options.repoPath,
      timeoutMs: 10_000
    });
    const dirtyWorktree = statusRes.stdout.trim().length > 0;

    const logRes = await runBoundedCommand({
      command: "git",
      args: ["log", "-n", "20", "--format=%B"],
      cwd: options.repoPath,
      timeoutMs: 10_000
    });
    const commitMessages = logRes.stdout;

    const ops = store.listOperations(options.sessionId);
    let reconciledCompletedOps = 0;
    let flaggedAmbiguousItems = 0;

    for (const op of ops) {
      if (op.status !== "STARTED") continue;

      if (commitMessages.includes(`[op:${op.id}]`)) {
        reconciledCompletedOps += 1;
        continue;
      }

      if (op.issueId) {
        const item = queue.get(op.issueId);
        if (item && (item.status === "PRIORITIZED" || item.status === "IN_PROGRESS" || item.status === "DISCOVERED")) {
          queue.flagForHumanReview(
            item.id,
            dirtyWorktree
              ? `Ambiguous operation ${op.id} left dirty worktree after crash.`
              : `Ambiguous operation ${op.id} interrupted before completion.`
          );
          flaggedAmbiguousItems += 1;
        }
      }
    }

    return {
      recoveredExpiredLeases: recovered.length,
      reconciledCompletedOps,
      flaggedAmbiguousItems
    };
  } finally {
    store.close();
    queue.close();
  }
}
