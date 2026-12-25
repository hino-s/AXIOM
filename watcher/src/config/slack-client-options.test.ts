import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { ErrorCode } from "@slack/web-api";

import { createSlackWebClient, slackClientOptions } from "./slack-client-options.ts";

type FakeFetch = (url: string, init: RequestInit) => Promise<Response>;

// WebClient reads globalThis.fetch when it is constructed, so stub it before creating the client.
function stubFetch(t: TestContext, handler: FakeFetch): Array<{ url: string; init: RequestInit }> {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  });
  return calls;
}

function settle(promise: Promise<unknown>) {
  const state: { done: boolean; value?: unknown; error?: unknown } = { done: false };
  promise.then(
    (value) => Object.assign(state, { done: true, value }),
    (error: unknown) => Object.assign(state, { done: true, error }),
  );
  return state;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// Advances the mocked clock in bounded steps until the call settles (or the steps run out).
async function drive(t: TestContext, state: { done: boolean }, stepMs: number, maxSteps: number) {
  for (let step = 0; step < maxSteps && !state.done; step += 1) {
    await flush();
    if (!state.done) t.mock.timers.tick(stepMs);
  }
  await flush();
}

const okResponse = () =>
  new Response(JSON.stringify({ ok: true, channel: "C1", ts: "1.0" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

test("Slack client options are pinned to bounded rate-limit, timeout and retry values", () => {
  assert.deepEqual(slackClientOptions(), {
    rejectRateLimitedCalls: true,
    timeout: 10_000,
    retryConfig: { retries: 2, factor: 2, minTimeout: 500, maxTimeout: 2_000 },
  });
  assert.notEqual(slackClientOptions(), slackClientOptions());
  assert.notEqual(slackClientOptions().retryConfig, slackClientOptions().retryConfig);
});

test("a 429 with Retry-After 3600 rejects at once instead of pausing the client", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = stubFetch(
    t,
    async () => new Response("", { status: 429, headers: { "retry-after": "3600" } }),
  );
  const client = createSlackWebClient("xoxb-test");

  const state = settle(client.chat.postMessage({ channel: "C1", text: "hello" }));
  await flush();

  assert.equal(state.done, true, "the call is still waiting out Retry-After");
  const error = state.error as { code?: string; retryAfter?: number };
  assert.equal(error.code, ErrorCode.RateLimitedError);
  assert.equal(error.retryAfter, 3600);
  assert.equal(calls.length, 1);

  // The queue is not paused: the next call goes out and succeeds.
  calls.length = 0;
  t.mock.method(globalThis, "fetch", async () => okResponse());
  const next = await createSlackWebClient("xoxb-test").chat.postMessage({
    channel: "C1",
    text: "x",
  });
  assert.equal(next.ok, true);
});

test("a rate-limited call does not block other calls on the same client", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  stubFetch(t, async (url) =>
    url.endsWith("/chat.postMessage")
      ? new Response("", { status: 429, headers: { "retry-after": "3600" } })
      : okResponse(),
  );
  const client = createSlackWebClient("xoxb-test");

  const limited = settle(client.chat.postMessage({ channel: "C1", text: "hello" }));
  await flush();
  const other = settle(client.chat.update({ channel: "C1", ts: "1.0", text: "edit" }));
  await flush();

  assert.equal(limited.done, true, "the rate-limited call is still sleeping");
  assert.equal(other.done, true, "the other call waits behind the paused queue");
  assert.equal(other.error, undefined);
});

test("every request carries an abort signal (request timeout)", async (t) => {
  const calls = stubFetch(t, async () => okResponse());
  const client = createSlackWebClient("xoxb-test");

  await client.chat.postMessage({ channel: "C1", text: "hello" });

  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.init.signal instanceof AbortSignal, "request has no timeout signal");
  assert.equal(calls[0]?.init.signal?.aborted, false);
});

test("transport failures are retried twice within seconds, then reported", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = stubFetch(t, async () => {
    throw new TypeError("fetch failed");
  });
  const client = createSlackWebClient("xoxb-test");

  const state = settle(client.chat.postMessage({ channel: "C1", text: "hello" }));
  // 10 steps of 500 ms = 5 s of mocked time; the bounded budget needs 0.5 s + 1 s.
  await drive(t, state, 500, 10);

  assert.equal(state.done, true, `still retrying after ${calls.length} attempts`);
  assert.equal((state.error as { code?: string }).code, ErrorCode.RequestError);
  assert.equal(calls.length, 3);
});

test("after a transport failure the bot client fails the next calls at once, unsent", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = stubFetch(t, async () => {
    throw new TypeError("fetch failed");
  });
  const client = createSlackWebClient("xoxb-test");
  const first = settle(client.chat.postMessage({ channel: "C1", text: "hello" }));
  await drive(t, first, 500, 10);
  assert.equal((first.error as { code?: string }).code, ErrorCode.RequestError);
  assert.equal(calls.length, 3);

  for (const call of [
    () => client.chat.postMessage({ channel: "C1", text: "again" }),
    () => client.reactions.add({ channel: "C1", timestamp: "1.0", name: "white_check_mark" }),
  ]) {
    const state = settle(call());
    await flush();
    assert.equal(state.done, true, "the call waits instead of failing at once");
    assert.equal((state.error as { code?: string }).code, ErrorCode.RequestError);
  }
  assert.equal(calls.length, 3, "a call inside the window reached the transport");
});
