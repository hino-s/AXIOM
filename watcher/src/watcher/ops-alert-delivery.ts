import { readFileSync } from "node:fs";

import { listGitLabBindings } from "../config/gitlab-binding.ts";
import { codexQuotaPausedEvent } from "../domain/codex-quota-pause.ts";
import { isTerminalLinearStateType } from "../domain/linear.ts";
import {
  conflictEvent,
  gitLabIntentEvent,
  gitLabLaunchRecoveredEvent,
  gitLabLaunchReservedEvent,
  gitLabObservationEvent,
  gitLabRecoveryFinishedEvent,
  gitLabRequirementEvent,
  gitLabRetryReservedEvent,
  gitLabVerificationEvent,
} from "../domain/gitlab-reconciliation.ts";
import {
  candidateRebasedEvent,
  createIntegrationHealth,
  deriveBoundaryGateAlert,
  deriveHostRestartAlert,
  derivePendingIntegrationAlerts,
  deriveTaskOpsAlerts,
  hostBootEvent,
  integrationHealthAlert,
  integrationHealthEvent,
  openOutages,
  opsAlertEvent,
  verificationDispatchedEvent,
  type BoundaryGateState,
  type HostBoot,
  type OpsAlert,
  type OpsAlertKind,
} from "../domain/ops-alerts.ts";
import type { WatcherStore } from "../persistence/store.ts";
import { taskIdFor } from "../persistence/store.ts";
import type { SlackClient } from "../slack/client-types.ts";

const opsAlertsBaselineEvent = "ops_alerts_baseline";

// An integration alert that Slack has not accepted within this long is given up rather than
// posted late (a day-old "down" or "recovered" is noise, and retries must not be unbounded).
const integrationAlertMaxAgeMs = 24 * 60 * 60_000;

const journalTypes = [
  conflictEvent,
  gitLabRequirementEvent,
  gitLabVerificationEvent,
  gitLabIntentEvent,
  gitLabObservationEvent,
  gitLabRecoveryFinishedEvent,
  gitLabRetryReservedEvent,
  gitLabLaunchReservedEvent,
  gitLabLaunchRecoveredEvent,
  verificationDispatchedEvent,
  candidateRebasedEvent,
  codexQuotaPausedEvent,
];

// Alerts that need someone to look; posted to the channel as well as the task thread.
const broadcastKinds = new Set<OpsAlertKind>([
  "boundary-check-failed",
  "codex-quota-paused",
  "host-restarted",
  "integration-down",
  "verification-unusable",
  "verification-not-concluding",
  "candidate-rebase-refused",
  "retry-budget-exhausted",
  "stalled",
]);

export function readHostBoot(
  read = (path: string) => readFileSync(path, "utf8"),
): HostBoot | undefined {
  try {
    const bootId = read("/proc/sys/kernel/random/boot_id").trim();
    const btime = /^btime (\d+)$/m.exec(read("/proc/stat"))?.[1];
    if (!bootId || !btime) return undefined;
    return { bootId, bootStartedAt: new Date(Number(btime) * 1000).toISOString() };
  } catch {
    return undefined;
  }
}

export interface OpsAlertDeliveryOptions {
  serviceName: string;
  channelId: string;
  stallAfterMs: number;
  nonConcludingDispatchLimit: number;
  integrationFailureThreshold: number;
  mergeRequestUrl?: (mrIid: number, projectId: number | undefined) => string | undefined;
  clock?: () => Date;
  hostBoot?: () => HostBoot | undefined;
  /** Reads the trust-boundary gate state file; undefined when absent or unreadable. */
  boundaryGateState?: () => BoundaryGateState | undefined;
  report?: (message: string) => void;
}

/**
 * Posts journal-derived operational alerts to Slack exactly once each. An alert is recorded as an
 * `ops_alert` event keyed by its stable key after Slack accepts it, so restarts and repeated cycles
 * never re-post it. Alerts about journal rows older than the baseline (the journal head when alerts
 * were first enabled) are not posted, so enabling alerts does not replay history.
 */
