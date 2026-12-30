import { createHash } from "node:crypto";

import type { KnownBlock } from "@slack/web-api";

import type { PullRequest } from "../domain/github.ts";
import {
  gitLabRequirementEvent,
  gitLabVerificationEvent,
  parseGitLabReceipt,
  parseGitLabRequirement,
} from "../domain/gitlab-reconciliation.ts";
import { deriveGitLabTaskState } from "../domain/gitlab-task-state.ts";
import type { Task, TaskActivity, TaskEvent } from "../domain/task.ts";
import type { WatcherStore } from "../persistence/store.ts";
import type { SlackClient } from "./client-types.ts";
import { withTaskCardQueue } from "./task-card-queue.ts";
import { resolveSlackDisplayName } from "./users.ts";
import { escapeSlack, truncate } from "./view-formatting.ts";
import {
  buildTextSection,
  dashboardProofUrl,
  firstNonEmptyLine,
  formatError,
  formatMergeRequestField,
  formatParentPullRequestField,
  type MergeRequestFact,
  type VerificationFact,
} from "./views.ts";

const STATUS_TIMELINE_EVENT = "status_timeline";
const MAX_TIMELINE_HISTORY_EVENTS = 10;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export interface StatusCardEvent {
  fromStatus: string;
  toStatus: string;
  occurredAt: string;
  source: StatusEventSource;
}

type StatusEventSource =
  | {
      type: "automatic";
      label: string;
      error?: string;
    }
  | {
      type: "manual";
      actor: {
        id: string;
        label: string;
      };
    };

interface StatusCardFacts {
  pullRequest?: PullRequest;
  mergeRequest?: MergeRequestFact;
  activity?: TaskActivity;
}

export interface StatusCard {
  events: readonly [StatusCardEvent, ...StatusCardEvent[]];
  facts: StatusCardFacts;
}

interface StatusCardDelivery {
  taskId: string;
  fallbackText: string;
  event: StatusCardEvent;
  idempotencyKey?: string;
}

export async function publishStatusTimeline(
  client: SlackClient,
  store: WatcherStore,
  delivery: StatusCardDelivery,
): Promise<void> {
  const task = store.getTask(delivery.taskId);
  if (!task?.parentChannelId || !task.parentMessageTs) {
    throw new Error(`Task has no Slack parent message: ${delivery.taskId}`);
  }
  if (
    delivery.idempotencyKey &&
    store.hasStatusTimelineEvent(delivery.taskId, delivery.idempotencyKey)
  ) {
    await reloadStatusTimeline(client, store, delivery.taskId);
    return;
  }
  const { event } = delivery;
  const { source } = event;
  const storedEvent = store.addEvent({
    taskId: delivery.taskId,
    type: STATUS_TIMELINE_EVENT,
    actor: source.type === "manual" ? source.actor.id : "watcher",
    statusEventType: source.type,
    statusEventLabel: source.type === "automatic" ? source.label : undefined,
    statusEventError: source.type === "automatic" ? source.error : undefined,
    statusEventKey: delivery.idempotencyKey,
    fromStatus: event.fromStatus,
    toStatus: event.toStatus,
    body: delivery.fallbackText,
    createdAt: new Date(event.occurredAt),
  });
  await deliverStatusTimelineEvent(client, store, storedEvent);
}

export async function deliverPendingStatusTimelines(
  client: SlackClient,
  store: WatcherStore,
): Promise<void> {
  for (const event of store.getUndeliveredStatusTimelineEvents()) {
    try {
      await withTaskCardQueue(event.taskId, () => deliverStatusTimelineEvent(client, store, event));
    } catch (error) {
      console.error(`Failed to deliver pending status timeline for ${event.taskId}:`, error);
    }
  }
}

