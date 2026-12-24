import type { SnapshotsByService } from "../domain/snapshot.ts";
import {
  codexQuotaPausedEvent,
  parseCodexQuotaPause,
  parseCodexQuotaPauseEvent,
} from "../domain/codex-quota-pause.ts";
import { taskIdFor, type WatcherStore } from "../persistence/store.ts";

/**
 * Journals every Codex account-quota pause reported by a Symphony state snapshot on the task whose
 * run detected it: once per pause (service + pausedAt), and once more for each later resume time
 * Symphony announces during the same pause (it never shortens one). Returns the rows written.
 */
export function recordCodexQuotaPauses(store: WatcherStore, snapshots: SnapshotsByService): number {
  let recorded = 0;
  for (const [service, snapshot] of Object.entries(snapshots)) {
    const pause = parseCodexQuotaPause(service, snapshot?.codex_quota_pause);
    if (!pause) continue;
    const taskId = taskIdFor(service, pause.issueIdentifier);
    if (!store.getTask(taskId)) continue;
    const known = store
      .getEventsOfTypes(taskId, [codexQuotaPausedEvent])
      .map(parseCodexQuotaPauseEvent)
      .some((row) => row?.pausedAt === pause.pausedAt && row.resumeAt === pause.resumeAt);
    if (known) continue;
    store.addEvent({
      taskId,
      type: codexQuotaPausedEvent,
      actor: "symphony",
      body: JSON.stringify(pause),
    });
    recorded++;
  }
  return recorded;
}
