import { jsonObjectSchema, tool, type JsonObject } from "@future-agi/omega-core";
import { assertWithinWorkspace, runBoundedCommand } from "./exec-utils.js";

const PROTECTED_BRANCHES = new Set(["main", "master"]);

export function createGitTools(workspaceRoot: string) {
  const gitStatus = tool({
    name: "git_status",
    description: "Inspect current Git branch and working tree status.",
    inputSchema: jsonObjectSchema({}, { additionalProperties: false }),
    annotations: { readOnly: true, idempotent: true, risk: "low" },
    async execute() {
      const branchRes = await runBoundedCommand({
        command: "git",
        args: ["rev-parse", "--abbrev-ref", "HEAD"],
        cwd: workspaceRoot,
        timeoutMs: 10_000
      });
      const statusRes = await runBoundedCommand({
        command: "git",
        args: ["status", "--porcelain"],
        cwd: workspaceRoot,
        timeoutMs: 10_000
      });
      return {
        branch: branchRes.stdout.trim(),
        dirty: statusRes.stdout.trim().length > 0,
        status: statusRes.stdout.trim(),
        exitCode: statusRes.exitCode
      };
    }
  });

  const gitCreateBranch = tool({
    name: "git_create_branch",
    description: "Create or switch to an isolated non-main fix branch.",
    inputSchema: jsonObjectSchema(
      {
        branchName: { type: "string" },
        operationId: { type: "string" }
      },
      { required: ["branchName", "operationId"] }
    ),
    annotations: { readOnly: false, idempotent: true, risk: "medium" },
    async execute(input): Promise<JsonObject> {
      const branchName = String(input.branchName).trim();
      if (PROTECTED_BRANCHES.has(branchName) || branchName.length === 0) {
        throw new Error(`Refusing to use protected or empty branch: "${branchName}".`);
      }

      const statusCheck = await runBoundedCommand({
        command: "git",
        args: ["status", "--porcelain"],
        cwd: workspaceRoot,
        timeoutMs: 10_000
      });
      if (statusCheck.exitCode !== 0) {
        throw new Error(`Failed to inspect Git status before checkout (exitCode=${statusCheck.exitCode}): ${statusCheck.stderr}`);
      }
      if (statusCheck.stdout.trim().length > 0) {
        throw new Error(`Refusing to checkout branch "${branchName}": workspace has uncommitted changes.`);
      }

      const check = await runBoundedCommand({
        command: "git",
        args: ["rev-parse", "--verify", branchName],
        cwd: workspaceRoot,
        timeoutMs: 10_000
      });

      // Check if workspace is clean
      const statusRes = await runBoundedCommand({
        command: "git",
        args: ["status", "--porcelain"],
        cwd: workspaceRoot,
        timeoutMs: 10_000
      });

      const blockingChanges = statusRes.stdout
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0 && !line.startsWith("??"));

      if (blockingChanges.length > 0) {
        throw new Error("Cannot checkout branch: workspace has tracked changes. Please commit or stash them first.");
      }

      const args = check.exitCode === 0 ? ["checkout", branchName] : ["checkout", "-b", branchName];
      const res = await runBoundedCommand({
        command: "git",
        args,
        cwd: workspaceRoot,
        timeoutMs: 10_000
      });

      return {
        operationId: String(input.operationId),
        branchName,
        reconciledExisting: check.exitCode === 0,
        exitCode: res.exitCode,
        stderr: res.stderr
      };
    }
  });

  const gitCommit = tool({
    name: "git_commit",
    description: "Stage workspace-scoped files and commit to a non-main branch with operationId.",
    inputSchema: jsonObjectSchema(
      {
        message: { type: "string" },
        files: { type: "array", items: { type: "string" } },
        operationId: { type: "string" }
      },
      { required: ["message", "files", "operationId"] }
    ),
    annotations: { readOnly: false, idempotent: false, risk: "high" },
    async execute(input): Promise<JsonObject> {
      const operationId = String(input.operationId);
      const branchRes = await runBoundedCommand({
        command: "git",
        args: ["rev-parse", "--abbrev-ref", "HEAD"],
        cwd: workspaceRoot,
        timeoutMs: 10_000
      });
      const currentBranch = branchRes.stdout.trim();
      if (PROTECTED_BRANCHES.has(currentBranch)) {
        throw new Error(`Refusing to commit directly to protected branch "${currentBranch}".`);
      }

      // Reconcile: check if this operationId was already committed
      const logRes = await runBoundedCommand({
        command: "git",
        args: ["log", "-n", "10", "--grep", `[op:${operationId}]`, "--format=%H"],
        cwd: workspaceRoot,
        timeoutMs: 10_000
      });
      if (logRes.stdout.trim().length > 0) {
        return {
          operationId,
          reconciled: true,
          commitHash: logRes.stdout.trim().split(/\r?\n/)[0],
          exitCode: 0
        };
      }

      const files = (input.files as string[]).map((f) => assertWithinWorkspace(workspaceRoot, f));
      if (files.length === 0) {
        throw new Error("At least one file must be specified for git_commit.");
      }

      const addRes = await runBoundedCommand({
        command: "git",
        args: ["add", "--", ...files],
        cwd: workspaceRoot,
        timeoutMs: 10_000
      });
      if (addRes.exitCode !== 0) {
        return { operationId, reconciled: false, exitCode: addRes.exitCode, stderr: addRes.stderr };
      }

      const fullMessage = `${String(input.message).trim()}\n\n[op:${operationId}]`;
      const commitRes = await runBoundedCommand({
        command: "git",
        args: ["commit", "-m", fullMessage],
        cwd: workspaceRoot,
        timeoutMs: 15_000
      });
      return {
        operationId,
        reconciled: false,
        exitCode: commitRes.exitCode,
        stdout: commitRes.stdout,
        stderr: commitRes.stderr
      };
    }
  });

  return { gitStatus, gitCreateBranch, gitCommit };
}
