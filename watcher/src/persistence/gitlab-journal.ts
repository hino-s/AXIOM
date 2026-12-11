import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  gitLabIntentEvent,
  gitLabLinearMirroredEvent,
  gitLabObservationEvent,
  gitLabRecoveryAttemptEvent,
  gitLabRecoveryFinishedEvent,
  gitLabRequirementEvent,
  gitLabVerificationEvent,
  parseGitLabRequirement,
  type GitLabReceipt,
  type GitLabRequirement,
} from "../domain/gitlab-reconciliation.ts";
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

export function getGitLabTaskEvents(db: WatcherDatabase, taskId?: string): TaskEvent[] {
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
        ]),
      ),
    )
    .orderBy(asc(taskEvents.id))
    .all()
    .map((event) => ({ ...event, body: event.body ?? undefined }));
}
