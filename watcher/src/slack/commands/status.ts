import { normalizeStatus } from "../../domain/status.ts";
import { postSlackOperationError } from "../errors.ts";
import { buildStatusSummary, buildStatusSummaryBlocks, STATUS_SUMMARY_STATUSES } from "../views.ts";
import type { MentionCommandContext } from "../mention-commands.ts";

const STATUS_NAMES = new Set(STATUS_SUMMARY_STATUSES.map(normalizeStatus));

export async function handleStatusCommand({
  event,
  client,
  logger,
  store,
  args,
  statusSummaryContext,
}: MentionCommandContext): Promise<void> {
  const [serviceName] = args;
  let context = statusSummaryContext;
  if (args.length > 0) {
    if (args.length !== 1 || !context?.serviceNames.includes(serviceName)) {
      const names = context?.serviceNames.map((name) => `\`${name}\``).join(", ");
      const services = names ? `. Services: ${names}` : "";
      return postSlackOperationError(
        client,
        event,
        `Usage: ${event.botMention} \`status [service]\`${services}`,
      );
    }
    context = { serviceNames: [serviceName], startedAt: context.startedAt };
  }

  const allTasks = store.getTasksForLinearSync();
  const tasks = allTasks.filter(
    (task) =>
      (serviceName === undefined || task.serviceName === serviceName) &&
      STATUS_NAMES.has(normalizeStatus(task.status)),
  );
  const slackLinks = new Map<string, string>();

  await Promise.all(
    tasks.map(async (task) => {
      if (!task.parentChannelId || !task.parentMessageTs) return;
      try {
        const response = await client.chat.getPermalink({
          channel: task.parentChannelId,
          message_ts: task.parentMessageTs,
        });
        if (response.permalink) slackLinks.set(task.id, response.permalink);
      } catch (error) {
        logger.error(error);
      }
    }),
  );

  const now = new Date();
  await client.chat.postMessage({
    channel: event.channel,
    text: buildStatusSummary(tasks, slackLinks, context, now),
    blocks: buildStatusSummaryBlocks(tasks, slackLinks, context, now),
    unfurl_links: false,
    unfurl_media: false,
  });
}
