import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

import {
  conflictEvent,
  conflictLimit,
  gitLabLaunchReservedEvent,
  gitLabRequirementEvent,
  gitLabVerificationEvent,
} from "../domain/gitlab-reconciliation.ts";
import { deriveGitLabTaskState } from "../domain/gitlab-task-state.ts";
import { linearRequest } from "../integrations/linear/client.ts";
import type { WatcherStore } from "../persistence/store.ts";

export const gitLabVerificationDispatchedEvent = "gitlab_verification_dispatched";
export const gitLabCandidateRebasedEvent = "gitlab_candidate_rebased";
// Verification job exit code for a candidate whose parent is no longer the target head.
const staleCandidateExit = 4;

const ISSUE_STATE_QUERY = `
  query OrchestratorGitLabVerificationReady($id: String!) {
    issue(id: $id) { identifier state { name type } team { id } }
  }
`;

// Child processes get only what verification needs; Watcher's Linear and Slack secrets stay here.
const CHILD_ENV_KEYS = ["PATH", "HOME", "LANG", "TMPDIR", "XDG_RUNTIME_DIR", "USER", "LOGNAME"];

type Result = number | { code: number; stdout: string };
function conflictOutput(stdout: string, taskId: string, slot: string) {
  try {
    const value = JSON.parse(stdout);
    const sha = (v: unknown) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
    if (
      value?.taskId === taskId &&
      value.reason === "conflict" &&
      JSON.stringify(value.slot) === slot &&
      sha(value.base) &&
      sha(value.head) &&
      Array.isArray(value.files) &&
      value.files.length &&
      value.files.every((f: unknown) => typeof f === "string" && f.trim())
    )
      return { slot: value.slot, base: value.base, head: value.head, files: value.files };
  } catch {
    return undefined;
  }
}

type RunVerifier = (script: string, taskId: string, env: NodeJS.ProcessEnv) => Promise<Result>;

function runNodeScript(script: string, taskId: string, env: NodeJS.ProcessEnv): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, taskId], {
      env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (data: string) => {
      if (stdout.length <= 65536) stdout += data;
    });
    const timer = setTimeout(() => child.kill("SIGTERM"), 15 * 60 * 1_000);
    child.once("error", () => {
      clearTimeout(timer);
      resolve(-1);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: stdout.length <= 65536 ? stdout : "" });
    });
  });
}

/**
 * Starts independent verification when the current implementation attempt of a GitLab-bound task
 * has handed off its candidate. The hand-off signal is the configured Linear verification status;
 * the verifier itself proves the candidate from GitLab and the gate decides. The verifier runs as a
 * separate process with the merge credential path in its own environment, never in the Watcher's.
 */
