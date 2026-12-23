import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ToolDefinition, JsonObject, JsonValue } from "@future-agi/omega-core";
import type { SupervisorQueue, WorkItem } from "../supervisor/queue.js";

export interface RepoMetadata {
  readonly repoPath: string;
  readonly topLevelEntries: readonly string[];
  readonly commands: {
    readonly build?: string;
    readonly test?: string;
    readonly lint?: string;
  };
}

export interface NormalizedFinding {
  readonly externalKey: string;
  readonly title: string;
  readonly severity: string;
  readonly type: string;
  readonly component: string;
  readonly line: number | null;
}

export interface ScoutDiscoveryResult {
  readonly repoMetadata: RepoMetadata;
  readonly findings: readonly NormalizedFinding[];
  readonly enqueued: readonly WorkItem[];
}

export function inspectRepository(repoPath: string): RepoMetadata {
  const resolved = path.resolve(repoPath);
  const topLevelEntries = readdirSync(resolved).slice(0, 50);
  const pkgPath = path.join(resolved, "package.json");
  const commands: { build?: string; test?: string; lint?: string } = {};

  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      if (pkg.scripts?.build) commands.build = "npm run build";
      if (pkg.scripts?.test) commands.test = "npm test";
      if (pkg.scripts?.lint) commands.lint = "npm run lint";
    } catch {
      // Ignore malformed package.json
    }
  }

  return { repoPath: resolved, topLevelEntries, commands };
}

export async function discoverIssues(options: {
  readonly sessionId: string;
  readonly repoPath: string;
  readonly projectKey: string;
  readonly branch?: string;
  readonly queue: SupervisorQueue;
  readonly fetchSonarIssuesTool: ToolDefinition<JsonObject, JsonValue>;
}): Promise<ScoutDiscoveryResult> {
  const repoMetadata = inspectRepository(options.repoPath);

  const raw = (await options.fetchSonarIssuesTool.execute(
    {
      projectKey: options.projectKey,
      ...(options.branch ? { branch: options.branch } : {})
    },
    {} as never
  )) as { issues?: Array<Record<string, unknown>> };

  const rawIssues = Array.isArray(raw.issues) ? raw.issues : [];
  const findings: NormalizedFinding[] = [];
  const enqueued: WorkItem[] = [];

  for (const item of rawIssues) {
    const key = typeof item.key === "string" ? item.key : "";
    if (!key) continue;

    const finding: NormalizedFinding = {
      externalKey: `sonar:${key}`,
      title: typeof item.message === "string" ? item.message : `SonarQube issue ${key}`,
      severity: typeof item.severity === "string" ? item.severity : "MINOR",
      type: typeof item.type === "string" ? item.type : "CODE_SMELL",
      component: typeof item.component === "string" ? item.component : "",
      line: typeof item.line === "number" ? item.line : null
    };
    findings.push(finding);

    const workItem = options.queue.enqueue({
      id: `wi-${options.sessionId}-${key}`,
      sessionId: options.sessionId,
      idempotencyKey: finding.externalKey,
      title: finding.title
    });
    enqueued.push(workItem);
  }

  return { repoMetadata, findings, enqueued };
}
