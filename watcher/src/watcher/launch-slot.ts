// Launch-slot reservation with automatic release of a provably ended holder (before_run hook logic).
// The script watcher/scripts/reserve-gitlab-launch.ts only gathers the host facts (/proc, boot id,
// SYMPHONY_RUN_ID, GitLab heads) and calls reserveLaunchSlot; everything that decides is here.
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { fileURLToPath } from "node:url";
import { serviceOfTask } from "../config/gitlab-binding.ts";
import { sep } from "node:path";

import {
  gitLabLaunchHolderEvent,
  parseLaunchHolder,
  supersededProof,
  type LaunchHolder,
  type SymphonyProcess,
} from "../domain/gitlab-launch-holder.ts";
import { gitLabLaunchReservedEvent } from "../domain/gitlab-reconciliation.ts";
import { deriveGitLabTaskState } from "../domain/gitlab-task-state.ts";
import type { WatcherDatabase } from "../persistence/database.ts";
import {
  getGitLabTaskEvents,
  recoverGitLabLaunch,
  reserveGitLabLaunch,
} from "../persistence/gitlab-journal.ts";
import { getTaskEventsOfTypes } from "../persistence/task-event-store.ts";
import { WatcherStore } from "../persistence/store.ts";
import type { HeadsRequirement } from "./gitlab-heads.ts";

/** Read access to /proc, injectable for tests. */
export interface ProcReader {
  pids(): number[];
  /** readlink /proc/<pid>/cwd; throws an errno error (ENOENT when the process is gone). */
  cwd(pid: number): string;
  /** Real uid, parent pid and start time (clock ticks since boot); undefined when unreadable. */
  status(pid: number): { uid: number; ppid: number; startTicks: bigint } | undefined;
  /** The cgroup v2 path (the `0::` line of /proc/<pid>/cgroup); undefined when unreadable. */
  cgroup(pid: number): string | undefined;
}

/**
 * Whether a process in `cgroup` could descend from a run of this hook's user. Descendants inherit
 * their parent's cgroup and an unprivileged process can only move within the subtree delegated to
 * the user (user@<uid>.service); the user's login sessions and cron/at jobs (session-N.scope) also
 * live in user-<uid>.slice, so the whole slice counts. Unknown or relative placement counts as inside.
 */
function mayDescend(cgroup: string | undefined, delegatedCgroup: string): boolean {
  if (cgroup === undefined || !cgroup.startsWith("/") || cgroup.split("/").includes(".."))
    return true;
  if (delegatedCgroup === "/" || !delegatedCgroup.startsWith("/")) return true;
  return cgroup === delegatedCgroup || cgroup.startsWith(`${delegatedCgroup}/`);
}

/**
 * Processes that may be working in the workspace, excluding the hook's own ancestor chain.
 * A process whose cwd cannot be read blocks the release unless it cannot descend from the holder
 * run: a kernel thread, a process started before the holder's Symphony process (descendants of the
 * holder run start after it), a process whose cgroup lies outside the user's delegated cgroup tree,
 * or any process when the holder was recorded in an earlier boot.
 * A process whose status cannot be read either always blocks.
 */
export function workspaceProcesses(
  proc: ProcReader,
  workspace: string,
  chain: ReadonlySet<number>,
  /** Start ticks of the holder's Symphony process in this boot; undefined if it held in another boot. */
  descendantsStartAfter: bigint | undefined,
  /** The cgroup subtree of the hook's user (user-<uid>.slice; "/" when unknown: nothing is excluded). */
  delegatedCgroup: string,
  /** uid of the hook's user: such processes are never excluded by cgroup. */
  hookUid: number,
): { pid: number; reason: string }[] {
  const found: { pid: number; reason: string }[] = [];
  for (const pid of proc.pids()) {
    if (chain.has(pid)) continue;
    let cwd: string;
    try {
      cwd = proc.cwd(pid);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") continue;
      const status = proc.status(pid);
      if (!status) {
        found.push({ pid, reason: `cwd and status unreadable (${code})` });
        continue;
      }
      if (pid === 2 || status.ppid === 2) continue; // kernel thread
      if (descendantsStartAfter === undefined || status.startTicks < descendantsStartAfter)
        continue;
      const cgroup = proc.cgroup(pid);
      // The hook user's own processes may belong to the holder whatever their cgroup (e.g. a job of
      // the user that pam_systemd failed to move); only other users' processes can be excluded.
      if (status.uid !== hookUid && !mayDescend(cgroup, delegatedCgroup)) continue;
      found.push({
        pid,
        reason: `cwd unreadable (${code}), uid ${status.uid}, cgroup ${cgroup ?? "unreadable"}, started after the holder's Symphony`,
      });
      continue;
    }
    if (cwd === workspace || cwd.startsWith(workspace + sep))
      found.push({ pid, reason: `cwd ${cwd}` });
  }
  return found;
}

export interface LaunchContext {
  taskId: string;
  workspace: string;
  bootId: string;
  runId: string;
  /** The Symphony process running this hook, or undefined when it was not found. */
  symphony: SymphonyProcess | undefined;
  chain: ReadonlySet<number>;
  /** cgroup subtree of the hook's user (user-<uid>.slice), "/" when unknown. */
  delegatedCgroup: string;
  /** uid of the hook's user. */
  hookUid: number;
  proc: ProcReader;
  /** Heads of the task's merge request and target (undefined when the MR is not open); throws why not. */
  gitLabHeads: (
    requirement: HeadsRequirement,
  ) => Promise<{ mergeRequestHead: string; targetHead: string } | undefined>;
  now: () => Date;
}

