import assert from "node:assert/strict";
import test from "node:test";

import { ErrorCode } from "@slack/web-api";

import { addSuccessReaction } from "./reactions.ts";

const message = { channel: "C1", timestamp: "1.0" };

function rateLimited(retryAfter: number) {
  return Object.assign(new Error("rate limited"), { code: ErrorCode.RateLimitedError, retryAfter });
}

function client(outcomes: Array<Error | "ok">) {
  const calls: unknown[] = [];
  return {
    calls,
    reactions: {
      async add(args: unknown) {
        calls.push(args);
        const outcome = outcomes[Math.min(calls.length - 1, outcomes.length - 1)];
        if (outcome !== "ok") throw outcome;
        return { ok: true };
      },
    },
  };
}

function settle(promise: Promise<unknown>) {
  const state: { done: boolean; error?: unknown } = { done: false };
  promise.then(
    () => Object.assign(state, { done: true }),
    (error: unknown) => Object.assign(state, { done: true, error }),
  );
  return state;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test("a Retry-After above 10 seconds is not waited out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const error = rateLimited(3600);
  const fake = client([error]);

  const state = settle(addSuccessReaction(fake, message));
  await flush();

  assert.equal(state.done, true, "addSuccessReaction is sleeping for Retry-After");
  assert.equal(state.error, error);
  assert.equal(fake.calls.length, 1);
});

test("a Retry-After of at most 10 seconds is waited out, then retried", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = client([rateLimited(10), "ok"]);

  const state = settle(addSuccessReaction(fake, message));
  await flush();
  assert.equal(fake.calls.length, 1);
  t.mock.timers.tick(9_999);
  await flush();
  assert.equal(state.done, false);
  assert.equal(fake.calls.length, 1);
  t.mock.timers.tick(1);
  await flush();

  assert.equal(state.done, true);
  assert.equal(state.error, undefined);
  assert.equal(fake.calls.length, 2);
});

test("rate-limit retries stop after 3 attempts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const error = rateLimited(1);
  const fake = client([error]);

  const state = settle(addSuccessReaction(fake, message));
  for (let step = 0; step < 5 && !state.done; step += 1) {
    await flush();
    t.mock.timers.tick(1_000);
  }
  await flush();

  assert.equal(state.done, true);
  assert.equal(state.error, error);
  assert.equal(fake.calls.length, 3);
});
