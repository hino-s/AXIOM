// Reads a task's merge-request head and target head from GitLab for the before_run hook's automatic
// launch-slot release. Errors carry only fixed text, the endpoint name and the HTTP status: never a
// header, body or token (an invalid header value would otherwise be echoed by fetch).
import { isAbsolute } from "node:path";

export interface GitLabHeadsDeps {
  env: Record<string, string | undefined>;
  readFile: (path: string) => string;
  fetch: typeof fetch;
}

export interface HeadsRequirement {
  instance: string;
  projectId: number;
  mrIid: number;
  target: string;
}

const tokenPattern = /^[\x21-\x7e]+$/;

export async function readGitLabHeads(
  requirement: HeadsRequirement,
  deps: GitLabHeadsDeps,
): Promise<{ mergeRequestHead: string; targetHead: string } | undefined> {
  let instance: URL;
  try {
    instance = new URL(deps.env.AXIOM_GITLAB_INSTANCE ?? "");
  } catch {
    throw new Error("AXIOM_GITLAB_INSTANCE is not a URL");
  }
  if (instance.protocol !== "https:" && instance.origin !== "http://127.0.0.1:8929")
    throw new Error("AXIOM_GITLAB_INSTANCE is not an allowed GitLab origin");
  const projectId = Number(deps.env.AXIOM_GITLAB_PROJECT_ID);
  if (!Number.isSafeInteger(projectId) || projectId < 1)
    throw new Error("AXIOM_GITLAB_PROJECT_ID is not a project id");
  // The task must be bound to this very instance and project (as recover-gitlab-launch.ts checks).
  let bound: string;
  try {
    bound = new URL(requirement.instance).origin;
  } catch {
    throw new Error("the task's GitLab instance is not a URL");
  }
  if (bound !== instance.origin || requirement.projectId !== projectId)
    throw new Error("the task is bound to another GitLab instance or project");
  // A read_api token: the implementer token can push but has no API read scope (403
  // insufficient_scope, measured in Experiment 08 AXL-25).
  const tokenFile = deps.env.AXIOM_GITLAB_READ_TOKEN_FILE ?? "";
  if (!isAbsolute(tokenFile)) throw new Error("AXIOM_GITLAB_READ_TOKEN_FILE is not set");
  let token: string;
  try {
    token = deps.readFile(tokenFile).trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "error";
    throw new Error(`AXIOM_GITLAB_READ_TOKEN_FILE could not be read (${code})`);
  }
  if (!tokenPattern.test(token))
    throw new Error("AXIOM_GITLAB_READ_TOKEN_FILE does not hold a token");
  const api = async (name: string, suffix: string) => {
    let response: Response;
    try {
      response = await deps.fetch(`${instance.origin}/api/v4/projects/${projectId}${suffix}`, {
        headers: { "PRIVATE-TOKEN": token },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      const kind = error instanceof Error ? error.name : "error";
      throw new Error(`GitLab API ${name} request failed (${kind})`);
    }
    if (!response.ok) throw new Error(`GitLab API ${name} returned ${response.status}`);
    try {
      return (await response.json()) as Record<string, unknown>;
    } catch {
      throw new Error(`GitLab API ${name} returned no JSON`);
    }
  };
  const [mr, branch] = await Promise.all([
    api("merge_requests", `/merge_requests/${requirement.mrIid}`),
    api("branches", `/repository/branches/${encodeURIComponent(requirement.target)}`),
  ]);
  if (mr.state !== "opened") return undefined;
  return {
    mergeRequestHead: String(mr.sha),
    targetHead: String((branch.commit as { id?: unknown } | undefined)?.id),
  };
}
