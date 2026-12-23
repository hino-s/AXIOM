import { readFileSync } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { listGitLabBindings } from "../config/gitlab-binding.ts";
import {
  gitLabAttemptEvent,
  gitLabInstance,
  gitLabIntentEvent,
  gitLabObservationEvent,
  gitLabRecoveryAttemptEvent,
  gitLabRecoveryFinishedEvent,
  gitLabResolutionEvent,
  observedIntent,
  parseGitLabReceipt,
  parseGitLabRequirement,
  type GitLabObservation,
  type GitLabReceipt,
  type GitLabRequirement,
} from "../domain/gitlab-reconciliation.ts";
import type { TaskEvent } from "../domain/task.ts";
import { createGitLabObserver } from "../integrations/gitlab/merge-observation.ts";
import type { WatcherStore } from "../persistence/store.ts";

const maxAttempts = 3;
const recoveryDelaysMs = [5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];
const maxReceiptBytes = 8 * 1024;

type Observer = ReturnType<typeof createGitLabObserver>;

/**
 * Merge observation that reads each project with its own read-only token: a project with a
 * per-instance binding (gitlab-binding.ts) uses that binding's read token, any other project the
 * Watcher's read token. A project-scoped token cannot read another project, so a wrong or missing
 * token only yields "unconfirmed", never a confirmation.
 */
export function createProjectObserver(
  instance: string,
  defaultToken: string,
  bindingsDirectory: string | undefined,
  request: typeof fetch,
  report: (message: string) => void,
): Observer {
  const fallback = createGitLabObserver(instance, defaultToken, request);
  const byProject = new Map<number, Observer>();
  for (const [projectId, binding] of listGitLabBindings(bindingsDirectory, report)) {
    let token = "";
    try {
      token = readFileSync(binding.AXIOM_GITLAB_READ_TOKEN_FILE, "utf8").trim();
    } catch {
      report(`GitLab read token for project ${projectId} could not be read`);
    }
    byProject.set(
      projectId,
      token
        ? createGitLabObserver(instance, token, request)
        : async (): Promise<GitLabObservation> => ({ state: "unconfirmed", reason: "unavailable" }),
    );
  }
  return (revision) => (byProject.get(revision.projectId) ?? fallback)(revision);
}

