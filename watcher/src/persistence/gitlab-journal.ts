import { gitLabLaunchHolderEvent, type LaunchHolder } from "../domain/gitlab-launch-holder.ts";
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import {
  conflictEvent,
  gitLabImplementationBudget,
  gitLabIntentEvent,
  gitLabLinearMirroredEvent,
  gitLabLaunchBaseEvent,
  gitLabLaunchReservedEvent,
  gitLabLaunchRecoveredEvent,
  gitLabObservationEvent,
  gitLabRecoveryAttemptEvent,
  gitLabRecoveryFinishedEvent,
  gitLabRequirementEvent,
  gitLabRetryReservedEvent,
  gitLabVerificationEvent,
  parseGitLabRequirement,
  type GitLabReceipt,
  type GitLabRequirement,
} from "../domain/gitlab-reconciliation.ts";
import {
  conflicts,
  deriveGitLabTaskState,
  pendingGitLabRetry,
} from "../domain/gitlab-task-state.ts";
import type { TaskEvent } from "../domain/task.ts";
import type { WatcherDatabase } from "./database.ts";
import { services, taskEvents, tasks } from "./schema.ts";
import { insertTaskEvent } from "./store-helpers.ts";

export function recordGitLabReceipt(db: WatcherDatabase, receipt: GitLabReceipt): void {
  const { intentId, ...verification } = receipt;
  const scope = [receipt.instance, receipt.projectId];
  db.transaction(
    (tx) => {
      const mrKey = JSON.stringify([receipt.instance, receipt.projectId, receipt.mrIid]);
      const binding = tx
        .select({ body: taskEvents.body })
        .from(taskEvents)
        .where(and(eq(taskEvents.type, gitLabRequirementEvent), jsonEquals("mrKey", mrKey)))
        .get();
      if (binding || receipt.generation !== undefined) {
        if (!binding) throw new Error("GitLab receipt has no registered requirement");
        const requirement = parseGitLabRequirement(JSON.parse(binding.body ?? "null"));
        if (
          receipt.taskId !== requirement.taskId ||
          receipt.generation !== requirement.generation ||
          receipt.policyVersion !== requirement.policyVersion ||
          receipt.target !== requirement.target
        ) {
          throw new Error("GitLab receipt does not match the registered requirement");
        }
        const events = getGitLabTaskEvents(tx, receipt.taskId);
        const retries = conflicts(events, requirement.generation);
        if (
          receipt.attempt !== undefined &&
          (receipt.attempt > gitLabImplementationBudget + retries.length ||
            retries.some((c) => c.slot[1] === receipt.attempt || c.head === receipt.head))
        )
          throw new Error("Invalid GitLab implementation attempt");
        const conflictingAttempt = tx
          .select({ id: taskEvents.id })
          .from(taskEvents)
          .where(
            and(
              eq(taskEvents.type, gitLabVerificationEvent),
              eq(taskEvents.taskId, receipt.taskId),
              jsonEquals("generation", receipt.generation),
              sql`(${jsonEquals("attempt", receipt.attempt)} OR ${jsonEquals("head", receipt.head)})`,
              sql`NOT ${jsonEquals("verificationId", receipt.verificationId)}`,
            ),
          )
          .get();
        if (conflictingAttempt) throw new Error("GitLab implementation attempt is already bound");
        const reusedHead = tx
          .select({ id: taskEvents.id })
          .from(taskEvents)
          .where(
            and(
              eq(taskEvents.type, gitLabVerificationEvent),
              jsonEquals("instance", receipt.instance),
              jsonEquals("projectId", receipt.projectId),
              jsonEquals("head", receipt.head),
              sql`(${taskEvents.taskId} != ${receipt.taskId} OR coalesce(json_extract(${taskEvents.body}, '$.generation'), 0) != ${receipt.generation})`,
            ),
          )
          .get();
        if (reusedHead) throw new Error("GitLab verification head belongs to a prior requirement");
        if (intentId !== undefined) {
          const otherIntent = tx
            .select({ id: taskEvents.id })
            .from(taskEvents)
            .where(
              and(
                eq(taskEvents.type, gitLabIntentEvent),
                eq(taskEvents.taskId, receipt.taskId),
                jsonEquals("generation", receipt.generation),
                jsonEquals("attempt", receipt.attempt),
                sql`NOT ${jsonEquals("intentId", intentId)}`,
              ),
            )
            .get();
          if (otherIntent) throw new Error("GitLab implementation attempt already has an intent");
        }
      }
      function append(type: string, externalId: string, payload: GitLabReceipt) {
        const key = JSON.stringify([...scope, externalId]);
        const body = JSON.stringify({ key, ...payload });
        const existing = tx
          .select({ taskId: taskEvents.taskId, body: taskEvents.body })
          .from(taskEvents)
          .where(
            and(eq(taskEvents.type, type), sql`json_extract(${taskEvents.body}, '$.key') = ${key}`),
          )
          .get();
        if (existing) {
          if (existing.taskId !== receipt.taskId || existing.body !== body) {
            throw new Error("Conflicting GitLab receipt identity");
          }
          return;
        }
        insertTaskEvent(tx, { taskId: receipt.taskId, type, actor: "verifier", body });
      }
      append(gitLabVerificationEvent, receipt.verificationId, verification);
      if (intentId !== undefined) append(gitLabIntentEvent, intentId, receipt);
    },
    { behavior: "immediate" },
  );
}

