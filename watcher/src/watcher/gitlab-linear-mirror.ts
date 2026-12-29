import {
  gitLabInstance,
  gitLabLaunchReservedEvent,
  gitLabLinearMirroredEvent,
  gitLabRequirementEvent,
  gitLabRetryDispatchedEvent,
  gitLabRetryReservedEvent,
} from "../domain/gitlab-reconciliation.ts";
import {
  conflicts,
  deriveGitLabTaskState,
  pendingGitLabRetry,
} from "../domain/gitlab-task-state.ts";
import { linearRequest } from "../integrations/linear/client.ts";
import { ISSUE_STATUS_UPDATE_MUTATION } from "../integrations/linear/queries.ts";
import { createLinearWorkpadReply } from "../integrations/linear/workpad.ts";
import type { WatcherStore } from "../persistence/store.ts";

const MIRROR_STATUS = "GitLab Merged";
const ISSUE_MIRROR_QUERY = `
  query OrchestratorGitLabMirror($id: String!) {
    issue(id: $id) {
      id
      identifier
      state { id type }
      team { id states { nodes { id name type } } }
    }
  }
`;

export function createGitLabLinearMirror(
  store: WatcherStore,
  env = process.env,
  request = linearRequest,
  report = (message: string) => console.error(message),
  reply = createLinearWorkpadReply,
) {
  const {
    WATCHER_GITLAB_INSTANCE,
    WATCHER_GITLAB_LINEAR_MIRROR_TEAM,
    WATCHER_GITLAB_LINEAR_MIRROR_TOKEN,
    WATCHER_GITLAB_LINEAR_VERIFY_STATUS: verifyStatus,
    WATCHER_GITLAB_LINEAR_RETRY_STATUS: retryStatus,
  } = env;
  if (
    (verifyStatus !== undefined || retryStatus !== undefined) &&
    (!verifyStatus?.trim() ||
      !retryStatus?.trim() ||
      verifyStatus.trim().toLowerCase() === retryStatus.trim().toLowerCase() ||
      [verifyStatus, retryStatus].some(
        (name) => name.trim().toLowerCase() === MIRROR_STATUS.toLowerCase(),
      ) ||
      !WATCHER_GITLAB_LINEAR_MIRROR_TEAM ||
      !WATCHER_GITLAB_LINEAR_MIRROR_TOKEN)
  )
    throw new Error(
      "GitLab retry requires distinct verification and retry states and a dedicated Linear team and token",
    );
  if (!WATCHER_GITLAB_LINEAR_MIRROR_TEAM && !WATCHER_GITLAB_LINEAR_MIRROR_TOKEN) return undefined;
  if (
    !WATCHER_GITLAB_INSTANCE ||
    !WATCHER_GITLAB_LINEAR_MIRROR_TEAM ||
    !WATCHER_GITLAB_LINEAR_MIRROR_TOKEN
  ) {
    throw new Error(
      "GitLab Linear mirror requires the instance and a dedicated Linear team and token",
    );
  }
  const instance = gitLabInstance(WATCHER_GITLAB_INSTANCE);
  const teamId = WATCHER_GITLAB_LINEAR_MIRROR_TEAM;
  const token = WATCHER_GITLAB_LINEAR_MIRROR_TOKEN;

  async function readIssue(identifier: string) {
    const { issue } = await request<{
      issue?: {
        id?: string;
        identifier?: string;
        state?: { id?: string; type?: string };
        team?: {
          id?: string;
          states?: { nodes?: Array<{ id: string; name: string; type: string }> };
        };
      };
    }>(token, ISSUE_MIRROR_QUERY, { id: identifier }, 5_000);
    if (
      !issue?.id ||
      issue.identifier !== identifier ||
      issue.team?.id !== teamId ||
      !issue.state?.id ||
      !["triage", "backlog", "unstarted", "started"].includes(issue.state.type ?? "")
    )
      return undefined;
    return { id: issue.id, current: issue.state.id, states: issue.team.states?.nodes ?? [] };
  }

  function targetState(issue: NonNullable<Awaited<ReturnType<typeof readIssue>>>, name: string) {
    const matches = issue.states.filter((state) => state.name === name && state.type === "started");
    return matches.length === 1 ? matches[0].id : undefined;
  }

  async function setStatus(id: string, stateId: string) {
    const result = await request<{ issueUpdate?: { success?: boolean } }>(
      token,
      ISSUE_STATUS_UPDATE_MUTATION,
      { id, stateId },
      5_000,
    );
    if (result.issueUpdate?.success !== true) throw new Error("Linear rejected GitLab status");
  }

  async function requeue(taskId: string, identifier: string) {
    if (!verifyStatus || !retryStatus) return;
    const events = store.getGitLabTaskEvents(taskId);
    const failure = pendingGitLabRetry(events);
    if (!failure || failure.instance !== instance) return;
    if (
      !store.hasEvent(
        taskId,
        gitLabLaunchReservedEvent,
        JSON.stringify([failure.generation, failure.attempt]),
      )
    )
      return;
    const key = failure.retryKey;
    if (store.hasEvent(taskId, gitLabRetryDispatchedEvent, key)) return;
    const stillCurrent = () =>
      pendingGitLabRetry(store.getGitLabTaskEvents(taskId))?.retryKey === key;
    const issue = await readIssue(identifier);
    if (!issue) return;
    const waiting = targetState(issue, verifyStatus);
    const target = targetState(issue, retryStatus);
    if (!waiting || !target || waiting === target || !stillCurrent()) return;
    const reserved = store.hasEvent(taskId, gitLabRetryReservedEvent, key);
    if (issue.current === waiting) {
      const format = (value: string) =>
        value
          .split(/\r?\n/)
          .map((line) => "    " + line)
          .join("\n");
      let message = failure.conflict
        ? `候補が main と競合しました。公開元を直接編集せず、作業領域内の新しいディレクトリ work-g${failure.generation}-a${failure.attempt + 1} にコピーして再実装・試験してください。作業領域直下で \`diff -ruN .axiom-base-${failure.conflict.base} work-g${failure.generation}-a${failure.attempt + 1} > .axiom-patch-g${failure.generation}-a${failure.attempt + 1}.diff\` を実行し、差分を残してください（終了コード 1 は差分あり）。\n\n競合ファイル: ${failure.conflict.files.join("、")}\n\n新しいベース: \`${failure.conflict.base}\``
        : [
            "Independent verification failed for `" + failure.head + "`.",
            "Expected\n\n" + format(failure.failure.expected),
            "Observed\n\n" + format(failure.failure.observed),
            "Reproduce\n\n" + format(failure.failure.reproduce),
          ].join("\n\n");
      const previous = conflicts(events, failure.generation).at(-1);
      if (!failure.conflict && previous) {
        const generation = failure.generation;
        message += `\n\n公開済みのベースに対し、同じ作業コピーで修正を続けてください。作業領域直下で \`diff -ruN .axiom-base-${previous.base} work-g${generation}-a${previous.slot[1] + 1} > .axiom-patch-g${generation}-a${failure.attempt + 1}.diff\` を実行し、今回のパッチを残してください。`;
      }
      const delivered = await reply(identifier, message, {
        apiKey: token,
        idempotencyKey: "gitlab-retry:" + JSON.stringify([instance, taskId, key]),
        maxAttempts: 1,
      });
      if (!delivered) return;
      const refreshed = await readIssue(identifier);
      if (
        !refreshed ||
        refreshed.id !== issue.id ||
        refreshed.current !== waiting ||
        targetState(refreshed, retryStatus) !== target ||
        !stillCurrent()
      )
        return;
      if (!reserved)
        store.addEvent({ taskId, type: gitLabRetryReservedEvent, body: key, actor: "watcher" });
      await setStatus(issue.id, target);
    } else if (issue.current !== target || !reserved) {
      return;
    }
    store.addEvent({ taskId, type: gitLabRetryDispatchedEvent, body: key, actor: "watcher" });
  }

  async function mirror(taskId: string) {
    const task = store.getTask(taskId);
    if (!task) return;
    const state = deriveGitLabTaskState(store.getGitLabTaskEvents(taskId));
    if (state?.state !== "merge-confirmed" || state.requirement.instance !== instance)
      return requeue(taskId, task.issueIdentifier);
    const key = String(state.confirmationEventId);
    if (store.hasEvent(taskId, gitLabLinearMirroredEvent, key)) return;
    const issue = await readIssue(task.issueIdentifier);
    const target = issue && targetState(issue, MIRROR_STATUS);
    if (!issue || !target) return;
    const current = deriveGitLabTaskState(store.getGitLabTaskEvents(taskId));
    if (
      current?.state !== "merge-confirmed" ||
      current.confirmationEventId !== state.confirmationEventId
    )
      return;
    if (issue.current !== target) await setStatus(issue.id, target);
    store.addEvent({ taskId, type: gitLabLinearMirroredEvent, body: key, actor: "watcher" });
  }

  return async () => {
    const tasks = new Set(
      store
        .getGitLabTaskEvents()
        .filter((event) => event.type === gitLabRequirementEvent)
        .map(({ taskId }) => taskId),
    );
    await Promise.all(
      [...tasks].map((taskId) =>
        mirror(taskId).catch(() => report(`GitLab status mirror pending for ${taskId}`)),
      ),
    );
  };
}
