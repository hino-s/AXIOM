import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyCandidate } from "./verification/candidate.mjs";
import {
  gitLabEnvFor,
  readBindingFile,
  serviceOfTask,
} from "../watcher/src/config/gitlab-binding.ts";
import { isGitLabUnreachable, UNREACHABLE_EXIT_CODE } from "./verification/gitlab-reachability.mjs";
import {
  RUNTIME_CHECKOUT_EXIT_CODE,
  runtimeCheckoutProblem,
} from "./verification/runtime-checkout.mjs";
import { jobSteps, runnerTimeout } from "./verification/time-budget.mjs";

// Independent verification job for one GitLab-bound task. The Watcher starts it when the current
// implementation attempt has delivered a candidate. It reads the binding and the current launch
// slot from the Watcher DB (read-only), verifies the merge request head with the policy runner,
// and hands the report to the Evidence Gate, which publishes receipts and merges only a passing,
// still-current SHA. Exit 0: receipts published or nothing to do. Exit 3: no candidate yet.
// Exit 4: the candidate's parent is not the current target head (re-base needed).
// Exit 5: this job's own checkout is not clean main at origin/main (runtime-checkout.mjs).
// Exit 6: GitLab unreachable (gitlab-reachability.mjs).
const [taskId] = process.argv.slice(2);
// The task's own instance decides the GitLab project and tokens (gitlab-binding.ts).
const env = gitLabEnvFor(process.env, serviceOfTask(taskId ?? ""), readBindingFile);
const instance = new URL(env.AXIOM_GITLAB_INSTANCE ?? "");
const projectId = Number(env.AXIOM_GITLAB_PROJECT_ID);
const paths = {
  token: env.AXIOM_GITLAB_GATE_TOKEN_FILE,
  policies: env.AXIOM_POLICY_DIR,
  inbox: env.AXIOM_GITLAB_INBOX,
  watcherDb: env.AXIOM_WATCHER_DB,
  evidence: env.AXIOM_EVIDENCE_DIR,
};
const identifier = /^[\w-]+:([A-Z][A-Z0-9]*-[0-9]+)$/.exec(taskId ?? "")?.[1];
if (
  !identifier ||
  (instance.protocol !== "https:" && instance.origin !== "http://127.0.0.1:8929") ||
  !Number.isSafeInteger(projectId) ||
  projectId < 1 ||
  !Object.values(paths).every((path) => typeof path === "string" && isAbsolute(path))
)
  throw new Error("Invalid verification job configuration");

const scripts = fileURLToPath(new URL(".", import.meta.url));
// The checkout this job runs from is the trusted verifier; refuse to verify from anything but a
// clean main branch (see runtime-checkout.mjs).
const checkoutProblem = runtimeCheckoutProblem(join(scripts, ".."));
if (checkoutProblem) {
  console.error(`Refusing to verify from the runtime checkout: ${checkoutProblem}`);
  process.exit(RUNTIME_CHECKOUT_EXIT_CODE);
}
const { createDatabase } = await import("../watcher/src/persistence/database.ts");
const { getGitLabTaskEvents } = await import("../watcher/src/persistence/gitlab-journal.ts");
const { deriveGitLabTaskState } = await import("../watcher/src/domain/gitlab-task-state.ts");
const { conflictEvent, gitLabLaunchReservedEvent, gitLabVerificationEvent } =
  await import("../watcher/src/domain/gitlab-reconciliation.ts");

function currentSlot() {
  const database = createDatabase(paths.watcherDb, { readonly: true });
  try {
    const events = getGitLabTaskEvents(database.db, taskId);
    const state = deriveGitLabTaskState(events);
    if (state?.state !== "awaiting-verification") return undefined;
    const { requirement } = state;
    const launch = events.findLast(
      (event) =>
        event.type === gitLabLaunchReservedEvent &&
        JSON.parse(event.body ?? "null")?.[0] === requirement.generation,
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
      return receipt?.generation === requirement.generation && receipt?.attempt === attempt;
    });
    // A head that already has a verdict is not a new candidate for this attempt.
    const verifiedHeads = events
      .filter((event) => event.type === gitLabVerificationEvent || event.type === conflictEvent)
      .map((event) => JSON.parse(event.body ?? "null")?.head);
    return verified ? undefined : { requirement, attempt, verifiedHeads };
  } finally {
    database.close();
  }
}

const slot = currentSlot();
if (slot === "conflicted") process.exit(3);
if (!slot) process.exit(0);
const { requirement, attempt, verifiedHeads } = slot;
if (requirement.instance !== instance.origin || requirement.projectId !== projectId)
  throw new Error("The task is bound to another GitLab project");
const policyFile = join(paths.policies, identifier + ".json");
const token = readFileSync(paths.token, "utf8").trim();

async function api(path) {
  let response;
  try {
    response = await fetch(`${instance.origin}/api/v4/projects/${projectId}${path}`, {
      headers: { "PRIVATE-TOKEN": token },
      redirect: "error",
      signal: AbortSignal.timeout(jobSteps.gitLabRequest),
    });
  } catch (error) {
    if (isGitLabUnreachable(error)) gitLabUnreachable();
    throw error;
  }
  if (!response.ok) {
    if (isGitLabUnreachable({ status: response.status })) gitLabUnreachable();
    throw Object.assign(new Error("GitLab API request failed"), { status: response.status });
  }
  return response.json();
}
// GitLab could not be reached: no verdict, no slot consumed, a distinct exit code for the journal.
function gitLabUnreachable() {
  console.log(JSON.stringify({ taskId, gitlabUnreachable: true }));
  process.exit(UNREACHABLE_EXIT_CODE);
}

