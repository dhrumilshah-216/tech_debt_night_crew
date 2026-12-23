import type { SupervisorQueue, WorkItem } from "../supervisor/queue.js";
import type { NormalizedFinding } from "./scout.js";

export interface PlannedWorkItem {
  readonly workItem: WorkItem;
  readonly priorityRank: number;
  readonly reason: string;
  readonly acceptanceCriteria: readonly string[];
  readonly requiresHumanReview: boolean;
}

const SEVERITY_RANK: Record<string, number> = {
  BLOCKER: 10,
  CRITICAL: 20,
  MAJOR: 40,
  MINOR: 70,
  INFO: 90
};

export function planWorkItems(options: {
  readonly queue: SupervisorQueue;
  readonly findings: readonly NormalizedFinding[];
  readonly workItems: readonly WorkItem[];
}): PlannedWorkItem[] {
  const findingByKey = new Map(options.findings.map((f) => [f.externalKey, f]));
  const planned: PlannedWorkItem[] = [];

  for (const item of options.workItems) {
    if (item.status !== "DISCOVERED") continue;
    if (item.retryCount >= item.maxRetries) continue;

    const finding = findingByKey.get(item.idempotencyKey);
    if (!finding) continue;

    const isSecuritySensitive =
      finding.type === "SECURITY_HOTSPOT" ||
      (finding.type === "VULNERABILITY" &&
        (finding.severity === "BLOCKER" || finding.severity === "CRITICAL"));

    if (isSecuritySensitive) {
      const flagged = options.queue.flagForHumanReview(
        item.id,
        `Security-sensitive finding (${finding.type}/${finding.severity}) requires human review.`
      );
      planned.push({
        workItem: flagged,
        priorityRank: 5,
        reason: `Flagged for human review due to ${finding.type} (${finding.severity}).`,
        acceptanceCriteria: ["Human security review completed before any code change."],
        requiresHumanReview: true
      });
      continue;
    }

    const rank = SEVERITY_RANK[finding.severity] ?? 80;
    const prioritized = options.queue.prioritize(item.id, rank);
    planned.push({
      workItem: prioritized,
      priorityRank: rank,
      reason: `Prioritized ${finding.type} with severity ${finding.severity}.`,
      acceptanceCriteria: [
        `Resolve ${finding.externalKey} in ${finding.component || "target file"}.`,
        "All existing tests and lint/build checks pass.",
        "No new SonarQube issues introduced."
      ],
      requiresHumanReview: false
    });
  }

  return planned.sort((a, b) => a.priorityRank - b.priorityRank);
}
