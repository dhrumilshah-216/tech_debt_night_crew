import { jsonObjectSchema, tool, type JsonValue } from "@future-agi/omega-core";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export function createSonarQubeTools(fetchFn: FetchLike = fetch) {
  const fetchSonarIssues = tool({
    name: "fetch_sonar_issues",
    description: "Retrieve open issues and quality gate status from SonarQube Cloud.",
    inputSchema: jsonObjectSchema(
      {
        projectKey: { type: "string" },
        branch: { type: "string" }
      },
      { required: ["projectKey"] }
    ),
    annotations: { readOnly: true, idempotent: true, risk: "low" },
    async execute(input) {
      const token = process.env.SONAR_TOKEN;
      if (!token) {
        throw new Error("SONAR_TOKEN environment variable is required.");
      }
      const baseUrl = process.env.SONAR_HOST_URL ?? "https://sonarcloud.io";
      const projectKey = encodeURIComponent(String(input.projectKey));
      const branchParam = input.branch ? `&branch=${encodeURIComponent(String(input.branch))}` : "";

      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: "application/json"
      };

      const issuesUrl = `${baseUrl}/api/issues/search?componentKeys=${projectKey}&resolved=false${branchParam}`;
      const gateUrl = `${baseUrl}/api/qualitygates/project_status?projectKey=${projectKey}${branchParam}`;

      const [issuesRes, gateRes] = await Promise.all([
        fetchFn(issuesUrl, { headers, signal: AbortSignal.timeout(15_000) }),
        fetchFn(gateUrl, { headers, signal: AbortSignal.timeout(15_000) })
      ]);

      if (!issuesRes.ok) {
        throw new Error(`SonarQube issues request failed with status ${issuesRes.status}.`);
      }
      if (!gateRes.ok) {
        throw new Error(`SonarQube quality gate request failed with status ${gateRes.status}.`);
      }

      const issuesBody = (await issuesRes.json()) as { issues?: unknown[]; total?: number };
      const gateBody = (await gateRes.json()) as { projectStatus?: { status?: string } };

      return {
        total: issuesBody.total ?? 0,
        issues: (issuesBody.issues ?? []) as JsonValue[],
        qualityGateStatus: gateBody.projectStatus?.status ?? "UNKNOWN"
      };
    }
  });

  return { fetchSonarIssues };
}
