import { jsonObjectSchema, tool } from "@future-agi/omega-core";
import { runBoundedCommand } from "./exec-utils.js";

const ALLOWED_CHECK_COMMANDS = new Set(["npm", "npx", "node", "tsc"]);

export function createRunnerTools(workspaceRoot: string) {
  const runCheckCommand = tool({
    name: "run_check_command",
    description: "Run an allowlisted test, build, or lint command with bounded output.",
    inputSchema: jsonObjectSchema(
      {
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
        timeoutMs: { type: "number" }
      },
      { required: ["command", "args"] }
    ),
    annotations: { readOnly: true, idempotent: true, risk: "low" },
    async execute(input) {
      const command = String(input.command);
      if (!ALLOWED_CHECK_COMMANDS.has(command)) {
        throw new Error(`Command "${command}" is not in the check allowlist.`);
      }
      const args = (input.args as string[]).map(String);
      const timeoutMs = typeof input.timeoutMs === "number" ? input.timeoutMs : 60_000;
      const res = await runBoundedCommand({
        command,
        args,
        cwd: workspaceRoot,
        timeoutMs
      });
      return {
        command,
        args,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        durationMs: res.durationMs,
        stdout: res.stdout,
        stderr: res.stderr
      };
    }
  });

  const runTirionHeadless = tool({
    name: "run_tirion_headless",
    description: "Invoke Tirion in headless mode within the workspace with minimal permissions.",
    inputSchema: jsonObjectSchema(
      {
        prompt: { type: "string" },
        operationId: { type: "string" },
        timeoutMs: { type: "number" }
      },
      { required: ["prompt", "operationId"] }
    ),
    annotations: { readOnly: false, idempotent: false, risk: "high" },
    async execute(input) {
      const tirionBin = process.env.TIRION_BIN ?? "tirion";
      const timeoutMs = typeof input.timeoutMs === "number" ? input.timeoutMs : 120_000;
      const res = await runBoundedCommand({
        command: tirionBin,
        args: ["--headless", "--prompt", String(input.prompt)],
        cwd: workspaceRoot,
        timeoutMs
      });
      return {
        operationId: String(input.operationId),
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        durationMs: res.durationMs,
        stdout: res.stdout,
        stderr: res.stderr
      };
    }
  });

  return { runCheckCommand, runTirionHeadless };
}
