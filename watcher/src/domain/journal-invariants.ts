import type { TaskEvent } from "./task.ts";
import {
  gitLabIntentEvent,
  gitLabLaunchRecoveredEvent,
  gitLabLaunchReservedEvent,
  gitLabObservationEvent,
  gitLabVerificationEvent,
  observedIntent,
  parseGitLabReceipt,
} from "./gitlab-reconciliation.ts";

// Consistency invariants of one GitLab-bound task's journal, checked after a fault-injection run
// (Experiment 08). They restate the guarantees of the existing reconciliation; nothing here
// repairs state. Each violation names the rows that break it.

export interface InvariantViolation {
  invariant:
    | "single-merge"
    | "merged-head-verified"
    | "intent-head-verified"
    | "one-verdict-per-head"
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

export function checkTaskInvariants(events: TaskEvent[]): InvariantViolation[] {
  const ordered = [...events].sort((a, b) => a.id - b.id);
  const violations: InvariantViolation[] = [];
  const verdicts = new Map<string, TaskEvent[]>();
  const passedHeads = new Set<string>();
  for (const event of ordered.filter((e) => e.type === gitLabVerificationEvent)) {
    const receipt = parseGitLabReceipt(parse(event.body));
    verdicts.set(receipt.head, [...(verdicts.get(receipt.head) ?? []), event]);
    if (receipt.verification === "passed") passedHeads.add(receipt.head);
  }
  for (const [head, rows] of verdicts)
    if (rows.length > 1)
      violations.push({
        invariant: "one-verdict-per-head",
        detail: `head ${head} has ${rows.length} verdicts`,
        eventIds: rows.map((e) => e.id),
      });

  for (const event of ordered.filter((e) => e.type === gitLabIntentEvent)) {
    const head = (parse(event.body) as { head?: string } | null)?.head;
    if (!head || !passedHeads.has(head))
      violations.push({
        invariant: "intent-head-verified",
        detail: `merge intent for ${head ?? "?"} without a passed verdict for that head`,
        eventIds: [event.id],
      });
  }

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
  for (const { event, observation } of confirmed)
    if (observation.state === "confirmed" && !passedHeads.has(observation.mergedHead))
      violations.push({
        invariant: "merged-head-verified",
        detail: `merged ${observation.mergedHead} has no passed verdict`,
        eventIds: [event.id],
      });

  // A launch slot [generation, attempt] is reserved once, and again only after a recorded recovery.
  const reservations = new Map<string, TaskEvent[]>();
  const recoveries = new Map<string, number>();
  for (const event of ordered) {
    if (event.type === gitLabLaunchReservedEvent) {
      const key = JSON.stringify(parse(event.body));
      reservations.set(key, [...(reservations.get(key) ?? []), event]);
    } else if (event.type === gitLabLaunchRecoveredEvent) {
      const key = JSON.stringify((parse(event.body) as { slot?: unknown } | null)?.slot ?? null);
      recoveries.set(key, (recoveries.get(key) ?? 0) + 1);
    }
  }
  for (const [slot, rows] of reservations)
    if (rows.length > 1 + (recoveries.get(slot) ?? 0))
      violations.push({
        invariant: "launch-slot-unique",
        detail: `slot ${slot} reserved ${rows.length} times with ${recoveries.get(slot) ?? 0} recoveries`,
        eventIds: rows.map((e) => e.id),
      });
  return violations;
}