export function createGitLabVerificationDispatch(
  store: WatcherStore,
  env = process.env,
  request = linearRequest,
  runVerifier: RunVerifier = runNodeScript,
  clock = () => Date.now(),
  report = (message: string) => console.error(message),
): (() => Promise<void>) | undefined {
  const {
    WATCHER_GITLAB_VERIFIER_SCRIPT: script,
    WATCHER_GITLAB_REBASE_SCRIPT: rebaseScript,
    WATCHER_GITLAB_LINEAR_VERIFY_STATUS: verifyStatus,
    WATCHER_GITLAB_LINEAR_MIRROR_TEAM: teamId,
    WATCHER_GITLAB_LINEAR_MIRROR_TOKEN: token,
  } = env;
  if (!script) return undefined;
  if (
    !isAbsolute(script) ||
    (rebaseScript !== undefined && !isAbsolute(rebaseScript)) ||
    !verifyStatus?.trim() ||
    !teamId ||
    !token
  )
    throw new Error(
      "GitLab verification dispatch requires absolute verifier (and rebase) scripts, a verification status, and the dedicated Linear team and token",
    );
  const childEnv: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => CHILD_ENV_KEYS.includes(key) || /^AXIOM_[A-Z0-9_]+$/.test(key),
    ),
  );
  const retryAfter = new Map<string, number>();
  let inFlight: Promise<void> | undefined;

  function pendingAttempt(taskId: string) {
    const events = store.getGitLabTaskEvents(taskId);
    const state = deriveGitLabTaskState(events);
    if (state?.state !== "awaiting-verification") return undefined;
    const { generation } = state.requirement;
    const launch = events.findLast(
      (event) =>
        event.type === gitLabLaunchReservedEvent &&
        (JSON.parse(event.body ?? "null") as [number, number] | null)?.[0] === generation,
    );
    if (!launch) return undefined;
    const attempt = (JSON.parse(launch.body ?? "null") as [number, number])[1];
    const verified = events.some((event) => {
      if (event.type === conflictEvent)
        return JSON.stringify(JSON.parse(event.body!).slot) === launch.body;
      if (event.type !== gitLabVerificationEvent) return false;
      const receipt = JSON.parse(event.body ?? "null") as {
        generation?: number;
        attempt?: number;
      } | null;
      return receipt?.generation === generation && receipt?.attempt === attempt;
    });
    return verified ? undefined : JSON.stringify([generation, attempt]);
  }

  async function handedOff(identifier: string) {
    const { issue } = await request<{
      issue?: { identifier?: string; state?: { name?: string }; team?: { id?: string } };
    }>(token!, ISSUE_STATE_QUERY, { id: identifier }, 5_000);
    return (
      issue?.identifier === identifier &&
      issue.team?.id === teamId &&
      issue.state?.name?.trim().toLowerCase() === verifyStatus!.trim().toLowerCase()
    );
  }

  async function dispatchNext() {
    const taskIds = new Set(
      store
        .getGitLabTaskEvents()
        .filter((event) => event.type === gitLabRequirementEvent)
        .map(({ taskId }) => taskId),
    );
    for (const taskId of taskIds) {
      const slot = pendingAttempt(taskId);
      if (!slot) continue;
      const key = JSON.stringify([taskId, slot]);
      if ((retryAfter.get(key) ?? 0) > clock()) continue;
      const task = store.getTask(taskId);
      if (!task) continue;
      try {
        if (!(await handedOff(task.issueIdentifier))) continue;
      } catch {
        report(`GitLab verification readiness pending for ${taskId}`);
        continue;
      }
      const result = await runVerifier(script!, taskId, childEnv);
      const code = typeof result === "number" ? result : result.code;
      store.addEvent({
        taskId,
        type: gitLabVerificationDispatchedEvent,
        actor: "watcher",
        body: JSON.stringify({ slot: JSON.parse(slot), exitCode: code }),
      });
      if (code === staleCandidateExit && rebaseScript) {
        // The target advanced under a handed-off candidate; rebuild it on the new target. The
        // rebased head is verified from scratch on the next cycle.
        const rebase = await runVerifier(rebaseScript, taskId, childEnv);
        const rebaseCode = typeof rebase === "number" ? rebase : rebase.code;
        const conflict =
          rebaseCode === 5 &&
          typeof rebase !== "number" &&
          conflictOutput(rebase.stdout, taskId, slot);
        if (
          conflict &&
          env.WATCHER_GITLAB_LINEAR_RETRY_STATUS?.trim() &&
          env.WATCHER_GITLAB_INSTANCE &&
          pendingAttempt(taskId) === slot &&
          store.countEvents(taskId, conflictEvent) < conflictLimit
        ) {
          store.addEvent({
            taskId,
            type: conflictEvent,
            actor: "watcher",
            body: JSON.stringify(conflict),
          });
          return;
        }
        store.addEvent({
          taskId,
          type: gitLabCandidateRebasedEvent,
          actor: "watcher",
          body: JSON.stringify({ slot: JSON.parse(slot), exitCode: rebaseCode }),
        });
        if (rebaseCode === 0) {
          retryAfter.set(key, clock() + 10_000);
          return;
        }
        report(`GitLab candidate rebase for ${taskId} exited ${rebaseCode}`);
      }
      if (code !== 0) {
        retryAfter.set(key, clock() + 60_000);
        report(`GitLab verification job for ${taskId} exited ${code}`);
      }
      return;
    }
  }

  // Returns the running cycle; the Watcher loop does not wait for long verification jobs.
  return () => {
    inFlight ??= dispatchNext()
      .catch(() => report("GitLab verification dispatch cycle failed"))
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };
}
