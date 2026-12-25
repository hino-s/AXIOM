import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { WebAPIRequestError } from "@slack/web-api";

import {
  SLACK_TRANSPORT_FAILURE_SKIP_MS,
  skipCallsAfterTransportFailure,
} from "../config/slack-client-options.ts";
import { runWatcherPollingLoop } from "./polling-loop.ts";
import { SLACK_APP_START_DEADLINE_MS, SLACK_APP_STOP_DEADLINE_MS } from "./slack-app-lifecycle.ts";
import {
  createWatcherPoll,
  PERIODIC_MAINTENANCE_INTERVAL_MS,
  POLL_FAILURE_RETRY_INTERVAL_MS,
} from "./watcher-poll.ts";

// One Slack call while Slack hangs: 3 attempts × 10 s timeout + 0.5 s + 1 s backoff, pinned by
// slackClientOptions() and its tests.
const HUNG_CALL_MS = 31_500;
// The slowest call that still succeeds: two timeouts and their backoff, then an answer that takes
// up to the 3rd attempt's own 10 s timeout, so as long as a call that fails.
const SLOW_SUCCESS_MS = 31_500;
// From systemd starting the unit to start-watcher.ts running: run-axiom.sh, two nested pnpm, node
// and the module imports (about 1.2 s measured by the reviewer; rounded up).
const PROCESS_STARTUP_MS = 2_000;
// axiom-watcher.service RestartSec=15; the H2 drop-in sets StartLimitIntervalSec=30min and
// StartLimitBurst=5, so the 6th start is refused only if 5 whole cycles fit in 30 min.
const RESTART_SEC_MS = 15_000;
// After the process exits, systemd sends SIGTERM to the rest of the unit's cgroup and waits up to
// TimeoutStopSec, then SIGKILLs what is left. An in-flight verification (`podman run`; container
// PID 1 node ignores the forwarded SIGTERM) waits that out in full. TimeoutStopSec comes from the
// H2b drop-in axiom-watcher.service.d/stop-timeout.conf (staging/h2b; its test asserts it equals
// this value). Without it the unit default is 90 s and 5 cycles do not fit the window.
const SYSTEMD_TIMEOUT_STOP_MS = 10_000;
const UNIT_DEFAULT_TIMEOUT_STOP_MS = 90_000;
// The SIGKILL after TimeoutStopSec, until the unit is inactive: 0.05-0.22 s in the probe
// (staging/h2b/evidence/probe-*.log: 90050 ms for 90 s, 15216 ms for 15 s, 10155 ms for 10 s).
// Not modelled: a process in D state survives SIGKILL and systemd repeats the stop, up to about
// 4 × TimeoutStopSec in total.
const SIGKILL_MS = 250;
const START_LIMIT_WINDOW_MS = 30 * 60_000;
// The requirement: StartLimitBurst=5 starts within StartLimitIntervalSec, so a cycle ≤ 360 s.
const MAX_CYCLE_MS = START_LIMIT_WINDOW_MS / 5;
// Kept below MAX_CYCLE_MS for what the model leaves out (see hungSlackCycle).
const MIN_MARGIN_MS = 45_000;
const POLL_INTERVAL_MS = 3_000; // resolve.ts POLL_INTERVAL_MS
// Non-Slack time per cycle allowed for here: config/Linear resolution at start-up and the
// GitLab/Linear cycles of each maintenance pass.
const NON_SLACK_STARTUP_MS = 10_000;
const NON_SLACK_MAINTENANCE_MS = 10_000;

/**
 * One Watcher process while Slack hangs, on a fake clock, from process start to the next start,
 * built from the real poll, polling loop and Slack transport skip and the real deadlines, shaped
 * like start-watcher.ts (worst case at each step):
 *  - process start-up (run-axiom.sh, pnpm, node, imports);
 *  - start-up: the start-watcher auth.test answers only on its 3rd attempt (it must answer, or
 *    the process exits at once), the host boot alert hangs (caught);
 *  - app.start() takes its whole deadline: it either times out (fatal exit) or connects then;
 *  - polls whose maintenance has `pending` ops alerts/deliveries (each caught, as
 *    ops-alert-delivery.ts and the delivery loops do) and whose runOnce must publish an event
 *    (a failure fails the poll, as publishWatcherEvent does), until 3 failures;
 *  - app.stop() takes its whole deadline, then process.exit(1) (proven at process level by
 *    slack-app-lifecycle.test.ts);
 *  - systemd's stop: SIGTERM to the rest of the cgroup, TimeoutStopSec in full (an in-flight
 *    verifier ignores SIGTERM), SIGKILL (measured with a transient unit:
 *    staging/h2b/evidence/probe-*.log), then RestartSec.
 * The verification child is not waited for: systemd SIGKILLs it after TimeoutStopSec. What that
 * leaves behind (orphaned verifier containers) is a separate item, design doc section B.
 * Scope and assumptions: a Slack-only hang. GitLab, Linear and Symphony are healthy (their work is
 * the NON_SLACK_* terms); a D-state process surviving SIGKILL is not modelled; nothing else runs
 * in the start-up path (a verifier-container reaper there would need its own term).
 */
