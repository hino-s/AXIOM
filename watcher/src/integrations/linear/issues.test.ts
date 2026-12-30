import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import { isLinearRateLimitError } from "./client.ts";
import { fetchLinearIssueState, fetchLinearIssueStateSummaries } from "./issues.ts";

function mockBatches(context: TestContext, failure: (ids: string[]) => Response | undefined) {
  const batches: string[][] = [];
  context.mock.method(globalThis, "fetch", async (_url, options) => {
    const { variables } = JSON.parse(String(options?.body));
    const ids = Object.values<string>(variables);
    batches.push(ids);
    const response = failure(ids);
    if (response) return response;

    const data = Object.fromEntries(
      ids.map((id, index) => [
        `issue${index}`,
        { identifier: id.replace("OLD-", "NEW-"), state: { name: "Done", type: "completed" } },
      ]),
    );
    return Response.json({ data });
  });
  return batches;
}

function missingIssue(status = 200) {
  return Response.json(
    {
      errors: [{ message: "Entity not found: Issue", extensions: { code: "INPUT_ERROR" } }],
      data: null,
    },
    { status },
  );
}

describe("fetchLinearIssueStateSummaries", () => {
  it("stops on an empty HTTP 401 and starts fresh with the same key", async (context) => {
    const input = Array.from({ length: 75 }, (_, i) => `ENG-${i + 1}`);
    const options = { apiKey: "lin_test" };
    let authorized = false;
    const batches = mockBatches(context, () => {
      if (!authorized) return new Response(null, { status: 401 });
    });

    const result = await fetchLinearIssueStateSummaries(input, options);
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0], input.slice(0, 50));
    assert.deepEqual(result, new Map());

    authorized = true;
    const next = await fetchLinearIssueStateSummaries(input, options);
    assert.deepEqual(batches.slice(1), [input.slice(0, 50), input.slice(50)]);
    assert.deepEqual([...next.keys()], input);
  });

  it("keeps earlier batches and stops on a non-JSON HTTP 401", async (context) => {
    const input = Array.from({ length: 101 }, (_, i) => `OLD-${i + 1}`);
    const batches = mockBatches(context, (ids) => {
      if (ids.includes("OLD-51")) return new Response("Unauthorized", { status: 401 });
    });

    const result = await fetchLinearIssueStateSummaries(input, { apiKey: "lin_test" });

    assert.deepEqual(batches, [input.slice(0, 50), input.slice(50, 100)]);
    assert.deepEqual([...result.keys()], input.slice(0, 50));
    assert.deepEqual(result.get("OLD-50"), {
      identifier: "NEW-50",
      state: "Done",
      stateType: "completed",
    });
  });

  it("stops pending siblings and later batches on a single issue's HTTP 401", async (context) => {
    const input = Array.from({ length: 51 }, (_, i) => `OLD-${i + 1}`);
    const batches = mockBatches(context, (ids) => {
      if (ids.includes("OLD-2")) return missingIssue(ids.length === 1 ? 401 : 400);
    });

    const result = await fetchLinearIssueStateSummaries(input, { apiKey: "lin_test" });

    assert.deepEqual(batches, [
      ...[50, 25, 13, 7, 4, 2, 1].map((size) => input.slice(0, size)),
      ["OLD-2"],
    ]);
    assert.deepEqual(
      result,
      new Map([["OLD-1", { identifier: "NEW-1", state: "Done", stateType: "completed" }]]),
    );
  });

  it("propagates a rate limit even on HTTP 401", async (context) => {
    const input = ["ENG-1", "ENG-2"];
    const batches = mockBatches(context, (ids) => {
      if (ids.length > 1) return missingIssue(400);
      const errors = [{ extensions: { code: "RATELIMITED" } }];
      return Response.json({ errors }, { status: 401 });
    });

    await assert.rejects(
      fetchLinearIssueStateSummaries(input, { apiKey: "lin_test" }),
      isLinearRateLimitError,
    );
    assert.deepEqual(batches, [input, ["ENG-1"]]);
  });

  for (const status of [200, 400]) {
    it(`ignores HTTP 401 text in an HTTP ${status} GraphQL error`, async (context) => {
      const input = ["BAD-1", "ENG-2"];
      const batches = mockBatches(context, (ids) => {
        if (!ids.includes("BAD-1")) return;
        const errors = [{ message: "Linear returned HTTP 401." }];
        return Response.json({ errors }, { status });
      });

      const result = await fetchLinearIssueStateSummaries(input, { apiKey: "lin_test" });

      assert.deepEqual(batches, [input, ["BAD-1"], ["ENG-2"]]);
      assert.deepEqual([...result.keys()], ["ENG-2"]);
    });
  }

  it("isolates a missing issue and keeps requested keys across odd splits", async (context) => {
    const batches = mockBatches(context, (ids) => {
      if (ids.includes("GONE-2")) return missingIssue();
    });
    const input = ["OLD-1", "", "GONE-2", "OLD-1", "ENG-3"];
    const result = await fetchLinearIssueStateSummaries(input, { apiKey: "lin_test" });

    assert.deepEqual(
      result,
      new Map([
        ["OLD-1", { identifier: "NEW-1", state: "Done", stateType: "completed" }],
        ["ENG-3", { identifier: "ENG-3", state: "Done", stateType: "completed" }],
      ]),
    );
    const expected = [
      ["OLD-1", "GONE-2", "ENG-3"],
      ["OLD-1", "GONE-2"],
      ["OLD-1"],
      ["GONE-2"],
      ["ENG-3"],
    ];
    assert.deepEqual(batches.sort(), expected.sort());
  });

  it("splits HTTP 400 GraphQL errors only within the failing 50-issue chunk", async (context) => {
    const input = Array.from({ length: 52 }, (_, i) => `ENG-${i + 1}`);
    const batches = mockBatches(context, (ids) => {
      if (ids.includes("ENG-1")) return missingIssue(400);
    });

    const result = await fetchLinearIssueStateSummaries(input, { apiKey: "lin_test" });

    assert.deepEqual(new Set(result.keys()), new Set(input.slice(1)));
    const firstChunk = input.slice(0, 50);
    const secondChunk = input.slice(50);
    assert.deepEqual(batches[0], firstChunk);
    const later = batches.filter((ids) => ids.some((id) => secondChunk.includes(id)));
    assert.deepEqual(later, [secondChunk]);
    assert.ok(batches.length - later.length <= 13);
  });

  it("skips a transient half but still recovers issues in the other half", async (context) => {
    const input = ["ENG-1", "GONE-2", "ENG-3", "FLAKY-4"];
    const batches = mockBatches(context, (ids) => {
      if (ids.includes("GONE-2")) return missingIssue();
      if (ids.includes("FLAKY-4")) return new Response(null, { status: 503 });
    });

    const result = await fetchLinearIssueStateSummaries(input, { apiKey: "lin_test" });

    assert.deepEqual([...result.keys()], ["ENG-1"]);
    const expected = [input, ["ENG-1", "GONE-2"], ["ENG-1"], ["GONE-2"], ["ENG-3", "FLAKY-4"]];
    assert.deepEqual(batches.sort(), expected.sort());
  });

  for (const status of [200, 400, 429]) {
    it(`propagates an HTTP ${status} rate limit from a split request`, async (context) => {
      mockBatches(context, (ids) => {
        if (ids.includes("GONE-2")) return missingIssue();
        if (ids.includes("LIMIT-3")) {
          if (status === 429) return new Response(null, { status });
          const errors = [{ extensions: { code: "RATELIMITED" } }];
          return Response.json({ errors }, { status });
        }
      });

      const input = ["ENG-1", "GONE-2", "LIMIT-3"];
      await assert.rejects(
        fetchLinearIssueStateSummaries(input, { apiKey: "lin_test" }),
        isLinearRateLimitError,
      );
    });
  }

  it("does not split or retry transient failures", async (context) => {
    const failures = [
      new TypeError("fetch failed"),
      new DOMException("timeout", "TimeoutError"),
      new DOMException("aborted", "AbortError"),
      new Response(null, { status: 408 }),
      new Response(null, { status: 500 }),
    ];
    const input = ["ENG-1", "ENG-2"];
    for (const failure of failures) {
      const batches = mockBatches(context, () => {
        if (failure instanceof Response) return failure;
        throw failure;
      });
      const result = await fetchLinearIssueStateSummaries(input, { apiKey: "lin_test" });
      assert.equal(result.size, 0);
      assert.deepEqual(batches, [input]);
    }
  });

  it("isolates ordinary fetch errors, missing data and invalid JSON", async (context) => {
    const input = ["BAD-1", "ENG-2", "BAD-3", "ENG-4"];
    const batches = mockBatches(context, (ids) => {
      if (ids.length === 4) throw new Error("unexpected failure");
      if (ids.includes("BAD-1")) return Response.json({});
      if (ids.includes("BAD-3")) return new Response("invalid JSON");
    });

    const result = await fetchLinearIssueStateSummaries(input, { apiKey: "lin_test" });

    assert.deepEqual(new Set(result.keys()), new Set(["ENG-2", "ENG-4"]));
    assert.equal(batches.length, 7);
  });

  it("accepts a partial success without splitting or filling missing aliases", async (context) => {
    const input = ["ENG-1", "ENG-2", "ENG-3"];
    const data = { issue0: {}, issue2: { identifier: "ENG-3" } };
    const batches = mockBatches(context, () => Response.json({ data }));

    const result = await fetchLinearIssueStateSummaries(input, { apiKey: "lin_test" });

    assert.deepEqual(batches, [input]);
    assert.deepEqual([...result.keys()], ["ENG-3"]);
    assert.deepEqual(result.get("ENG-3"), { identifier: "ENG-3", state: null, stateType: null });
  });

  it("sends no requests without a key or identifiers", async (context) => {
    const batches = mockBatches(context, () => undefined);
    assert.equal((await fetchLinearIssueStateSummaries(["ENG-1"])).size, 0);
    assert.equal((await fetchLinearIssueStateSummaries([""], { apiKey: "lin_test" })).size, 0);
    assert.deepEqual(batches, []);
  });

  it("fetches multiple issue states in one lightweight GraphQL request", async (context) => {
    const requests: Array<{ query: string; variables: Record<string, string> }> = [];
    context.mock.method(globalThis, "fetch", async (_url, options) => {
      const request = JSON.parse(String(options?.body));
      requests.push(request);
      return Response.json({
        data: {
          issue0: { identifier: "ENG-1", state: { name: "In Review", type: "started" } },
          issue1: { identifier: "ENG-2", state: { name: "Done", type: "completed" } },
        },
      });
    });

    const result = await fetchLinearIssueStateSummaries(["ENG-1", "ENG-2"], {
      apiKey: "lin_test",
    });

    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0]?.variables, { id0: "ENG-1", id1: "ENG-2" });
    assert.doesNotMatch(requests[0]?.query ?? "", /attachments|relations|creator/);
    assert.deepEqual(
      [...result.values()],
      [
        { identifier: "ENG-1", state: "In Review", stateType: "started" },
        { identifier: "ENG-2", state: "Done", stateType: "completed" },
      ],
    );
  });

  it("chunks large reconciliations into bounded requests", async (context) => {
    let requests = 0;
    context.mock.method(globalThis, "fetch", async () => {
      requests += 1;
      return Response.json({ data: {} });
    });

    await fetchLinearIssueStateSummaries(
      Array.from({ length: 51 }, (_, index) => `ENG-${index + 1}`),
      { apiKey: "lin_test" },
    );

    assert.equal(requests, 2);
  });

  it("keys summaries by the requested identifier when Linear returns a canonical identifier", async (context) => {
    context.mock.method(globalThis, "fetch", async () =>
      Response.json({
        data: {
          issue0: {
            identifier: "NEW-1",
            state: { name: "In Progress", type: "started" },
          },
        },
      }),
    );

    const result = await fetchLinearIssueStateSummaries(["OLD-1"], { apiKey: "lin_test" });

    assert.deepEqual(result.get("OLD-1"), {
      identifier: "NEW-1",
      state: "In Progress",
      stateType: "started",
    });
  });

  it("preserves a batch rate-limit error for the caller", async (context) => {
    context.mock.method(globalThis, "fetch", async () =>
      Response.json({ errors: [{ extensions: { code: "RATELIMITED" } }] }, { status: 400 }),
    );

    await assert.rejects(
      fetchLinearIssueStateSummaries(["ENG-1"], { apiKey: "lin_test" }),
      /rate limit/i,
    );
  });
});

