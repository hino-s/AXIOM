import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  gitLabIntentEvent,
  gitLabLinearMirroredEvent,
  gitLabLaunchReservedEvent,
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
import { deriveGitLabTaskState, pendingGitLabRetry } from "../domain/gitlab-task-state.ts";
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

export function reserveGitLabLaunch(db: WatcherDatabase, taskId: string): number | undefined {
  return db.transaction(
    (tx) => {
      const events = getGitLabTaskEvents(tx, taskId);
      const state = deriveGitLabTaskState(events);
      if (state?.state !== "awaiting-verification") return undefined;
      const { generation } = state.requirement;
      const used = (attempt: number) =>
        events.some(
          (event) =>
            event.type === gitLabLaunchReservedEvent &&
            event.body === JSON.stringify([generation, attempt]),
        );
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
            event.type === gitLabVerificationEvent &&
            jsonReceiptGeneration(event.body) === generation,
        )
      )
        return undefined;
      if (used(attempt)) return undefined;
      insertTaskEvent(tx, {
        taskId,
        type: gitLabLaunchReservedEvent,
        actor: "symphony",
        body: JSON.stringify([generation, attempt]),
      });
      return attempt;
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
          gitLabVerificationEvent,
          gitLabIntentEvent,
          gitLabObservationEvent,
          gitLabRecoveryAttemptEvent,
          gitLabRecoveryFinishedEvent,
          gitLabLinearMirroredEvent,
          gitLabRetryReservedEvent,
          gitLabLaunchReservedEvent,
        ]),
      ),
    )
    .orderBy(asc(taskEvents.id))
    .all()
    .map((event) => ({ ...event, body: event.body ?? undefined }));
}
