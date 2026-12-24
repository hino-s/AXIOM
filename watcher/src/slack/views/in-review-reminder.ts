import { escapeSlack, escapeSlackLinkLabel } from "../view-formatting.ts";

export interface InReviewReminderEntry {
  issueIdentifier: string;
  title: string;
  assignees: string[];
  threadLink?: string;
}

export function buildInReviewReminder(
  entries: InReviewReminderEntry[],
  status: string,
  afterDays: number,
): string {
  const linesByAssignee = new Map<string, string[]>();
  const unassigned: string[] = [];
  const sorted = entries.toSorted((left, right) =>
    compareIssueIdentifiers(left.issueIdentifier, right.issueIdentifier),
  );
  for (const entry of sorted) {
    const line = `  ◦ ${taskLink(entry)}`;
    if (entry.assignees.length === 0) unassigned.push(line);
    for (const assignee of entry.assignees) {
      const group = linesByAssignee.get(assignee) ?? [];
      group.push(line);
      linesByAssignee.set(assignee, group);
    }
  }
  const lines = [...linesByAssignee].flatMap(([assignee, group]) => [`• ${assignee}`, ...group]);
  if (unassigned.length > 0) lines.push("• Unassigned", ...unassigned);
  return [`*Tasks in ${escapeSlack(status)} for ${afterDays}+ days*`, ...lines].join("\n");
}

function compareIssueIdentifiers(left: string, right: string): number {
  if (left === right) return 0;
  const pattern = /^(.+)-(\d+)$/s;
  const leftMatch = pattern.exec(left);
  const rightMatch = pattern.exec(right);
  if (!leftMatch && !rightMatch) return left < right ? -1 : 1;
  if (!leftMatch) return 1;
  if (!rightMatch) return -1;

  const [, leftKey, leftNumber] = leftMatch;
  const [, rightKey, rightNumber] = rightMatch;
  if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
  return Number(BigInt(leftNumber) - BigInt(rightNumber));
}

function taskLink({ issueIdentifier, title, threadLink }: InReviewReminderEntry): string {
  const label = `${issueIdentifier}: ${title}`;
  return threadLink ? `<${threadLink}|${escapeSlackLinkLabel(label)}>` : escapeSlack(label);
}
