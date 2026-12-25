// before_run hook: reserve this ticket's GitLab launch slot (decision logic: src/watcher/launch-slot.ts).
//
//   node reserve-gitlab-launch.ts <watcher-db> <service>      (cwd: the ticket workspace)
//
// Gathers the host facts the decision needs: boot id, SYMPHONY_RUN_ID, the Symphony process
// (nearest beam.smp ancestor), this hook's ancestor chain, /proc and the GitLab heads. Exit 0 when
// reserved, 1 otherwise (the reason goes to stderr, i.e. the Symphony hook log).
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getGitLabTaskEvents } from "../src/persistence/gitlab-journal.ts";
import { pendingGitLabRetry } from "../src/domain/gitlab-task-state.ts";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import type { SymphonyProcess } from "../src/domain/gitlab-launch-holder.ts";
import { createDatabase } from "../src/persistence/database.ts";
import { taskIdFor } from "../src/persistence/store.ts";
import { readGitLabHeads, type HeadsRequirement } from "../src/watcher/gitlab-heads.ts";
import { gitLabEnvFor, readBindingFile } from "../src/config/gitlab-binding.ts";
import { reserveLaunchSlot, type ProcReader } from "../src/watcher/launch-slot.ts";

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

function stat(pid: number) {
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
const proc: ProcReader = {
  pids: () =>
    readdirSync("/proc")
      .filter((entry) => /^\d+$/.test(entry))
      .map(Number),
  cwd: (pid) => readlinkSync(`/proc/${pid}/cwd`),
  status: (pid) => {
    const info = stat(pid);
    if (!info) return undefined;
    try {
      const uid = /^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];
      if (uid === undefined) return undefined;
      return { uid: Number(uid), ppid: info.ppid, startTicks: BigInt(info.startTicks) };
    } catch {
      return undefined;
    }
  },
  cgroup: (pid) => cgroupOf(pid),
};
function cgroupOf(pid: number | "self"): string | undefined {
  try {
    const line = readFileSync(`/proc/${pid}/cgroup`, "utf8")
      .split("\n")
      .find((l) => l.startsWith("0::"));
    return line?.slice(3);
  } catch {
    return undefined;
  }
}
// The user's slice (its user manager's delegated subtree plus its login sessions and cron/at jobs);
// "/" when this hook does not run under its own user's slice (then nothing is excluded).
const hookUid = process.getuid?.() ?? -1;
const userSlice = /^(\/user\.slice\/user-(\d+)\.slice)\/user@(\d+)\.service(?:\/|$)/.exec(
  cgroupOf("self") ?? "",
);
const delegatedCgroup =
  userSlice && Number(userSlice[2]) === hookUid && Number(userSlice[3]) === hookUid
    ? userSlice[1]!
    : "/";
// This process and its ancestors up to (excluding) the nearest beam.smp, plus that process.
const chain = new Set<number>();
let symphony: SymphonyProcess | undefined;
for (let pid = process.pid; pid > 1;) {
  const info = stat(pid);
  if (!info) break;
  if (info.comm === "beam.smp") {
    symphony = { pid, startTicks: info.startTicks };
    break;
  }
  chain.add(pid);
  pid = info.ppid;
}

const gitLabHeads = (requirement: HeadsRequirement) =>
  readGitLabHeads(requirement, {
    // The service given by the hook decides the GitLab project and read token.
    env: gitLabEnvFor(process.env, service, readBindingFile),
    readFile: (file) => readFileSync(file, "utf8"),
    fetch,
  });

const database = createDatabase(path);
try {
  const result = await reserveLaunchSlot(database.db, {
    taskId: taskIdFor(service, identifier),
    workspace,
    bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    runId: process.env.SYMPHONY_RUN_ID ?? "",
    symphony,
    chain,
    delegatedCgroup,
    hookUid,
    proc,
    gitLabHeads,
    now: () => new Date(),
  });
  if (!result.reserved) {
    console.error(`No authorized GitLab launch slot: ${result.reason}`);
    process.exitCode = 1;
  } else {
    if (result.recovered) console.error(JSON.stringify({ autoRecovered: result.recovered }));
    const retry = pendingGitLabRetry(
      getGitLabTaskEvents(database.db, taskIdFor(service, identifier)),
    );
    if (retry?.conflict && retry.attempt + 1 === result.attempt) {
      execFileSync(
        process.execPath,
        [
          fileURLToPath(new URL("../../scripts/gitlab-workspace-hook.mjs", import.meta.url)),
          "rework",
          retry.conflict.base,
        ],
        { env: { ...process.env, AXIOM_SERVICE: service }, stdio: "inherit" },
      );
    }
  }
} finally {
  database.close();
}
