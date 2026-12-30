import { normalizeStatus } from "../../domain/status.ts";
import type { Task } from "../../domain/task.ts";
import { postSlackOperationError } from "../errors.ts";
import { escapeSlack } from "../view-formatting.ts";
import { buildStatusSummary, buildStatusSummaryBlocks, STATUS_SUMMARY_STATUSES } from "../views.ts";
import type { MentionCommandContext } from "../mention-commands.ts";

const STATUS_NAMES = new Set(STATUS_SUMMARY_STATUSES.map(normalizeStatus));
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export async function handleStatusCommand(command: MentionCommandContext): Promise<void> {
  const { event, client, store, args, statusSummaryContext } = command;
  const [argument] = args;
  let context = statusSummaryContext;
  if (args.length === 1 && context?.serviceNames.includes(argument)) {
    context = { serviceNames: [argument], startedAt: context.startedAt };
  } else if (context && isIssueLookup(args, context.serviceNames)) {
    const identifiers = [...new Set(args.map((arg) => arg.toUpperCase()))];
    const { serviceNames } = context;
    const services = args.length === 1 ? serviceNames : [...new Set(serviceNames)];
    const groups = identifiers.map((identifier) => {
      const tasks = services
        .map((name) => store.getTask(`${name}:${identifier}`))
        .filter((task) => task !== undefined);
      return { identifier, tasks };
    });
    const [first] = groups;
    if (args.length === 1 && first.tasks.length === 0) {
      return postSlackOperationError(client, event, `No tracked task for ${first.identifier}.`);
    }

    const matches = groups.flatMap((group) => group.tasks);
    const slackLinks = await getSlackLinks(command, matches);
    const durations = statusDurationSuffixes(groups, Date.now());
    const sections = groups.map(({ identifier, tasks }) => {
      if (tasks.length === 0) return `No tracked task for ${identifier}.`;
      return tasks
        .map((task) => issueText(task, slackLinks.get(task.id), durations.get(task) ?? ""))
        .join("\n");
    });
    await client.chat.postMessage({
      channel: event.channel,
      ...(event.threadTs ? { thread_ts: event.threadTs } : {}),
      text: sections.join("\n\n"),
      blocks: sections.map((text) => ({ type: "section", text: { type: "mrkdwn", text } })),
      unfurl_links: false,
      unfurl_media: false,
    });
    return;
  } else if (args.length > 0) {
    const issueUsage = context ? " or `status <issue>`" : "";
    const names = context?.serviceNames.map((name) => `\`${name}\``).join(", ");
    const services = names ? `. Services: ${names}` : "";
    return postSlackOperationError(
      client,
      event,
      `Usage: ${event.botMention} \`status [service]\`${issueUsage}${services}`,
    );
  }

  const allTasks = store.getTasksForLinearSync();
  const tasks = allTasks.filter(
    (task) =>
      (argument === undefined || task.serviceName === argument) &&
      STATUS_NAMES.has(normalizeStatus(task.status)),
  );
  const slackLinks = await getSlackLinks(command, tasks);
  const now = new Date();
  await client.chat.postMessage({
    channel: event.channel,
    text: buildStatusSummary(tasks, slackLinks, context, now),
    blocks: buildStatusSummaryBlocks(tasks, slackLinks, context, now),
    unfurl_links: false,
    unfurl_media: false,
  });
}

function isIssueLookup(args: string[], serviceNames: string[]): boolean {
  if (args.length < 1 || args.length > 3) return false;
  const issuePattern = /^[A-Za-z][A-Za-z0-9]*-[0-9]+$/;
  return args.every((arg) => issuePattern.test(arg) && !serviceNames.includes(arg));
}

async function getSlackLinks({ client, logger }: MentionCommandContext, tasks: Task[]) {
  const slackLinks = new Map<string, string>();
  await Promise.all(
    tasks.map(async (task) => {
      if (!task.parentChannelId || !task.parentMessageTs) return;
      try {
        const { permalink } = await client.chat.getPermalink({
          channel: task.parentChannelId,
          message_ts: task.parentMessageTs,
        });
        if (typeof permalink === "string" && permalink) slackLinks.set(task.id, permalink);
      } catch (error) {
        logger.error(error);
      }
    }),
  );
  return slackLinks;
}

function issueText(task: Task, slackUrl: string | undefined, duration: string): string {
  const label = escapeSlack(`[${task.serviceName}] ${task.issueIdentifier}: ${task.title}`);
  const links: string[] = [];
  if (slackUrl) links.push(`<${slackUrl}|Slack>`);
  if (task.linkUrl) links.push(`<${task.linkUrl}|Linear>`);
  if (task.pullRequest) {
    const { url, number } = task.pullRequest;
    const prNumber = number ?? url.match(/\/pull\/(\d+)(?:$|[/?#])/)?.[1];
    links.push(`<${url}|PR${prNumber ? `#${prNumber}` : ""}>`);
  }
  const linkLine = links.length > 0 ? `\n  ${links.join(" | ")}` : "";
  return `• ${label}\n  状態: ${escapeSlack(task.status)}${duration}${linkLine}`;
}

function statusDurationSuffixes(groups: { tasks: Task[] }[], now: number): Map<Task, string> {
  const changes: { task: Task; changedAt: number }[] = [];
  let validIssues = 0;
  let latest = -Infinity;
  for (const { tasks } of groups) {
    let hasChange = false;
    for (const task of tasks) {
      if (typeof task.statusChangedAt !== "string") continue;
      const changedAt = Date.parse(task.statusChangedAt);
      if (!Number.isFinite(changedAt) || changedAt > now) continue;
      changes.push({ task, changedAt });
      latest = Math.max(latest, changedAt);
      hasChange = true;
    }
    if (hasChange) validIssues++;
  }

  const suffixes = new Map<Task, string>();
  for (const { task, changedAt } of changes) {
    const marker = validIssues >= 2 && changedAt === latest ? " 【最新】" : "";
    suffixes.set(task, statusDurationSuffix(now - changedAt) + marker);
  }
  return suffixes;
}

function statusDurationSuffix(elapsed: number): string {
  let duration: string;
  if (elapsed < MINUTE_MS) duration = "1 分未満";
  else if (elapsed < HOUR_MS) duration = `${Math.floor(elapsed / MINUTE_MS)} 分`;
  else if (elapsed < DAY_MS) duration = `${Math.floor(elapsed / HOUR_MS)} 時間`;
  else duration = `${Math.floor(elapsed / DAY_MS)} 日`;
  return `（この状態で ${duration}）`;
}