async function deliverStatusTimelineEvent(
  client: SlackClient,
  store: WatcherStore,
  event: TaskEvent,
): Promise<void> {
  const task = store.getTask(event.taskId);
  if (!task?.parentChannelId || !task.parentMessageTs) return;
  const historyLimit =
    event.fromStatus === event.toStatus
      ? MAX_TIMELINE_HISTORY_EVENTS + 1
      : MAX_TIMELINE_HISTORY_EVENTS;
  const previous = store
    .getLatestDeliveredStatusChanges(event.taskId, historyLimit + 1)
    .filter((candidate) => candidate.id !== event.id)
    .slice(0, historyLimit);
  const anchorTs = store.getLatestDeliveredEventsByType(event.taskId, STATUS_TIMELINE_EVENT, 1)[0]
    ?.slackThreadTs;
  const storedEvents = [event, ...previous].sort(
    (left, right) => right.createdAt.localeCompare(left.createdAt) || right.id - left.id,
  );
  const events = await Promise.all(storedEvents.map((item) => toStatusCardEvent(client, item)));
  const [latest, ...history] = events;
  if (!latest) return;
  const fallbackText = storedEvents[0]?.body ?? `${latest.fromStatus} → ${latest.toStatus}`;
  const card = {
    events: [latest, ...history],
    facts: loadStatusCardFacts(store, task),
  } satisfies StatusCard;
  const blocks = buildStatusCard(card);

  let messageTs = anchorTs;
  if (anchorTs) {
    await client.chat.update({
      channel: task.parentChannelId,
      ts: anchorTs,
      text: fallbackText,
      blocks,
    });
  } else {
    const response = await client.chat.postMessage({
      channel: task.parentChannelId,
      thread_ts: task.parentMessageTs,
      text: fallbackText,
      blocks,
      client_msg_id: stableSlackClientMessageId(event.id),
    });
    if (!response.ts) throw new Error(`Slack did not return ts for task ${event.taskId}.`);
    messageTs = response.ts;
  }
  if (!messageTs) throw new Error(`Status timeline has no Slack timestamp: ${event.taskId}.`);
  store.setTaskEventSlackThreadTs(event.id, messageTs);
}

export async function reloadStatusTimeline(
  client: SlackClient,
  store: WatcherStore,
  taskId: string,
): Promise<boolean> {
  const task = store.getTask(taskId);
  const anchorEvent = store.getLatestDeliveredEventsByType(taskId, STATUS_TIMELINE_EVENT, 1)[0];
  const messageTs = anchorEvent?.slackThreadTs;
  if (!task?.parentChannelId || !anchorEvent || !messageTs) return false;
  const statusChanges = store.getLatestDeliveredStatusChanges(
    taskId,
    MAX_TIMELINE_HISTORY_EVENTS + 1,
  );
  const storedEvents = statusChanges.some((event) => event.id === anchorEvent.id)
    ? statusChanges
    : [anchorEvent, ...statusChanges];

  const events = await Promise.all(storedEvents.map((event) => toStatusCardEvent(client, event)));
  const [latest, ...history] = events;
  if (!latest) return false;

  await client.chat.update({
    channel: task.parentChannelId,
    ts: messageTs,
    text: storedEvents[0]?.body ?? `${latest.fromStatus} → ${latest.toStatus}`,
    blocks: buildStatusCard({
      events: [latest, ...history],
      facts: loadStatusCardFacts(store, task),
    }),
  });
  return true;
}

