import { appendFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { JsonObject, JsonValue, ToolDefinition } from "@future-agi/omega-core";
import { planWorkItems } from "../agents/planner.js";
import { discoverIssues } from "../agents/scout.js";
import { runTirionWorker } from "../agents/tirion-worker.js";
import { verifyFix, type CheckCommandSpec } from "../agents/verifier.js";
import { NightCrewSqliteStore } from "../persistence/sqlite-store.js";
import { createGitTools } from "../tools/git-tools.js";
import { runBoundedCommand } from "../tools/exec-utils.js";
import { createRunnerTools } from "../tools/runner-tools.js";
import { createSonarQubeTools } from "../tools/sonarqube-tools.js";
import { SupervisorQueue, type WorkItem } from "./queue.js";
import { reconcileOnRestart } from "./reconciliation.js";

export interface NightCrewSupervisorConfig {
  readonly sessionId: string;
  readonly repoPath: string;
  readonly projectKey: string;
  readonly databasePath: string;
  readonly runsDir?: string;
  readonly maxDurationMs?: number;
  readonly pollIntervalMs?: number;
  readonly globalMaxRetries?: number;
  readonly workerId?: string;
  readonly leaseMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchSonarIssuesTool?: ToolDefinition<JsonObject, JsonValue>;
  readonly runCheckTool?: ToolDefinition<JsonObject, JsonValue>;
  readonly tirionTool?: ToolDefinition<JsonObject, JsonValue>;
  readonly gitCommand?: string;
}

export interface NightCrewSummary {
  readonly sessionId: string;
  readonly status: "COMPLETED" | "INTERRUPTED" | "FAILED";
  readonly startedAt: string;
  readonly endedAt: string;
  readonly cycles: number;
  readonly verifiedCount: number;
  readonly failedCount: number;
  readonly humanReviewCount: number;
  readonly globalRetries: number;
}

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function writeAtomicJson(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  renameSync(tmpPath, filePath);
}

export async function assertValidGitRepository(repoPath: string, gitCommand = "git"): Promise<void> {
  let res;
  try {
    res = await runBoundedCommand({
      command: gitCommand,
      args: ["rev-parse", "--is-inside-work-tree"],
      cwd: repoPath,
      timeoutMs: 10_000
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Git executable "${gitCommand}" is unavailable: ${msg}`);
  }

  if (res.exitCode !== 0 || res.stdout.trim() !== "true") {
    throw new Error(
      `Workspace "${repoPath}" is not a valid Git repository (git rev-parse exited with ${res.exitCode}). Initialize Git before running Night Crew.`
    );
  }
}

export async function runNightCrewSession(config: NightCrewSupervisorConfig): Promise<NightCrewSummary> {
  await assertValidGitRepository(config.repoPath, config.gitCommand ?? "git");
  const maxDurationMs = config.maxDurationMs ?? SIX_HOURS_MS;
  const pollIntervalMs = config.pollIntervalMs ?? 30_000;
  const globalMaxRetries = config.globalMaxRetries ?? 20;
  const workerId = config.workerId ?? `supervisor-${process.pid}`;
  const leaseMs = config.leaseMs ?? 300_000;
  const branchName = `nightcrew/${config.sessionId}`;

  const runDir = path.resolve(config.runsDir ?? path.join(config.repoPath, "runs", config.sessionId));
  mkdirSync(runDir, { recursive: true });
  const eventsPath = path.join(runDir, "events.jsonl");
  const checkpointPath = path.join(runDir, "checkpoint.json");
  const summaryPath = path.join(runDir, "summary.json");
  const reportPath = path.join(runDir, "report.md");

  const logEvent = (eventType: string, status: string, details: Record<string, unknown> = {}) => {
    const entry = {
      timestamp: new Date().toISOString(),
      sessionId: config.sessionId,
      component: "supervisor",
      eventType,
      status,
      ...details
    };
    appendFileSync(eventsPath, `${JSON.stringify(entry)}\n`, "utf8");
  };

  const store = NightCrewSqliteStore.open(config.databasePath);
  const existingSession = store.getSession(config.sessionId);
  const startedAt = existingSession?.startedAt ?? new Date().toISOString();
  if (!existingSession) {
    store.createSession({
      id: config.sessionId,
      repoPath: config.repoPath,
      branch: branchName,
      startedAt
    });
  } else {
    store.updateSession(config.sessionId, { status: "RUNNING" });
  }
  store.close();

  const reconciliation = await reconcileOnRestart({
    sessionId: config.sessionId,
    repoPath: config.repoPath,
    databasePath: config.databasePath
  });
  logEvent("RECONCILE", "OK", { ...reconciliation });

  const { fetchSonarIssues } = createSonarQubeTools();
  const { runCheckCommand, runTirionHeadless } = createRunnerTools(config.repoPath);
  const { gitCommit, gitStatus, gitCreateBranch } = createGitTools(config.repoPath);

  const sonarTool = config.fetchSonarIssuesTool ?? fetchSonarIssues;
  const checkTool = config.runCheckTool ?? runCheckCommand;
  const tirionTool = config.tirionTool ?? runTirionHeadless;

  const queue = SupervisorQueue.open(config.databasePath);
  const startMs = Date.now();
  let cycles = 0;
  let verifiedCount = 0;
  let failedCount = 0;
  let humanReviewCount = 0;
  let globalRetries = 0;
  let finalStatus: "COMPLETED" | "INTERRUPTED" | "FAILED" = "COMPLETED";

  interface WorkItemAttempt {
    cycle: number;
    operationId: string;
    workerStatus: "COMPLETED" | "FAILED" | "AMBIGUOUS";
    exitCode: number | null;
    timedOut: boolean;
    durationMs: number;
    changedFiles: readonly string[];
    workerError?: string;
    verificationOutcome?: string;
    verificationReason?: string;
    qualityGateStatus?: string;
    checkResults?: readonly { command: string; args: readonly string[]; exitCode: number | null; timedOut: boolean }[];
    commitHash?: string;
    commitMessage?: string;
    retryCount: number;
  }

  interface WorkItemReportEntry {
    id: string;
    title: string;
    idempotencyKey: string;
    priorityRank: number;
    acceptanceCriteria: readonly string[];
    attempts: WorkItemAttempt[];
    finalStatus: string;
    retryCount: number;
  }
  const reportEntries = new Map<string, WorkItemReportEntry>();
  const completedWorkItems: Array<{
    workItem: WorkItem;
    fixResult: any;
    verification: any;
    commit?: { hash: string; message: string };
  }> = [];

  try {
    while (Date.now() - startMs < maxDurationMs) {
      if (config.signal?.aborted) {
        finalStatus = "INTERRUPTED";
        break;
      }
      if (globalRetries >= globalMaxRetries) {
        logEvent("GLOBAL_RETRY_LIMIT", "STOPPED", { globalRetries, globalMaxRetries });
        break;
      }

      cycles += 1;
      logEvent("CYCLE_START", "RUNNING", { cycle: cycles });

      const discovery = await discoverIssues({
        sessionId: config.sessionId,
        repoPath: config.repoPath,
        projectKey: config.projectKey,
        queue,
        fetchSonarIssuesTool: sonarTool
      });

      const baselineKeys = new Set(discovery.findings.map((f) => f.externalKey));
      const planned = planWorkItems({
        queue,
        findings: discovery.findings,
        workItems: discovery.enqueued
      });
      for (const p of planned) {
        if (p.requiresHumanReview) humanReviewCount += 1;
      }

      const claimed = queue.claimNext(config.sessionId, workerId, leaseMs);
      if (!claimed) {
        writeAtomicJson(checkpointPath, {
          sessionId: config.sessionId,
          cycle: cycles,
          updatedAt: new Date().toISOString(),
          verifiedCount,
          failedCount,
          humanReviewCount
        });
        const remainingMs = maxDurationMs - (Date.now() - startMs);
        if (remainingMs <= 0) break;
        await sleepWithAbort(Math.min(pollIntervalMs, remainingMs), config.signal);
        continue;
      }

      const plan = planned.find((p) => p.workItem.id === claimed.id);
      const acceptanceCriteria = plan?.acceptanceCriteria ?? [`Resolve ${claimed.idempotencyKey}`];
      const opId = `op-${config.sessionId}-${claimed.id}-c${cycles}`;

      const fixResult = await runTirionWorker({
        sessionId: config.sessionId,
        workItem: claimed,
        repoPath: config.repoPath,
        branchName,
        acceptanceCriteria,
        operationId: opId,
        tirionTool
      });

      let entry = reportEntries.get(claimed.id);
      if (!entry) {
        entry = {
          id: claimed.id,
          title: claimed.title,
          idempotencyKey: claimed.idempotencyKey,
          priorityRank: claimed.priorityRank,
          acceptanceCriteria,
          attempts: [],
          finalStatus: claimed.status,
          retryCount: claimed.retryCount
        };
        reportEntries.set(claimed.id, entry);
      }

      const attempt: WorkItemAttempt = {
        cycle: cycles,
        operationId: opId,
        workerStatus: fixResult.status,
        exitCode: fixResult.exitCode,
        timedOut: fixResult.timedOut,
        durationMs: fixResult.durationMs,
        changedFiles: fixResult.changedFiles,
        workerError: fixResult.error,
        retryCount: claimed.retryCount
      };
      entry.attempts.push(attempt);

      if (fixResult.status === "AMBIGUOUS") {
        const updated = queue.transition(claimed.id, workerId, "NEEDS_HUMAN_REVIEW", fixResult.error ?? "Ambiguous Tirion result");
        entry.finalStatus = updated.status;
        entry.retryCount = updated.retryCount;
        attempt.retryCount = updated.retryCount;
        humanReviewCount += 1;
        logEvent("FIX_AMBIGUOUS", "NEEDS_HUMAN_REVIEW", { workItemId: claimed.id, opId });
        continue;
      }

      if (fixResult.status === "FAILED") {
        globalRetries += 1;
        const updated = queue.recordFailureAndRetry(claimed.id, workerId, fixResult.error ?? "Tirion failed");
        entry.finalStatus = updated.status;
        entry.retryCount = updated.retryCount;
        attempt.retryCount = updated.retryCount;
        if (updated.status === "FAILED") failedCount += 1;
        logEvent("FIX_FAILED", updated.status, { workItemId: claimed.id, retryCount: updated.retryCount });
        continue;
      }

      queue.transition(claimed.id, workerId, "VERIFYING");
      const checkCommands: CheckCommandSpec[] = [];
      if (discovery.repoMetadata.commands.test) {
        checkCommands.push({ command: "npm", args: ["test"] });
      }
      if (discovery.repoMetadata.commands.build) {
        checkCommands.push({ command: "npm", args: ["run", "build"] });
      }

      const verification = await verifyFix({
        workItem: claimed,
        projectKey: config.projectKey,
        branch: branchName,
        checkCommands,
        baselineIssueKeys: baselineKeys,
        runCheckTool: checkTool,
        fetchSonarIssuesTool: sonarTool
      });

      attempt.verificationOutcome = verification.outcome;
      attempt.verificationReason = verification.reason;
      attempt.qualityGateStatus = verification.qualityGateStatus;
      attempt.checkResults = verification.checkResults;

      if (verification.outcome === "VERIFIED") {
        if (fixResult.changedFiles.length > 0) {
          await gitCommit.execute(
            {
              message: `fix: ${claimed.title}`,
              files: [...fixResult.changedFiles],
              operationId: opId
            },
            {} as never
          );
          const hashRes = await runBoundedCommand({
            command: config.gitCommand ?? "git",
            args: ["log", "-n", "1", "--fixed-strings", "--grep", `[op:${opId}]`, "--format=%H%n%s"],
            cwd: config.repoPath,
            timeoutMs: 10_000
          });
          const [commitHash, commitMessage] = hashRes.stdout.trim().split(/\r?\n/);
          if (commitHash) {
            attempt.commitHash = commitHash;
            attempt.commitMessage = commitMessage;
          }
        }
        const updated = queue.transition(claimed.id, workerId, "VERIFIED");
        entry.finalStatus = updated.status;
        entry.retryCount = updated.retryCount;
        verifiedCount += 1;
        logEvent("WORK_ITEM_EXECUTION", "VERIFIED", {
          workItemId: claimed.id,
          title: claimed.title,
          idempotencyKey: claimed.idempotencyKey,
          priorityRank: claimed.priorityRank,
          operationId: opId,
          branchName,
          workerStatus: "SUCCESS",
          exitCode: fixResult.exitCode,
          timedOut: fixResult.timedOut,
          durationMs: fixResult.durationMs,
          changedFiles: fixResult.changedFiles,
          acceptanceCriteria,
          retryCount: claimed.retryCount,
          maxRetries: claimed.maxRetries
        });
        logEvent("WORK_ITEM_VERIFICATION", "VERIFIED", {
          workItemId: claimed.id,
          outcome: verification.outcome,
          reason: verification.reason,
          checkResults: verification.checkResults,
          qualityGateStatus: verification.qualityGateStatus,
          newIssueKeys: verification.newIssueKeys
        });
      } else if (verification.outcome === "NEEDS_HUMAN_REVIEW") {
        const updated = queue.transition(claimed.id, workerId, "NEEDS_HUMAN_REVIEW", verification.reason);
        entry.finalStatus = updated.status;
        entry.retryCount = updated.retryCount;
        humanReviewCount += 1;
        logEvent("WORK_ITEM_EXECUTION", "NEEDS_HUMAN_REVIEW", {
          workItemId: claimed.id,
          title: claimed.title,
          idempotencyKey: claimed.idempotencyKey,
          priorityRank: claimed.priorityRank,
          operationId: opId,
          branchName,
          workerStatus: "SUCCESS",
          exitCode: fixResult.exitCode,
          timedOut: fixResult.timedOut,
          durationMs: fixResult.durationMs,
          changedFiles: fixResult.changedFiles,
          acceptanceCriteria,
          retryCount: claimed.retryCount,
          maxRetries: claimed.maxRetries
        });
        logEvent("WORK_ITEM_VERIFICATION", "NEEDS_HUMAN_REVIEW", {
          workItemId: claimed.id,
          outcome: verification.outcome,
          reason: verification.reason,
          checkResults: verification.checkResults,
          qualityGateStatus: verification.qualityGateStatus,
          newIssueKeys: verification.newIssueKeys
        });
        completedWorkItems.push({ workItem: claimed, fixResult, verification });
      } else {
        globalRetries += 1;
        const updated = queue.recordFailureAndRetry(claimed.id, workerId, verification.reason);
        if (updated.status === "FAILED") failedCount += 1;
        logEvent("WORK_ITEM_EXECUTION", updated.status, {
          workItemId: claimed.id,
          title: claimed.title,
          idempotencyKey: claimed.idempotencyKey,
          priorityRank: claimed.priorityRank,
          operationId: opId,
          branchName,
          workerStatus: "SUCCESS",
          exitCode: fixResult.exitCode,
          timedOut: fixResult.timedOut,
          durationMs: fixResult.durationMs,
          changedFiles: fixResult.changedFiles,
          error: verification.reason,
          acceptanceCriteria,
          retryCount: claimed.retryCount,
          maxRetries: claimed.maxRetries
        });
        logEvent("WORK_ITEM_VERIFICATION", updated.status, {
          workItemId: claimed.id,
          outcome: verification.outcome,
          reason: verification.reason,
          checkResults: verification.checkResults,
          qualityGateStatus: verification.qualityGateStatus,
          newIssueKeys: verification.newIssueKeys
        });
      }

      writeAtomicJson(checkpointPath, {
        sessionId: config.sessionId,
        cycle: cycles,
        updatedAt: new Date().toISOString(),
        verifiedCount,
        failedCount,
        humanReviewCount
      });
    }
  } catch (err) {
    finalStatus = "FAILED";
    logEvent("SUPERVISOR_ERROR", "FAILED", { error: err instanceof Error ? err.message : String(err) });
  } finally {
    queue.close();
  }

  const endedAt = new Date().toISOString();
  const summary: NightCrewSummary = {
    sessionId: config.sessionId,
    status: finalStatus,
    startedAt,
    endedAt,
    cycles,
    verifiedCount,
    failedCount,
    humanReviewCount,
    globalRetries
  };

  const endStore = NightCrewSqliteStore.open(config.databasePath);
  endStore.updateSession(config.sessionId, {
    status: finalStatus,
    endedAt,
    lastCheckpointAt: endedAt
  });
  endStore.close();

  writeAtomicJson(summaryPath, summary);

  const gitLogRes = await runBoundedCommand({
    command: config.gitCommand ?? "git",
    args: ["log", "-n", "20", "--fixed-strings", "--grep", `[op:op-${config.sessionId}-`, "--stat", "--format=%h %s"],
    cwd: config.repoPath,
    timeoutMs: 10_000
  });
  const gitStatusRes = await runBoundedCommand({
    command: config.gitCommand ?? "git",
    args: ["status", "--porcelain"],
    cwd: config.repoPath,
    timeoutMs: 10_000
  });

  const itemSections = [...reportEntries.values()].map((item) => {
    const attemptLines = item.attempts.map((a, idx) => {
      const checks = (a.checkResults ?? [])
        .map((c) => `    - \`${c.command} ${c.args.join(" ")}\`: exit=${c.exitCode}, timedOut=${c.timedOut}`)
        .join("\n");
      return [
        `  - **Attempt ${idx + 1} (cycle ${a.cycle}, op \`${a.operationId}\`):**`,
        `    - Tirion: ${a.workerStatus} (exit=${a.exitCode ?? "N/A"}, timedOut=${a.timedOut}, durationMs=${a.durationMs})${a.workerError ? ` — ${a.workerError}` : ""}`,
        `    - Modified Files: ${a.changedFiles.length > 0 ? a.changedFiles.map((f) => `\`${f}\``).join(", ") : "none"}`,
        `    - Verification: ${a.verificationOutcome ?? "N/A"} | Quality Gate: ${a.qualityGateStatus ?? "N/A"}${a.verificationReason ? ` — ${a.verificationReason}` : ""}`,
        checks || "",
        a.commitHash ? `    - Commit: \`${a.commitHash}\` (${a.commitMessage ?? ""})` : ""
      ]
        .filter(Boolean)
        .join("\n");
    });
    return [
      `### ${item.title} (\`${item.id}\`)`,
      `- **Issue Key:** \`${item.idempotencyKey}\` | **Priority Rank:** ${item.priorityRank} | **Final Status:** ${item.finalStatus} | **Retries:** ${item.retryCount}`,
      `- **Acceptance Criteria:** ${item.acceptanceCriteria.join("; ")}`,
      ...attemptLines
    ].join("\n");
  });

  const report = [
    `# Tech Debt Night Crew Report (${config.sessionId})`,
    "",
    "## Session Summary",
    `- **Status:** ${summary.status}`,
    `- **Branch:** \`${branchName}\``,
    `- **Started:** ${summary.startedAt}`,
    `- **Ended:** ${summary.endedAt}`,
    `- **Cycles:** ${summary.cycles}`,
    `- **Verified:** ${summary.verifiedCount}`,
    `- **Failed:** ${summary.failedCount}`,
    `- **Needs Human Review:** ${summary.humanReviewCount}`,
    `- **Global Retries:** ${summary.globalRetries}`,
    `- **SonarQube Analysis:** Fresh analysis was NOT triggered during verification (read-only query against existing SonarQube state).`,
    "",
    "## Work Items",
    itemSections.length > 0 ? itemSections.join("\n\n") : "_No work items processed._",
    "",
    "## Session Git Commits",
    "```",
    gitLogRes.stdout.trim() || "(no commits created by this session)",
    "```",
    "",
    "## Uncommitted Changes",
    gitStatusRes.stdout.trim() ? `\`\`\`\n${gitStatusRes.stdout.trim()}\n\`\`\`` : "_None._",
    "",
    "## Final Assessment",
    reportEntries.size > 0 &&
    summary.status === "COMPLETED" &&
    [...reportEntries.values()].every((e) => e.finalStatus === "VERIFIED")
      ? "All processed work items were verified cleanly."
      : `Session ended with status ${summary.status}: ${summary.verifiedCount} verified, ${summary.failedCount} failed, ${summary.humanReviewCount} requiring human review, and ${[...reportEntries.values()].filter((e) => e.finalStatus !== "VERIFIED" && e.finalStatus !== "FAILED" && e.finalStatus !== "NEEDS_HUMAN_REVIEW").length} pending/incomplete.`
  ].join("\n");

  writeFileSync(reportPath, report, "utf8");

  return summary;
}