const [project, mr, main] = await Promise.all([
  api(""),
  api(`/merge_requests/${requirement.mrIid}`),
  api(`/repository/branches/${requirement.target}`),
]);
if (new URL(project.http_url_to_repo).origin !== instance.origin)
  throw new Error("Unexpected repository URL");
// The gate merges only a single commit on the current target head (fast-forward, no automatic
// rebase). A candidate prepared on an older target is reported as stale (exit 4) without running
// verification, so no verdict is formed for a head that cannot land; the Watcher re-bases it.
// A head already in the target history is the untouched bind-time branch, not a candidate.
const headCommit =
  mr.state === "opened" ? await api(`/repository/commits/${mr.sha}`) : { parent_ids: [] };
const mergeBase =
  mr.state === "opened" && mr.sha !== main.commit.id
    ? await api(
        `/repository/merge_base?refs[]=${encodeURIComponent(mr.sha)}&refs[]=${encodeURIComponent(main.commit.id)}`,
      )
    : undefined;
const classification = classifyCandidate({
  mrState: mr.state,
  head: mr.sha,
  target: main.commit.id,
  verifiedHeads,
  headParents: headCommit.parent_ids ?? [],
  mergeBase: mergeBase?.id,
});
if (classification === "none") {
  console.log(JSON.stringify({ taskId, attempt, candidate: false }));
  process.exit(3);
}
if (classification === "stale") {
  console.log(JSON.stringify({ taskId, attempt, head: mr.sha, base: main.commit.id, stale: true }));
  process.exit(4);
}

const startedAt = new Date();
const work = mkdtempSync(join(env.AXIOM_VERIFY_STAGE_ROOT ?? tmpdir(), "axiom-job-"));
try {
  const repository = join(work, "repository.git");
  const header = "Authorization: Basic " + Buffer.from("oauth2:" + token).toString("base64");
  execFileSync("git", ["init", "--quiet", "--bare", repository]);
  execFileSync(
    "git",
    [
      "-C",
      repository,
      "-c",
      "http.extraHeader=" + header,
      "fetch",
      "--quiet",
      "--no-tags",
      project.http_url_to_repo,
      mr.sha,
    ],
    { stdio: ["ignore", "ignore", "pipe"], timeout: jobSteps.fetch },
  );
  const runner = spawnSync(
    process.execPath,
    [
      join(scripts, "verification", "run-node-policy.mjs"),
      repository,
      mr.sha,
      policyFile,
      // The target head read from GitLab above: the verifier refuses a candidate on any other
      // parent, and measures main's regression names on it when the policy's came from elsewhere.
      main.commit.id,
    ],
    // GitLab reads + fetch + every verifier run + the gate stay at least 60 s under the Watcher's
    // 15 min SIGTERM (worst case 830 s; the arithmetic is in time-budget.mjs and pinned by its
    // test), so the job is never killed while the gate may be merging.
    { encoding: "utf8", timeout: runnerTimeout, maxBuffer: 1024 * 1024 },
  );
  if (runner.status !== 0 && runner.status !== 1)
    throw new Error("Verification runner unusable: " + (runner.stderr ?? "").slice(0, 300));
  const report = JSON.parse(runner.stdout);
  const gate = spawnSync(process.execPath, [join(scripts, "codex-workflow-gate.mjs")], {
    input: JSON.stringify({
      instance: instance.origin + "/",
      projectId,
      iid: requirement.mrIid,
      token,
      base: main.commit.id,
      report,
      inbox: paths.inbox,
      policyFile,
      binding: {
        taskId,
        generation: requirement.generation,
        attempt,
        watcherDb: paths.watcherDb,
      },
    }),
    encoding: "utf8",
    timeout: jobSteps.gate,
    maxBuffer: 1024 * 1024,
  });
  const gateResult = (() => {
    try {
      return JSON.parse(gate.stdout.trim().split("\n").at(-1));
    } catch {
      return { error: (gate.stderr ?? "").slice(0, 300) };
    }
  })();
  const record = {
    taskId,
    identifier,
    generation: requirement.generation,
    attempt,
    mrIid: requirement.mrIid,
    policy: requirement.policyVersion,
    head: mr.sha,
    base: main.commit.id,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    runnerExit: runner.status,
    report,
    gateExit: gate.status,
    gate: gateResult,
  };
  mkdirSync(paths.evidence, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(paths.evidence, `${identifier}-g${requirement.generation}-a${attempt}.json`),
    JSON.stringify(record, null, 2) + "\n",
    { mode: 0o600 },
  );
  console.log(
    JSON.stringify({
      taskId,
      attempt,
      head: mr.sha,
      verification: gateResult.evidence?.verification ?? null,
      publication: gateResult.landing?.publication ?? null,
    }),
  );
  if (report.failure === undefined && gateResult.landing?.publication !== "confirmed")
    process.exitCode = 1;
  if (report.failure !== undefined && gate.status !== 0 && !gateResult.evidence)
    process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
