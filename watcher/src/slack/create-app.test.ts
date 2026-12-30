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
    botId: "BBOT",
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

test("the Bolt app makes no auth.test of its own, so a start-up blip cannot reject unhandled", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(String(url));
    throw new TypeError("fetch failed");
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const app = createApp() as unknown as {
    authorize(source: { isEnterpriseInstall: boolean }): Promise<Record<string, unknown>>;
  };
  // Let a constructor auth.test (3 transport attempts, 0.5 s + 1 s apart) run to its rejection.
  for (let step = 0; step < 10; step += 1) {
    await flush();
    t.mock.timers.tick(500);
  }
  await flush();

  assert.deepEqual(
    urls.filter((url) => url.endsWith("/auth.test")),
    [],
    "Bolt called auth.test itself",
  );
  assert.deepEqual(unhandled, []);
  assert.deepEqual(await app.authorize({ isEnterpriseInstall: false }), {
    isEnterpriseInstall: false,
    botToken: "xoxb-test",
    botUserId: "UBOT",
    botId: "BBOT",
  });
});

import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { handleAppMention } from "./app.ts";

const usageNow = "2026-08-12T15:00:00.000Z";
const usageSnapshot = {
  version: 1,
  collectedAt: "2026-08-12T14:52:01Z",
  claude: {
    observedAt: "2026-08-12T14:50:00Z",
    fiveHour: { percent: 14.25, resetsAt: "2026-08-12T15:20:00Z" },
    weekly: { percent: 16, resetsAt: "2026-08-13T12:00:00+09:00" },
  },
  codex: {
    observedAt: "2026-08-12T14:51:00Z",
    fiveHour: { percent: 99, resetsAt: usageNow },
    weekly: { percent: 22, resetsAt: "2026-08-14T00:00:00Z" },
  },
};

function usageHarness(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(usageNow) });
  let snapshot: string | Error;
  const read = t.mock.method(fs, "readFile", async () => {
    if (snapshot instanceof Error) throw snapshot;
    return snapshot;
  });
  return async (
    input: string | Error,
    expected: string | null,
    text = "<@UBOT> usage",
    thread_ts?: string,
  ) => {
    snapshot = input;
    const before = read.mock.callCount();
    const posts: unknown[] = [];
    const errors: unknown[] = [];
    await handleAppMention(
      {
        event: { channel: "C123", ts: "20.000", text, thread_ts },
        client: { chat: { postMessage: async (args: unknown) => posts.push(args) } } as never,
        logger: { error: (error) => errors.push(error) },
      },
      {} as SlackAppOptions["store"],
      "UBOT",
    );
    assert.deepEqual(errors, []);
    if (expected === null) {
      assert.equal(read.mock.callCount(), before);
      assert.deepEqual(posts, []);
      return;
    }
    assert.equal(read.mock.callCount(), before + 1);
    assert.deepEqual(read.mock.calls[before].arguments, [
      fileURLToPath(new URL("../../../data/usage/snapshot.json", import.meta.url)),
      "utf8",
    ]);
    assert.deepEqual(posts, [
      {
        channel: "C123",
        thread_ts: thread_ts ?? "20.000",
        text: expected,
        blocks: [{ type: "section", text: { type: "mrkdwn", text: expected } }],
      },
    ]);
  };
}

test("usage reads once per bare mention and posts JST reset times to the original thread", async (t) => {
  const check = usageHarness(t);
  await check("", null, "<@UBOT> usage other");
  await check("", null, "<@UBOT> USAGE ../snapshot.json", "10.000");
  await check("", null, "<@OTHER> usage");
  await check("", null, "<@UBOT> unknown");
  await check(
    JSON.stringify(usageSnapshot),
    [
      "Claude 5時間枠 14.25%（リセット 00:20）",
      "Claude 週間枠 16%（リセット 12:00）",
      "Codex 5時間枠 リセット済み",
      "Codex 週間枠 22%（リセット 09:00）",
      "収集 7分前",
    ].join("\n"),
  );
  await check(
    JSON.stringify({
      ...usageSnapshot,
      collectedAt: "2026-08-12T15:00:01Z",
      claude: {
        observedAt: usageNow,
        fiveHour: { percent: 0, resetsAt: null },
        weekly: { percent: 80, resetsAt: "2026-08-12T14:59:59.999Z" },
      },
      codex: { error: "private details" },
    }),
    "Claude 5時間枠 0%\nClaude 週間枠 リセット済み\nCodex 取得できません\n収集 0分前",
    "<@UBOT>USAGE",
    "10.000",
  );
});

test("usage keeps a reset one millisecond ahead and counts an exact minute", async (t) => {
  const check = usageHarness(t);
  await check(
    JSON.stringify({
      version: 1,
      collectedAt: "2026-08-12T14:59:00Z",
      codex: {
        observedAt: usageNow,
        fiveHour: { percent: 100, resetsAt: "2026-08-12T15:00:00.001Z" },
        weekly: null,
      },
    }),
    "Claude 取得できません\nCodex 5時間枠 100%（リセット 00:00）\nCodex 週間枠 取得できません\n収集 1分前",
  );
});

test("usage isolates invalid windows and services without exposing errors", async (t) => {
  const check = usageHarness(t);
  for (const weekly of [
    null,
    false,
    {},
    { percent: "22", resetsAt: null },
    { percent: 22 },
    { percent: 22, resetsAt: "invalid" },
    { percent: 22, resetsAt: 0 },
  ]) {
    await check(
      JSON.stringify({
        ...usageSnapshot,
        claude: { ...usageSnapshot.claude, weekly },
        codex: { ...usageSnapshot.codex, error: "sensitive error" },
      }),
      "Claude 5時間枠 14.25%（リセット 00:20）\nClaude 週間枠 取得できません\nCodex 取得できません\n収集 7分前",
    );
  }
  for (const claude of [
    undefined,
    null,
    [],
    "invalid",
    {},
    { ...usageSnapshot.claude, observedAt: "bad" },
  ]) {
    await check(
      JSON.stringify({ ...usageSnapshot, claude }),
      "Claude 取得できません\nCodex 5時間枠 リセット済み\nCodex 週間枠 22%（リセット 09:00）\n収集 7分前",
    );
  }
});

test("usage suppresses read, JSON and snapshot errors and omits age", async (t) => {
  const check = usageHarness(t);
  for (const input of [
    Object.assign(new Error("private path"), { code: "ENOENT" }),
    new Error("read failed"),
    "{private data",
    "null",
    "[]",
    "1",
    "{}",
    JSON.stringify({ ...usageSnapshot, version: 2 }),
    JSON.stringify({ ...usageSnapshot, version: "1" }),
    ...[undefined, null, 123, "bad", "2026-08-12", "2026-02-30T00:00:00Z"].map((collectedAt) =>
      JSON.stringify({ ...usageSnapshot, collectedAt }),
    ),
  ]) {
    await check(input, "Claude 取得できません\nCodex 取得できません");
  }
});
