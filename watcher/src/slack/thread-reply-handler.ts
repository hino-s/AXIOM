import type { Task } from "../domain/task.ts";
import type { SlackCommandConfig } from "axiom-config";
import { isLinearRateLimitError } from "../integrations/linear/client.ts";
import {
  SlackFileHtmlError,
  SlackFileHttpError,
  SlackFileSizeMismatchError,
  SlackFileTooLargeError,
} from "../integrations/slack/files.ts";
import type { WatcherStore } from "../persistence/store.ts";
import { withQueue } from "./async-queue.ts";
import { postSlackOperationError } from "./errors.ts";
import { addSuccessReaction, type ReactionClient } from "./reactions.ts";
import {
  isRecognizedMentionCommand,
  parseUserThreadReply,
  type UserThreadReply,
} from "./thread-replies.ts";
import { resolveSlackDisplayName } from "./users.ts";
import { escapeSlack } from "./view-formatting.ts";
import type { SlackClient } from "./client-types.ts";

interface SlackReplyFile {
  filename: string;
  contentType: string;
  downloadUrl: string;
  size: number;
}

export interface SlackThreadReply {
  text: string;
  files: SlackReplyFile[];
  authorName: string;
}

export type LinearWorkpadReplier = (
  task: Task,
  reply: SlackThreadReply,
  idempotencyKey: string,
) => Promise<boolean>;

const replyQueues = new Map<string, Promise<void>>();

export async function handleThreadReply(
  { message, client, logger }: MessageArguments,
  store: WatcherStore,
  createLinearWorkpadReply: LinearWorkpadReplier,
  botUserId?: string,
  slackCommandsForService?: (serviceName: string) => SlackCommandConfig[],
): Promise<void> {
  const reply = parseUserThreadReply(message, botUserId);
  if (!reply) return;

  const task = store.getTaskBySlackThread(reply.channel, reply.thread_ts);
  if (!task) return;
  const slackCommandNames =
    slackCommandsForService?.(task.serviceName).map(({ command }) => command) ?? [];
  if (isRecognizedMentionCommand(reply.text, botUserId, slackCommandNames)) return;

  const queueKey = `${reply.channel}:${reply.thread_ts}`;
  await withQueue(replyQueues, queueKey, async () => {
    const replyRecorded = store.hasRecordedSlackMessage(task.id, reply.ts, "workpad_replied");

    if (!replyRecorded) {
      const created = await createWorkpadReply(
        client,
        logger,
        store,
        task,
        reply,
        createLinearWorkpadReply,
      );
      if (!created) return;

      const skippedNames = skippedAttachmentNames(message, reply.files);
      if (skippedNames.length > 0) {
        await postSlackOperationError(
          client,
          { channel: reply.channel, threadTs: reply.thread_ts },
          `The reply was copied to Linear, but these attachments were not: ${skippedNames.join(", ")}. Only GIF, JPEG, PNG, and WebP images and MP4, QuickTime, and WebM videos can be copied.`,
          logger,
        );
      }
    }

    if (store.hasRecordedSlackMessage(task.id, reply.ts, "workpad_reply_acknowledged")) return;

    try {
      await addSuccessReaction(client, { channel: reply.channel, timestamp: reply.ts });
      store.addEvent({
        taskId: task.id,
        type: "workpad_reply_acknowledged",
        actor: reply.user,
        slackThreadTs: reply.ts,
      });
    } catch (error) {
      logger.error(error);
    }
  });
}

function skippedAttachmentNames(message: unknown, copiedFiles: UserThreadReply["files"]): string[] {
  if (!message || typeof message !== "object" || !("files" in message)) return [];
  if (!Array.isArray(message.files)) return [];

  const files: unknown[] = message.files;
  const copied = new Set<object>(copiedFiles);
  const names: string[] = [];
  for (const file of files) {
    if (!file || typeof file !== "object" || copied.has(file)) continue;
    const name = "name" in file ? file.name : undefined;
    names.push(typeof name === "string" && name.trim() ? escapeSlack(name) : "(unnamed file)");
  }
  return names;
}

async function createWorkpadReply(
  client: MessageArguments["client"],
  logger: MessageArguments["logger"],
  store: WatcherStore,
  task: Task,
  reply: UserThreadReply,
  createLinearWorkpadReply: LinearWorkpadReplier,
): Promise<boolean> {
  let created: boolean;
  try {
    const authorName = await resolveSlackDisplayName(client, { id: reply.user }, logger);
    created = await createLinearWorkpadReply(
      task,
      {
        text: reply.text.replace(/&(?:amp|lt|gt);/g, (entity) => {
          if (entity === "&lt;") return "<";
          if (entity === "&gt;") return ">";
          return "&";
        }),
        authorName,
        files: reply.files.map((file) => ({
          filename: file.name,
          contentType: file.mimetype,
          downloadUrl: file.url_private_download ?? file.url_private,
          size: file.size,
        })),
      },
      `${reply.channel}:${reply.ts}`,
    );
  } catch (error) {
    logger.error(error);
    await postLinearReplyFailure(client, reply, linearReplyFailureReason(error), logger);
    return false;
  }

  if (!created) {
    await postLinearReplyFailure(
      client,
      reply,
      "The destination Workpad could not be found in Linear.",
      logger,
    );
    return false;
  }

  try {
    store.addEvent({
      taskId: task.id,
      type: "workpad_replied",
      actor: reply.user,
      body: reply.text,
      slackThreadTs: reply.ts,
    });
    return true;
  } catch (error) {
    logger.error(error);
    await postSlackOperationError(
      client,
      { channel: reply.channel, threadTs: reply.thread_ts },
      "The reply was copied to Linear, but the result could not be recorded.",
      logger,
    );
    return false;
  }
}

function linearReplyFailureReason(error: unknown): string {
  if (isLinearRateLimitError(error)) {
    return "The Linear API rate limit was reached. Please try again later.";
  }
  if (error instanceof SlackFileHtmlError) {
    return "Slack returned a web page instead of the attached file. Check that the Slack app has the files:read scope.";
  }
  if (error instanceof SlackFileTooLargeError) {
    return "An attached file is larger than 25 MiB, the largest file that can be copied to Linear.";
  }
  if (error instanceof SlackFileHttpError) {
    return `Slack returned HTTP ${error.status} when downloading the attached file.`;
  }
  if (error instanceof SlackFileSizeMismatchError) {
    return "The attached file downloaded from Slack did not have the size Slack reported. Please try again.";
  }
  return "An error occurred while copying the reply to Linear.";
}

async function postLinearReplyFailure(
  client: MessageArguments["client"],
  reply: UserThreadReply,
  reason: string,
  logger: MessageArguments["logger"],
): Promise<void> {
  await postSlackOperationError(
    client,
    { channel: reply.channel, threadTs: reply.thread_ts },
    `Failed to copy the reply to Linear. Reason: ${reason}`,
    logger,
  );
}

interface MessageArguments {
  message: unknown;
  client: ReactionClient & {
    chat?: Pick<SlackClient["chat"], "postMessage">;
    users?: SlackClient["users"];
  };
  logger: { error(error: unknown): void };
}
