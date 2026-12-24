import type { SnapshotsByService } from "../domain/snapshot.ts";
import {
  codexQuotaPausedEvent,
  parseCodexQuotaPause,
  parseCodexQuotaPauseEvent,
} from "../domain/codex-quota-pause.ts";
import { taskIdFor, type WatcherStore } from "../persistence/store.ts";

/**
 * Journals every Codex account-quota pause reported by a Symphony state snapshot once per pause
 * (service + pausedAt), on the task whose run detected it. Returns the number of rows written.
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
      .some((event) => parseCodexQuotaPauseEvent(event)?.pausedAt === pause.pausedAt);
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