function stableSlackClientMessageId(eventId: number): string {
  const hex = createHash("sha256").update(`status-timeline:${eventId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function buildStatusCard(card: StatusCard): KnownBlock[] {
  const [latest, previous] = card.events;
  const { source } = latest;
  const blocks: KnownBlock[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          latest.fromStatus === latest.toStatus
            ? `*${escapeSlack(latest.toStatus)}*`
            : `*${escapeSlack(latest.fromStatus)} → ${escapeSlack(latest.toStatus)}*`,
      },
    },
  ];
  const latestDate = new Date(latest.occurredAt);
  const primaryFields = [
    `*Event*\n${formatEventSource(source)}`,
    `*Updated at*\n\`${formatTimelineTime(latestDate)}\``,
  ];
  blocks.push({
    type: "section",
    fields: primaryFields.map((text) => ({ type: "mrkdwn", text })),
  });
  if (card.facts.activity) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: formatCurrentActivity(card.facts.activity) },
    });
  }
  if (card.facts.pullRequest) {
    blocks.push(buildTextSection(formatParentPullRequestField(card.facts.pullRequest)));
  } else if (card.facts.mergeRequest) {
    blocks.push(buildTextSection(formatMergeRequestField(card.facts.mergeRequest)));
  }
  if (source.type === "automatic" && source.error) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `*Error*\n${formatError(source.error)}` },
    });
  } else if (
    source.type === "automatic" &&
    source.label === "Recovered" &&
    latest.fromStatus === "unavailable" &&
    latest.toStatus === "available" &&
    previous?.fromStatus === "available" &&
    previous.toStatus === "unavailable" &&
    previous.source.type === "automatic" &&
    typeof previous.source.error === "string" &&
    previous.source.error.trim()
  ) {
    blocks.push(buildTextSection(`*直前の接続エラー*\n${formatError(previous.source.error)}`));
  }
  const lines = card.events
    .filter(({ fromStatus, toStatus }) => fromStatus !== toStatus)
    .map((event, index, changes) => {
      const { source, fromStatus, occurredAt, toStatus } = event;
      const attribution = source.type === "manual" ? ` by ${escapeSlack(source.actor.label)}` : "";
      const duration = formatStatusDuration(event, changes[index + 1]);
      const time = formatTimelineTime(new Date(occurredAt), latestDate);
      return `${time}\u2003${escapeSlack(fromStatus)} → ${escapeSlack(toStatus)}${attribution}${duration}`;
    });
  if (lines.length === 0) {
    const { occurredAt, toStatus } = card.events[card.events.length - 1];
    const time = formatTimelineTime(new Date(occurredAt), latestDate);
    lines.push(`${time}\u2003${escapeSlack(toStatus)}（記録開始）`);
  }
  const timeline = truncateTimeline(lines);
  return [
    ...blocks,
    { type: "divider" },
    { type: "section", text: { type: "mrkdwn", text: `*Timeline*\n${timeline}` } },
  ];
}

async function toStatusCardEvent(client: SlackClient, event: TaskEvent): Promise<StatusCardEvent> {
  if (!event.fromStatus || !event.toStatus) {
    throw new Error(`Persisted status card event has no transition: ${event.id}`);
  }
  let source: StatusEventSource;
  if (event.statusEventType === "automatic" && event.statusEventLabel) {
    source = {
      type: "automatic",
      label: event.statusEventLabel,
      ...(event.statusEventError ? { error: event.statusEventError } : {}),
    };
  } else if (event.statusEventType === "manual" && event.actor) {
    source = {
      type: "manual",
      actor: {
        id: event.actor,
        label: await resolveSlackDisplayName(client, { id: event.actor }),
      },
    };
  } else {
    throw new Error(`Invalid persisted status card event: ${event.id}`);
  }
  return {
    fromStatus: event.fromStatus,
    toStatus: event.toStatus,
    occurredAt: event.createdAt,
    source,
  };
}

function loadStatusCardFacts(store: WatcherStore, task: Task): StatusCardFacts {
  const facts = {
    pullRequest: task.pullRequest,
    activity: task.currentActivity,
  };
  let requirement: TaskEvent | undefined;
  let verification: TaskEvent | undefined;
  const events = store.getGitLabTaskEvents(task.id);
  for (const event of events) {
    if (event.type === gitLabRequirementEvent && (!requirement || event.id > requirement.id)) {
      requirement = event;
    }
    if (event.type === gitLabVerificationEvent && (!verification || event.id > verification.id)) {
      verification = event;
    }
  }
  if (!requirement?.body) return facts;
  try {
    const { mrIid } = parseGitLabRequirement(JSON.parse(requirement.body));
    const mergeRequest: MergeRequestFact = { iid: mrIid };
    const result = verificationForMr(verification?.body, mrIid);
    if (result) mergeRequest.verification = result;
    const durationMs = verificationDurationMs(store, task.id, events, mrIid);
    if (durationMs !== undefined) mergeRequest.durationMs = durationMs;
    const mergedHead = mergedHeadForMr(events, mrIid);
    if (mergedHead) mergeRequest.mergedHead = mergedHead;
    const proofUrl = dashboardProofUrl(process.env.WATCHER_DASHBOARD_URL, task.issueIdentifier);
    if (proofUrl) mergeRequest.proofUrl = proofUrl;
    return { ...facts, mergeRequest };
  } catch {
    return facts;
  }
}

