import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { AmbiguousLinearTakePrIssueError, createLinearTakePrIssue } from "./take-pr.ts";

const input = {
  idempotencyKey: "request123",
  teamId: "team-a",
  projectSlug: "project-123",
  title: "既存PRを更新: Fix widget",
  description: "PR metadata and instructions",
  pullRequestTitle: "Fix widget",
  pullRequestUrl: "https://github.com/example/widget/pull/42",
};

describe("createLinearTakePrIssue", () => {
  it("validates the team and project before creating the issue in Todo", async (context) => {
    const requests: Array<{ query: string; variables: Record<string, string> }> = [];
    context.mock.method(globalThis, "fetch", async (_url, options) => {
      const request = JSON.parse(String(options?.body));
      requests.push(request);
      if (requests.length === 1) {
        return Response.json({
          data: {
            team: {
              id: "team-a",
              states: { nodes: [{ id: "state-todo", name: "Todo" }] },
            },
            projects: {
              nodes: [
                {
                  id: "project-id",
                  name: "Project",
                  slugId: "project-123",
                  teams: { nodes: [{ id: "team-a" }] },
                },
              ],
            },
          },
        });
      }
      if (requests.length === 2) return Response.json({ data: { issue: null } });
      if (requests.length === 4) return attachmentResponse();
      return Response.json({
        data: {
          issueCreate: {
            success: true,
            issue: {
              identifier: "ENG-100",
              url: "https://linear.app/example/issue/ENG-100/take-pr",
              state: { name: "Todo" },
            },
          },
        },
      });
    });

    assert.deepEqual(await createLinearTakePrIssue(input, { apiKey: "lin_test" }), {
      identifier: "ENG-100",
      url: "https://linear.app/example/issue/ENG-100/take-pr",
    });
    assert.deepEqual(requests[0].variables, {
      teamId: "team-a",
      projectSlug: "project-123",
    });
    assert.match(requests[1].variables.issueId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(requests[2].variables, {
      issueId: requests[1].variables.issueId,
      teamId: "team-a",
      projectId: "project-id",
      stateId: "state-todo",
      title: input.title,
      description: input.description,
    });
    assert.deepEqual(requests[3].variables, {
      issueId: requests[1].variables.issueId,
      title: input.pullRequestTitle,
      url: input.pullRequestUrl,
    });
  });

  it("uses the stable project slug ID when deriving the issue ID", async (context) => {
    const requests: Array<{ query: string; variables: Record<string, string> }> = [];
    context.mock.method(globalThis, "fetch", async (_url, options) => {
      const request = JSON.parse(String(options?.body));
      requests.push(request);
      if (request.query.includes("TakePrTarget")) {
        return Response.json({
          data: {
            team: {
              id: "team-a",
              states: { nodes: [{ id: "state-todo", name: "Todo" }] },
            },
            projects: {
              nodes: [
                {
                  id: "project-id",
                  slugId: "f96dc363d974",
                  teams: { nodes: [{ id: "team-a" }] },
                },
              ],
            },
          },
        });
      }
      if (request.query.includes("query OrchestratorWatcherTakePrIssue")) {
        return Response.json({ data: { issue: null } });
      }
      if (request.query.includes("TakePrAttachmentCreate")) return attachmentResponse();
      return Response.json({
        data: {
          issueCreate: {
            success: true,
            issue: {
              identifier: "ENG-100",
              url: "https://linear.app/example/issue/ENG-100/take-pr",
              state: { name: "Todo" },
            },
          },
        },
      });
    });

    await createLinearTakePrIssue(
      { ...input, projectSlug: "orchestrators-f96dc363d974" },
      { apiKey: "lin_test" },
    );
    await createLinearTakePrIssue(
      { ...input, projectSlug: "renamed-f96dc363d974" },
      { apiKey: "lin_test" },
    );

    assert.equal(requests[0].variables.projectSlug, "f96dc363d974");
    assert.equal(requests[2].variables.projectId, "project-id");
    assert.equal(requests[2].variables.issueId, requests[6].variables.issueId);
  });

  it("creates the issue when Linear reports that the idempotency issue does not exist", async (context) => {
    let requests = 0;
    context.mock.method(globalThis, "fetch", async () => {
      requests += 1;
      if (requests === 1) return takePrTargetResponse();
      if (requests === 2) {
        return Response.json({ errors: [{ message: "Entity not found: Issue" }] });
      }
      if (requests === 4) return attachmentResponse();
      return Response.json({
        data: {
          issueCreate: {
            success: true,
            issue: {
              identifier: "ENG-100",
              url: "https://linear.app/example/issue/ENG-100/take-pr",
              state: { name: "Todo" },
            },
          },
        },
      });
    });

    assert.deepEqual(await createLinearTakePrIssue(input, { apiKey: "lin_test" }), {
      identifier: "ENG-100",
      url: "https://linear.app/example/issue/ENG-100/take-pr",
    });
    assert.equal(requests, 4);
  });

  it("reconciles an ambiguously successful create mutation by its stable issue ID", async (context) => {
    let requests = 0;
    let issueId: string | undefined;
    context.mock.method(globalThis, "fetch", async (_url, options) => {
      requests += 1;
      const request = JSON.parse(String(options?.body));
      if (requests === 1) return takePrTargetResponse();
      if (requests === 2) {
        issueId = request.variables.issueId;
        return Response.json({ data: { issue: null } });
      }
      if (requests === 3) throw new TypeError("connection lost after commit");
      assert.equal(request.variables.issueId, issueId);
      if (requests === 5) return attachmentResponse();
      return Response.json({
        data: {
          issue: {
            identifier: "ENG-100",
            url: "https://linear.app/example/issue/ENG-100/take-pr",
            state: { name: "In Review" },
          },
        },
      });
    });

    assert.deepEqual(await createLinearTakePrIssue(input, { apiKey: "lin_test" }), {
      identifier: "ENG-100",
      url: "https://linear.app/example/issue/ENG-100/take-pr",
    });
    assert.equal(requests, 5);
  });

  it("restores a missing pull request attachment for an existing issue", async (context) => {
    const requests: Array<{ variables: Record<string, string> }> = [];
    context.mock.method(globalThis, "fetch", async (_url, options) => {
      const request = JSON.parse(String(options?.body));
      requests.push(request);
      if (requests.length === 1) return takePrTargetResponse();
      if (requests.length === 2) {
        return Response.json({
          data: {
            issue: {
              identifier: "ENG-100",
              url: "https://linear.app/example/issue/ENG-100/take-pr",
              state: { name: "In Progress" },
            },
          },
        });
      }
      return attachmentResponse();
    });

    await createLinearTakePrIssue(input, { apiKey: "lin_test" });

    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2].variables, {
      issueId: requests[1].variables.issueId,
      title: input.pullRequestTitle,
      url: input.pullRequestUrl,
    });
  });

  it("does not duplicate the pull request attachment when retrying an existing issue", async (context) => {
    let requests = 0;
    context.mock.method(globalThis, "fetch", async () => {
      requests += 1;
      if (requests === 1) return takePrTargetResponse();
      return Response.json({
        data: {
          issue: {
            identifier: "ENG-100",
            url: "https://linear.app/example/issue/ENG-100/take-pr",
            attachments: { nodes: [{ url: input.pullRequestUrl }] },
            state: { name: "In Progress" },
          },
        },
      });
    });

    assert.deepEqual(await createLinearTakePrIssue(input, { apiKey: "lin_test" }), {
      identifier: "ENG-100",
      url: "https://linear.app/example/issue/ENG-100/take-pr",
    });
    assert.equal(requests, 2);
  });

  it("reports an ambiguous result when post-mutation reconciliation also fails", async (context) => {
    let requests = 0;
    context.mock.method(globalThis, "fetch", async () => {
      requests += 1;
      if (requests === 1) return takePrTargetResponse();
      if (requests === 2) return Response.json({ data: { issue: null } });
      throw new TypeError("Linear unavailable");
    });

    await assert.rejects(
      createLinearTakePrIssue(input, { apiKey: "lin_test" }),
      AmbiguousLinearTakePrIssueError,
    );
    assert.equal(requests, 4);
  });

  it("does not create an issue for a missing project, team mismatch, or missing state", async (context) => {
    const cases = [
      {
        projects: { nodes: [] },
        states: [{ id: "state-todo", name: "Todo" }],
        error: /project not found/,
      },
      {
        projects: {
          nodes: [
            {
              id: "project-id",
              slugId: "project-123",
              teams: { nodes: [{ id: "other-team" }] },
            },
          ],
        },
        states: [{ id: "state-todo", name: "Todo" }],
        error: /not associated/,
      },
      {
        projects: {
          nodes: [
            {
              id: "project-id",
              slugId: "project-123",
              teams: { nodes: [{ id: "team-a" }] },
            },
          ],
        },
        states: [{ id: "state-progress", name: "In Progress" }],
        error: /no Todo state/,
      },
    ];

    for (const testCase of cases) {
      let requests = 0;
      context.mock.method(globalThis, "fetch", async () => {
        requests += 1;
        return Response.json({
          data: {
            team: { id: "team-a", states: { nodes: testCase.states } },
            projects: testCase.projects,
          },
        });
      });
      await assert.rejects(createLinearTakePrIssue(input, { apiKey: "lin_test" }), testCase.error);
      assert.equal(requests, 1);
      context.mock.restoreAll();
    }
  });
});

