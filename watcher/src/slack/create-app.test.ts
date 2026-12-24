import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { ErrorCode } from "@slack/web-api";

import { createSlackApp, type SlackAppOptions } from "./create-app.ts";

function jsonResponse(body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// Bolt's WebClients read globalThis.fetch when they are constructed. auth.test (which Bolt calls
// from its constructor) succeeds; every other Web API method is rate limited for an hour.
function stubSlack(t: TestContext): string[] {
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(String(url));
    return String(url).endsWith("/auth.test")
      ? jsonResponse({ ok: true, user_id: "UBOT", bot_id: "BBOT" })
      : new Response("", { status: 429, headers: { "retry-after": "3600" } });
  });
  return urls;
}

function createApp() {
  return createSlackApp({
    botToken: "xoxb-test",
    appToken: "xapp-test",
    botUserId: "UBOT",
    store: {},
    updateLinearStatus: async () => {},
    createLinearWorkpadReply: async () => true,
    takePr: {},
    statusSummary: { serviceNames: [], startedAt: new Date(0) },
  } as unknown as SlackAppOptions);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test("the Bolt app client rejects a 429 at once instead of pausing every listener", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const urls = stubSlack(t);
  const app = createApp();
  await flush();

  let outcome: { code?: string; retryAfter?: number } | undefined;
  app.client.chat
    .postMessage({ channel: "C1", text: "hello" })
    .catch((error: { code?: string; retryAfter?: number }) => {
      outcome = error;
    });
  await flush();

  assert.ok(outcome, "the Bolt client is still waiting out Retry-After");
  assert.equal(outcome.code, ErrorCode.RateLimitedError);
  assert.equal(outcome.retryAfter, 3600);
  assert.deepEqual(
    urls.filter((url) => url.endsWith("/chat.postMessage")),
    ["https://slack.com/api/chat.postMessage"],
  );
});

test("the Socket Mode connection client keeps its own reconnect retry settings", (t) => {
  stubSlack(t);
  const app = createApp() as unknown as {
    receiver: { client: { webClientOptions: Record<string, unknown> } };
  };
  // apps.connections.open failures with a request error reject out of the Socket Mode reconnect
  // path, so its client must not get the short bot-call retry budget.
  const options = app.receiver.client.webClientOptions;
  assert.deepEqual(options.retryConfig, { retries: 100, factor: 1.3 });
  assert.equal(options.rejectRateLimitedCalls, undefined);
  assert.equal(options.timeout, undefined);
});