describe("fetchLinearIssueState", () => {
  it("returns current Linear issue state by issue identifier", async (context) => {
    const calls = [];
    context.mock.method(globalThis, "fetch", async (url, options) => {
      calls.push({ url, options });

      return new Response(
        JSON.stringify({
          data: {
            issue: {
              identifier: "ENG-65",
              title: "Show Linear titles in Slack",
              state: { name: "In Review", type: "started" },
              url: "https://linear.app/example/issue/ENG-65/example",
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await fetchLinearIssueState("ENG-65", {
      apiKey: "lin_test",
    });

    assert.equal(calls[0].url, "https://api.linear.app/graphql");
    assert.equal(calls[0].options.headers.authorization, "lin_test");
    assert.deepEqual(result, {
      identifier: "ENG-65",
      title: "Show Linear titles in Slack",
      state: "In Review",
      stateType: "started",
      url: "https://linear.app/example/issue/ENG-65/example",
    });
  });

  it("returns null when no api key is configured", async () => {
    const result = await fetchLinearIssueState("ENG-65", {
      apiKey: null,
    });

    assert.equal(result, null);
  });

  it("returns a GitHub pull request attached to the Linear issue", async (context) => {
    context.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            data: {
              issue: {
                identifier: "ENG-67",
                title: "Include attached pull requests",
                state: { name: "In Review", type: "started" },
                url: "https://linear.app/example/issue/ENG-67/example",
                attachments: {
                  nodes: [
                    { url: "https://example.com/design/67" },
                    { url: "https://github.com/example/example-service/pull/456" },
                  ],
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const result = await fetchLinearIssueState("ENG-67", {
      apiKey: "lin_test",
    });

    assert.deepEqual(result.pullRequest, {
      url: "https://github.com/example/example-service/pull/456",
      number: 456,
    });
  });

  it("returns blocked issues with their states for policy filtering", async (context) => {
    context.mock.method(globalThis, "fetch", async () =>
      Response.json({
        data: {
          issue: {
            identifier: "ENG-62",
            title: "Finish the foundation",
            state: { name: "Done", type: "completed" },
            url: "https://linear.app/example/issue/ENG-62/foundation",
            relations: {
              nodes: [
                {
                  type: "blocks",
                  relatedIssue: {
                    identifier: "ENG-63",
                    title: "Start the follow-up",
                    url: "https://linear.app/example/issue/ENG-63/follow-up",
                    state: { name: "Todo", type: "unstarted" },
                  },
                },
                {
                  type: "blocks",
                  relatedIssue: {
                    identifier: "ENG-64",
                    title: "Already finished",
                    url: "https://linear.app/example/issue/ENG-64/finished",
                    state: { type: "completed" },
                  },
                },
                {
                  type: "related",
                  relatedIssue: {
                    identifier: "ENG-65",
                    title: "Only related",
                    url: "https://linear.app/example/issue/ENG-65/related",
                    state: { type: "unstarted" },
                  },
                },
              ],
            },
          },
        },
      }),
    );

    const result = await fetchLinearIssueState("ENG-62", { apiKey: "lin_test" });

    assert.deepEqual(result?.relatedIssues, [
      {
        identifier: "ENG-63",
        title: "Start the follow-up",
        url: "https://linear.app/example/issue/ENG-63/follow-up",
        state: "Todo",
        stateType: "unstarted",
      },
      {
        identifier: "ENG-64",
        title: "Already finished",
        url: "https://linear.app/example/issue/ENG-64/finished",
        state: null,
        stateType: "completed",
      },
    ]);
  });

  it("retries transient Linear failures before falling back", async (context) => {
    let attempts = 0;
    context.mock.method(globalThis, "fetch", async () => {
      attempts += 1;

      if (attempts === 1) {
        return new Response("temporary failure", { status: 500 });
      }

      return new Response(
        JSON.stringify({
          data: {
            issue: {
              identifier: "ENG-59",
              title: "Retry Linear requests",
              state: { name: "Done", type: "completed" },
              url: "https://linear.app/example/issue/ENG-59/example",
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await fetchLinearIssueState("ENG-59", {
      apiKey: "lin_test",
      retryDelayMs: 0,
    });

    assert.equal(attempts, 2);
    assert.deepEqual(result, {
      identifier: "ENG-59",
      title: "Retry Linear requests",
      state: "Done",
      stateType: "completed",
      url: "https://linear.app/example/issue/ENG-59/example",
    });
  });

  it("returns immediately when Linear still reports an active state type", async (context) => {
    let attempts = 0;
    context.mock.method(globalThis, "fetch", async () => {
      attempts += 1;

      return new Response(
        JSON.stringify({
          data: {
            issue: {
              identifier: "ENG-66",
              title: "Keep active issues visible",
              state: { name: "In Progress", type: "started" },
              url: "https://linear.app/example/issue/ENG-66/example",
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await fetchLinearIssueState("ENG-66", {
      apiKey: "lin_test",
      retryDelayMs: 0,
    });

    assert.equal(attempts, 1);
    assert.deepEqual(result, {
      identifier: "ENG-66",
      title: "Keep active issues visible",
      state: "In Progress",
      stateType: "started",
      url: "https://linear.app/example/issue/ENG-66/example",
    });
  });

  it("times out a Linear request that never responds", async (context) => {
    context.mock.method(
      globalThis,
      "fetch",
      async (_url, options) =>
        await new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
            once: true,
          });
        }),
    );

    const result = await fetchLinearIssueState("ENG-66", {
      apiKey: "lin_test",
      maxAttempts: 1,
      timeoutMs: 5,
    });

    assert.equal(result, null);
  });
});
