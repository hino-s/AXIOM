/** Normal gap between periodic maintenance passes (GitLab/Linear cycles, ops alerts, deliveries). */
export const PERIODIC_MAINTENANCE_INTERVAL_MS = 30_000;
/** Gap before retrying a failed poll (runWatcherPollingLoop exits after 3 failures in a row). */
export const POLL_FAILURE_RETRY_INTERVAL_MS = 30_000;

/**
 * One Watcher poll: the periodic maintenance when it is due, then runOnce (which runs its own
 * periodic part when told to). The maintenance interval restarts only after a poll that ran the
 * maintenance and succeeded, so a failed poll leaves it due.
 *
 * While retrying after a failed poll, the maintenance is skipped and runOnce runs without its
 * periodic part, so a retry makes only the essential calls. When Slack hangs, every pending ops
 * alert or delivery in the maintenance costs a full Slack call timeout, and re-running it on each
 * retry made one restart cycle grow with the backlog until 5 cycles no longer fitted the unit's
 * 30-minute StartLimit window (the limit never tripped). Nothing is dropped: the maintenance is
 * still due, and runs on the first poll after a successful one, which derives everything pending
 * from the journal again.
 *
 * The first failing poll still runs the maintenance; the bot client's transport skip
 * (skipCallsAfterTransportFailure in slack-client-options.ts) keeps that poll to about one Slack
 * timeout. With the app.start()/app.stop() deadlines and the explicit exit
 * (slack-app-lifecycle.ts), and the unit's stop bounded by the H2b drop-in (TimeoutStopSec=10s plus
 * a 5 s orphan cleanup), a restart cycle while Slack hangs takes at most 292.5 s whatever the
 * backlog (watcher-poll.test.ts), so 5 cycles fit the 30-minute window and the limit trips.
 */
export function createWatcherPoll({
  maintenance,
  runOnce,
  maintenanceIntervalMs = PERIODIC_MAINTENANCE_INTERVAL_MS,
  now = () => performance.now(),
}: {
  maintenance: () => Promise<void>;
  runOnce: (runPeriodicMaintenance: boolean) => Promise<void>;
  maintenanceIntervalMs?: number;
  now?: () => number;
}): (context: { retrying: boolean }) => Promise<void> {
  let nextPeriodicMaintenanceAt = 0;
  return async ({ retrying }) => {
    const runPeriodicMaintenance = !retrying && now() >= nextPeriodicMaintenanceAt;
    if (runPeriodicMaintenance) await maintenance();
    await runOnce(runPeriodicMaintenance);
    if (runPeriodicMaintenance) nextPeriodicMaintenanceAt = now() + maintenanceIntervalMs;
  };
}