function jsonEquals(field: string, value: string | number) {
  return sql`json_extract(${taskEvents.body}, ${`$.${field}`}) = ${value}`;
}

export function recordGitLabRequirement(db: WatcherDatabase, requirement: GitLabRequirement): void {
  const mrKey = JSON.stringify([requirement.instance, requirement.projectId, requirement.mrIid]);
  const body = JSON.stringify({ mrKey, ...requirement });
  db.transaction(
    (tx) => {
      const existing = tx
        .select({ body: taskEvents.body })
        .from(taskEvents)
        .where(
          and(
            eq(taskEvents.type, gitLabRequirementEvent),
            sql`(${jsonEquals("mrKey", mrKey)} OR (${eq(taskEvents.taskId, requirement.taskId)} AND ${jsonEquals("generation", requirement.generation)}))`,
          ),
        )
        .all();
      if (existing.some((event) => event.body !== body))
        throw new Error("Conflicting GitLab requirement binding");
      if (existing.length === 0) {
        const priorVerification = tx
          .select({ id: taskEvents.id })
          .from(taskEvents)
          .where(
            and(
              eq(taskEvents.type, gitLabVerificationEvent),
              jsonEquals("instance", requirement.instance),
              jsonEquals("projectId", requirement.projectId),
              jsonEquals("mrIid", requirement.mrIid),
            ),
          )
          .get();
        if (priorVerification)
          throw new Error("GitLab requirement must be registered before verification");
        insertTaskEvent(tx, {
          taskId: requirement.taskId,
          type: gitLabRequirementEvent,
          actor: "verifier",
          body,
        });
      }
    },
    { behavior: "immediate" },
  );
}

export function availableLaunch(events: TaskEvent[]) {
  const state = deriveGitLabTaskState(events);
  if (state?.state !== "awaiting-verification") return undefined;
  const { generation } = state.requirement;
  const used = (attempt: number) =>
    events.some(
      (event) =>
        event.type === gitLabLaunchReservedEvent &&
        event.body === JSON.stringify([generation, attempt]),
    );
  // A slot stays held until its reservation is released by a recorded host-crash recovery.
  const held = (attempt: number) =>
    countSlotEvents(events, gitLabLaunchReservedEvent, generation, attempt) >
    countSlotEvents(events, gitLabLaunchRecoveredEvent, generation, attempt);
  const retry = pendingGitLabRetry(events);
  let attempt = 1;
  if (retry) {
    if (
      !used(retry.attempt) ||
      !events.some(
        (event) => event.type === gitLabRetryReservedEvent && event.body === retry.retryKey,
      )
    )
      return undefined;
    attempt = retry.attempt + 1;
  } else if (
    events.some(
      (event) =>
        event.type === gitLabVerificationEvent && jsonReceiptGeneration(event.body) === generation,
    )
  )
    return undefined;
  if (held(attempt)) return undefined;
  return { generation, attempt, requirement: state.requirement };
}

export function reserveGitLabLaunch(
  db: WatcherDatabase,
  taskId: string,
  holder?: Omit<LaunchHolder, "slot">,
  base?: { generation: number; targetHead: string },
): number | undefined {
  return db.transaction(
    (tx) => {
      const current = availableLaunch(getGitLabTaskEvents(tx, taskId));
      if (!current) return undefined;
      const { generation, attempt } = current;
      const launch = insertTaskEvent(tx, {
        taskId,
        type: gitLabLaunchReservedEvent,
        actor: "symphony",
        body: JSON.stringify([generation, attempt]),
      });
      if (base?.generation === generation && /^[0-9a-f]{40}$/.test(base.targetHead))
        insertTaskEvent(tx, {
          taskId,
          type: gitLabLaunchBaseEvent,
          actor: "symphony",
          body: JSON.stringify({ launchEventId: launch.id, targetHead: base.targetHead }),
        });
      if (holder)
        insertTaskEvent(tx, {
          taskId,
          type: gitLabLaunchHolderEvent,
          actor: "symphony",
          body: JSON.stringify({
            ...holder,
            slot: [generation, attempt],
            launchEventId: launch.id,
          }),
        });
      return attempt;
    },
    { behavior: "immediate" },
  );
}

