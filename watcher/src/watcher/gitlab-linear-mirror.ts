import {
  gitLabInstance,
  gitLabLinearMirroredEvent,
  gitLabRequirementEvent,
} from "../domain/gitlab-reconciliation.ts";
import { deriveGitLabTaskState } from "../domain/gitlab-task-state.ts";
import { linearRequest } from "../integrations/linear/client.ts";
import { ISSUE_STATUS_UPDATE_MUTATION } from "../integrations/linear/queries.ts";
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
) {
  const {
    WATCHER_GITLAB_INSTANCE,
    WATCHER_GITLAB_LINEAR_MIRROR_TEAM,
    WATCHER_GITLAB_LINEAR_MIRROR_TOKEN,
  } = env;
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

  async function mirror(taskId: string) {
    const state = deriveGitLabTaskState(store.getGitLabTaskEvents(taskId));
    if (state?.state !== "merge-confirmed" || state.requirement.instance !== instance) return;
    const key = String(state.confirmationEventId);
    if (store.hasEvent(taskId, gitLabLinearMirroredEvent, key)) return;
    const task = store.getTask(taskId);
    if (!task) return;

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
    }>(token, ISSUE_MIRROR_QUERY, { id: task.issueIdentifier }, 5_000);
    if (
      !issue?.id ||
      issue.identifier !== task.issueIdentifier ||
      issue.team?.id !== teamId ||
      !issue.state?.id ||
      !["triage", "backlog", "unstarted", "started"].includes(issue.state.type ?? "")
    )
      return;
    const targets = issue.team.states?.nodes?.filter(
      ({ name, type }) => name === MIRROR_STATUS && type === "started",
    );
    if (targets?.length !== 1 || !targets[0].id) return;
    const target = targets[0].id;
    const current = deriveGitLabTaskState(store.getGitLabTaskEvents(taskId));
    if (
      current?.state !== "merge-confirmed" ||
      current.confirmationEventId !== state.confirmationEventId
    )
      return;
    if (issue.state.id !== target) {
      const result = await request<{ issueUpdate?: { success?: boolean } }>(
        token,
        ISSUE_STATUS_UPDATE_MUTATION,
        { id: issue.id, stateId: target },
        5_000,
      );
      if (result.issueUpdate?.success !== true)
        throw new Error("Linear rejected GitLab mirror status");
    }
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
