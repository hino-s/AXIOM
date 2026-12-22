// Checks the journal invariants (domain/journal-invariants.ts) of every GitLab-bound task.
// Reads a consistent copy of the database made with SQLite's backup API, never the live file.
//
//   node watcher/scripts/check-journal-invariants.ts <watcher.db> [--json out] [--since-event N]
//
// Exit 0 when no task violates an invariant, 1 otherwise.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkTaskInvariants } from "../src/domain/journal-invariants.ts";
import { createDatabase } from "../src/persistence/database.ts";
import { WatcherStore } from "../src/persistence/store.ts";

const require = createRequire(import.meta.url);
const Sqlite = require("better-sqlite3") as new (
  file: string,
  options: { readonly: boolean },
) => { backup(to: string): Promise<unknown>; close(): void };

const args = process.argv.slice(2);
const source = args[0];
if (!source) throw new Error("usage: check-journal-invariants.ts <watcher.db> [--json out]");
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : undefined;

const directory = mkdtempSync(join(tmpdir(), "journal-invariants-"));
try {
  const live = new Sqlite(source, { readonly: true });
  await live.backup(join(directory, "copy.db"));
  live.close();
  const database = createDatabase(join(directory, "copy.db"));
  const store = new WatcherStore(database.db);
  const events = store.getGitLabTaskEvents();
  const taskIds = [
    ...new Set(events.filter((e) => e.type === "gitlab_requirement").map((e) => e.taskId)),
  ];
  const tasks = taskIds.map((taskId) => ({
    taskId,
    violations: checkTaskInvariants(events.filter((event) => event.taskId === taskId)),
  }));
  database.close();
  const violated = tasks.filter((t) => t.violations.length);
  const summary = {
    ok: violated.length === 0,
    checkedTasks: tasks.length,
    at: new Date().toISOString(),
    tasks,
  };
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(summary, null, 2) + "\n");
  for (const t of tasks)
    console.log(
      `${t.violations.length ? "FAIL" : "ok  "} ${t.taskId}${t.violations.map((v) => `\n     ${v.invariant}: ${v.detail} (events ${v.eventIds.join(",")})`).join("")}`,
    );
  console.log(
    summary.ok
      ? `journal invariants hold for ${tasks.length} tasks`
      : "JOURNAL INVARIANTS VIOLATED",
  );
  process.exitCode = summary.ok ? 0 : 1;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