async function hungSlackCycle(
  pending: number,
  appStart: "times-out" | "connects",
  timeoutStopMs = SYSTEMD_TIMEOUT_STOP_MS,
) {
  let clock = 0;
  const now = () => clock;
  const slack = skipCallsAfterTransportFailure(async () => {
    clock += HUNG_CALL_MS;
    throw new WebAPIRequestError(new Error("This operation was aborted"));
  }, now);
  const caught = (method: string) => slack(method).catch(() => undefined);
  let failures = 0;

  clock += PROCESS_STARTUP_MS;
  clock += NON_SLACK_STARTUP_MS;
  clock += SLOW_SUCCESS_MS; // auth.test
  await caught("chat.postMessage:host-restart-alert");
  clock += SLACK_APP_START_DEADLINE_MS;
  if (appStart === "connects") {
    const poll = createWatcherPoll({
      now,
      maintenance: async () => {
        clock += NON_SLACK_MAINTENANCE_MS;
        for (let index = 0; index < pending; index += 1)
          await caught(`chat.postMessage:alert-${index}`);
      },
      runOnce: async (periodic) => {
        if (periodic) await caught("chat.update:timeline");
        await slack("chat.postMessage:task-card");
      },
    });
    await assert.rejects(
      runWatcherPollingLoop(poll, POLL_INTERVAL_MS, {
        failureRetryIntervalMs: POLL_FAILURE_RETRY_INTERVAL_MS,
        sleep: async (ms) => {
          clock += ms;
        },
        reportError: () => {
          failures += 1;
        },
      }),
    );
  }
  clock += SLACK_APP_STOP_DEADLINE_MS;
  clock += timeoutStopMs + SIGKILL_MS; // SIGTERM, TimeoutStopSec, SIGKILL of the rest of the cgroup
  return { cycleMs: clock + RESTART_SEC_MS, failures };
}

test("without the H2b stop timeout (unit default 90 s) the worst cycle exceeds the 360 s limit", async (t) => {
  const { cycleMs } = await hungSlackCycle(50, "connects", UNIT_DEFAULT_TIMEOUT_STOP_MS);
  t.diagnostic(`restart cycle ${cycleMs / 1000} s`);
  assert.ok(cycleMs > MAX_CYCLE_MS, `${cycleMs / 1000} s`);
});

// The figures stated in watcher-poll.ts (and, checked by staging/h2b/test/apply.test.sh from the
// FIGURES line, in the H2b README and the design doc) are this model's output.
test("the worst case keeps at least 45 s of margin, and the stated figures are the model's", async (t) => {
  const worst = Math.max(
    ...(await Promise.all([0, 2, 5, 50].map((p) => hungSlackCycle(p, "connects")))).map(
      ({ cycleMs }) => cycleMs,
    ),
  );
  const { cycleMs: timesOut } = await hungSlackCycle(50, "times-out");
  const { cycleMs: unitDefault } = await hungSlackCycle(
    50,
    "connects",
    UNIT_DEFAULT_TIMEOUT_STOP_MS,
  );
  const s = (ms: number) => `${ms / 1000}`;
  t.diagnostic(
    `FIGURES worst=${s(worst)} margin=${s(MAX_CYCLE_MS - worst)} times-out=${s(timesOut)} unit-default=${s(unitDefault)} five-cycles=${s(5 * worst)}`,
  );
  assert.ok(
    MAX_CYCLE_MS - worst >= MIN_MARGIN_MS,
    `margin ${s(MAX_CYCLE_MS - worst)} s < ${s(MIN_MARGIN_MS)} s`,
  );
  const source = readFileSync(new URL("./watcher-poll.ts", import.meta.url), "utf8");
  assert.ok(source.includes(`at most ${s(worst)} s`), "watcher-poll.ts states another worst case");
});