export type LaunchReservation =
  | { reserved: true; attempt: number; recovered?: string }
  | { reserved: false; reason: string };

const validRunId = (runId: string) => /^[0-9a-f]{32}$/.test(runId);

function currentHolder(db: WatcherDatabase, taskId: string): LaunchHolder | undefined {
  const launch = getGitLabTaskEvents(db, taskId).findLast(
    (event) => event.type === gitLabLaunchReservedEvent,
  );
  if (!launch) return undefined;
  const row = getTaskEventsOfTypes(db, taskId, [gitLabLaunchHolderEvent]).findLast((event) => {
    const body = JSON.parse(event.body ?? "null") as { launchEventId?: unknown } | null;
    return event.id > launch.id && body?.launchEventId === launch.id;
  });
  const holder = parseLaunchHolder(row?.body);
  const slot = JSON.parse(launch.body ?? "null") as unknown;
  // The holder must describe this very reservation.
  return holder && JSON.stringify(holder.slot) === JSON.stringify(slot) ? holder : undefined;
}

function recordHolder(db: WatcherDatabase, context: LaunchContext) {
  const launch = getGitLabTaskEvents(db, context.taskId).findLast(
    (event) => event.type === gitLabLaunchReservedEvent,
  );
  if (!launch || !context.symphony || !validRunId(context.runId)) return;
  new WatcherStore(db).addEvent({
    taskId: context.taskId,
    type: gitLabLaunchHolderEvent,
    actor: "symphony",
    body: JSON.stringify({
      slot: JSON.parse(launch.body ?? "null"),
      launchEventId: launch.id,
      bootId: context.bootId,
      symphony: context.symphony,
      runId: context.runId,
    }),
  });
}

// spawnSync exposes the process group leader's pid even when the deadline expires.
export function runReworkHook(command: string, args: string[], options: SpawnSyncOptions) {
  const groupOptions = { ...options, detached: true, killSignal: "SIGKILL" as const };
  const result = spawnSync(command, args, groupOptions);
  if (result.error) {
    if (result.pid > 0) {
      try {
        process.kill(-result.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    throw result.error;
  }
  if (result.status !== 0)
    throw new Error(`Workspace rework failed (${result.signal ?? result.status})`);
}

export async function reserveLaunchSlot(
  db: WatcherDatabase,
  context: LaunchContext,
  runHook: (command: string, args: string[], options: SpawnSyncOptions) => void = runReworkHook,
): Promise<LaunchReservation> {
  const reserve = (recovered?: string): LaunchReservation | undefined => {
    let prepared = false;
    const attempt = reserveGitLabLaunch(db, context.taskId, (base) => {
      prepared = true;
      runHook(
        process.execPath,
        [
          fileURLToPath(new URL("../../../scripts/gitlab-workspace-hook.mjs", import.meta.url)),
          "rework",
          base,
        ],
        {
          cwd: context.workspace,
          env: { ...process.env, AXIOM_SERVICE: serviceOfTask(context.taskId) },
          stdio: "inherit",
          timeout: 120_000,
        },
      );
    });
    if (attempt === undefined && prepared)
      return { reserved: false, reason: "task changed during workspace reset; retry before_run" };
    if (attempt === undefined) return undefined;
    recordHolder(db, context);
    return recovered ? { reserved: true, attempt, recovered } : { reserved: true, attempt };
  };
  const first = reserve();
  if (first) return first;
  if (!context.symphony || !validRunId(context.runId))
    return {
      reserved: false,
      reason: "slot held; no Symphony run identity to prove the holder ended",
    };
  const holder = currentHolder(db, context.taskId);
  if (!holder)
    return { reserved: false, reason: "slot held by a reservation without a holder record" };
  const foreign = workspaceProcesses(
    context.proc,
    context.workspace,
    context.chain,
    holder.bootId === context.bootId ? BigInt(holder.symphony.startTicks) : undefined,
    context.delegatedCgroup,
    context.hookUid,
  );
  const detail = supersededProof(holder, {
    bootId: context.bootId,
    symphony: context.symphony,
    runId: context.runId,
    processAlive: (p) => context.proc.status(p.pid)?.startTicks === BigInt(p.startTicks),
    foreignWorkspaceProcesses: foreign.map((f) => f.pid),
  });
  if (!detail)
    return {
      reserved: false,
      reason: foreign.length
        ? `slot held; processes may be working in the workspace: ${foreign.map((f) => `${f.pid} (${f.reason})`).join(", ")}`
        : "slot held by a run that may still be running",
    };
  const state = deriveGitLabTaskState(getGitLabTaskEvents(db, context.taskId));
  if (!state) return { reserved: false, reason: "slot held; the task is not bound to GitLab" };
  let heads: { mergeRequestHead: string; targetHead: string } | undefined;
  try {
    heads = await context.gitLabHeads(state.requirement);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { reserved: false, reason: `slot held; GitLab heads could not be read: ${message}` };
  }
  if (!heads) return { reserved: false, reason: "slot held; the merge request is not open" };
  const result = recoverGitLabLaunch(db, context.taskId, {
    holder: { proof: "superseded", observedAt: context.now(), detail },
    ...heads,
  });
  if (!result.recovered)
    return { reserved: false, reason: `slot held; recovery refused: ${result.reason}` };
  return (
    reserve(detail) ?? { reserved: false, reason: "slot released but could not be reserved again" }
  );
}
