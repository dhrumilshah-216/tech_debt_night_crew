import type { ToolDefinition, JsonObject, JsonValue } from "@future-agi/omega-core";
import type { WorkItem } from "../supervisor/queue.js";
import { assertWithinWorkspace } from "../tools/exec-utils.js";
import { createGitTools } from "../tools/git-tools.js";
import { createRunnerTools } from "../tools/runner-tools.js";

export interface TirionWorkerInput {
  readonly sessionId: string;
  readonly workItem: WorkItem;
  readonly repoPath: string;
  readonly branchName: string;
  readonly acceptanceCriteria: readonly string[];
  readonly operationId: string;
  readonly timeoutMs?: number;
  readonly tirionTool?: ToolDefinition<JsonObject, JsonValue>;
}

export interface TirionWorkerResult {
  readonly sessionId: string;
  readonly workItemId: string;
  readonly operationId: string;
  readonly branchName: string;
  readonly status: "COMPLETED" | "FAILED" | "AMBIGUOUS";
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly changedFiles: readonly string[];
  readonly error?: string;
}

export function buildTirionPrompt(workItem: WorkItem, acceptanceCriteria: readonly string[]): string {
  const criteria = acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join("\n");
  return [
    `Fix technical debt issue: ${workItem.title} (${workItem.idempotencyKey})`,
    "",
    "Acceptance Criteria:",
    criteria,
    "",
    "Constraints:",
    "- Make the smallest reasonable fix.",
    "- Do not modify unrelated files.",
    "- Do not commit directly to main."
  ].join("\n");
}

export async function runTirionWorker(input: TirionWorkerInput): Promise<TirionWorkerResult> {
  const { gitStatus, gitCreateBranch } = createGitTools(input.repoPath);
  const { runTirionHeadless } = createRunnerTools(input.repoPath);
  const tirion = input.tirionTool ?? runTirionHeadless;

  await gitCreateBranch.execute(
    { branchName: input.branchName, operationId: `branch:${input.operationId}` },
    {} as never
  );

  const prompt = buildTirionPrompt(input.workItem, input.acceptanceCriteria);
  const res = (await tirion.execute(
    {
      prompt,
      operationId: input.operationId,
      timeoutMs: input.timeoutMs ?? 120_000
    },
    {} as never
  )) as {
    exitCode: number | null;
    timedOut: boolean;
    durationMs: number;
    stderr?: string;
  };

  const statusRes = (await gitStatus.execute({}, {} as never)) as {
    status: string;
  };
  const changedFiles = statusRes.status
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^[A-Z?]+\s+/, ""))
    .filter((f) => f.length > 0)
    .map((f) => {
      assertWithinWorkspace(input.repoPath, f);
      return f;
    });

  if (res.timedOut) {
    return {
      sessionId: input.sessionId,
      workItemId: input.workItem.id,
      operationId: input.operationId,
      branchName: input.branchName,
      status: "AMBIGUOUS",
      exitCode: res.exitCode,
      timedOut: true,
      durationMs: res.durationMs,
      changedFiles,
      error: "Tirion execution timed out; worktree requires reconciliation."
    };
  }

  if (res.exitCode !== 0) {
    return {
      sessionId: input.sessionId,
      workItemId: input.workItem.id,
      operationId: input.operationId,
      branchName: input.branchName,
      status: "FAILED",
      exitCode: res.exitCode,
      timedOut: false,
      durationMs: res.durationMs,
      changedFiles,
      error: res.stderr || `Tirion exited with code ${res.exitCode}`
    };
  }

  return {
    sessionId: input.sessionId,
    workItemId: input.workItem.id,
    operationId: input.operationId,
    branchName: input.branchName,
    status: "COMPLETED",
    exitCode: 0,
    timedOut: false,
    durationMs: res.durationMs,
    changedFiles
  };
}
