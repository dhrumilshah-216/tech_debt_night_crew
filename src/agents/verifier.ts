import type { ToolDefinition, JsonObject, JsonValue } from "@future-agi/omega-core";
import type { WorkItem } from "../supervisor/queue.js";

export type VerificationOutcome =
  | "VERIFIED"
  | "FAILED_TESTS"
  | "NEW_ISSUES"
  | "ISSUE_NOT_RESOLVED"
  | "NEEDS_HUMAN_REVIEW";

export interface CheckCommandSpec {
  readonly command: string;
  readonly args: readonly string[];
}

export interface CheckExecutionSummary {
  readonly command: string;
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly timedOut: boolean;
}

export interface VerificationResult {
  readonly workItemId: string;
  readonly outcome: VerificationOutcome;
  readonly checkResults: readonly CheckExecutionSummary[];
  readonly newIssueKeys: readonly string[];
  readonly qualityGateStatus: string;
  readonly reason: string;
}

export async function verifyFix(options: {
  readonly workItem: WorkItem;
  readonly projectKey: string;
  readonly branch?: string;
  readonly checkCommands: readonly CheckCommandSpec[];
  readonly baselineIssueKeys: ReadonlySet<string>;
  readonly runCheckTool: ToolDefinition<JsonObject, JsonValue>;
  readonly triggerAnalysisTool?: ToolDefinition<JsonObject, JsonValue>;
  readonly fetchSonarIssuesTool: ToolDefinition<JsonObject, JsonValue>;
}): Promise<VerificationResult> {
  const checkResults: CheckExecutionSummary[] = [];

  if (options.triggerAnalysisTool) {
    await options.triggerAnalysisTool.execute({}, {} as never);
  }

  for (const spec of options.checkCommands) {
    const res = (await options.runCheckTool.execute(
      { command: spec.command, args: [...spec.args] },
      {} as never
    )) as { exitCode: number | null; timedOut: boolean };

    checkResults.push({
      command: spec.command,
      args: spec.args,
      exitCode: res.exitCode,
      timedOut: res.timedOut
    });

    if (res.timedOut || res.exitCode !== 0) {
      return {
        workItemId: options.workItem.id,
        outcome: "FAILED_TESTS",
        checkResults,
        newIssueKeys: [],
        qualityGateStatus: "SKIPPED",
        reason: `Check "${spec.command} ${spec.args.join(" ")}" failed with exitCode=${res.exitCode}.`
      };
    }
  }

  if (options.workItem.idempotencyKey.startsWith("audit:")) {
    return {
      workItemId: options.workItem.id,
      outcome: "NEEDS_HUMAN_REVIEW",
      checkResults,
      newIssueKeys: [],
      qualityGateStatus: "NOT_APPLICABLE",
      reason: "Repository audit findings require manual verification and cannot be marked VERIFIED via SonarQube."
    };
  }

  const sonarRes = (await options.fetchSonarIssuesTool.execute(
    {
      projectKey: options.projectKey,
      ...(options.branch ? { branch: options.branch } : {})
    },
    {} as never
  )) as { issues?: Array<{ key?: string }>; qualityGateStatus?: string };

  const currentKeys = new Set(
    (sonarRes.issues ?? [])
      .map((i) => (typeof i.key === "string" ? `sonar:${i.key}` : ""))
      .filter((k) => k.length > 0)
  );
  const qualityGateStatus = sonarRes.qualityGateStatus ?? "UNKNOWN";

  if (currentKeys.has(options.workItem.idempotencyKey)) {
    return {
      workItemId: options.workItem.id,
      outcome: "ISSUE_NOT_RESOLVED",
      checkResults,
      newIssueKeys: [],
      qualityGateStatus,
      reason: `Original issue ${options.workItem.idempotencyKey} is still present in SonarQube.`
    };
  }

  const newIssueKeys = [...currentKeys].filter((k) => !options.baselineIssueKeys.has(k));
  if (newIssueKeys.length > 0) {
    return {
      workItemId: options.workItem.id,
      outcome: "NEW_ISSUES",
      checkResults,
      newIssueKeys,
      qualityGateStatus,
      reason: `Introduced ${newIssueKeys.length} new SonarQube issue(s): ${newIssueKeys.join(", ")}.`
    };
  }

  if (qualityGateStatus !== "OK" && qualityGateStatus !== "NONE") {
    return {
      workItemId: options.workItem.id,
      outcome: "NEEDS_HUMAN_REVIEW",
      checkResults,
      newIssueKeys: [],
      qualityGateStatus,
      reason: `Quality gate status is "${qualityGateStatus}".`
    };
  }

  return {
    workItemId: options.workItem.id,
    outcome: "VERIFIED",
    checkResults,
    newIssueKeys: [],
    qualityGateStatus,
    reason: "All checks passed and SonarQube issue is resolved."
  };
}
