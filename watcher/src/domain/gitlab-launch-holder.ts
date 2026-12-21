// Launch-slot holder records and the "superseded" holder proof.
//
// A launch reservation is held by one Symphony agent run. The reserving hook records who holds it:
// the host boot, the Symphony OS process (pid + kernel start time, so a reused pid is not mistaken
// for the same process) and the agent run id Symphony passes to its hooks (SYMPHONY_RUN_ID).
// A later launch of the same ticket may release the slot (through recoverGitLabLaunch, which still
// requires that no candidate was submitted) only if that holder provably cannot be running:
//   - the host rebooted since (different boot id), or
//   - the recorded Symphony process no longer exists (Symphony was restarted), or
//   - the same Symphony process is now launching a different run of the ticket (Symphony runs one
//     agent per issue, so the recorded run has ended),
// and, in every case, no process other than the current hook itself has its working directory in
// the ticket workspace (an orphaned Codex would still be writing there).

export const gitLabLaunchHolderEvent = "gitlab_launch_holder";

export interface SymphonyProcess {
  pid: number;
  /** Kernel start time of the process (clock ticks since boot, /proc/<pid>/stat field 22). */
  startTicks: string;
}

export interface LaunchHolder {
  slot: [number, number];
  bootId: string;
  symphony: SymphonyProcess;
  runId: string;
}

export function parseLaunchHolder(body: string | undefined): LaunchHolder | undefined {
  try {
    const value = JSON.parse(body ?? "null") as Partial<LaunchHolder> | null;
    if (
      !value ||
      !Array.isArray(value.slot) ||
      value.slot.length !== 2 ||
      !value.slot.every(Number.isSafeInteger) ||
      typeof value.bootId !== "string" ||
      !value.bootId ||
      !Number.isSafeInteger(value.symphony?.pid) ||
      typeof value.symphony?.startTicks !== "string" ||
      !/^[0-9]+$/.test(value.symphony.startTicks) ||
      typeof value.runId !== "string" ||
      !/^[0-9a-f]{32}$/.test(value.runId)
    )
      return undefined;
    return value as LaunchHolder;
  } catch {
    return undefined;
  }
}

export interface CurrentLaunch {
  bootId: string;
  symphony: SymphonyProcess;
  runId: string;
  /** True if a process with this pid and start time exists now. */
  processAlive: (process: SymphonyProcess) => boolean;
  /** Processes with their working directory in the workspace, excluding the current hook chain. */
  foreignWorkspaceProcesses: number[];
}

/** A detail string proving the holder cannot be running, or undefined when it may be. */
export function supersededProof(
  holder: LaunchHolder | undefined,
  current: CurrentLaunch,
): string | undefined {
  if (!holder) return undefined;
  if (current.foreignWorkspaceProcesses.length > 0) return undefined;
  const nothingLeft = "no other process has its working directory in the workspace";
  if (holder.bootId !== current.bootId)
    return `host rebooted since the reservation (boot ${holder.bootId} -> ${current.bootId}); ${nothingLeft}`;
  const same =
    holder.symphony.pid === current.symphony.pid &&
    holder.symphony.startTicks === current.symphony.startTicks;
  if (!same && !current.processAlive(holder.symphony))
    return `Symphony process ${holder.symphony.pid} (start ${holder.symphony.startTicks}) that held the slot has exited; ${nothingLeft}`;
  if (same && holder.runId !== current.runId)
    return `run ${holder.runId} was superseded by run ${current.runId} in the same Symphony process; ${nothingLeft}`;
  return undefined;
}
