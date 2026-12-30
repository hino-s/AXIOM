import { buildHelpMessage, buildHelpMessageBlocks } from "../views.ts";
import { resolveSlackDisplayName } from "../users.ts";
import type { MentionCommandContext } from "../mention-commands.ts";

export async function handleHelpCommand({
  event,
  client,
  logger,
  args,
  statusSummaryContext,
}: MentionCommandContext): Promise<void> {
  if (args.length > 0) return;
  const botName = await resolveSlackDisplayName(client, { id: event.botUserId }, logger);
  const [title, statusCommand, description, ...rest] = buildHelpMessage(botName).split("\n");
  if (statusSummaryContext?.serviceNames.length) {
    rest.unshift(
      statusCommand.replace(/status \[service\]`$/, "AXL-51`"),
      "  Look up one issue without typing status.",
      statusCommand.replace(/\[service\]`$/, "AXL-51 AXL-52`"),
      "  Compare 2 or 3 issue IDs separated by spaces.",
    );
  }
  const text = [
    title,
    statusCommand,
    description,
    statusCommand.replace(/\[service\]`$/, "<issue>`"),
    "  Show one tracked task by its issue ID (e.g. AXL-51), including finished ones: its status, time in that status, and Slack, Linear, and PR links.",
    ...rest,
  ].join("\n");
  const blocks = buildHelpMessageBlocks(botName);
  blocks[0].text.text = text;

  await client.chat.postMessage({
    channel: event.channel,
    ...(event.threadTs !== undefined ? { thread_ts: event.threadTs } : {}),
    text,
    blocks,
  });
}
