import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  containerDeadlineMargin,
  containerDeadlineSeconds,
  jobWorstCase,
  jobSteps,
  runnerTimeout,
  runnerWorstCase,
  verifierTimeouts,
  watcherJobLimit,
} from "./time-budget.mjs";

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the Watcher's job limit is the one this budget is made for", () => {
  // gitlab-verification-dispatch.ts kills the job with SIGTERM after 15 min.
  assert.equal(watcherJobLimit, 15 * 60 * 1_000);
  assert.match(
    source("../../watcher/src/watcher/gitlab-verification-dispatch.ts"),
    /setTimeout\(\(\) => child\.kill\("SIGTERM"\), 15 \* 60 \* 1_000\)/,
  );
});

test("every verifier run, with its container removal, fits in the runner timeout", () => {
  for (const measured of [false, true]) {
    const sum = runnerWorstCase(measured);
    // 20 s stay for staging (git reads of up to 5000 preserved files) and process start.
    assert.ok(sum + 20_000 <= runnerTimeout, `measured=${measured}: ${sum} ms`);
  }
  assert.equal(runnerWorstCase(true), 600_000);
  assert.equal(runnerWorstCase(false), 550_000);
});

test("the whole job stays at least 60 s under the Watcher's kill", () => {
  assert.equal(jobWorstCase(), 830_000);
  assert.ok(jobWorstCase() + 60_000 <= watcherJobLimit);
  // The pieces the sum is made of.
  assert.equal(jobSteps.gitLabReads, 3 * jobSteps.gitLabRequest);
  assert.equal(
    jobWorstCase(),
    jobSteps.gitLabReads + jobSteps.fetch + runnerTimeout + jobSteps.gate,
  );
});

test("the job and the verifier use these constants, not their own numbers", () => {
  const job = source("../gitlab-verification-job.mjs");
  for (const use of [
    "AbortSignal.timeout(jobSteps.gitLabRequest)",
    "timeout: jobSteps.fetch",
    "timeout: runnerTimeout",
    "timeout: jobSteps.gate",
  ])
    assert.ok(job.includes(use), use);
  const runner = source("./run-node-policy.mjs");
  for (const key of Object.keys(verifierTimeouts))
    assert.ok(runner.includes(`verifierTimeouts.${key}`), key);
  // No literal timeouts left in either file.
  assert.doesNotMatch(job, /timeout[:(]\s*\d/);
  assert.doesNotMatch(runner, /timeout[:(]\s*\d|timeout = \d|, \d+_000\)/);
});

test("every container's own deadline comes after its run's timeout and bounds its life", () => {
  // The runner's execFileSync timeout must fire first, so a deadline stop never replaces the
  // runner's own timeout handling; the deadline only matters once the runner itself is gone.
  assert.equal(containerDeadlineMargin, 5_000);
  let longest = 0;
  for (const [key, timeout] of Object.entries(verifierTimeouts)) {
    if (key === "containerRemoval") continue;
    const deadline = containerDeadlineSeconds(timeout) * 1_000;
    assert.ok(deadline >= timeout + containerDeadlineMargin, key);
    assert.ok(deadline < timeout + containerDeadlineMargin + 1_000, key);
    longest = Math.max(longest, deadline);
  }
  // No verifier container outlives 245 s, whatever happens to the runner, the job or the Watcher.
  assert.equal(longest, 245_000);
  assert.equal(containerDeadlineSeconds(1), 6);
  const runner = source("./run-node-policy.mjs");
  assert.ok(runner.includes('"--timeout", String(containerDeadlineSeconds(timeout))'));
  assert.ok(runner.includes('"-t", "0"'));
});

test("two sequential database startups and six removals fit the runner", () => {
  assert.equal(verifierTimeouts.databaseStartup, 45000);
  for (const measured of [true, false]) {
    assert.equal(runnerWorstCase(measured, true), 360000);
    assert.ok(runnerWorstCase(measured, true) + 20000 <= runnerTimeout);
  }
});
