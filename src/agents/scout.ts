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

export function auditRepository(repoPath: string): NormalizedFinding[] {
  const resolved = path.resolve(repoPath);
  const findings: NormalizedFinding[] = [];

  const gitToolsPath = path.join(resolved, "src", "tools", "git-tools.ts");
  if (existsSync(gitToolsPath)) {
    const content = readFileSync(gitToolsPath, "utf8");
    if (content.includes("checkout") && !content.includes("status --porcelain")) {
      findings.push({
        externalKey: "audit:git-unsafe-checkout",
        title: "Unsafe Git branch checkout in src/tools/git-tools.ts without dirty-tree check",
        severity: "MAJOR",
        type: "AUDIT",
        component: "src/tools/git-tools.ts",
        line: null
      });
    }
  }

  const tirionPath = path.join(resolved, "src", "agents", "tirion-worker.ts");
  if (existsSync(tirionPath)) {
    const content = readFileSync(tirionPath, "utf8");
    if (!content.includes("PROTECTED_BRANCHES") && !content.includes("main")) {
      findings.push({
        externalKey: "audit:tirion-missing-branch-guard",
        title: "Missing protected-branch verification in src/agents/tirion-worker.ts",
        severity: "MAJOR",
        type: "AUDIT",
        component: "src/agents/tirion-worker.ts",
        line: null
      });
    }
  }

  const verifierPath = path.join(resolved, "src", "agents", "verifier.ts");
  if (existsSync(verifierPath)) {
    const content = readFileSync(verifierPath, "utf8");
    if (!content.includes("sonar-scanner") && !content.includes("triggerAnalysis")) {
      findings.push({
        externalKey: "audit:verifier-missing-fresh-sonar",
        title: "Missing fresh Sonar analysis before verification in src/agents/verifier.ts",
        severity: "MAJOR",
        type: "AUDIT",
        component: "src/agents/verifier.ts",
        line: null
      });
    }
  }

  return findings;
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

  for (const auditFinding of auditRepository(options.repoPath)) {
    findings.push(auditFinding);
    const safeKey = auditFinding.externalKey.replace(/[^a-zA-Z0-9_-]/g, "-");
    const workItem = options.queue.enqueue({
      id: `wi-${options.sessionId}-${safeKey}`,
      sessionId: options.sessionId,
      idempotencyKey: auditFinding.externalKey,
      title: auditFinding.title
    });
    enqueued.push(workItem);
  }

  return { repoMetadata, findings, enqueued };
}
