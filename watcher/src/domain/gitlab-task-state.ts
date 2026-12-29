import type { TaskEvent } from "./task.ts";
import {
  conflictEvent,
  gitLabImplementationBudget,
  gitLabIntentEvent,
  gitLabObservationEvent,
  gitLabRecoveryFinishedEvent,
  gitLabRequirementEvent,
  gitLabVerificationEvent,
  observedIntent,
  parseGitLabReceipt,
  parseGitLabRequirement,
  type GitLabRequirement,
} from "./gitlab-reconciliation.ts";

type GitLabTaskState = { requirement: GitLabRequirement } & (
  | {
      state:
        | "awaiting-verification"
        | "implementation-budget-exhausted"
        | "awaiting-intent"
        | "reconciling"
        | "recovering"
        | "read-budget-exhausted";
    }
  | { state: "merge-confirmed"; confirmationEventId: number; head: string }
);

function latestGitLabEvidence(events: TaskEvent[]) {
  const requirement = events
    .filter((event) => event.type === gitLabRequirementEvent)
    .map((event) => parseGitLabRequirement(JSON.parse(event.body ?? "null")))
    .sort((a, b) => b.generation - a.generation)[0];
  if (!requirement) return undefined;

  const verification = events
    .filter((event) => event.type === gitLabVerificationEvent)
    .map((event) => parseGitLabReceipt(JSON.parse(event.body ?? "null")))
    .filter(
      (receipt) =>
        receipt.taskId === requirement.taskId &&
        receipt.generation === requirement.generation &&
        receipt.instance === requirement.instance &&
        receipt.projectId === requirement.projectId &&
        receipt.mrIid === requirement.mrIid,
    )
    .sort((a, b) => (b.attempt ?? 0) - (a.attempt ?? 0))[0];
  return { requirement, verification };
}

interface Conflict {
  slot: [number, number];
  files: string[];
  base: string;
  head: string;
}

export function conflicts(events: TaskEvent[], generation: number): Conflict[] {
  return events
    .filter((e) => e.type === conflictEvent)
    .map((e) => JSON.parse(e.body!) as Conflict)
    .filter((c) => c.slot[0] === generation);
}

export function patchSubmission(events: TaskEvent[], generation: number) {
  const conflict = conflicts(events, generation).at(-1);
  if (!conflict) return undefined;
  // A failed patch advances the branch lease, but the work copy still uses the published base.
  const receipt = latestGitLabEvidence(events)?.verification;
  const head =
    receipt?.generation === generation && (receipt.attempt ?? 0) > conflict.slot[1]
      ? receipt.head
      : conflict.head;
  return { base: conflict.base, head };
}

export function pendingGitLabRetry(events: TaskEvent[]) {
  const latest = latestGitLabEvidence(events);
  if (!latest) return undefined;
  const receipt = latest.verification;
  const { generation, instance } = latest.requirement;
  const retries = conflicts(events, generation);
  const conflict = retries.at(-1);
  if (conflict && conflict.slot[1] > (receipt?.attempt ?? 0)) {
    const attempt = conflict.slot[1];
    return {
      instance,
      generation,
      attempt,
      conflict,
      retryKey: JSON.stringify([generation, attempt + 1, conflict.head]),
    };
  }
  if (
    receipt?.verification !== "failed" ||
    !receipt.failure ||
    receipt.attempt === undefined ||
    receipt.generation === undefined ||
    receipt.attempt >= gitLabImplementationBudget + retries.length
  )
    return undefined;
  return {
    ...receipt,
    failure: receipt.failure,
    attempt: receipt.attempt,
    generation: receipt.generation,
    retryKey: JSON.stringify([receipt.generation, receipt.attempt + 1, receipt.verificationId]),
  };
}

export function deriveGitLabTaskState(events: TaskEvent[]): GitLabTaskState | undefined {
  const latest = latestGitLabEvidence(events);
  if (!latest) return undefined;
  const { requirement, verification } = latest;
  if (!verification) return { state: "awaiting-verification", requirement };
  if (verification.verification === "failed") {
    const attempt = verification.attempt;
    const priorConflicts = conflicts(events, requirement.generation).filter(
      (c) => c.slot[1] < (attempt ?? 0),
    );
    return {
      state:
        attempt !== undefined && attempt >= gitLabImplementationBudget + priorConflicts.length
          ? "implementation-budget-exhausted"
          : "awaiting-verification",
      requirement,
    };
  }

  const intent = events.find((event) => {
    if (event.type !== gitLabIntentEvent) return false;
    const candidate = parseGitLabReceipt(JSON.parse(event.body ?? "null"));
    return (
      candidate.verificationId === verification.verificationId &&
      candidate.generation === verification.generation &&
      candidate.taskId === verification.taskId &&
      candidate.instance === verification.instance &&
      candidate.projectId === verification.projectId &&
      candidate.mrIid === verification.mrIid
    );
  });
  if (!intent) return { state: "awaiting-intent", requirement };
  let state: "reconciling" | "recovering" | "read-budget-exhausted" = "reconciling";
  for (const event of events) {
    if (event.type !== gitLabObservationEvent) continue;
    const observation = observedIntent(event);
    if (observation.intentEventId !== intent.id) continue;
    if (observation.state === "confirmed" && observation.mergedHead === verification.head) {
      return {
        state: "merge-confirmed",
        requirement,
        confirmationEventId: event.id,
        head: verification.head,
      };
    }
    if (observation.state === "exhausted") state = "recovering";
  }
  if (
    events.some(
      (event) => event.type === gitLabRecoveryFinishedEvent && event.body === String(intent.id),
    )
  ) {
    state = "read-budget-exhausted";
  }
  return { state, requirement };
}
