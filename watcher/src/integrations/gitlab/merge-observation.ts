import {
  isGitLabSha,
  type GitLabObservation,
  type GitLabRevision,
} from "../../domain/gitlab-reconciliation.ts";

export function createGitLabObserver(instance: string, readToken: string, fetchJson = fetch) {
  async function read(path: string): Promise<Record<string, unknown>> {
    const response = await fetchJson(`${instance}/api/v4${path}`, {
      method: "GET",
      headers: { "PRIVATE-TOKEN": readToken },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error("GitLab read failed");
    const data: unknown = await response.json();
    if (!record(data)) throw new Error("Invalid GitLab response");
    return data;
  }

  return async (revision: GitLabRevision): Promise<GitLabObservation> => {
    if (revision.instance !== instance) return { state: "unconfirmed", reason: "invalid-response" };
    const project = `/projects/${revision.projectId}`;
    try {
      const [mr, branch] = await Promise.all([
        read(`${project}/merge_requests/${revision.mrIid}`),
        read(`${project}/repository/branches/${revision.target}`),
      ]);
      if (
        mr.iid !== revision.mrIid ||
        mr.source_project_id !== revision.projectId ||
        mr.target_project_id !== revision.projectId ||
        mr.target_branch !== revision.target ||
        branch.name !== revision.target ||
        branch.protected !== true ||
        !record(branch.commit) ||
        !isGitLabSha(branch.commit.id) ||
        !isGitLabSha(mr.sha)
      )
        return { state: "unconfirmed", reason: "invalid-response" };

      const mrHead = mr.sha;
      const targetHead = branch.commit.id;
      const matchesOpenRevision =
        mr.state === "opened" && mrHead === revision.head && targetHead === revision.base;
      const unconfirmed = {
        state: "unconfirmed",
        reason: matchesOpenRevision ? "open" : "mismatch",
        mrHead,
        targetHead,
      } as const;
      if (mr.state !== "merged") return unconfirmed;
      let reference: "merge-commit" | "fast-forward-diff" = "merge-commit";
      if (mr.merge_commit_sha !== revision.head) {
        // GitLab can omit merge_commit_sha when no separate merge commit was created.
        if (
          mr.merge_commit_sha !== null ||
          mr.squash_commit_sha !== null ||
          mr.sha !== revision.head ||
          !record(mr.diff_refs) ||
          mr.diff_refs.head_sha !== revision.head ||
          mr.diff_refs.base_sha !== revision.base
        )
          return unconfirmed;
        const settings = await read(project);
        if (
          settings.id !== revision.projectId ||
          settings.merge_method !== "ff" ||
          settings.squash_option !== "never" ||
          settings.automatic_rebase_enabled !== false
        )
          return unconfirmed;
        reference = "fast-forward-diff";
      }

      const commit = await read(`${project}/repository/commits/${revision.head}`);
      if (
        commit.id !== revision.head ||
        !Array.isArray(commit.parent_ids) ||
        commit.parent_ids.length !== 1 ||
        commit.parent_ids[0] !== revision.base
      )
        return unconfirmed;

      if (targetHead !== revision.head) {
        const refs = new URLSearchParams([
          ["refs[]", revision.head],
          ["refs[]", targetHead],
        ]);
        const ancestor = await read(`${project}/repository/merge_base?${refs}`);
        if (ancestor.id !== revision.head) return unconfirmed;
      }
      return { state: "confirmed", mergedHead: revision.head, targetHead, reference };
    } catch {
      return { state: "unconfirmed", reason: "unavailable" };
    }
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
