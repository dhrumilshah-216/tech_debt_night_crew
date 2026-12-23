import path from "node:path";
import { NightCrewSqliteStore } from "./persistence/sqlite-store.js";
import { runNightCrewSession } from "./supervisor/night-crew-supervisor.js";

export function parseArgs(argv: readonly string[]): { command: string; sessionId: string; durationMinutes: number } {
  const positionals: string[] = [];
  let durationMinutes = 360;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--duration-minutes") {
      const raw = argv[i + 1];
      if (raw === undefined) {
        throw new Error("Missing value for --duration-minutes.");
      }
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --duration-minutes value "${raw}". Must be a positive number.`);
      }
      durationMinutes = parsed;
      i += 1;
      continue;
    }
    positionals.push(arg);
  }

  return {
    command: positionals[0] ?? "start",
    sessionId: positionals[1] ?? `session-${Date.now()}`,
    durationMinutes
  };
}

async function main(): Promise<void> {
  const { command, sessionId, durationMinutes } = parseArgs(process.argv.slice(2));
  const repoPath = process.cwd();
  const databasePath = path.join(repoPath, ".omega", "nightcrew.db");

  if (command === "status") {
    const store = NightCrewSqliteStore.open(databasePath);
    const session = store.getSession(sessionId);
    store.close();
    console.log(JSON.stringify(session ?? { error: "Session not found", sessionId }, null, 2));
    return;
  }

  if (command === "start" || command === "resume") {
    const controller = new AbortController();
    process.on("SIGINT", () => controller.abort());
    process.on("SIGTERM", () => controller.abort());

    const projectKey = process.env.SONAR_PROJECT_KEY ?? "my-night-shift";
    const summary = await runNightCrewSession({
      sessionId,
      repoPath,
      projectKey,
      databasePath,
      maxDurationMs: durationMinutes * 60_000,
      signal: controller.signal
    });
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.error(`Unknown command: ${command}. Use start | resume | status.`);
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith(path.join("src", "cli.ts"))) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
