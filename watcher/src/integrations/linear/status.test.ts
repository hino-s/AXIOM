import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import {
  fetchLinearWorkflowStates,
  LinearStatusNotFoundError,
  updateLinearIssueStatus,
} from "./status.ts";

type State = { id: string; name: string };

function mockStatusRequests(context: TestContext, issueStates: State[], teamStates = issueStates) {
  const requests: Array<{ id: string; stateId?: string }> = [];
  context.mock.method(globalThis, "fetch", async (_url, options) => {
    const { query, variables } = JSON.parse(String(options?.body));
    requests.push(variables);
    if (query.includes("TeamWorkflowStates")) {
      const nodes = teamStates.map((state, position) => ({
        ...state,
        type: "started",
        position,
      }));
      return Response.json({ data: { team: { states: { nodes } } } });
    }
    if (query.includes("IssueStatusTarget")) {
      const team = { states: { nodes: issueStates } };
      return Response.json({ data: { issue: { id: "returned-issue", team } } });
    }
    assert.match(query, /IssueStatusUpdate/);
    return Response.json({ data: { issueUpdate: { success: true } } });
  });
  return requests;
}

function statusError(name: string) {
  return (error: unknown) => {
    assert.ok(error instanceof LinearStatusNotFoundError);
    assert.equal(error.message, `Linear status not found for ENG-89: ${name}`);
    return true;
  };
}

describe("workflow state selection", () => {
  const states = [
    { id: "lower", name: "in review" },
    { id: "plain", name: "In Review" },
    { id: "padded", name: " In Review " },
    { id: "padded", name: " In Review " },
    { id: "done", name: "Done" },
    { id: "done", name: " done " },
    { id: "first", name: "QA" },
    { id: "second", name: "QA" },
  ];
  const oldStates = [{ id: "old", name: "Old" }];

  for (const source of ["team", "issue"]) {
    it(`prefers exact names and keeps the full ${source} cache on ambiguity`, async (context) => {
      const teamId = `team-selection-${source}`;
      const options = { apiKey: "lin_test", teamId, issueId: "cached-issue" };
      const requests = mockStatusRequests(context, states);
      if (source === "team") {
        const names = await fetchLinearWorkflowStates(teamId, options);
        const expectedNames = states.map(({ name }) => name);
        assert.deepEqual(names, expectedNames);
      }
      await updateLinearIssueStatus("ENG-89", " In Review ", options);
      for (const name of [" IN REVIEW ", "QA"]) {
        await assert.rejects(updateLinearIssueStatus("ENG-89", name, options), statusError(name));
      }
      await updateLinearIssueStatus("ENG-89", "In Review", options);
      await updateLinearIssueStatus("ENG-89", "DONE", options);
      assert.deepEqual(requests, [
        { id: source === "team" ? teamId : "ENG-89" },
        { id: source === "team" ? "cached-issue" : "returned-issue", stateId: "padded" },
        { id: "cached-issue", stateId: "plain" },
        { id: "cached-issue", stateId: "done" },
      ]);
    });
  }

  for (const name of [" IN REVIEW ", "QA", "Missing"]) {
    it(`rejects "${name}" after a cache miss and caches the issue states`, async (context) => {
      const teamId = `team-miss-${name}`;
      const options = { apiKey: "lin_test", teamId, issueId: "cached-issue" };
      const requests = mockStatusRequests(context, [...states].reverse(), oldStates);
      await fetchLinearWorkflowStates(teamId, options);
      await assert.rejects(updateLinearIssueStatus("ENG-89", name, options), statusError(name));
      await updateLinearIssueStatus("ENG-89", "in review", options);
      assert.deepEqual(requests, [
        { id: teamId },
        { id: "ENG-89" },
        { id: "cached-issue", stateId: "lower" },
      ]);
    });
  }

  it("uses the returned issue ID on a cache miss or without a team ID", async (context) => {
    const options = { apiKey: "lin_test", issueId: "supplied-issue" };
    const teamId = "team-selection-miss";
    const requests = mockStatusRequests(context, states, oldStates);
    await fetchLinearWorkflowStates(teamId, options);
    await updateLinearIssueStatus("ENG-89", "DONE", { ...options, teamId });
    await updateLinearIssueStatus("ENG-89", "In Review", options);
    assert.deepEqual(requests, [
      { id: teamId },
      { id: "ENG-89" },
      { id: "returned-issue", stateId: "done" },
      { id: "ENG-89" },
      { id: "returned-issue", stateId: "plain" },
    ]);
  });

  it("bypasses an ambiguous cache without an issue ID or at expiry", async (context) => {
    let now = 0;
    context.mock.method(Date, "now", () => now);
    const options = { apiKey: "lin_test", teamId: "team-selection-boundaries" };
    const requests = mockStatusRequests(context, [{ id: "new", name: "qa" }], states);
    await fetchLinearWorkflowStates(options.teamId, options);
    await updateLinearIssueStatus("ENG-89", "QA", options);
    await fetchLinearWorkflowStates(options.teamId, options);
    now = 60 * 60 * 1_000;
    await updateLinearIssueStatus("ENG-89", "QA", { ...options, issueId: "stale" });
    assert.deepEqual(requests, [
      { id: options.teamId },
      { id: "ENG-89" },
      { id: "returned-issue", stateId: "new" },
      { id: options.teamId },
      { id: "ENG-89" },
      { id: "returned-issue", stateId: "new" },
    ]);
  });
});

