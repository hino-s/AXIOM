import type { TaskEvent } from "./task.ts";
import {
  conflictEvent,
  conflictLimit,
  gitLabIntentEvent,
  gitLabLaunchRecoveredEvent,
  gitLabLaunchReservedEvent,
  gitLabObservationEvent,
  gitLabVerificationEvent,
  observedIntent,
  parseGitLabReceipt,
} from "./gitlab-reconciliation.ts";

// Consistency invariants of one GitLab-bound task's journal, checked after a fault-injection run
// (Experiment 08). They restate the guarantees of the existing reconciliation (the bindings that
// deriveGitLabTaskState relies on), in journal order; nothing here repairs state. Each violation
// names the rows that break it.

export interface InvariantViolation {
  invariant:
    | "single-merge"
    | "merged-head-verified"
    | "intent-head-verified"
    | "one-verdict-per-head"
    | "conflict-rework"
    | "launch-slot-unique";
  detail: string;
  eventIds: number[];
}

const parse = (body: string | undefined): unknown => {
  try {
    return JSON.parse(body ?? "null");
  } catch {
    return null;
  }
};

type Binding = {
  verificationId?: unknown;
  generation?: unknown;
  head?: unknown;
  instance?: unknown;
  projectId?: unknown;
  mrIid?: unknown;
  taskId?: unknown;
  target?: unknown;
};
const bindingKeys = [
  "verificationId",
  "generation",
  "head",
  "instance",
  "projectId",
  "mrIid",
  "taskId",
  "target",
] as const;
const sameBinding = (a: Binding, b: Binding) => bindingKeys.every((key) => a[key] === b[key]);

export function checkTaskInvariants(events: TaskEvent[]): InvariantViolation[] {
  const ordered = [...events].sort((a, b) => a.id - b.id);
  const violations: InvariantViolation[] = [];

  // One verdict per (generation, head): a head is verified once within a requirement generation.
  const verdicts = new Map<string, TaskEvent[]>();
  const passed: Array<{ id: number; binding: Binding }> = [];
  for (const event of ordered.filter((e) => e.type === gitLabVerificationEvent)) {
    const receipt = parseGitLabReceipt(parse(event.body));
    const key = `${receipt.generation}:${receipt.head}`;
    verdicts.set(key, [...(verdicts.get(key) ?? []), event]);
    if (receipt.verification === "passed") passed.push({ id: event.id, binding: receipt });
  }
  for (const [key, rows] of verdicts)
    if (rows.length > 1)
      violations.push({
        invariant: "one-verdict-per-head",
        detail: `generation:head ${key} has ${rows.length} verdicts`,
        eventIds: rows.map((e) => e.id),
      });

  // A merge intent follows a passed verdict with the same verification, generation, head and
  // MR binding.
  const intents = new Map<number, Binding>();
  const verifiedIntents = new Set<number>();
  for (const event of ordered.filter((e) => e.type === gitLabIntentEvent)) {
    const intent = (parse(event.body) ?? {}) as Binding;
    intents.set(event.id, intent);
    if (passed.some((v) => v.id < event.id && sameBinding(v.binding, intent)))
      verifiedIntents.add(event.id);
    else
      violations.push({
        invariant: "intent-head-verified",
        detail: `merge intent for ${String(intent.head)} without an earlier passed verdict for the same verification and binding`,
        eventIds: [event.id],
      });
  }

  // A confirmed merge refers to an earlier intent of this task and merged exactly its head.
  const confirmed = ordered
    .filter((e) => e.type === gitLabObservationEvent)
    .map((event) => ({ event, observation: observedIntent(event) }))
    .filter(({ observation }) => observation.state === "confirmed");
  if (confirmed.length > 1)
    violations.push({
      invariant: "single-merge",
      detail: `${confirmed.length} confirmed merges`,
      eventIds: confirmed.map(({ event }) => event.id),
    });
  for (const { event, observation } of confirmed) {
    if (observation.state !== "confirmed") continue;
    const intentEventId = (parse(event.body) as { intentEventId?: unknown } | null)?.intentEventId;
    const intent = typeof intentEventId === "number" ? intents.get(intentEventId) : undefined;
    if (
      !intent ||
      !verifiedIntents.has(intentEventId as number) ||
      (intentEventId as number) >= event.id ||
      intent.head !== observation.mergedHead
    )
      violations.push({
        invariant: "merged-head-verified",
        detail: `merged ${observation.mergedHead} is not the head of an earlier verified intent of this task (intent ${String(intentEventId)})`,
        eventIds: [event.id],
      });
  }

  // A launch slot [generation, attempt] is held after a reservation and released only by a
  // recorded recovery: reserving a held slot, or recovering a free one, is a violation.
  const returned = new Set<string>();
  const held = new Map<string, number>();
  for (const event of ordered) {
    if (event.type === gitLabLaunchReservedEvent) {
      const key = JSON.stringify(parse(event.body));
      if ((held.get(key) ?? 0) > 0)
        violations.push({
          invariant: "launch-slot-unique",
          detail: `slot ${key} reserved while still held`,
          eventIds: [event.id],
        });
      held.set(key, (held.get(key) ?? 0) + 1);
    } else if (event.type === conflictEvent) {
      const key = JSON.stringify((parse(event.body) as { slot?: unknown } | null)?.slot ?? null);
      if (!held.get(key) || returned.has(key) || returned.size >= conflictLimit)
        violations.push({
          invariant: "conflict-rework",
          detail: `起動枠 ${key} の競合差し戻しが未予約、重複、または上限超過です`,
          eventIds: [event.id],
        });
      returned.add(key);
    } else if (event.type === gitLabLaunchRecoveredEvent) {
      const key = JSON.stringify((parse(event.body) as { slot?: unknown } | null)?.slot ?? null);
      if ((held.get(key) ?? 0) === 0)
        violations.push({
          invariant: "launch-slot-unique",
          detail: `slot ${key} recovered while not held`,
          eventIds: [event.id],
        });
      else held.set(key, held.get(key)! - 1);
    }
  }
  return violations;
}
