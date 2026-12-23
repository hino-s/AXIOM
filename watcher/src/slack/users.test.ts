import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  resolveSlackAssignee,
  resolveSlackAssigneeId,
  resolveSlackAssigneeLabels,
} from "./users.ts";

describe("Slack users", () => {
  it("counts distinct active IDs across every page and preserves the input name", async () => {
    const pages = [
      [
        { id: "U1", name: "hiroppy", real_name: "Solo" },
        { id: "U2", name: "tanaka", deleted: true },
        { id: "U3", name: "tanaka", is_bot: true },
        { id: "U4", name: "tanaka", is_app_user: true },
      ],
      [
        { id: "U5", profile: { real_name: "HIROPPY" } },
        { id: "USLACKBOT", name: "tanaka" },
        { name: "tanaka" },
      ],
      [
        { id: "U1", name: "solo", profile: { display_name: "Solo" } },
        { id: "U6", name: "Tanaka2" },
      ],
    ];
    const requests: Array<{ limit?: number; cursor?: string }> = [];
    const client = {
      users: {
        async info() {
          return { ok: true };
        },
        async list(args: { limit?: number; cursor?: string }) {
          requests.push(args);
          const page = Number(args.cursor ?? 0);
          return {
            ok: true,
            members: pages[page],
            response_metadata: { next_cursor: page < 2 ? String(page + 1) : "" },
          };
        },
      },
    };

    for (const [input, expected] of [
      ["@Tanaka", { kind: "not-found", name: "Tanaka" }],
      ["@@Ta`na`ka", { kind: "not-found", name: "@Ta`na`ka" }],
      ["Hiroppy", { kind: "ambiguous", name: "Hiroppy" }],
      ["@SOLO", { kind: "resolved", id: "U1" }],
    ] as const) {
      requests.length = 0;
      assert.deepEqual(await resolveSlackAssignee(client, input), expected);
      assert.deepEqual(requests, [
        { limit: 200 },
        { limit: 200, cursor: "1" },
        { limit: 200, cursor: "2" },
      ]);
    }
    assert.equal(await resolveSlackAssigneeId(client, "Tanaka"), undefined);
  });

  it("distinguishes unavailable lookups and missing senders from no matches", async () => {
    const users = {
      async info() {
        return { ok: true };
      },
    };
    assert.deepEqual(await resolveSlackAssignee({}, "Tanaka"), { kind: "invalid" });
    assert.deepEqual(await resolveSlackAssignee({ users }, "Tanaka"), { kind: "invalid" });
    const failure = new Error("users.list failed");
    const client = {
      users: {
        ...users,
        async list() {
          throw failure;
        },
      },
    };
    assert.deepEqual(await resolveSlackAssignee(client, "Me"), { kind: "invalid" });
    assert.equal(await resolveSlackAssigneeId(client, "ME", "U123"), "U123");
    await assert.rejects(resolveSlackAssignee(client, "Tanaka"), failure);
  });

  it("rejects malformed Slack markup even when it matches a username", async () => {
    for (const name of ["<#C123|general>", "<!subteam^s123>"]) {
      const client = {
        users: {
          async info() {
            return { ok: true };
          },
          async list() {
            return { ok: true, members: [{ id: "U123", name }] };
          },
        },
      };
      assert.equal(await resolveSlackAssigneeId(client, name), undefined);
    }
  });

  it("resolves mentions, me, and a bare username", async () => {
    const cursors: Array<string | undefined> = [];
    const client = {
      users: {
        async info() {
          return { ok: true };
        },
        async list({ cursor }: { cursor?: string }) {
          cursors.push(cursor);
          return cursor
            ? {
                ok: true,
                members: [{ id: "UHIROPPY", name: "Hiroppy", profile: {} }],
              }
            : {
                ok: true,
                members: [{ id: "UOTHER", name: "other", profile: {} }],
                response_metadata: { next_cursor: "next-page" },
              };
        },
      },
    } as never;

    assert.equal(await resolveSlackAssigneeId(client, "<@U123>"), "U123");
    assert.equal(await resolveSlackAssigneeId(client, "<!subteam^S123>"), "!subteam^S123");
    assert.equal(await resolveSlackAssigneeId(client, "ME", "UCURRENT"), "UCURRENT");
    assert.equal(await resolveSlackAssigneeId(client, "hiroppy"), "UHIROPPY");
    assert.equal(await resolveSlackAssigneeId(client, "@Hiroppy"), "UHIROPPY");
    assert.deepEqual(cursors, [undefined, "next-page", undefined, "next-page"]);
  });

  it("ignores inactive identities when resolving a bare name", async () => {
    const client = {
      users: {
        async info() {
          return { ok: true };
        },
        async list() {
          return {
            ok: true,
            members: [
              { id: "UACTIVE", name: "hiroppy", profile: {} },
              { id: "UDELETED", name: "hiroppy", deleted: true, profile: {} },
              { id: "UBOT", name: "hiroppy", is_bot: true, profile: {} },
              { id: "UAPP", name: "hiroppy", is_app_user: true, profile: {} },
            ],
          };
        },
      },
    } as never;

    assert.equal(await resolveSlackAssigneeId(client, "hiroppy"), "UACTIVE");
  });

  it("does not resolve Slackbot by name", async () => {
    const client = {
      users: {
        async info() {
          return { ok: true };
        },
        async list() {
          return {
            ok: true,
            members: [{ id: "USLACKBOT", name: "slackbot", profile: {} }],
          };
        },
      },
    } as never;

    assert.equal(await resolveSlackAssigneeId(client, "slackbot"), undefined);
  });

  it("does not resolve an ambiguous bare name", async () => {
    const client = {
      users: {
        async info() {
          return { ok: true };
        },
        async list() {
          return {
            ok: true,
            members: [
              { id: "U123", name: "hiroppy", profile: {} },
              { id: "U456", profile: { display_name: "Hiroppy" } },
            ],
          };
        },
      },
    } as never;

    assert.equal(await resolveSlackAssigneeId(client, "hiroppy"), undefined);
  });

  it("does not resolve an empty normalized username", async () => {
    const client = {
      users: {
        async info() {
          return { ok: true };
        },
        async list() {
          return {
            ok: true,
            members: [{ id: "U123", name: "hiroppy", profile: { display_name: "" } }],
          };
        },
      },
    } as never;

    assert.equal(await resolveSlackAssigneeId(client, "@"), undefined);
  });

  it("resolves user mentions to non-notifying display-name labels", async () => {
    const labels = await resolveSlackAssigneeLabels(
      {
        users: {
          async info({ user }) {
            return {
              ok: true,
              user: { id: user, profile: { display_name: "Hiroppy" } },
            };
          },
        },
      },
      ["<@U02T8HCR5>", "<!subteam^S123>", "<!subteam^S456|Reviewers>"],
    );

    assert.deepEqual(labels, ["@Hiroppy", "@S123", "@Reviewers"]);
  });

  it("falls back to the user ID when display-name lookup is unavailable", async () => {
    assert.deepEqual(await resolveSlackAssigneeLabels({}, ["<@U02T8HCR5>"]), ["@U02T8HCR5"]);
  });
});