export function createGitLabReconciliation(
  store: WatcherStore,
  env = process.env,
  request = fetch,
  report = (message: string) => console.error(message),
  clock = () => new Date(),
): (() => Promise<void>) | undefined {
  const { WATCHER_GITLAB_INSTANCE, WATCHER_GITLAB_READ_TOKEN, WATCHER_GITLAB_INBOX } = env;
  if (!WATCHER_GITLAB_INSTANCE && !WATCHER_GITLAB_READ_TOKEN && !WATCHER_GITLAB_INBOX)
    return undefined;
  if (
    !WATCHER_GITLAB_INSTANCE ||
    !WATCHER_GITLAB_READ_TOKEN?.trim() ||
    !WATCHER_GITLAB_INBOX ||
    !isAbsolute(WATCHER_GITLAB_INBOX)
  ) {
    throw new Error(
      "GitLab reconciliation requires an instance, read token and absolute inbox path",
    );
  }
  const instance = gitLabInstance(WATCHER_GITLAB_INSTANCE);
  const inbox = WATCHER_GITLAB_INBOX;
  const observe = createProjectObserver(
    instance,
    WATCHER_GITLAB_READ_TOKEN,
    env.AXIOM_GITLAB_SERVICES_DIR,
    request,
    report,
  );
  let inFlight: Promise<void> | undefined;

  async function importReceipts() {
    const directory = await lstat(inbox);
    const posix = typeof process.getuid === "function";
    if (!directory.isDirectory() || (posix && (directory.mode & 0o022) !== 0)) {
      throw new Error("GitLab inbox must be controlled by the trusted publisher");
    }
    const entries = await readdir(inbox, { withFileTypes: true });
    const records: Array<{ name: string; value: GitLabReceipt | GitLabRequirement }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const file = await open(join(inbox, entry.name), "r");
        try {
          const metadata = await file.stat();
          if (
            !metadata.isFile() ||
            (posix && (metadata.uid !== directory.uid || (metadata.mode & 0o022) !== 0))
          ) {
            throw new Error("GitLab receipt must belong to the trusted publisher");
          }
          const buffer = Buffer.alloc(maxReceiptBytes + 1);
          const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
          if (bytesRead > maxReceiptBytes) throw new Error("GitLab receipt too large");
          const data = JSON.parse(buffer.toString("utf8", 0, bytesRead));
          const value =
            data?.kind === "requirement" ? parseGitLabRequirement(data) : parseGitLabReceipt(data);
          if (value.instance !== instance) throw new Error("GitLab receipt instance mismatch");
          records.push({ name: entry.name, value });
        } finally {
          await file.close();
        }
      } catch {
        report(`GitLab receipt skipped: ${JSON.stringify(entry.name)}`);
      }
    }
    records.sort((a, b) => Number("kind" in b.value) - Number("kind" in a.value));
    for (const { name, value } of records) {
      try {
        if ("kind" in value) store.recordGitLabRequirement(value);
        else store.recordGitLabReceipt(value);
      } catch {
        report(`GitLab receipt skipped: ${JSON.stringify(name)}`);
      }
    }
  }

  async function reconcile(intent: TaskEvent) {
    const receipt = parseGitLabReceipt(JSON.parse(intent.body ?? "null"));
    if (receipt.instance !== instance || receipt.taskId !== intent.taskId || !receipt.intentId) {
      throw new Error("Invalid persisted GitLab intent");
    }
    const intentKey = String(intent.id);
    const started = store.countEventsWithBody(intent.taskId, gitLabAttemptEvent, intentKey);
    if (started >= maxAttempts) {
      saveObservation(intent, started, { state: "exhausted" });
      return;
    }
    store.addEvent({
      taskId: intent.taskId,
      type: gitLabAttemptEvent,
      actor: "watcher",
      body: intentKey,
      createdAt: clock(),
    });
    saveObservation(intent, started + 1, await observe(receipt));
  }

  function saveObservation(
    intent: TaskEvent,
    attempt: number,
    observation: GitLabObservation,
    recovery = false,
  ) {
    const now = clock();
    const events = [
      {
        taskId: intent.taskId,
        type: gitLabObservationEvent,
        actor: "watcher",
        body: JSON.stringify({
          intentEventId: intent.id,
          attempt,
          ...(recovery ? { phase: "recovery" } : {}),
          ...observation,
        }),
        createdAt: now,
      },
    ];
    if (!recovery && observation.state !== "unconfirmed") {
      events.push({
        taskId: intent.taskId,
        type: gitLabResolutionEvent,
        actor: "watcher",
        body: String(intent.id),
        createdAt: now,
      });
    }
    if (observation.state === "confirmed" || (recovery && attempt === recoveryDelaysMs.length)) {
      events.push(recoveryFinished(intent, now));
    }
    store.addEvents(events);
  }

  function recoveryFinished(intent: TaskEvent, createdAt: Date) {
    return {
      taskId: intent.taskId,
      type: gitLabRecoveryFinishedEvent,
      actor: "watcher",
      body: String(intent.id),
      createdAt,
    };
  }

  async function recover(intent: TaskEvent) {
    const events = store.getGitLabTaskEvents(intent.taskId);
    const observations = events.filter(
      (event) =>
        event.type === gitLabObservationEvent && observedIntent(event).intentEventId === intent.id,
    );
    const attempts = events.filter(
      (event) => event.type === gitLabRecoveryAttemptEvent && event.body === String(intent.id),
    );
    const exhausted = observations.find((event) => observedIntent(event).state === "exhausted");
    const now = clock();
    if (
      observations.some((event) => observedIntent(event).state === "confirmed") ||
      attempts.length >= recoveryDelaysMs.length
    ) {
      store.addEvent(recoveryFinished(intent, now));
      return;
    }
    const previous = attempts.at(-1) ?? exhausted;
    if (
      !previous ||
      now.getTime() < Date.parse(previous.createdAt) + recoveryDelaysMs[attempts.length]
    )
      return;
    const receipt = parseGitLabReceipt(JSON.parse(intent.body ?? "null"));
    if (receipt.instance !== instance || receipt.taskId !== intent.taskId || !receipt.intentId)
      return;
    store.addEvent({
      taskId: intent.taskId,
      type: gitLabRecoveryAttemptEvent,
      actor: "watcher",
      body: String(intent.id),
      createdAt: now,
    });
    saveObservation(intent, attempts.length + 1, await observe(receipt), true);
  }

  async function poll() {
    await importReceipts().catch(() => report("GitLab inbox unavailable; checking stored intents"));
    const pending = store.getUncompletedEvents(gitLabIntentEvent, gitLabResolutionEvent);
    const fastIds = new Set(pending.map(({ id }) => id));
    const recovery = store
      .getUncompletedEvents(gitLabIntentEvent, gitLabRecoveryFinishedEvent)
      .filter(({ id }) => !fastIds.has(id));
    await Promise.all(
      [...pending, ...recovery].map((intent) =>
        (fastIds.has(intent.id) ? reconcile(intent) : recover(intent)).catch(() => {
          report(`GitLab reconciliation failed for intent event ${intent.id}`);
        }),
      ),
    );
  }

  return () => {
    inFlight ??= poll().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };
}