function takePrTargetResponse(): Response {
  return Response.json({
    data: {
      team: {
        id: "team-a",
        states: { nodes: [{ id: "state-todo", name: "Todo" }] },
      },
      projects: {
        nodes: [
          {
            id: "project-id",
            name: "Project",
            slugId: "project-123",
            teams: { nodes: [{ id: "team-a" }] },
          },
        ],
      },
    },
  });
}

function attachmentResponse(): Response {
  return Response.json({ data: { attachmentCreate: { success: true } } });
}

describe("take-pr attachment reconciliation", () => {
  const options = { apiKey: "lin_test", timeoutMs: 4321 };
  const issue = { identifier: "ENG-100", url: "https://linear.app/example/issue/ENG-100" };
  const existing = Response.json({ data: { issue } });
  const missing = Response.json({ data: { issue: null } });
  const otherUrl = { url: `${input.pullRequestUrl}/files` };
  const attachments = { nodes: [{ url: null }, otherUrl, { url: input.pullRequestUrl }] };

  function mockRequests(context: import("node:test").TestContext, results: (Response | Error)[]) {
    const requests: Array<{ query: string; variables: Record<string, string> }> = [];
    const timeout = context.mock.method(AbortSignal, "timeout");
    context.mock.method(globalThis, "fetch", async (_url, init) => {
      const result = results[requests.length];
      requests.push(JSON.parse(String(init?.body)));
      assert.equal(new Headers(init?.headers).get("authorization"), options.apiKey);
      if (result instanceof Error) throw result;
      return result.clone();
    });

    return (operations: string[]) => {
      const actual = requests.map(({ query }) => query.match(/TakePr(\w+)/)?.[1]);
      assert.deepEqual(actual, operations);
      const { issueId } = requests[1].variables;
      assert.match(issueId, /^[0-9a-f-]{36}$/);
      for (const request of requests.slice(2)) assert.equal(request.variables.issueId, issueId);
      assert.deepEqual(
        timeout.mock.calls.map(({ arguments: args }) => args[0]),
        operations.map(() => options.timeoutMs),
      );
    };
  }

  for (const { path, beforeAttachment, operations, error } of [
    {
      path: "a new issue",
      beforeAttachment: [
        missing,
        Response.json({
          data: { issueCreate: { success: true, issue: { ...issue, state: { name: "Todo" } } } },
        }),
      ],
      operations: ["Issue", "IssueCreate"],
      error: new TypeError("connection lost"),
    },
    {
      path: "an existing issue",
      beforeAttachment: [existing],
      operations: ["Issue"],
      error: new DOMException("timed out", "TimeoutError"),
    },
    {
      path: "a reconciled issue",
      beforeAttachment: [missing, new TypeError("issue response lost"), existing],
      operations: ["Issue", "IssueCreate", "Issue"],
      error: new DOMException("aborted", "AbortError"),
    },
  ]) {
    it(`confirms a lost attachment response for ${path} with one read`, async (context) => {
      const checkRequests = mockRequests(context, [
        takePrTargetResponse(),
        ...beforeAttachment,
        error,
        Response.json({
          data: { issue: { identifier: "NEW-1", url: "https://linear.app/NEW-1", attachments } },
        }),
      ]);

      assert.deepEqual(await createLinearTakePrIssue(input, options), issue);
      checkRequests(["Target", ...operations, "AttachmentCreate", "Issue"]);
    });
  }

  for (const [reason, result] of [
    ["the URL has a suffix", { ...issue, attachments: { nodes: [otherUrl] } }],
    ["attachments are missing", issue],
    ["the issue is missing", null],
    ["the identifier is missing", { url: issue.url, attachments }],
    ["the issue URL is missing", { identifier: issue.identifier, attachments }],
    ["the read fails", new TypeError("read failed")],
  ] as const) {
    it(`preserves the original attachment error when ${reason}`, async (context) => {
      const error = new TypeError("attachment response lost");
      const checkRequests = mockRequests(context, [
        takePrTargetResponse(),
        existing,
        error,
        result instanceof Error ? result : Response.json({ data: { issue: result } }),
      ]);

      await assert.rejects(createLinearTakePrIssue(input, options), (caught) => caught === error);
      checkRequests(["Target", "Issue", "AttachmentCreate", "Issue"]);
    });
  }

  for (const [reason, result, expected] of [
    ["HTTP failure", Response.json({}, { status: 503 }), /Linear returned HTTP 503/],
    [
      "GraphQL failure",
      Response.json({ errors: [{ message: "denied" }] }),
      /Linear GraphQL error: denied/,
    ],
    [
      "rejected attachment",
      Response.json({ data: { attachmentCreate: { success: false } } }),
      /Linear rejected take-pr pull request attachment creation/,
    ],
    [
      "non-boolean success",
      Response.json({ data: { attachmentCreate: { success: "false" } } }),
      /Linear rejected take-pr pull request attachment creation/,
    ],
    ["other DOMException", new DOMException("invalid", "DataError"), /invalid/],
    [
      "ordinary error named AbortError",
      Object.assign(new Error("other"), { name: "AbortError" }),
      /other/,
    ],
  ] as const) {
    it(`skips reconciliation for ${reason}`, async (context) => {
      const checkRequests = mockRequests(context, [takePrTargetResponse(), existing, result]);

      await assert.rejects(createLinearTakePrIssue(input, options), expected);
      checkRequests(["Target", "Issue", "AttachmentCreate"]);
    });
  }
});
