import { fileURLToPath } from "node:url";
import { publishBase } from "./verification/conflict.mjs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { headHasVerdict } from "./verification/handoff.mjs";
import {
  gitLabEnvFor,
  readBindingFile,
  serviceOfTask,
} from "../watcher/src/config/gitlab-binding.ts";
import { loadPolicy } from "./verification/policy.mjs";
import { rebaseCandidate, rebaseRefusal } from "./verification/rebase.mjs";

// Re-bases the handed-off candidate of one GitLab-bound task after its target branch advanced
// (the gate reports unexpected-parent and never merges it). Started by the Watcher when the
// verification job exits 4. Runs only for the current, still unverified launch slot; pushes with
// the implementer credential (lab-* branches only) using a lease on the old head. Prints one JSON
// line. Exit 0: rebased or nothing to do. Exit 5: refused (conflict, scope, unexpected history).
const [taskId] = process.argv.slice(2);
// The task's own instance decides the GitLab project and tokens (gitlab-binding.ts).
const env = gitLabEnvFor(process.env, serviceOfTask(taskId ?? ""), readBindingFile);
const instance = new URL(env.AXIOM_GITLAB_INSTANCE ?? "");
const projectPath = env.AXIOM_GITLAB_PROJECT_PATH ?? "";
const paths = {
  token: env.AXIOM_GITLAB_IMPLEMENTER_TOKEN_FILE,
  policies: env.AXIOM_POLICY_DIR,
  watcherDb: env.AXIOM_WATCHER_DB,
};
const identifier = /^[\w-]+:([A-Z][A-Z0-9]*-[0-9]+)$/.exec(taskId ?? "")?.[1];
if (
  !identifier ||
  (instance.protocol !== "https:" && instance.origin !== "http://127.0.0.1:8929") ||
  !/^[\w.-]+\/[\w.-]+$/.test(projectPath) ||
  !Object.values(paths).every((path) => typeof path === "string" && isAbsolute(path))
)
  throw new Error("Invalid rebase configuration");

const { createDatabase } = await import("../watcher/src/persistence/database.ts");
const { getGitLabTaskEvents } = await import("../watcher/src/persistence/gitlab-journal.ts");
const { deriveGitLabTaskState } = await import("../watcher/src/domain/gitlab-task-state.ts");
const { conflictEvent, gitLabLaunchReservedEvent, gitLabVerificationEvent } =
  await import("../watcher/src/domain/gitlab-reconciliation.ts");

function pendingSlot() {
  const database = createDatabase(paths.watcherDb, { readonly: true });
  try {
    const events = getGitLabTaskEvents(database.db, taskId);
    const state = deriveGitLabTaskState(events);
    if (state?.state !== "awaiting-verification") return undefined;
    const { generation } = state.requirement;
    const launch = events.findLast(
      (event) =>
        event.type === gitLabLaunchReservedEvent &&
        JSON.parse(event.body ?? "null")?.[0] === generation,
    );
    if (!launch) return undefined;
    const attempt = JSON.parse(launch.body)[1];
    const sendBacks = events
      .filter((event) => event.type === conflictEvent)
      .map((event) => JSON.parse(event.body));
    if (sendBacks.some((conflict) => JSON.stringify(conflict.slot) === launch.body))
      return "conflicted";
    const verified = events.some((event) => {
      if (event.type !== gitLabVerificationEvent) return false;
      const receipt = JSON.parse(event.body ?? "null");
      return receipt?.generation === generation && receipt?.attempt === attempt;
    });
    return verified
      ? undefined
      : {
          requirement: state.requirement,
          attempt,
          conflictHeads: sendBacks.map((conflict) => conflict.head),
        };
  } finally {
    database.close();
  }
}

let work;
const done = (result, code = 0) => {
  if (work) rmSync(work, { recursive: true, force: true });
  console.log(JSON.stringify({ taskId, ...result }));
  process.exit(code);
};
const slot = pendingSlot();
if (slot === "conflicted") done({ rebased: false, reason: "conflicted slot" }, 3);
if (!slot) done({ rebased: false, reason: "no pending launch slot" });
const policy = loadPolicy(join(paths.policies, identifier + ".json"));
if (slot.requirement.target !== policy.target) throw new Error("Policy target mismatch");
const branch = "lab-" + identifier.toLowerCase();
const header =
  "http.extraHeader=Authorization: Basic " +
  Buffer.from("oauth2:" + readFileSync(paths.token, "utf8").trim()).toString("base64");
const remote = `${instance.origin}/${projectPath}.git`;

work = mkdtempSync(join(env.AXIOM_VERIFY_STAGE_ROOT ?? tmpdir(), "axiom-rebase-"));
try {
  const repository = join(work, "repository.git");
  const git = (args) =>
    execFileSync("git", ["-C", repository, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    }).trim();
  execFileSync("git", ["init", "--quiet", "--bare", repository]);
  git([
    "-c",
    header,
    "fetch",
    "--quiet",
    "--no-tags",
    remote,
    `+refs/heads/${policy.target}:refs/remotes/origin/${policy.target}`,
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  ]);
  const target = git(["rev-parse", `refs/remotes/origin/${policy.target}`]);
  const head = git(["rev-parse", `refs/remotes/origin/${branch}`]);
  if (slot.conflictHeads.includes(head))
    done({ rebased: false, reason: "conflicted head", head }, 3);
  if (await headHasVerdict(paths.watcherDb, head))
    done({ rebased: false, reason: "the candidate already has a verdict", head });
  const result = rebaseCandidate({
    repository,
    head,
    target,
    paths: policy.paths,
    message: `${identifier}: autonomous candidate\n\nRebased-from: ${head}\nAttempt: ${slot.requirement.generation}/${slot.attempt}`,
  });
  if (result.status === "not-stale") done({ rebased: false, reason: "not stale", head });
  if (result.status === "conflict") {
    try {
      const root =
        env.AXIOM_TICKET_WORKSPACE_ROOT ??
        fileURLToPath(
          new URL("../data/symphony/workspaces/" + serviceOfTask(taskId) + "/", import.meta.url),
        );
      if (!root || !isAbsolute(root)) throw Error();
      publishBase(repository, target, join(root, identifier));
    } catch {
      done({ rebased: false, reason: "base publication failed", head }, 5);
    }
  }
  if (result.status !== "rebased")
    done(rebaseRefusal(result, head, [slot.requirement.generation, slot.attempt]), 5);
  git([
    "-c",
    header,
    "push",
    "--quiet",
    `--force-with-lease=refs/heads/${branch}:${head}`,
    remote,
    `${result.head}:refs/heads/${branch}`,
  ]);
  done({
    rebased: true,
    attempt: [slot.requirement.generation, slot.attempt],
    from: result.from,
    head: result.head,
    base: result.base,
    previousBase: result.previousBase,
  });
} finally {
  rmSync(work, { recursive: true, force: true });
}
