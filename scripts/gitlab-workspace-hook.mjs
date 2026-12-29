import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

import { fetchIssueState, headHasVerdict, isHandedOff } from "./verification/handoff.mjs";
import { patchPath, retryBusy, submitPatch } from "./verification/conflict.mjs";
import { injectFirstCandidate } from "./verification/fault-injection.mjs";
import { loadPolicy } from "./verification/policy.mjs";
import { gitLabEnvFor, readBindingFile } from "../watcher/src/config/gitlab-binding.ts";

// Trusted Symphony workspace hook for GitLab-bound tickets.
//   clone   (after_create): clone the lab project into the empty ticket workspace.
//   submit  (after_run):    once the ticket is in AXIOM_HANDOFF_STATUS, turn the agent's edits to
//                           policy-allowed files into exactly one commit on top of the current main
//                           and push it to the ticket's MR branch. Otherwise leave the workspace as is.
// Codex's sandbox cannot write .git or read the implementer credential; only this hook pushes.
const [action] = process.argv.slice(2);
// The instance (AXIOM_SERVICE, set per Symphony child) decides the GitLab project and tokens.
const env = gitLabEnvFor(process.env, process.env.AXIOM_SERVICE ?? "", readBindingFile);
const identifier = basename(process.cwd());
const instance = new URL(env.AXIOM_GITLAB_INSTANCE ?? "");
const { AXIOM_GITLAB_PROJECT_PATH: projectPath, AXIOM_POLICY_DIR: policyDirectory } = env;
const tokenFile = env.AXIOM_GITLAB_IMPLEMENTER_TOKEN_FILE;
if (
  !["clone", "submit"].includes(action) ||
  (instance.protocol !== "https:" && instance.origin !== "http://127.0.0.1:8929") ||
  !/^[\w.-]+\/[\w.-]+$/.test(projectPath ?? "") ||
  !/^[A-Z][A-Z0-9]*-[0-9]+$/.test(identifier) ||
  ![tokenFile, policyDirectory].every((path) => typeof path === "string" && isAbsolute(path))
)
  throw new Error("Invalid workspace hook configuration");

const remote = `${instance.origin}/${projectPath}.git`;
const branch = "lab-" + identifier.toLowerCase();
const header =
  "http.extraHeader=Authorization: Basic " +
  Buffer.from("oauth2:" + readFileSync(tokenFile, "utf8").trim()).toString("base64");
const git = (args, options = {}) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
const authenticated = (args) => git(["-c", header, ...args]);

if (action === "clone") {
  authenticated(["clone", "--quiet", "--origin", "origin", remote, "."]);
  git(["config", "user.name", "AXIOM Symphony"]);
  git(["config", "user.email", "symphony@axiom.invalid"]);
  console.log(JSON.stringify({ cloned: true, identifier }));
  process.exit(0);
}

const policy = loadPolicy(join(policyDirectory, identifier + ".json"));
// A recovered slot can be reserved again with the same generation and attempt.
// Bind the holder to the reservation event as well as the slot.
async function currentRunMatches(runId) {
  if (!env.AXIOM_WATCHER_DB || !env.AXIOM_SERVICE) return false;
  const { createDatabase } = await import("../watcher/src/persistence/database.ts");
  const { taskIdFor } = await import("../watcher/src/persistence/store.ts");
  const { getGitLabTaskEvents } = await import("../watcher/src/persistence/gitlab-journal.ts");
  const { getTaskEventsOfTypes } = await import("../watcher/src/persistence/task-event-store.ts");
  const { gitLabLaunchHolderEvent, parseLaunchHolder } =
    await import("../watcher/src/domain/gitlab-launch-holder.ts");
  const { gitLabLaunchReservedEvent, gitLabLaunchRecoveredEvent } =
    await import("../watcher/src/domain/gitlab-reconciliation.ts");
  const { deriveGitLabTaskState, pendingGitLabRetry, patchSubmission } =
    await import("../watcher/src/domain/gitlab-task-state.ts");
  const taskId = taskIdFor(env.AXIOM_SERVICE, identifier);
  const database = createDatabase(env.AXIOM_WATCHER_DB, { readonly: true });
  try {
    database.client.pragma("busy_timeout = 200");
    return database.db.transaction((tx) => {
      const events = getGitLabTaskEvents(tx, taskId);
      const state = deriveGitLabTaskState(events);
      if (state?.state !== "awaiting-verification") return false;
      const retry = pendingGitLabRetry(events);
      const attempt = (retry?.attempt ?? 0) + 1;
      const slot = JSON.stringify([state.requirement.generation, attempt]);
      const launch = events.findLast(
        (event) =>
          event.type === gitLabLaunchReservedEvent || event.type === gitLabLaunchRecoveredEvent,
      );
      if (launch?.type !== gitLabLaunchReservedEvent || launch.body !== slot) return false;
      const row = getTaskEventsOfTypes(tx, taskId, [gitLabLaunchHolderEvent], launch.id).at(-1);
      const holder = parseLaunchHolder(row?.body);
      return (
        holder?.runId === runId &&
        JSON.stringify(holder.slot) === slot &&
        JSON.parse(row.body).launchEventId === launch.id && {
          slot,
          launchEventId: launch.id,
          conflict: patchSubmission(events, state.requirement.generation),
          target: state.requirement.target,
        }
      );
    });
  } finally {
    database.close();
  }
}

if (!env.SYMPHONY_RUN_ID) throw new Error("SYMPHONY_RUN_ID が未設定のため提出を拒否しました");
const readRun = () => retryBusy(() => currentRunMatches(env.SYMPHONY_RUN_ID)).catch(() => false);
const run = await readRun();
if (!run)
  throw new Error(
    "SYMPHONY_RUN_ID と現在の起動枠の保持者との一致を確認できないため提出を拒否しました",
  );

