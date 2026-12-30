import fs from "node:fs/promises";
import { resolve } from "node:path";

import type { WebClient } from "@slack/web-api";
import type { SlackCommandConfig } from "axiom-config";

import type { WatcherStore } from "../persistence/store.ts";
import { postSlackOperationError } from "./errors.ts";
import type { StatusSummaryContext } from "./views.ts";
import { handleTakePrMention, type TakePrOptions } from "./take-pr.ts";
import { handleAssignCommand, handleUnassignCommand } from "./commands/assignment.ts";
import { handleHelpCommand } from "./commands/help.ts";
import { handleStatusCommand } from "./commands/status.ts";
import { handleSlackCommand } from "./commands/slack-command.ts";

type CommandHandler = (context: MentionCommandContext) => Promise<void>;
const commandHandlers = new Map<string, CommandHandler>([
  ["assign", handleAssignCommand],
  ["help", handleHelpCommand],
  ["status", handleStatusCommand],
  ["take-pr", handleTakePrCommand],
  ["unassign", handleUnassignCommand],
  ["usage", handleUsageCommand],
]);

export async function handleAppMention(
  { event, client, logger }: AppMentionArguments,
  store: WatcherStore,
  botUserId?: string,
  takePrOptions?: TakePrOptions,
  statusSummaryContext?: StatusSummaryContext,
  slackCommandsForService?: (serviceName: string) => SlackCommandConfig[],
): Promise<void> {
  const mention = parseMentionCommand(event, botUserId);
  if (!mention) return;
  let command = mention.command.toLowerCase();
  let args = mention.args;
  let handler = commandHandlers.get(command);
  let isSlackCommand = false;
  if (!handler && mention.event.threadTs && slackCommandsForService) {
    const task = store.getTaskBySlackThread(mention.event.channel, mention.event.threadTs);
    const slackCommand = task
      ? slackCommandsForService(task.serviceName).find((item) => item.command === command)
      : undefined;
    if (task && slackCommand) {
      handler = (context) => handleSlackCommand(slackCommand, task, context);
      isSlackCommand = true;
    }
  }
  if (!handler) {
    if (
      !statusSummaryContext ||
      args.length > 0 ||
      !/^[A-Za-z][A-Za-z0-9]*-[0-9]+$/.test(mention.command)
    ) {
      return;
    }
    const identifier = mention.command.toUpperCase();
    // An exact service match would make status post a channel summary.
    if (statusSummaryContext.serviceNames.includes(identifier)) return;
    command = "status";
    args = [identifier];
    handler = handleStatusCommand;
  }

  try {
    await handler({
      event: mention.event,
      client,
      logger,
      store,
      args,
      takePrOptions,
      statusSummaryContext,
    });
  } catch (error) {
    logger.error(error);
    await postSlackOperationError(
      client,
      {
        channel: mention.event.channel,
        threadTs:
          command === "take-pr"
            ? (mention.event.threadTs ?? mention.event.ts)
            : mention.event.threadTs,
      },
      isSlackCommand ? `Slack command \`${command}\` failed.` : commandFailureMessage(command),
      logger,
    );
  }
}

function commandFailureMessage(command: string): string {
  if (command === "assign") {
    return "Failed to assign the user to the task. No assignment was changed.";
  }
  if (command === "help") return "Failed to show the available commands.";
  if (command === "take-pr") return "Failed to start take-pr. No Linear issue was created.";
  if (command === "unassign") {
    return "Failed to unassign the user from the task. No assignment was changed.";
  }
  return "Failed to load the current task status.";
}

async function handleTakePrCommand({
  event,
  client,
  logger,
  store,
  args,
  takePrOptions,
}: MentionCommandContext): Promise<void> {
  if (!takePrOptions) {
    await postSlackOperationError(
      client,
      { channel: event.channel, threadTs: event.threadTs ?? event.ts },
      "The take-pr command is not configured.",
    );
    return;
  }
  await handleTakePrMention(event, args, client, logger, store, takePrOptions);
}

const usagePath = resolve(import.meta.dirname, "../../../data/usage/snapshot.json");
const usageClock = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  hourCycle: "h23",
  hour: "2-digit",
  minute: "2-digit",
});