export function createOpsAlertDelivery(
  store: WatcherStore,
  slack: SlackClient,
  options: OpsAlertDeliveryOptions,
) {
  const clock = options.clock ?? (() => new Date());
  const report = options.report ?? ((message: string) => console.error(message));
  const serviceTaskId = taskIdFor(options.serviceName, `watcher:${options.serviceName}`);
  const integrationHealthRows = (afterId = 0) =>
    store.getEventsOfTypes(serviceTaskId, [integrationHealthEvent], afterId);
  // Outages still open in the journal survive a restart: no second "down", and a "recovered".
  // (Read once, over the whole history: an outage may have started any time before.)
  const health = createIntegrationHealth(
    options.integrationFailureThreshold,
    openOutages(integrationHealthRows()),
  );
  // Keys known to be posted in this process (an ops_alert never goes away): saves a lookup per
  // live row on every cycle.
  const settled = new Set<string>();
  // Rows up to this id can never yield an alert again (derivePendingIntegrationAlerts); later
  // cycles read only the rows after it.
  let integrationRetiredThroughId = 0;
  // Integrations whose post failed in the current maintenance window (integration() calls, then
  // cycle(), which ends the window). They are not attempted again until the next window, so a
  // hanging Slack costs at most one post timeout per integration per window, not one per call.
  const failedThisWindow = new Set<string>();

  function baseline(): number {
    const recorded = store.getLatestEvent(serviceTaskId, opsAlertsBaselineEvent);
    if (recorded) return Number(recorded.body);
    if (!store.getTask(serviceTaskId)) return Number.POSITIVE_INFINITY;
    const head = store.getLatestJournalEvent()?.id ?? 0;
    store.addEvent({
      taskId: serviceTaskId,
      type: opsAlertsBaselineEvent,
      actor: "watcher",
      body: String(head),
    });
    return head;
  }

  async function post(alert: OpsAlert): Promise<void> {
    if (store.hasEventOfType(opsAlertEvent, alert.key)) return;
    const task = store.getTask(alert.taskId);
    if (!task) return;
    const threaded = Boolean(task.parentChannelId && task.parentMessageTs);
    const common = { text: alert.text, unfurl_links: false, unfurl_media: false };
    const response = threaded
      ? await slack.chat.postMessage({
          ...common,
          channel: task.parentChannelId!,
          thread_ts: task.parentMessageTs!,
          reply_broadcast: broadcastKinds.has(alert.kind),
        })
      : await slack.chat.postMessage({ ...common, channel: options.channelId });
    store.addEvent({
      taskId: alert.taskId,
      type: opsAlertEvent,
      actor: "watcher",
      body: alert.key,
      slackThreadTs: response.ts,
    });
  }

  async function deliver(alerts: OpsAlert[]) {
    for (const alert of alerts) await deliverOne(alert);
  }

  async function deliverOne(alert: OpsAlert): Promise<boolean> {
    try {
      await post(alert);
      return true;
    } catch {
      report(`Operational alert delivery failed: ${alert.key}`);
      return false;
    }
  }

  /**
   * Posts the integration alerts derived from the journalled transitions that Slack has not
   * accepted yet. Called on every cycle, so a failed post is retried until it succeeds or
   * expires. Per integration the alerts go out oldest first and stop at the first failure, so a
   * "recovered" is never posted before the "down" it ends; an integration whose post failed is
   * skipped for the rest of the maintenance window (see failedThisWindow).
   */
  async function deliverIntegrationAlerts(): Promise<void> {
    if (!store.getTask(serviceTaskId)) return;
    const pending = derivePendingIntegrationAlerts(
      serviceTaskId,
      integrationHealthRows(integrationRetiredThroughId),
      {
        now: clock(),
        maxAgeMs: integrationAlertMaxAgeMs,
        posted: (key) => {
          if (settled.has(key)) return true;
          if (!store.hasEventOfType(opsAlertEvent, key)) return false;
          settled.add(key);
          return true;
        },
      },
    );
    // Expired alerts are retired with their rows, so each is reported once per process (the
    // settled entry covers rows a clock step left behind a live row, which are not retired).
    integrationRetiredThroughId = Math.max(integrationRetiredThroughId, pending.retiredThroughId);
    for (const alert of pending.expired) {
      settled.add(alert.key);
      report(
        `Operational alert expired unposted after ${integrationAlertMaxAgeMs / 3_600_000}h: ${alert.key}`,
      );
    }
    for (const [name, alerts] of pending.byName) {
      if (failedThisWindow.has(name)) continue;
      for (const alert of alerts) {
        if (await deliverOne(alert)) continue;
        failedThisWindow.add(name);
        break;
      }
    }
  }

  /**
   * Host restart alert from the two latest recorded boots. Derived on every cycle, so a restart
   * whose first post failed (the network is often down right after boot) is retried; the
   * ops_alert key makes it once per boot.
   */
  function hostRestartAlert(): OpsAlert | undefined {
    const boots = store.getEventsOfTypes(serviceTaskId, [hostBootEvent]).slice(-2);
    if (boots.length < 2) return undefined;
    const [previous, current] = boots.map(
      (event) =>
        JSON.parse(event.body ?? "null") as (HostBoot & { lastJournalWriteAt?: string }) | null,
    );
    if (!previous || !current) return undefined;
    return deriveHostRestartAlert(serviceTaskId, current, previous, current.lastJournalWriteAt);
  }

  return {
    /** Records this boot (once per boot_id) and reports a restart since the previous one. */
    async checkHostBoot(): Promise<void> {
      const current = (options.hostBoot ?? readHostBoot)();
      if (!current || !store.getTask(serviceTaskId)) return;
      const previousEvent = store.getLatestEvent(serviceTaskId, hostBootEvent);
      const previous = previousEvent
        ? (JSON.parse(previousEvent.body ?? "null") as HostBoot | null)
        : null;
      if (previous?.bootId !== current.bootId) {
        store.addEvent({
          taskId: serviceTaskId,
          type: hostBootEvent,
          actor: "watcher",
          body: JSON.stringify({
            ...current,
            lastJournalWriteAt: store.getLatestJournalEvent()?.createdAt,
          }),
        });
      }
      const alert = hostRestartAlert();
      if (alert) await deliver([alert]);
    },

    /**
     * Records an integration cycle going down after repeated failures, and its recovery, as an
     * integration_health journal row, then posts what is pending. Only transitions are recorded.
     */
    async integration(name: string, ok: boolean): Promise<void> {
      const change = health(name, ok, clock());
      if (!change || !store.getTask(serviceTaskId)) return;
      try {
        store.addEvent({
          taskId: serviceTaskId,
          type: integrationHealthEvent,
          actor: "watcher",
          body: JSON.stringify(change),
        });
      } catch {
        // Not durable, but not lost either: post it once directly, as before journalling.
        report(`Integration health could not be journalled: ${name} ${change.state}`);
        await deliver([integrationHealthAlert(serviceTaskId, change)]);
        return;
      }
      await deliverIntegrationAlerts().catch(() =>
        report("Integration alerts could not be derived from the journal"),
      );
    },

    /**
     * Derives and posts task alerts for every GitLab-bound task, and pending integration alerts.
     * Ends the maintenance window: integrations whose post failed may be retried from here on.
     */
    async cycle(): Promise<void> {
      try {
        const since = baseline();
        const restart = hostRestartAlert();
        if (restart) await deliver([restart]);
        await deliverIntegrationAlerts().catch(() =>
          report("Integration alerts could not be derived from the journal"),
        );
        let gateState: BoundaryGateState | undefined;
        try {
          gateState = options.boundaryGateState?.();
        } catch {
          report("Trust-boundary gate state unreadable");
        }
        const gate = deriveBoundaryGateAlert(serviceTaskId, gateState);
        if (gate && store.getTask(serviceTaskId)) await deliver([gate]);
        const taskIds = new Set(
          store
            .getGitLabTaskEvents()
            .filter((event) => event.type === gitLabRequirementEvent)
            .map(({ taskId }) => taskId),
        );
        for (const taskId of taskIds) {
          const task = store.getTask(taskId);
          if (!task) continue;
          let alerts: OpsAlert[];
          try {
            alerts = deriveTaskOpsAlerts(
              {
                id: taskId,
                issueIdentifier: task.issueIdentifier,
                terminal: isTerminalLinearStateType(task.linearStateType),
              },
              store.getEventsOfTypes(taskId, journalTypes),
              {
                now: clock(),
                stallAfterMs: options.stallAfterMs,
                nonConcludingDispatchLimit: options.nonConcludingDispatchLimit,
                mergeRequestUrl: options.mergeRequestUrl,
              },
            );
          } catch {
            report(`Operational alerts could not be derived for ${taskId}`);
            continue;
          }
          await deliver(alerts.filter((alert) => (alert.sourceEventId ?? 0) > since));
        }
      } finally {
        failedThisWindow.clear();
      }
    },
  };
}