function countSlotEvents(events: TaskEvent[], type: string, generation: number, attempt: number) {
  const slot = JSON.stringify([generation, attempt]);
  return events.filter((event) => {
    if (event.type !== type) return false;
    if (type === gitLabLaunchReservedEvent) return event.body === slot;
    return (
      JSON.stringify((JSON.parse(event.body ?? "null") as { slot?: unknown } | null)?.slot) === slot
    );
  }).length;
}

export interface GitLabLaunchRecoveryEvidence {
  /**
   * Why the reservation's holder cannot be alive: the host rebooted after the reservation, or the
   * operator stopped Symphony and observed no process left in the ticket workspace.
   */
  holder:
    | { proof: "rebooted"; bootId: string; bootStartedAt: Date }
    | { proof: "stopped"; observedAt: Date; detail: string }
    /** The recorded holder run was superseded or its Symphony process exited (gitlab-launch-holder.ts). */
    | { proof: "superseded"; observedAt: Date; detail: string };
  /** Head of the task's merge request and of its target branch, read from GitLab just now. */
  mergeRequestHead: string;
  targetHead: string;
}

export type GitLabLaunchRecovery =
  | { recovered: true; slot: [number, number]; eventId: number }
  | { recovered: false; reason: string };

/** Automatic ("superseded") launch-slot releases allowed per [generation, attempt]. */
export const maxAutomaticLaunchRecoveries = 2;

/**
 * Releases the current launch slot of a GitLab-bound task whose holder died (host crash, or a
 * launch that failed after Symphony was stopped) so Symphony can resume the same implementation
 * attempt from its workspace. Requires proof the holder is gone (a reboot after the reservation,
 * or an operator observation that Symphony is stopped), no verification verdict and no submitted
 * candidate; each reservation is released at most once. Anything else is refused: a submitted
 * candidate belongs to verification, not to a second run of the attempt.
 */
export function recoverGitLabLaunch(
  db: WatcherDatabase,
  taskId: string,
  evidence: GitLabLaunchRecoveryEvidence,
): GitLabLaunchRecovery {
  return db.transaction(
    (tx) => {
      const events = getGitLabTaskEvents(tx, taskId);
      const state = deriveGitLabTaskState(events);
      if (state?.state !== "awaiting-verification")
        return { recovered: false, reason: `task state is ${state?.state ?? "unbound"}` };
      const { generation } = state.requirement;
      const launch = events.findLast(
        (event) =>
          event.type === gitLabLaunchReservedEvent &&
          (JSON.parse(event.body ?? "null") as [number, number] | null)?.[0] === generation,
      );
      if (!launch) return { recovered: false, reason: "no launch reservation" };
      const attempt = (JSON.parse(launch.body ?? "null") as [number, number])[1];
      if (
        countSlotEvents(events, gitLabLaunchReservedEvent, generation, attempt) <=
        countSlotEvents(events, gitLabLaunchRecoveredEvent, generation, attempt)
      )
        return { recovered: false, reason: "reservation already released" };
      const verified = events.some((event) => {
        if (event.type !== gitLabVerificationEvent) return false;
        const receipt = JSON.parse(event.body ?? "null") as GitLabReceipt | null;
        return receipt?.generation === generation && receipt?.attempt === attempt;
      });
      if (verified) return { recovered: false, reason: "attempt already has a verdict" };
      const reservedAt = new Date(launch.createdAt);
      const { holder } = evidence;
      // Automatic releases (a later run found the holder ended) are bounded per attempt: a run that
      // keeps ending without a hand-off would otherwise be relaunched forever without consuming the
      // retry budget. Reboot and operator proofs are not part of this budget.
      if (holder.proof === "superseded") {
        const automatic = events.filter((event) => {
          if (event.type !== gitLabLaunchRecoveredEvent) return false;
          const body = JSON.parse(event.body ?? "null") as {
            slot?: [number, number];
            holder?: { proof?: string };
          } | null;
          return (
            body?.holder?.proof === "superseded" &&
            body.slot?.[0] === generation &&
            body.slot?.[1] === attempt
          );
        }).length;
        if (automatic >= maxAutomaticLaunchRecoveries)
          return {
            recovered: false,
            reason: "automatic recovery budget of this attempt is exhausted",
          };
      }
      if (holder.proof === "rebooted" && !(reservedAt.getTime() < holder.bootStartedAt.getTime()))
        return { recovered: false, reason: "reservation was made in the current boot" };
      if (
        holder.proof !== "rebooted" &&
        (!(reservedAt.getTime() < holder.observedAt.getTime()) || !holder.detail.trim())
      )
        return { recovered: false, reason: "the holder was not observed stopped" };
      if (
        !/^[0-9a-f]{40}$/.test(evidence.mergeRequestHead) ||
        !/^[0-9a-f]{40}$/.test(evidence.targetHead)
      )
        return { recovered: false, reason: "GitLab heads are not observed" };
      if (evidence.mergeRequestHead !== evidence.targetHead) {
        const base = tx
          .select({ targetHead: sql<unknown>`json_extract(${taskEvents.body}, '$.targetHead')` })
          .from(taskEvents)
          .where(
            and(
              eq(taskEvents.taskId, taskId),
              eq(taskEvents.type, gitLabLaunchBaseEvent),
              gt(taskEvents.id, launch.id),
              jsonEquals("launchEventId", launch.id),
            ),
          )
          .orderBy(asc(taskEvents.id))
          .limit(1)
          .get();
        if (base?.targetHead !== evidence.mergeRequestHead)
          return { recovered: false, reason: "a candidate was submitted; verify it instead" };
      }
      const event = insertTaskEvent(tx, {
        taskId,
        type: gitLabLaunchRecoveredEvent,
        actor: holder.proof === "superseded" ? "symphony" : "operator",
        body: JSON.stringify({
          slot: [generation, attempt],
          launchEventId: launch.id,
          reservedAt: reservedAt.toISOString(),
          holder:
            holder.proof === "rebooted"
              ? { ...holder, bootStartedAt: holder.bootStartedAt.toISOString() }
              : { ...holder, observedAt: holder.observedAt.toISOString() },
          mergeRequestHead: evidence.mergeRequestHead,
          targetHead: evidence.targetHead,
        }),
      });
      return { recovered: true, slot: [generation, attempt], eventId: event.id };
    },
    { behavior: "immediate" },
  );
}