async function handleUsageCommand({ event, client, args }: MentionCommandContext): Promise<void> {
  if (args.length > 0) return;
  const text = await readUsageSummary();
  await client.chat.postMessage({
    channel: event.channel,
    thread_ts: event.threadTs ?? event.ts,
    text,
    blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
  });
}

async function readUsageSummary(): Promise<string> {
  const unavailable = "Claude 取得できません\nCodex 取得できません";
  try {
    const snapshot: unknown = JSON.parse(await fs.readFile(usagePath, "utf8"));
    if (!isRecord(snapshot) || snapshot.version !== 1) return unavailable;
    const collectedAt = usageTime(snapshot.collectedAt);
    if (collectedAt === undefined) return unavailable;

    const now = Date.now();
    const minutes = Math.max(0, Math.floor((now - collectedAt) / 60_000));
    return [
      formatUsageService("Claude", snapshot.claude, now),
      formatUsageService("Codex", snapshot.codex, now),
      `収集 ${minutes}分前`,
    ].join("\n");
  } catch {
    return unavailable;
  }
}

function formatUsageService(name: string, service: unknown, now: number): string {
  if (!isRecord(service) || "error" in service || usageTime(service.observedAt) === undefined) {
    return `${name} 取得できません`;
  }
  return [
    `${name} 5時間枠 ${formatUsageWindow(service.fiveHour, now)}`,
    `${name} 週間枠 ${formatUsageWindow(service.weekly, now)}`,
  ].join("\n");
}

function formatUsageWindow(window: unknown, now: number): string {
  if (!isRecord(window) || typeof window.percent !== "number" || !Number.isFinite(window.percent)) {
    return "取得できません";
  }
  if (window.resetsAt === null) return `${window.percent}%`;
  const reset = usageTime(window.resetsAt);
  if (reset === undefined) return "取得できません";
  if (reset <= now) return "リセット済み";
  return `${window.percent}%（リセット ${usageClock.format(reset)}）`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function usageTime(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match =
    /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/u.exec(
      value,
    );
  if (!match) return undefined;
  const time = Date.parse(value);
  // Date.parse normalizes impossible dates such as February 30 into the next month.
  if (!Number.isFinite(time) || !new Date(match[1]).toISOString().startsWith(match[1])) {
    return undefined;
  }
  return time;
}

function parseMentionCommand(
  event: unknown,
  configuredBotUserId?: string,
): { event: AppMentionEvent; command: string; args: string[] } | undefined {
  if (!event || typeof event !== "object") return undefined;
  const value = event as Record<string, unknown>;
  if (
    typeof value.channel !== "string" ||
    typeof value.ts !== "string" ||
    typeof value.text !== "string" ||
    value.bot_id !== undefined
  ) {
    return undefined;
  }

  const botMentionMatch = configuredBotUserId
    ? value.text.match(new RegExp(`<@(${escapeRegExp(configuredBotUserId)})>`, "i"))
    : value.text.match(/<@([A-Z0-9]+)>/i);
  if (!botMentionMatch) return undefined;
  const [botMention, botUserId] = botMentionMatch;
  const commandText = value.text.slice((botMentionMatch.index ?? 0) + botMention.length);
  const [command, ...args] = commandText.trim().split(/\s+/);
  if (!command) return undefined;
  return {
    event: {
      channel: value.channel,
      ts: value.ts,
      text: value.text,
      botMention,
      botUserId,
      ...(typeof value.user === "string" ? { user: value.user } : {}),
      ...(typeof value.thread_ts === "string" ? { threadTs: value.thread_ts } : {}),
    },
    command,
    args,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface AppMentionEvent {
  channel: string;
  ts: string;
  text: string;
  botMention: string;
  botUserId: string;
  user?: string;
  threadTs?: string;
}

interface AppMentionArguments {
  event: unknown;
  client: WebClient;
  logger: { error(error: unknown): void };
}

export interface MentionCommandContext {
  event: AppMentionEvent;
  client: WebClient;
  logger: { error(error: unknown): void };
  store: WatcherStore;
  args: string[];
  takePrOptions?: TakePrOptions;
  statusSummaryContext?: StatusSummaryContext;
}
