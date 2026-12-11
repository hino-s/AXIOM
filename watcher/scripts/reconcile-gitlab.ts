import { resolve } from "node:path";
import { createDatabase } from "../src/persistence/database.ts";
import { WatcherStore } from "../src/persistence/store.ts";
import { createGitLabReconciliation } from "../src/watcher/gitlab-reconciliation.ts";
import { createGitLabLinearMirror } from "../src/watcher/gitlab-linear-mirror.ts";
import { deriveGitLabTaskState } from "../src/domain/gitlab-task-state.ts";

const path = process.argv[2];
if (!path) throw new Error("Usage: node watcher/scripts/reconcile-gitlab.ts <watcher.db>");
const database = createDatabase(resolve(path));
try {
  const store = new WatcherStore(database.db);
  const reconcile = createGitLabReconciliation(store);
  if (!reconcile)
    throw new Error(
      "Configure WATCHER_GITLAB_INSTANCE, WATCHER_GITLAB_READ_TOKEN and WATCHER_GITLAB_INBOX",
    );
  await reconcile();
  await createGitLabLinearMirror(store)?.();
  const taskId = process.argv[3];
  if (taskId)
    console.log(JSON.stringify(deriveGitLabTaskState(store.getGitLabTaskEvents(taskId)) ?? null));
} finally {
  database.close();
}
