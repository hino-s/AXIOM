import type { PullRequest } from "../../domain/github.ts";
import { isGitLabSha } from "../../domain/gitlab-reconciliation.ts";
import type { Task } from "../../domain/task.ts";
import type { WatcherEvent } from "../../domain/watcher-event.ts";
import { EVENT_LABELS } from "./help.ts";
import { escapeSlack, escapeSlackLinkLabel, isPresent, truncate } from "../view-formatting.ts";

const MAX_THREAD_BODY_LENGTH = 2_500;
const MAX_ERROR_LENGTH = 180;
const AGENT_FAILURE_PREFIX =
  /^agent exited: \{%RuntimeError\{message: "Agent run failed for issue_id=\S+ issue_identifier=\S+: /;
const MAX_FIELD_LENGTH = 2_000;
type MrkdwnText = { type: "mrkdwn"; text: string };
export interface SectionBlock extends Record<string, unknown> {
  type: "section";
  text?: MrkdwnText;
  fields?: MrkdwnText[];
}

export function parentEventLabel(event: WatcherEvent): string {
  const label = EVENT_LABELS[event.type];
  return event.type === "retrying" && event.attempt ? `${label} (attempt ${event.attempt})` : label;
}

export function buildTextSection(text: string): SectionBlock {
  return { type: "section", text: { type: "mrkdwn", text } };
}

export function buildFieldSections(...groups: string[][]): SectionBlock[] {
  return groups
    .filter((fields) => fields.length > 0)
    .map((fields) =>
      fields.length === 1
        ? buildTextSection(fields[0])
        : {
            type: "section",
            fields: fields.map((text) => ({ type: "mrkdwn", text })),
          },
    );
}

export function formatError(error: string): string {
  return escapeSlack(truncate(unwrapAgentFailure(error), MAX_ERROR_LENGTH));
}

function unwrapAgentFailure(error: string): string {
  const prefix = error.match(AGENT_FAILURE_PREFIX);
  if (!prefix) return error;

  const rest = error.slice(prefix[0].length);
  const stackStart = rest.lastIndexOf('"}, [');
  const reason = stackStart === -1 ? rest : rest.slice(0, stackStart);
  const unescaped = reason.replace(/\\(["\\])/g, "$1");
  return unescaped.trim() ? `agent exited: ${unescaped}` : error;
}

export function formatAssignees(assignees: readonly string[]): string {
  const label = "*Assignees*\n";
  const availableLength = MAX_FIELD_LENGTH - label.length;
  const targets: string[] = [];
  let length = 0;

  for (const mention of assignees) {
    const addedLength = mention.length + (targets.length > 0 ? 1 : 0);
    if (length + addedLength > availableLength) break;
    targets.push(mention);
    length += addedLength;
  }

  return `${label}${targets.join(" ")}`;
}

export function formatNonNotifyingAssignee(mention: string): string {
  return mention
    .replace(/^<@([A-Z0-9]+)>$/i, "@$1")
    .replace(/^<!subteam\^([A-Z0-9]+)(?:\|[^>]+)?>$/i, "@$1");
}

export function compactEventDetails(event: WatcherEvent, includeAttempt = true): string[] {
  return [
    includeAttempt && event.attempt ? `Attempt: ${event.attempt}` : null,
    event.error ? `Error: ${formatError(event.error)}` : null,
  ].filter(isPresent);
}

export function truncateThreadBody(body: string): string {
  return body.length <= MAX_THREAD_BODY_LENGTH
    ? body
    : `${body.slice(0, MAX_THREAD_BODY_LENGTH - 1)}…`;
}

export function formatParentPullRequestField(pullRequest: PullRequest): string {
  const title = pullRequest.title?.trim() || "View pull request";
  return `*${pullRequestLabel(pullRequest)}*\n<${pullRequest.url}|${escapeSlackLinkLabel(title)}>`;
}

export function dashboardProofUrl(
  base: string | undefined,
  identifier: string,
): string | undefined {
  if (!base || !/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/.test(identifier)) return undefined;
  const root = base.replace(/\/+$/, "");
  if (!/^https?:\/\/[^/]/.test(root) || /[\s<>|#?]/.test(root)) return undefined;
  return `${root}/#ev-${identifier}`;
}

export interface VerificationFact {
  passed: boolean;
  head: string;
  attempt?: number;
  reason?: string;
}

export interface MergeRequestFact {
  iid: number;
  url?: string;
  head?: string;
  verification?: VerificationFact;
  durationMs?: number;
  mergedHead?: string;
  proofUrl?: string;
}

export function firstNonEmptyLine(value: string): string | undefined {
  for (const line of value.split("\n")) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function formatVerificationReason(line: string): string {
  const text = line.length > 80 ? `${line.slice(0, 80)}…` : line;
  const plain = text
    .replaceAll("`", "'")
    .replaceAll("*", "＊")
    .replaceAll("_", "＿")
    .replaceAll("~", "～");
  return escapeSlack(plain);
}

export function formatMergeRequestField(mergeRequest: MergeRequestFact): string {
  const { iid, head, verification, durationMs, mergedHead, url, proofUrl } = mergeRequest;
  if (!Number.isInteger(iid) || iid <= 0) {
    throw new RangeError("Merge request iid must be a positive integer");
  }
  const lines = [`*MR !${iid}*`];
  if (isGitLabSha(head)) lines.push(`head \`${head.slice(0, 12)}\``);
  const attempt = verification?.attempt;
  if (
    typeof verification?.passed === "boolean" &&
    isGitLabSha(verification.head) &&
    (attempt === undefined || (Number.isInteger(attempt) && attempt > 0))
  ) {
    const verdict = verification.passed ? "合格" : "不合格";
    const prefix = attempt === undefined ? "" : `${attempt} 回目、`;
    lines.push(`検証: ${verdict}（${prefix}\`${verification.head.slice(0, 12)}\`）`);
    if (!verification.passed && typeof verification.reason === "string") {
      const reason = firstNonEmptyLine(verification.reason);
      if (reason) lines.push(`理由: ${formatVerificationReason(reason)}`);
    }
  }
  if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0) {
    const duration = durationMs < 30_000 ? "1 分未満" : `${Math.round(durationMs / 60_000)} 分`;
    lines.push(`所要: ${duration}`);
  }
  if (isGitLabSha(mergedHead)) {
    lines.push(`マージ: 確認済み（\`${mergedHead.slice(0, 12)}\`）`);
  }
  if (url && /^https?:\/\/[^\s<>|]+$/.test(url)) lines.push(`<${url}|Open merge request>`);
  if (proofUrl && /^https?:\/\/[^\s<>|]*$/.test(proofUrl)) lines.push(`<${proofUrl}|完了の証拠>`);
  return lines.join("\n");
}

function pullRequestLabel(pullRequest: PullRequest): string {
  const number = pullRequest.number ?? pullRequestNumberFromUrl(pullRequest.url);
  return `PR${number ? `#${number}` : ""}`;
}

function pullRequestNumberFromUrl(url: string): string | undefined {
  return url.match(/\/pull\/(\d+)(?:$|[/?#])/)?.[1];
}

export function notificationLabels(assignees: string[] = []): string[] {
  return [assignees.length > 0 ? `Assignees: ${assignees.join(" ")}` : undefined].filter(isPresent);
}

export function isWatcherErrorTask(task: Task): boolean {
  return (
    task.issueIdentifier.startsWith("watcher:") ||
    task.status.trim().toLowerCase() === "unavailable"
  );
}
