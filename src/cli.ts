import path from "node:path";
import { NightCrewSqliteStore } from "./persistence/sqlite-store.js";
import { runNightCrewSession } from "./supervisor/night-crew-supervisor.js";

async function main(): Promise<void> {
  const [command = "start", sessionId = `session-${Date.now()}`] = process.argv.slice(2);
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
      signal: controller.signal
    });
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.error(`Unknown command: ${command}. Use start | resume | status.`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