// Publish only a handed-off candidate (see verification/handoff.mjs). Checked before touching git so
// an interrupted or failed run leaves the workspace exactly as the agent left it.
const handoffState = await fetchIssueState(identifier, { apiKey: env.LINEAR_API_KEY });
if (!isHandedOff(handoffState, env.AXIOM_HANDOFF_STATUS)) {
  console.log(
    JSON.stringify({
      submitted: false,
      identifier,
      reason: "not handed off",
      state: handoffState ?? null,
    }),
  );
  process.exit(0);
}
if (run.conflict) {
  const result = await submitPatch({
    remote,
    header,
    branch,
    target: policy.target,
    paths: policy.paths,
    base: run.conflict.base,
    head: run.conflict.head,
    patch: patchPath(run, policy.target),
    current: async () => (await readRun())?.launchEventId === run.launchEventId,
  });
  console.log(JSON.stringify({ submitted: true, identifier, branch, ...result }));
  process.exit(0);
}
authenticated(["fetch", "--quiet", "origin", policy.target, branch]);
const base = git(["rev-parse", `origin/${policy.target}`]).trim();
let mergeBase;
try {
  mergeBase = git(["merge-base", "HEAD", base]).trim();
} catch (cause) {
  throw new Error("共通祖先を確認できないため提出を拒否しました", { cause });
}
const fault = injectFirstCandidate({
  faultDir: env.AXIOM_FAULT_INJECTION_DIR,
  identifier,
  workspace: process.cwd(),
  allowedPaths: policy.paths,
});
function agentCommit() {
  const dir = mkdtempSync(join(git(["rev-parse", "--absolute-git-dir"]).trim(), "submit-"));
  const index = (args) =>
    git(args, { env: { ...process.env, GIT_INDEX_FILE: join(dir, "index") } });
  try {
    index(["read-tree", mergeBase]);
    // A path deleted in a prior submission can now be absent from both sides.
    const tracked = index(["ls-files", "-z", "--", ...policy.paths]).split("\0");
    const paths = policy.paths.filter(
      (path) => tracked.includes(path) || lstatSync(path, { throwIfNoEntry: false }),
    );
    if (paths.length) index(["add", "--", ...paths]);
    return git([
      "commit-tree",
      index(["write-tree"]).trim(),
      "-p",
      mergeBase,
      "-m",
      identifier,
    ]).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const agent = agentCommit();
// The agent commit's only parent is mergeBase, an ancestor of base, so git's own merge-base of
// (base, agent) is mergeBase. Check it instead of passing --merge-base (git >= 2.40; the pinned
// verifier image ships git 2.39).
if (git(["merge-base", "--all", base, agent]).trim() !== mergeBase)
  throw new Error("統合の基点が作業開始時の main と一致しないため提出を拒否しました");
let stagedTree;
try {
  stagedTree = git(
    ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", base, agent],
    { env: { ...process.env, GIT_ATTR_SOURCE: base } },
  ).split("\0")[0];
} catch (error) {
  if (error.status !== 1) throw error;
  const files = error.stdout.split("\0").slice(1).filter(Boolean);
  console.log(
    JSON.stringify({
      submitted: false,
      identifier,
      reason: "stale-base conflict",
      base,
      mergeBase,
      files,
    }),
  );
  process.exit(1);
}
const changes = (from) =>
  git(["diff", "--no-renames", "--name-only", "-z", from, stagedTree, "--"])
    .split("\0")
    .filter(Boolean);
const files = changes(base);
if (files.some((file) => !policy.paths.includes(file)))
  throw new Error("統合結果に許可範囲外の変更があります");
const refresh = changes(agent).filter((file) => policy.paths.includes(file));
function adopt(head) {
  if (refresh.length) git(["restore", "--source=" + head, "--worktree", "--", ...refresh]);
  git(["reset", "--quiet", "--mixed", head]);
}
if (!files.length) {
  adopt(base);
  console.log(JSON.stringify({ submitted: false, identifier, reason: "no allowed changes" }));
  process.exit(0);
}
const previous = git(["rev-parse", `origin/${branch}`]).trim();

if (
  previous !== base &&
  git(["rev-parse", `${previous}^`]).trim() === base &&
  git(["rev-parse", `${previous}^{tree}`]).trim() === stagedTree &&
  !(await headHasVerdict(env.AXIOM_WATCHER_DB, previous))
) {
  // The branch already holds this exact candidate, still awaiting its verdict; a new SHA would
  // only re-trigger verification. A head that already has a verdict cannot be verified for the
  // next attempt, so resubmitting the same tree after Rework gets a fresh commit instead.
  adopt(previous);
  console.log(
    JSON.stringify({ submitted: false, identifier, reason: "unchanged", head: previous }),
  );
  process.exit(0);
}
const message = fault.injected
  ? `${identifier}: fault-injected first candidate (experiment; replaces the agent's files: ${fault.files.join(", ")})`
  : `${identifier}: autonomous candidate`;
adopt(git(["commit-tree", stagedTree, "-p", base, "-m", message]).trim());
const head = git(["rev-parse", "HEAD"]).trim();
if (git(["rev-parse", "HEAD^"]).trim() !== base)
  throw new Error("Candidate is not a child of main");
authenticated([
  "push",
  "--quiet",
  `--force-with-lease=${branch}:${previous}`,
  "origin",
  `HEAD:refs/heads/${branch}`,
]);
console.log(
  JSON.stringify({
    submitted: true,
    identifier,
    branch,
    base,
    head,
    files,
    faultInjected: fault.injected,
  }),
);