describe("updateLinearIssueStatus", () => {
  it("reuses cached team workflow states when updating the Linear issue", async (context) => {
    const requests: Array<{ query: string; variables: Record<string, string> }> = [];
    context.mock.method(globalThis, "fetch", async (_url, options) => {
      const request = JSON.parse(String(options?.body));
      requests.push(request);

      if (request.query.includes("TeamWorkflowStates")) {
        return Response.json({
          data: {
            team: {
              states: {
                nodes: [
                  { id: "state-progress", name: "In Progress", type: "started", position: 1 },
                  { id: "state-review", name: "In Review", type: "started", position: 2 },
                ],
              },
            },
          },
        });
      }

      return Response.json({
        data: { issueUpdate: { success: true } },
      });
    });

    await fetchLinearWorkflowStates("team-cache-test", { apiKey: "lin_test" });
    await updateLinearIssueStatus("ENG-62", "In Review", {
      apiKey: "lin_test",
      issueId: "issue-uuid",
      teamId: "team-cache-test",
    });

    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].variables, {
      id: "issue-uuid",
      stateId: "state-review",
    });
  });

  it("invalidates a rejected cached state and refreshes it on the next attempt", async (context) => {
    const requests: Array<{ query: string; variables: Record<string, string> }> = [];
    context.mock.method(globalThis, "fetch", async (_url, options) => {
      const request = JSON.parse(String(options?.body));
      requests.push(request);

      if (request.query.includes("TeamWorkflowStates")) {
        return Response.json({
          data: {
            team: {
              states: {
                nodes: [
                  { id: "state-review-stale", name: "In Review", type: "started", position: 1 },
                ],
              },
            },
          },
        });
      }
      if (requests.length === 2) {
        return Response.json({ errors: [{ message: "Workflow state not found" }] });
      }
      if (request.query.includes("IssueStatusTarget")) {
        return Response.json({
          data: {
            issue: {
              id: "issue-current",
              team: {
                states: {
                  nodes: [{ id: "state-review-current", name: "In Review" }],
                },
              },
            },
          },
        });
      }
      return Response.json({ data: { issueUpdate: { success: true } } });
    });

    await fetchLinearWorkflowStates("team-stale-cache-test", { apiKey: "lin_test" });
    await assert.rejects(
      updateLinearIssueStatus("ENG-62", "In Review", {
        apiKey: "lin_test",
        issueId: "issue-stale",
        teamId: "team-stale-cache-test",
      }),
      /Workflow state not found/,
    );
    await updateLinearIssueStatus("ENG-63", "In Review", {
      apiKey: "lin_test",
      issueId: "issue-next",
      teamId: "team-stale-cache-test",
    });
    await updateLinearIssueStatus("ENG-64", "In Review", {
      apiKey: "lin_test",
      issueId: "issue-cached",
      teamId: "team-stale-cache-test",
    });

    assert.equal(requests.length, 5);
    assert.deepEqual(
      requests.map(({ variables }) => variables),
      [
        { id: "team-stale-cache-test" },
        { id: "issue-stale", stateId: "state-review-stale" },
        { id: "ENG-63" },
        { id: "issue-current", stateId: "state-review-current" },
        { id: "issue-cached", stateId: "state-review-current" },
      ],
    );
  });

  it("revalidates workflow state names after the cache expires", async (context) => {
    let now = 0;
    context.mock.method(Date, "now", () => now);
    const requests: Array<{ query: string }> = [];
    context.mock.method(globalThis, "fetch", async (_url, options) => {
      const request = JSON.parse(String(options?.body));
      requests.push(request);
      if (request.query.includes("TeamWorkflowStates")) {
        return Response.json({
          data: {
            team: {
              states: {
                nodes: [{ id: "state-review", name: "In Review", type: "started", position: 1 }],
              },
            },
          },
        });
      }
      return Response.json({
        data: {
          issue: {
            id: "issue-current",
            team: {
              states: { nodes: [{ id: "state-renamed", name: "Reviewing" }] },
            },
          },
        },
      });
    });

    await fetchLinearWorkflowStates("team-renamed-state-test", { apiKey: "lin_test" });
    now = 2 * 60 * 60 * 1_000;
    await assert.rejects(
      updateLinearIssueStatus("ENG-62", "In Review", {
        apiKey: "lin_test",
        issueId: "issue-uuid",
        teamId: "team-renamed-state-test",
      }),
      /Linear status not found/,
    );
    assert.equal(requests.length, 2);
  });

  it("does not amplify a transient cached mutation failure", async (context) => {
    const requests: Array<{ query: string }> = [];
    context.mock.method(globalThis, "fetch", async (_url, options) => {
      const request = JSON.parse(String(options?.body));
      requests.push(request);
      if (request.query.includes("TeamWorkflowStates")) {
        return Response.json({
          data: {
            team: {
              states: {
                nodes: [{ id: "state-review", name: "In Review", type: "started", position: 1 }],
              },
            },
          },
        });
      }
      return Response.json(
        { errors: [{ message: "Rate limited", extensions: { code: "RATELIMITED" } }] },
        { status: 400 },
      );
    });

    await fetchLinearWorkflowStates("team-rate-limit-test", { apiKey: "lin_test" });
    await assert.rejects(
      updateLinearIssueStatus("ENG-62", "In Review", {
        apiKey: "lin_test",
        issueId: "issue-uuid",
        teamId: "team-rate-limit-test",
      }),
      /HTTP 400/,
    );
    assert.equal(requests.length, 2);
  });

  it("fails without mutating when the status does not exist in the issue team", async (context) => {
    context.mock.method(globalThis, "fetch", async () =>
      Response.json({
        data: {
          issue: {
            id: "issue-uuid",
            team: {
              states: { nodes: [{ id: "state-done", name: "Done" }] },
            },
          },
        },
      }),
    );

    await assert.rejects(
      updateLinearIssueStatus("ENG-62", "QA", { apiKey: "lin_test" }),
      /Linear status not found/,
    );
  });

  it("times out a status mutation that never responds", async (context) => {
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

    await assert.rejects(
      updateLinearIssueStatus("ENG-62", "Done", {
        apiKey: "lin_test",
        timeoutMs: 5,
      }),
      /timed out|aborted/i,
    );
  });
});
