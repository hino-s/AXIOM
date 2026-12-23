import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { isAbsolute, sep } from "node:path";
import { eq } from "drizzle-orm";
import { deriveGitLabTaskState } from "../src/domain/gitlab-task-state.ts";
import { createDatabase } from "../src/persistence/database.ts";
import {
  getGitLabTaskEvents,
  recoverGitLabLaunch,
  type GitLabLaunchRecoveryEvidence,
} from "../src/persistence/gitlab-journal.ts";
import { services } from "../src/persistence/schema.ts";
import { taskIdFor, WatcherStore } from "../src/persistence/store.ts";
import { gitLabEnvFor, readBindingFile } from "../src/config/gitlab-binding.ts";

// Crash recovery for a GitLab-bound task. Releases the current launch reservation when its holder
// is provably gone and GitLab shows no submitted candidate, letting Symphony resume the same
// implementation attempt from the preserved workspace.
//   node recover-gitlab-launch.ts <watcher-db> <service> <IDENTIFIER> [<workspace>]
// Holder proof: the host rebooted after the reservation; otherwise (reservation from this boot,
// e.g. a launch that failed) Symphony's state API must be unreachable and no process may have its
// working directory inside <workspace>. Reads GitLab with the read-only token in
// AXIOM_GITLAB_READ_TOKEN_FILE. Prints one JSON line; exit 0 when released, 1 when refused.
const [path, service, identifier, workspace] = process.argv.slice(2);
// The named service decides the GitLab project and read token (gitlab-binding.ts).
const env = gitLabEnvFor(process.env, service ?? "", readBindingFile);
const instance = new URL(env.AXIOM_GITLAB_INSTANCE ?? "");
const projectId = Number(env.AXIOM_GITLAB_PROJECT_ID);
const tokenFile = env.AXIOM_GITLAB_READ_TOKEN_FILE ?? "";
if (
  !path ||
  !isAbsolute(path) ||
  !lstatSync(path, { throwIfNoEntry: false })?.isFile() ||
  !/^[\w-]+$/.test(service ?? "") ||
  !/^[A-Z][A-Z0-9]*-[0-9]+$/.test(identifier ?? "") ||
  (workspace !== undefined && (!isAbsolute(workspace) || !workspace.endsWith(sep + identifier))) ||
  (instance.protocol !== "https:" && instance.origin !== "http://127.0.0.1:8929") ||
  !Number.isSafeInteger(projectId) ||
  projectId < 1 ||
  !isAbsolute(tokenFile)
)
  throw new Error("Expected a Watcher DB path, service, Linear identifier and GitLab read config");

function rebootProof(): GitLabLaunchRecoveryEvidence["holder"] {
  const btime = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1];
  if (!btime) throw new Error("Host boot time is not observable");
  const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return { proof: "rebooted", bootStartedAt: new Date(Number(btime) * 1_000), bootId };
}

/** Undefined unless Symphony is down and nothing runs inside the ticket workspace. */
async function stoppedProof(
  stateUrl: string | undefined,
): Promise<GitLabLaunchRecoveryEvidence["holder"] | undefined> {
  if (!workspace || !stateUrl) return undefined;
  const reachable = await fetch(stateUrl, { signal: AbortSignal.timeout(3_000) }).then(
    () => true,
    () => false,
  );
  if (reachable) return undefined;
  const inside = readdirSync("/proc").filter((pid) => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      return cwd === workspace || cwd.startsWith(workspace + sep);
    } catch {
      return false;
    }
  });
  if (inside.length > 0) return undefined;
  return {
    proof: "stopped",
    observedAt: new Date(),
    detail: `${stateUrl} unreachable; no process with cwd in ${workspace}`,
  };
}

// A closed ticket keeps its reservation: its requirement may already be re-registered elsewhere,
// and reopening it must not resume a second implementation of the same change.
const terminalStateTypes = new Set(["completed", "canceled"]);
const terminalStatuses = new Set(["done", "canceled", "cancelled", "duplicate"]);

const taskId = taskIdFor(service, identifier);
const database = createDatabase(path);
try {
  const task = new WatcherStore(database.db).getTask(taskId);
  if (!task) throw new Error("The task is not known to the Watcher");
  if (
    terminalStateTypes.has(task.linearStateType ?? "") ||
    terminalStatuses.has(task.status.trim().toLowerCase())
  ) {
    console.log(
      JSON.stringify({ taskId, recovered: false, reason: `ticket is closed (${task.status})` }),
    );
    database.close();
    process.exit(1);
  }
  const state = deriveGitLabTaskState(getGitLabTaskEvents(database.db, taskId));
  if (!state) throw new Error("The task has no GitLab binding");
  const { requirement } = state;
  if (requirement.instance !== instance.origin || requirement.projectId !== projectId)
    throw new Error("The task is bound to another GitLab project");
  const token = readFileSync(tokenFile, "utf8").trim();
  const api = async (suffix: string) => {
    const response = await fetch(`${instance.origin}/api/v4/projects/${projectId}${suffix}`, {
      headers: { "PRIVATE-TOKEN": token },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`GitLab API request failed: ${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  };
  const [mr, target] = await Promise.all([
    api(`/merge_requests/${requirement.mrIid}`),
    api(`/repository/branches/${requirement.target}`),
  ]);
  if (mr.state !== "opened") throw new Error(`Merge request is ${String(mr.state)}`);
  const heads = {
    mergeRequestHead: String(mr.sha),
    targetHead: String((target.commit as { id?: unknown } | undefined)?.id),
  };
  let result = recoverGitLabLaunch(database.db, taskId, { holder: rebootProof(), ...heads });
  if (!result.recovered && result.reason === "reservation was made in the current boot") {
    const stateUrl = database.db
      .select({ url: services.url })
      .from(services)
      .where(eq(services.name, service))
      .get()?.url;
    const holder = await stoppedProof(stateUrl);
    if (holder) result = recoverGitLabLaunch(database.db, taskId, { holder, ...heads });
    else
      result = {
        recovered: false,
        reason: "reservation was made in the current boot and its holder may still be running",
      };
  }
  console.log(JSON.stringify({ taskId, mrIid: requirement.mrIid, ...result }));
  if (!result.recovered) process.exitCode = 1;
} finally {
  database.close();
}
