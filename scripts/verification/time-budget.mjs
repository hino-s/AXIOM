// Time budget of one verification job, so that it always ends before the Watcher kills it.
// gitlab-verification-dispatch.ts sends SIGTERM after 15 min; a job killed during the gate step
// could leave no evidence while an orphaned gate child still merges, so the job's worst case must
// stay well below that limit (time-budget.test.mjs pins every sum below).
//
//   verifier runs (run-node-policy.mjs), each + up to 10 s `podman rm -f`:
//     acceptance 120 + candidate tests 90 + format 60                          = 270 s (+30 s rm)
//     the base candidate tests (test preservation, 90 s + rm) run concurrently with the candidate
//     tests in their own container, so they add nothing to the critical path; multiple candidate
//     test files run one after another inside that 90 s
//     regression 240                                     (policy's names)     = 240 s (+10 s rm)
//     or regression 140 + base regression 140             (measured on base)   = 280 s (+20 s rm)
//     worst case: 270 + 30 + 280 + 20 = 600 s (550 s without a base run)
//     mysql excludes format and regression. Candidate and base start their databases in parallel
//     and wait for both before running Node. Acceptance and candidate each need three removals.
//     mysql worst case: 120 + 90 + 2 × 45 startup + 6 × 10 cleanup = 360 s
//   runner timeout 620 s: worst case + 20 s for staging and process start
//   job (gitlab-verification-job.mjs): 3 sequential GitLab reads of 10 s (30 s) + fetch 60 s
//     + runner 620 s + gate 120 s = 830 s, 70 s under the Watcher's 900 s
// The Watcher suite takes about 30 s inside the verifier container.
//
// Container deadlines: each `podman run` also gets `--timeout` = its run's timeout + 5 s
// (containerDeadlineSeconds). conmon enforces it, and conmon runs in its own libpod-conmon scope,
// so the container stops and `--rm` removes it even when the runner, the job or the Watcher unit
// was killed first (measured, design B). It adds nothing to the sums above: the runner's own
// timeout fires 5 s earlier, the podman CLI exits on that SIGTERM at once, and the removal
// (`podman rm -f -t 0`, SIGKILL without podman's 10 s stop wait) ends the container. No verifier
// container outlives 245 s.
export const watcherJobLimit = 900_000;

export const verifierTimeouts = {
  databaseStartup: 45_000,
  acceptance: 120_000,
  baseCandidateTests: 90_000,
  candidateTests: 90_000,
  regression: 240_000,
  // Both regression runs when main's names are measured on the candidate's base.
  measuredRegression: 140_000,
  format: 60_000,
  containerRemoval: 10_000,
};

export const runnerTimeout = 620_000;

export const containerDeadlineMargin = 5_000;

/** `podman run --timeout` (whole seconds) for a run whose runner timeout is `timeout` ms. */
export function containerDeadlineSeconds(timeout) {
  return Math.ceil((timeout + containerDeadlineMargin) / 1_000);
}

export const jobSteps = {
  gitLabRequest: 10_000,
  // Project/MR/branch in parallel, then the head commit, then the merge base.
  gitLabReads: 30_000,
  fetch: 60_000,
  gate: 120_000,
};

/** Critical path of container runs and removals in one verifier run. */
export function runnerWorstCase(measured, database = false) {
  const t = verifierTimeouts;
  if (database)
    return (
      t.acceptance +
      Math.max(t.candidateTests, t.baseCandidateTests) +
      2 * t.databaseStartup +
      6 * t.containerRemoval
    );
  const regression = measured ? 2 * t.measuredRegression : t.regression;
  const runs = measured ? 5 : 4;
  // Independent stages run concurrently, including their removals.
  return (
    t.acceptance +
    Math.max(t.candidateTests, t.baseCandidateTests) +
    t.format +
    regression +
    runs * t.containerRemoval
  );
}

/** The job's worst case: GitLab reads, fetch, the runner and the gate, one after another. */
export function jobWorstCase() {
  return jobSteps.gitLabReads + jobSteps.fetch + runnerTimeout + jobSteps.gate;
}
