export const gitLabVerificationEvent = "gitlab_verification";
export const gitLabIntentEvent = "gitlab_merge_intent";
export const gitLabAttemptEvent = "gitlab_reconcile_attempt";
export const gitLabObservationEvent = "gitlab_merge_observed";
export const gitLabResolutionEvent = "gitlab_intent_resolved";
export const gitLabRecoveryAttemptEvent = "gitlab_recovery_attempt";
export const gitLabRecoveryFinishedEvent = "gitlab_recovery_finished";
export const gitLabRequirementEvent = "gitlab_requirement";
export const gitLabLinearMirroredEvent = "gitlab_linear_mirrored";
export const gitLabRetryReservedEvent = "gitlab_retry_reserved";
export const gitLabRetryDispatchedEvent = "gitlab_retry_dispatched";
export const gitLabLaunchReservedEvent = "gitlab_launch_reserved";
export const gitLabLaunchBaseEvent = "gitlab_launch_base";
// Releases a launch reservation whose holder died with the host before it submitted a candidate.
export const gitLabLaunchRecoveredEvent = "gitlab_launch_recovered";
export const conflictEvent = "gitlab_rebase_conflict_rework";
export const conflictLimit = 2;
export const gitLabImplementationBudget = 2;

export interface GitLabRevision {
  instance: string;
  projectId: number;
  mrIid: number;
  target: "main";
  head: string;
  base: string;
  policyVersion: string;
}

export type GitLabReceipt = GitLabRevision & {
  taskId: string;
  verificationId: string;
} & ({ generation?: never; attempt?: never } | { generation: number; attempt: number }) &
  (
    | { verification: "failed"; intentId?: never; failure?: GitLabVerificationFailure }
    | { verification: "passed"; intentId?: string; failure?: never }
  );

interface GitLabVerificationFailure {
  expected: string;
  observed: string;
  reproduce: string;
}

export type GitLabRequirement = Omit<GitLabRevision, "head" | "base"> & {
  kind: "requirement";
  taskId: string;
  generation: number;
};

export type GitLabObservation =
  | {
      state: "confirmed";
      mergedHead: string;
      targetHead: string;
      reference: "merge-commit" | "fast-forward-diff";
    }
  | { state: "unconfirmed"; reason: "open" | "mismatch"; mrHead: string; targetHead: string }
  | { state: "unconfirmed"; reason: "invalid-response" | "unavailable" }
  | { state: "exhausted" };

export function observedIntent(event: {
  body?: string;
}): GitLabObservation & { intentEventId: number } {
  return JSON.parse(event.body ?? "{}");
}

export function gitLabInstance(value: string): string {
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Invalid GitLab instance URL");
  }
  return url.href.replace(/\/+$/, "");
}

// Policy contents are trusted verifier data enforced by the Evidence Gate. The Watcher only
// checks the identifier shape so that receipts stay comparable across policies.
const gitLabPolicyVersionPattern = /^[a-z0-9][a-z0-9.-]{0,62}-v[0-9]+$/;

export function isGitLabSha(value: unknown): value is string {
  return typeof value === "string" && value.length === 40 && !/[^0-9a-f]/.test(value);
}

function positiveInteger(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

function parseBinding(value: Record<string, unknown>) {
  const { instance, projectId, mrIid, target, policyVersion, taskId } = value;
  if (
    typeof instance !== "string" ||
    !positiveInteger(projectId) ||
    !positiveInteger(mrIid) ||
    target !== "main" ||
    typeof policyVersion !== "string" ||
    !gitLabPolicyVersionPattern.test(policyVersion) ||
    typeof taskId !== "string" ||
    taskId.length < 1 ||
    taskId.length > 200 ||
    taskId !== taskId.trim()
  ) {
    throw new Error("Invalid GitLab task or MR binding");
  }
  return {
    instance: gitLabInstance(instance),
    projectId,
    mrIid,
    target,
    policyVersion,
    taskId,
  } as const;
}

export function parseGitLabRequirement(value: unknown): GitLabRequirement {
  if (typeof value !== "object" || value === null) throw new Error("Invalid GitLab requirement");
  const fields = value as Record<string, unknown>;
  if (fields.kind !== "requirement" || !positiveInteger(fields.generation))
    throw new Error("Invalid GitLab requirement generation");
  return { kind: fields.kind, ...parseBinding(fields), generation: fields.generation };
}

export function parseGitLabReceipt(value: unknown): GitLabReceipt {
  if (typeof value !== "object" || value === null) throw new Error("Invalid GitLab receipt");
  const fields = value as Record<string, unknown>;
  const { head, base, verificationId, verification, intentId, generation, attempt, failure } =
    fields;
  const receiptId = (id: unknown): id is string =>
    typeof id === "string" && id.length >= 1 && id.length <= 128 && !/[^\w.-]/.test(id);
  if (!isGitLabSha(head) || !isGitLabSha(base) || head === base || !receiptId(verificationId)) {
    throw new Error("Invalid GitLab receipt identity");
  }
  let identity: typeof baseIdentity &
    ({ generation?: never; attempt?: never } | { generation: number; attempt: number });
  // Keep the legacy payload order for equality with already persisted Experiment 03 events.
  const { instance, projectId, mrIid, target, policyVersion, taskId } = parseBinding(fields);
  const baseIdentity = {
    instance,
    projectId,
    mrIid,
    target,
    head,
    base,
    policyVersion,
    taskId,
    verificationId,
  };
  if (generation === undefined && attempt === undefined) identity = baseIdentity;
  else if (
    positiveInteger(generation) &&
    positiveInteger(attempt) &&
    attempt <= gitLabImplementationBudget + conflictLimit
  ) {
    identity = { ...baseIdentity, generation, attempt };
  } else {
    throw new Error("Invalid GitLab implementation attempt");
  }
  if (verification === "failed" && intentId === undefined) {
    if (failure === undefined) return { ...identity, verification };
    if (typeof failure !== "object" || failure === null)
      throw new Error("Invalid verification failure");
    const { expected, observed, reproduce } = failure as Record<string, unknown>;
    const valid = (value: unknown): value is string =>
      typeof value === "string" && value.trim().length > 0 && value.length <= 1000;
    if (!valid(expected) || !valid(observed) || !valid(reproduce))
      throw new Error("Invalid verification failure");
    return { ...identity, verification, failure: { expected, observed, reproduce } };
  }
  if (
    verification === "passed" &&
    failure === undefined &&
    (intentId === undefined || receiptId(intentId))
  ) {
    return { ...identity, verification, ...(intentId === undefined ? {} : { intentId }) };
  }
  throw new Error("Invalid verification or merge intent");
}
