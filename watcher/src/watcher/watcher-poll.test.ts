import assert from "node:assert/strict";
import test from "node:test";

import { WebAPIRequestError } from "@slack/web-api";

import {
  SLACK_TRANSPORT_FAILURE_SKIP_MS,
  skipCallsAfterTransportFailure,
} from "../config/slack-client-options.ts";
import { runWatcherPollingLoop } from "./polling-loop.ts";
import {
  createWatcherPoll,
  PERIODIC_MAINTENANCE_INTERVAL_MS,
  POLL_FAILURE_RETRY_INTERVAL_MS,
} from "./watcher-poll.ts";

// One Slack call while Slack hangs: 3 attempts × 10 s timeout + 0.5 s + 1 s backoff, pinned by
// slackClientOptions() and its tests.
const HUNG_CALL_MS = 31_500;
// axiom-watcher.service RestartSec=15; the H2 drop-in sets StartLimitIntervalSec=30min and
// StartLimitBurst=5, so the 6th start is refused only if 5 whole cycles fit in 30 min.
const RESTART_SEC_MS = 15_000;
const START_LIMIT_WINDOW_MS = 30 * 60_000;
const CYCLE_BUDGET_MS = 300_000; // START_LIMIT_WINDOW_MS / 5 = 360 s, minus margin
const POLL_INTERVAL_MS = 3_000; // resolve.ts POLL_INTERVAL_MS
// Non-Slack time per cycle allowed for here: config/Linear resolution at start-up and the
// GitLab/Linear cycles of each maintenance pass.
const NON_SLACK_STARTUP_MS = 10_000;
const NON_SLACK_MAINTENANCE_MS = 10_000;

/**
 * One Watcher process while Slack hangs, on a fake clock, built from the real poll, polling loop
 * and Slack transport skip, shaped like start-watcher.ts: start-up (auth.test answers, the host
 * boot alert hangs), then polls whose maintenance has `pending` ops alerts/deliveries (each
 * caught, as ops-alert-delivery.ts and the delivery loops do) and whose runOnce must publish an
 * event (a failure fails the poll, as publishWatcherEvent does). Returns the restart cycle time.
 */
async function hungSlackCycle(pending: number) {
  let clock = 0;
  const now = () => clock;
  const sent: string[] = [];
  let slackAnswers = true;
  const slack = skipCallsAfterTransportFailure(async (method: string) => {
    sent.push(method);
    if (slackAnswers) return { ok: true };
    clock += HUNG_CALL_MS;
    throw new WebAPIRequestError(new Error("This operation was aborted"));
  }, now);
  const caught = (method: string) => slack(method).catch(() => undefined);

  clock += NON_SLACK_STARTUP_MS;
  await slack("auth.test");
  slackAnswers = false;
  await caught("chat.postMessage:host-restart-alert");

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
  let failures = 0;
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
  return { cycleMs: clock + RESTART_SEC_MS, failures, sent };
}

for (const pending of [0, 2, 5, 50]) {
  test(`a Slack hang with ${pending} pending alerts ends the process within the restart-cycle budget`, async (t) => {
    const { cycleMs, failures } = await hungSlackCycle(pending);
    t.diagnostic(`restart cycle ${cycleMs / 1000} s`);

    assert.equal(failures, 3, "the polling loop still exits after 3 failed polls");
    assert.ok(
      cycleMs <= CYCLE_BUDGET_MS,
      `restart cycle ${cycleMs / 1000} s > ${CYCLE_BUDGET_MS / 1000} s budget (5 cycles must fit the ${START_LIMIT_WINDOW_MS / 60_000}-min StartLimit window: ≤ ${START_LIMIT_WINDOW_MS / 5000} s each, with margin)`,
    );
  });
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