for (const pending of [0, 2, 5, 50]) {
  for (const appStart of ["times-out", "connects"] as const) {
    test(`a Slack hang with ${pending} pending alerts, app.start() ${appStart}: 5 restart cycles fit the StartLimit window`, async (t) => {
      const { cycleMs, failures } = await hungSlackCycle(pending, appStart);
      t.diagnostic(
        `restart cycle ${cycleMs / 1000} s, margin ${(MAX_CYCLE_MS - cycleMs) / 1000} s per cycle`,
      );

      assert.equal(
        failures,
        appStart === "connects" ? 3 : 0,
        "the polling loop exits after 3 failed polls",
      );
      assert.ok(
        cycleMs <= MAX_CYCLE_MS,
        `restart cycle ${cycleMs / 1000} s > ${MAX_CYCLE_MS / 1000} s: 5 cycles no longer fit the ${START_LIMIT_WINDOW_MS / 60_000}-min StartLimit window`,
      );
    });
  }
}

test("the transport skip is shorter than the failed-poll retry interval, so every retry sends", () => {
  assert.ok(SLACK_TRANSPORT_FAILURE_SKIP_MS < POLL_FAILURE_RETRY_INTERVAL_MS);
});

test("retries after a failed poll skip the maintenance; it runs again after a success", async () => {
  let clock = 0;
  const log: string[] = [];
  const outcomes = [true, false, false, true, true, true];
  const poll = createWatcherPoll({
    now: () => clock,
    maintenance: async () => {
      log.push("maintenance");
    },
    runOnce: async (periodic) => {
      log.push(periodic ? "runOnce+periodic" : "runOnce");
      if (!outcomes.shift()) throw new Error("Slack down");
    },
  });
  let polls = 0;
  await runWatcherPollingLoop(poll, POLL_INTERVAL_MS, {
    failureRetryIntervalMs: POLL_FAILURE_RETRY_INTERVAL_MS,
    shouldContinue: () => polls < 6,
    sleep: async (ms) => {
      polls += 1;
      clock += ms;
    },
    reportError: () => {},
  });

  assert.deepEqual(log, [
    "maintenance", // healthy first poll
    "runOnce+periodic",
    "runOnce", // 3 s later: not due; fails
    "runOnce", // retry at 33 s: maintenance due but skipped; fails
    "runOnce", // retry at 63 s: skipped again; succeeds
    "maintenance", // first poll after a success: due, runs (pending alerts are derived again)
    "runOnce+periodic",
    "runOnce",
  ]);
});

test("healthy polls run the maintenance once per interval, as before", async () => {
  let clock = 0;
  const log: string[] = [];
  const poll = createWatcherPoll({
    now: () => clock,
    maintenance: async () => {
      log.push(`maintenance@${clock / 1000}`);
    },
    runOnce: async () => {},
  });
  let polls = 0;
  await runWatcherPollingLoop(poll, POLL_INTERVAL_MS, {
    shouldContinue: () => polls < 21,
    sleep: async (ms) => {
      polls += 1;
      clock += ms;
    },
  });

  assert.equal(PERIODIC_MAINTENANCE_INTERVAL_MS, 30_000);
  assert.deepEqual(log, ["maintenance@0", "maintenance@30", "maintenance@60"]);
});

test("the transport skip fails calls at once for 20 s after a transport failure, then sends", async () => {
  let clock = 0;
  let answer: "hang" | "ok" | "rate-limited" = "hang";
  const sent: number[] = [];
  const slack = skipCallsAfterTransportFailure(
    async () => {
      sent.push(clock);
      if (answer === "ok") return "ok";
      if (answer === "rate-limited")
        throw Object.assign(new Error("429"), { code: "slack_webapi_rate_limited_error" });
      clock += HUNG_CALL_MS;
      throw new WebAPIRequestError(new Error("timeout"));
    },
    () => clock,
  );

  await assert.rejects(slack(), { code: "slack_webapi_request_error" });
  answer = "ok";
  clock += SLACK_TRANSPORT_FAILURE_SKIP_MS - 1;
  await assert.rejects(slack(), (error: Error & { code?: string }) => {
    assert.equal(error.code, "slack_webapi_request_error");
    assert.match(error.message, /not sent/);
    return true;
  });
  assert.equal(sent.length, 1, "a call inside the window was sent");
  clock += 1;
  assert.equal(await slack(), "ok");
  answer = "rate-limited";
  await assert.rejects(slack(), { code: "slack_webapi_rate_limited_error" });
  answer = "ok";
  assert.equal(await slack(), "ok", "a 429 does not start the window");
  assert.equal(sent.length, 4);
});
