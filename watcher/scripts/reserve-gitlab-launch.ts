// before_run hook: reserve this ticket's GitLab launch slot.
//
//   node reserve-gitlab-launch.ts <watcher-db> <service>      (cwd: the ticket workspace)
//
// On success it records who holds the slot (gitlab-launch-holder.ts): boot id, the Symphony OS
// process (nearest beam.smp ancestor, pid + start time) and SYMPHONY_RUN_ID. If the slot is held
// and that holder provably cannot be running (host rebooted, its Symphony process exited, or a
// later run of the same Symphony process is launching now) and no other process works in the
// workspace, the slot is released through recoverGitLabLaunch (which still refuses closed tickets,
// verdicts and submitted candidates) and reserved again. Without a holder record, a run id or a
// Symphony ancestor nothing is released (fail closed). Exit 0 when reserved, 1 otherwise.
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, isAbsolute, sep } from "node:path";
import {
  gitLabLaunchHolderEvent,
  parseLaunchHolder,
  supersededProof,
  type SymphonyProcess,
} from "../src/domain/gitlab-launch-holder.ts";
import { gitLabLaunchReservedEvent } from "../src/domain/gitlab-reconciliation.ts";
import { deriveGitLabTaskState } from "../src/domain/gitlab-task-state.ts";
import { createDatabase } from "../src/persistence/database.ts";
import {
  getGitLabTaskEvents,
  recoverGitLabLaunch,
  reserveGitLabLaunch,
} from "../src/persistence/gitlab-journal.ts";
import { taskIdFor, WatcherStore } from "../src/persistence/store.ts";

const [path, service] = process.argv.slice(2);
const workspace = process.cwd();
const identifier = basename(workspace);
if (
  !path ||
  !isAbsolute(path) ||
  !lstatSync(path, { throwIfNoEntry: false })?.isFile() ||
  !service ||
  !/^[\w-]+$/.test(service) ||
  !/^[A-Z][A-Z0-9]*-[0-9]+$/.test(identifier)
)
  throw new Error(
    "Expected an existing absolute Watcher DB path, service name, and Linear workspace",
  );

function stat(pid: number): { comm: string; ppid: number; startTicks: string } | undefined {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = text.lastIndexOf(")");
    const fields = text.slice(close + 2).split(" ");
    return {
      comm: text.slice(text.indexOf("(") + 1, close),
      ppid: Number(fields[1]),
      startTicks: fields[19]!,
    };
  } catch {
    return undefined;
  }
}
/** This process and its ancestors up to (excluding) the nearest beam.smp, plus that process. */
function hookChain(): { chain: Set<number>; symphony?: SymphonyProcess } {
  const chain = new Set<number>();
  for (let pid = process.pid; pid > 1;) {
    const info = stat(pid);
    if (!info) break;
    if (info.comm === "beam.smp") return { chain, symphony: { pid, startTicks: info.startTicks } };
    chain.add(pid);
    pid = info.ppid;
  }
  return { chain };
}
const alive = (p: SymphonyProcess) => stat(p.pid)?.startTicks === p.startTicks;
function foreignWorkspaceProcesses(chain: Set<number>): number[] {
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .map(Number)
    .filter((pid) => {
      if (chain.has(pid)) return false;
      try {
        const cwd = readlinkSync(`/proc/${pid}/cwd`);
        return cwd === workspace || cwd.startsWith(workspace + sep);
      } catch (error) {
        // Only a process that has gone away is out of the workspace; one whose cwd cannot be read
        // (EACCES, a non-dumpable process) might be working there, so it blocks the release.
        const code = (error as NodeJS.ErrnoException).code;
        return code !== "ENOENT" && code !== "ESRCH";
      }
    });
}

async function gitLabHeads(mrIid: number, target: string) {
  const instance = new URL(process.env.AXIOM_GITLAB_INSTANCE ?? "");
  const projectId = Number(process.env.AXIOM_GITLAB_PROJECT_ID);
  const tokenFile = process.env.AXIOM_GITLAB_IMPLEMENTER_TOKEN_FILE ?? "";
  if (
    (instance.protocol !== "https:" && instance.origin !== "http://127.0.0.1:8929") ||
    !Number.isSafeInteger(projectId) ||
    !isAbsolute(tokenFile)
  )
    return undefined;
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
  const [mr, branch] = await Promise.all([
    api(`/merge_requests/${mrIid}`),
    api(`/repository/branches/${encodeURIComponent(target)}`),
  ]);
  if (mr.state !== "opened") return undefined;
  return {
    mergeRequestHead: String(mr.sha),
    targetHead: String((branch.commit as { id?: unknown } | undefined)?.id),
  };
}

const taskId = taskIdFor(service, identifier);
const runId = process.env.SYMPHONY_RUN_ID ?? "";
const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const { chain, symphony } = hookChain();
const database = createDatabase(path);
try {
  const store = new WatcherStore(database.db);
  const recordHolder = () => {
    if (!symphony || !/^[0-9a-f]{32}$/.test(runId)) return;
    const launch = getGitLabTaskEvents(database.db, taskId).findLast(
      (event) => event.type === gitLabLaunchReservedEvent,
    );
    if (!launch) return;
    store.addEvent({
      taskId,
      type: gitLabLaunchHolderEvent,
      actor: "symphony",
      body: JSON.stringify({
        slot: JSON.parse(launch.body ?? "null"),
        launchEventId: launch.id,
        bootId,
        symphony,
        runId,
      }),
    });
  };

  let attempt = reserveGitLabLaunch(database.db, taskId);
  if (attempt === undefined && symphony && /^[0-9a-f]{32}$/.test(runId)) {
    const events = getGitLabTaskEvents(database.db, taskId);
    const launch = events.findLast((event) => event.type === gitLabLaunchReservedEvent);
    const holderEvent = launch
      ? events.findLast(
          (event) =>
            event.type === gitLabLaunchHolderEvent &&
            event.id > launch.id &&
            (JSON.parse(event.body ?? "null") as { launchEventId?: number } | null)
              ?.launchEventId === launch.id,
        )
      : undefined;
    const detail = supersededProof(parseLaunchHolder(holderEvent?.body), {
      bootId,
      symphony,
      runId,
      processAlive: alive,
      foreignWorkspaceProcesses: foreignWorkspaceProcesses(chain),
    });
    const state = deriveGitLabTaskState(events);
    if (detail && state) {
      const heads = await gitLabHeads(state.requirement.mrIid, state.requirement.target).catch(
        () => undefined,
      );
      if (heads) {
        const result = recoverGitLabLaunch(database.db, taskId, {
          holder: { proof: "superseded", observedAt: new Date(), detail },
          ...heads,
        });
        console.error(JSON.stringify({ taskId, autoRecovery: result }));
        if (result.recovered) attempt = reserveGitLabLaunch(database.db, taskId);
      }
    }
  }
  if (attempt === undefined) {
    console.error("No authorized GitLab launch slot");
    process.exitCode = 1;
  } else recordHolder();
} finally {
  database.close();
}