function verificationForMr(body: string | undefined, mrIid: number): VerificationFact | undefined {
  if (!body) return undefined;
  try {
    const receipt = parseGitLabReceipt(JSON.parse(body));
    if (receipt.mrIid !== mrIid) return undefined;
    const { verification, head, attempt, failure } = receipt;
    const reason =
      verification === "failed" && failure
        ? failure.observed
            .split("\n")
            .map(firstNonEmptyLine)
            .find(
              (line) =>
                line &&
                line !== "Candidate tests exit 0" &&
                !/^Acceptance: (\d+)\/\1 passed$/.test(line),
            )
        : undefined;
    return {
      passed: verification === "passed",
      head,
      ...(attempt === undefined ? {} : { attempt }),
      ...(reason ? { reason } : {}),
    };
  } catch {
    return undefined;
  }
}

function verificationDurationMs(
  store: WatcherStore,
  taskId: string,
  events: TaskEvent[],
  mrIid: number,
): number | undefined {
  try {
    let passed: TaskEvent | undefined;
    for (const event of events) {
      if (event.type !== gitLabVerificationEvent || (passed && event.id <= passed.id)) continue;
      if (verificationForMr(event.body, mrIid)?.passed) passed = event;
    }
    if (!passed) return undefined;
    const started = store.getLatestEvent(taskId, "started");
    if (!started) return undefined;
    const durationMs = Date.parse(passed.createdAt) - Date.parse(started.createdAt);
    return durationMs >= 0 ? durationMs : undefined;
  } catch {
    return undefined;
  }
}

function mergedHeadForMr(events: TaskEvent[], mrIid: number): string | undefined {
  try {
    const result = deriveGitLabTaskState(events);
    return result?.state === "merge-confirmed" && result.requirement.mrIid === mrIid
      ? result.head
      : undefined;
  } catch {
    return undefined;
  }
}

function formatCurrentActivity(activity: TaskActivity): string {
  const lines = ["*Current activity*", escapeSlack(truncate(activity.message, 120))];
  const files = activity.changedFiles
    .map((file) => `\`${escapeSlack(truncate(file, 80))}\``)
    .join(", ");
  if (files) {
    const omitted = activity.changedFileCount - activity.changedFiles.length;
    lines.push(omitted > 0 ? `${files} +${omitted} more` : files);
    const fileLabel = activity.changedFileCount === 1 ? "file" : "files";
    lines.push(
      `${activity.changedFileCount} ${fileLabel} (+${activity.additions} / −${activity.deletions})`,
    );
  }
  return lines.join("\n");
}

function formatEventSource(source: StatusEventSource): string {
  if (source.type === "automatic") return escapeSlack(source.label);
  return `Changed by ${escapeSlack(source.actor.label)}`;
}

function formatTimelineTime(date: Date, latest?: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (!latest || Number.isNaN(date.getTime()) || Number.isNaN(latest.getTime())) return time;

  const sameYear = date.getFullYear() === latest.getFullYear();
  if (sameYear && date.getMonth() === latest.getMonth() && date.getDate() === latest.getDate()) {
    return time;
  }
  const year = sameYear ? "" : `${String(date.getFullYear()).padStart(4, "0")}/`;
  return `${year}${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${time}`;
}

function formatStatusDuration(event: StatusCardEvent, older?: StatusCardEvent): string {
  if (!older || older.toStatus !== event.fromStatus) return "";
  const elapsed = Date.parse(event.occurredAt) - Date.parse(older.occurredAt);
  if (!Number.isFinite(elapsed) || elapsed < 0) return "";

  let duration: string;
  if (elapsed < MINUTE_MS) duration = "1 分未満";
  else if (elapsed < HOUR_MS) duration = `${Math.floor(elapsed / MINUTE_MS)} 分`;
  else if (elapsed < DAY_MS) duration = `${Math.floor(elapsed / HOUR_MS)} 時間`;
  else duration = `${Math.floor(elapsed / DAY_MS)} 日`;
  return `（${escapeSlack(event.fromStatus)} で ${duration}）`;
}

function truncateTimeline(lines: string[]): string {
  const maxLength = 2_900;
  const kept: string[] = [];
  let length = 0;
  for (const line of lines.slice(0, MAX_TIMELINE_HISTORY_EVENTS + 1)) {
    if (length + line.length + 1 > maxLength) break;
    kept.push(line);
    length += line.length + 1;
  }
  return kept.length === lines.length ? kept.join("\n") : `${kept.join("\n")}\n…`;
}
