// before_run hook: reserve this ticket's GitLab launch slot (decision logic: src/watcher/launch-slot.ts).
//
//   node reserve-gitlab-launch.ts <watcher-db> <service>      (cwd: the ticket workspace)
//
// Gathers the host facts the decision needs: boot id, SYMPHONY_RUN_ID, the Symphony process
// (nearest beam.smp ancestor), this hook's ancestor chain, /proc and the GitLab heads. Exit 0 when
// reserved, 1 otherwise (the reason goes to stderr, i.e. the Symphony hook log).
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import type { SymphonyProcess } from "../src/domain/gitlab-launch-holder.ts";
import { createDatabase } from "../src/persistence/database.ts";
import { taskIdFor } from "../src/persistence/store.ts";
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

async function gitLabHeads(mrIid: number, target: string) {
  const instance = new URL(process.env.AXIOM_GITLAB_INSTANCE ?? "");
  const projectId = Number(process.env.AXIOM_GITLAB_PROJECT_ID);
  // A read_api token: the implementer token can push but has no API read scope (403
  // insufficient_scope, measured in Experiment 08 AXL-25).
  const tokenFile = process.env.AXIOM_GITLAB_READ_TOKEN_FILE ?? "";
  if (instance.protocol !== "https:" && instance.origin !== "http://127.0.0.1:8929")
    throw new Error("AXIOM_GITLAB_INSTANCE is not an allowed GitLab origin");
  if (!Number.isSafeInteger(projectId)) throw new Error("AXIOM_GITLAB_PROJECT_ID is not set");
  if (!isAbsolute(tokenFile)) throw new Error("AXIOM_GITLAB_READ_TOKEN_FILE is not set");
  const token = readFileSync(tokenFile, "utf8").trim();
  const api = async (suffix: string) => {
    const response = await fetch(`${instance.origin}/api/v4/projects/${projectId}${suffix}`, {
      headers: { "PRIVATE-TOKEN": token },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok)
      throw new Error(`GitLab API ${suffix.split("/")[1]} returned ${response.status}`);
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
  } else if (result.recovered) console.error(JSON.stringify({ autoRecovered: result.recovered }));
} finally {
  database.close();
}
