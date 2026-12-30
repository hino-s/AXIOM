import type { Task } from "../../domain/task.ts";
import type { WatcherEvent } from "../../domain/watcher-event.ts";
import { TASK_STATUS_ACTION_ID, taskBlockId } from "../interactions.ts";
import { capitalize, escapeSlack, escapeSlackLinkLabel, isPresent } from "../view-formatting.ts";
import {
  buildFieldSections,
  buildTextSection,
  formatAssignees,
  formatError,
  formatNonNotifyingAssignee,
  formatParentPullRequestField,
  isWatcherErrorTask,
  parentEventLabel,
} from "./shared.ts";

export interface TaskCard {
  text: string;
  blocks: Array<Record<string, unknown>>;
  metadata: {
    event_type: "watcher_task";
    event_payload: { task_id: string };
  };
}

export interface TaskCardOptions {
  interactive?: boolean;
  titlePrefix?: string;
}

const quotaError =
  /^codex account quota exhausted \(usageLimitExceeded\); dispatch paused until (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)$/;

function localQuotaResumeTime(event?: WatcherEvent): string | undefined {
  if (event?.type !== "retrying" || !event.error) return;
  const utc = quotaError.exec(event.error)?.[1];
  if (!utc) return;

  const date = new Date(utc);
  // Date can normalize invalid days and 24:00 into the following day.
  if (Number.isNaN(date.getTime()) || date.toISOString() !== utc.replace("Z", ".000Z")) return;

  const year = String(date.getFullYear()).padStart(4, "0");
  const pad = (value: number) => String(value).padStart(2, "0");
  const day = `${year}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function buildTaskCard(
  task: Task,
  configuredStatuses: string[],
  event?: WatcherEvent,
  assignees: string[] = [],
  options: TaskCardOptions = {},
): TaskCard {
  const watcherErrorTask = isWatcherErrorTask(task);
  const issueUrl = event?.issueUrl ?? task.linkUrl;
  const issueTitle = watcherErrorTask
    ? "Symphony connection"
    : task.title === task.issueIdentifier
      ? undefined
      : task.title;
  const prefix = [options.titlePrefix, `[${task.serviceName}]`].filter(isPresent).join(" ");
  const displayTitle = [prefix, issueTitle].filter(isPresent).join(" ");
  const heading = watcherErrorTask
    ? displayTitle
    : [`${prefix} ${task.issueIdentifier}`, issueTitle].filter(isPresent).join(": ");
  const linkedTitle = issueUrl
    ? `<${issueUrl}|${escapeSlackLinkLabel(heading)}>`
    : escapeSlack(heading);
  const selectOptions = configuredStatuses.map((name) => ({
    text: { type: "plain_text", text: name },
    value: name,
  }));
  const selected = selectOptions.find(({ value }) => value === task.status);
  const blockId = taskBlockId(task.id, task.status);
  const showStatusSelect = options.interactive !== false && !watcherErrorTask;
  const displayedAssignees = assignees.map(formatNonNotifyingAssignee);
  const eventSuffix =
    !watcherErrorTask &&
    event?.type === "updated" &&
    (task.status === "GitLab Merged" || task.status === "Canceled")
      ? ` (${task.status})`
      : "";
  const primaryFields = [
    watcherErrorTask ? `*Status*\n${escapeSlack(capitalize(task.status))}` : null,
    event ? `*Event*\n${escapeSlack(parentEventLabel(event) + eventSuffix)}` : null,
    displayedAssignees.length > 0 ? formatAssignees(displayedAssignees.map(escapeSlack)) : null,
  ].filter(isPresent);
  const errorFields = [event?.error ? `*Error*\n${formatError(event.error)}` : null].filter(
    isPresent,
  );
  const pullRequestFields = [
    event?.pullRequest ? formatParentPullRequestField(event.pullRequest) : null,
  ].filter(isPresent);
  const overviewBlocks = buildFieldSections(primaryFields, errorFields, pullRequestFields);
  const resumeTime = localQuotaResumeTime(event);
  if (resumeTime) overviewBlocks.push(buildTextSection(`*再開予定（ローカル）*\n${resumeTime}`));
  const fallbackText =
    displayedAssignees.length > 0
      ? `${displayTitle}. Assigned to ${displayedAssignees.join(" ")}`
      : displayTitle;
  return {
    text: escapeSlack(fallbackText),
    metadata: {
      event_type: "watcher_task",
      event_payload: { task_id: task.id },
    },
    blocks: [
      {
        type: "section",
        block_id: `task_summary:${encodeURIComponent(task.id)}`,
        text: {
          type: "mrkdwn",
          text: `*${linkedTitle}*`,
        },
      },
      ...(showStatusSelect
        ? [
            {
              type: "actions",
              block_id: blockId,
              elements: [
                {
                  type: "static_select",
                  action_id: TASK_STATUS_ACTION_ID,
                  placeholder: { type: "plain_text", text: "Status" },
                  options: selectOptions,
                  ...(selected ? { initial_option: selected } : {}),
                },
              ],
            },
          ]
        : []),
      ...overviewBlocks,
      ...(watcherErrorTask ? [] : buildStatusStartSections(task.statusChangedAt)),
    ],
  };
}

export function replaceTaskCardAssignees(card: TaskCard, assignees: string[]): TaskCard {
  const field =
    assignees.length > 0
      ? formatAssignees(assignees.map(formatNonNotifyingAssignee).map(escapeSlack))
      : undefined;
  let replaced = false;
  const blocks = card.blocks.flatMap((block) => {
    if (block.type !== "section") return [block];

    if (Array.isArray(block.fields)) {
      const fields = (block.fields as Array<Record<string, unknown>>).flatMap((item) => {
        if (typeof item.text !== "string" || !item.text.startsWith("*Assignees*\n")) {
          return [item];
        }
        replaced = true;
        return field ? [{ ...item, text: field }] : [];
      });
      return fields.length > 0 ? [{ ...block, fields }] : [];
    }

    const text = block.text as Record<string, unknown> | undefined;
    if (typeof text?.text !== "string" || !text.text.startsWith("*Assignees*\n")) {
      return [block];
    }
    replaced = true;
    return field ? [{ ...block, text: { ...text, text: field } }] : [];
  });

  if (field && !replaced) {
    const insertAt = blocks.findLastIndex((block) => block.type === "actions") + 1;
    blocks.splice(insertAt, 0, buildTextSection(field));
  }

  return { ...card, blocks };
}

function buildStatusStartSections(utc?: string) {
  const utcPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
  if (typeof utc !== "string" || !utcPattern.test(utc)) return [];

  const date = new Date(utc);
  // Reject dates and times that Date silently rolls into the next day.
  const canonical = utc.includes(".") ? utc : utc.replace("Z", ".000Z");
  if (Number.isNaN(date.getTime()) || date.toISOString() !== canonical) return [];

  const localYear = date.getFullYear();
  const year = (localYear < 0 ? "-" : "") + String(Math.abs(localYear)).padStart(4, "0");
  const pad = (value: number) => String(value).padStart(2, "0");
  const day = `${year}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return [buildTextSection(`*現状態の開始（ローカル）*\n${day} ${time}`)];
}
