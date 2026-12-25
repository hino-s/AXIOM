import { buildHelpMessage, buildHelpMessageBlocks } from "../views.ts";
import { resolveSlackDisplayName } from "../users.ts";
import type { MentionCommandContext } from "../mention-commands.ts";

export async function handleHelpCommand({
  event,
  client,
  logger,
  args,
}: MentionCommandContext): Promise<void> {
  if (args.length > 0) return;
  const botName = await resolveSlackDisplayName(client, { id: event.botUserId }, logger);
  const [title, statusCommand, description, ...rest] = buildHelpMessage(botName).split("\n");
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