export function opsAlertOptionsFromEnv(
  env: NodeJS.ProcessEnv,
  serviceName: string,
  channelId: string,
): OpsAlertDeliveryOptions | undefined {
  if (env.WATCHER_OPS_ALERTS === "0") return undefined;
  const minutes = (value: string | undefined, fallback: number) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  const instance = env.WATCHER_GITLAB_INSTANCE?.replace(/\/+$/, "");
  // Project id -> path: the lab.env project plus every per-instance binding (gitlab-binding.ts).
  // A project whose path is unknown gets no link rather than a link into another project.
  const projectPaths = new Map<number, string>();
  if (env.AXIOM_GITLAB_PROJECT_ID && env.AXIOM_GITLAB_PROJECT_PATH)
    projectPaths.set(Number(env.AXIOM_GITLAB_PROJECT_ID), env.AXIOM_GITLAB_PROJECT_PATH);
  for (const [id, binding] of listGitLabBindings(env.AXIOM_GITLAB_SERVICES_DIR))
    projectPaths.set(id, binding.AXIOM_GITLAB_PROJECT_PATH);
  const mergeRequestUrl = (iid: number, projectId: number | undefined) => {
    const path = projectId === undefined ? undefined : projectPaths.get(projectId);
    return instance && path && /^[\w.-]+(\/[\w.-]+)+$/.test(path)
      ? `${instance}/${path}/-/merge_requests/${iid}`
      : undefined;
  };
  const gateFile = env.WATCHER_BOUNDARY_GATE_STATE;
  return {
    serviceName,
    channelId,
    boundaryGateState: gateFile
      ? () => {
          try {
            return JSON.parse(readFileSync(gateFile, "utf8")) as BoundaryGateState;
          } catch {
            return undefined;
          }
        }
      : undefined,
    stallAfterMs: minutes(env.WATCHER_OPS_STALL_MINUTES, 45) * 60_000,
    nonConcludingDispatchLimit: Math.floor(minutes(env.WATCHER_OPS_NON_CONCLUDING_LIMIT, 3)),
    integrationFailureThreshold: Math.floor(minutes(env.WATCHER_OPS_INTEGRATION_FAILURES, 3)),
    mergeRequestUrl,
  };
}