function jsonReceiptGeneration(body: string | undefined): number | undefined {
  return (JSON.parse(body ?? "null") as GitLabReceipt | null)?.generation;
}

export function gitLabLaunchIsCurrent(
  db: WatcherDatabase,
  requirement: GitLabRequirement,
  attempt: number,
  head?: string,
): boolean {
  const events = getGitLabTaskEvents(db, requirement.taskId);
  const state = deriveGitLabTaskState(events);
  if (!state || state.state === "merge-confirmed") return false;
  const active = state.requirement;
  if (
    active.generation !== requirement.generation ||
    active.instance !== requirement.instance ||
    active.projectId !== requirement.projectId ||
    active.mrIid !== requirement.mrIid ||
    active.policyVersion !== requirement.policyVersion ||
    active.target !== requirement.target
  )
    return false;
  const retries = conflicts(events, active.generation);
  if (
    attempt > gitLabImplementationBudget + retries.length ||
    retries.some((c) => c.slot[1] === attempt || c.head === head)
  )
    return false;
  const latestLaunch = events.findLast(
    (event) =>
      event.type === gitLabLaunchReservedEvent &&
      (JSON.parse(event.body ?? "null") as [number, number] | null)?.[0] === active.generation,
  );
  if (latestLaunch?.body !== JSON.stringify([active.generation, attempt])) return false;
  return !events.some((event) => {
    if (event.type !== gitLabVerificationEvent) return false;
    const receipt = JSON.parse(event.body ?? "null") as GitLabReceipt;
    return (
      receipt.generation === active.generation &&
      receipt.attempt === attempt &&
      receipt.verification === "failed"
    );
  });
}

export function getGitLabTaskEvents(
  db: Pick<WatcherDatabase, "select">,
  taskId?: string,
): TaskEvent[] {
  return db
    .select({
      id: taskEvents.id,
      taskId: taskEvents.taskId,
      type: taskEvents.type,
      body: taskEvents.body,
      createdAt: taskEvents.createdAt,
    })
    .from(taskEvents)
    .innerJoin(tasks, eq(taskEvents.taskId, tasks.id))
    .innerJoin(services, eq(tasks.serviceId, services.id))
    .where(
      and(
        eq(services.active, true),
        taskId === undefined ? undefined : eq(taskEvents.taskId, taskId),
        inArray(taskEvents.type, [
          gitLabRequirementEvent,
          conflictEvent,
          gitLabVerificationEvent,
          gitLabIntentEvent,
          gitLabObservationEvent,
          gitLabRecoveryAttemptEvent,
          gitLabRecoveryFinishedEvent,
          gitLabLinearMirroredEvent,
          gitLabRetryReservedEvent,
          gitLabLaunchReservedEvent,
          gitLabLaunchRecoveredEvent,
        ]),
      ),
    )
    .orderBy(asc(taskEvents.id))
    .all()
    .map((event) => ({ ...event, body: event.body ?? undefined }));
}
