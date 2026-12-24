import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { UsersListResponse } from "@slack/web-api";

import { handleAppMention, publishWatcherEvent } from "./app.ts";
import { fakeClient, withStore } from "./app.test-support.ts";
import { resolveSlackAssignee } from "./users.ts";
import { buildTaskCard } from "./views.ts";

describe("Slack assignment commands", () => {
  it("assigns one user to the task without affecting another task", async () => {
    await withStore(async (store) => {
      const task = store.upsertTaskFromEvent({
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      const otherTask = store.upsertTaskFromEvent({
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-63",
        state: "In Progress",
      });
      store.setParentMessage(
        task.id,
        "C123",
        "10.000",
        JSON.stringify(
          buildTaskCard(task, ["In Progress"], {
            type: "started",
            service: "service-a",
            issueIdentifier: "ENG-62",
          }),
        ),
      );
      store.setParentMessage(otherTask.id, "C123", "11.000", "{}");
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);

      for (const ts of ["20.000", "21.000"]) {
        await handleAppMention(
          {
            event: {
              channel: "C123",
              thread_ts: "10.000",
              ts,
              user: "UREQUESTER",
              text: "<@UBOT> assign <@UHIROPPY>",
            },
            client,
            logger: { error: (error: unknown) => assert.fail(String(error)) },
          },
          store,
        );
      }

      assert.deepEqual(store.getTaskAssignees(task.id), ["<@UHIROPPY>"]);
      assert.deepEqual(store.getTaskAssignees(otherTask.id), []);
      assert.equal(calls[0].method, "update");
      assert.equal(calls[0].args.channel, "C123");
      assert.equal(calls[0].args.ts, "10.000");
      assert.match(JSON.stringify(calls[0].args.blocks), /Assignees.*@UHIROPPY/s);
      assert.match(JSON.stringify(calls[0].args.blocks), /Event.*Started/s);
      assert.doesNotMatch(JSON.stringify(calls[0].args), /<@UHIROPPY>/);
      assert.match(String(calls[0].args.text), /Assigned to @UHIROPPY/);
      assert.equal(calls.filter(({ method }) => method === "update").length, 2);
      assert.deepEqual(
        calls.filter(({ method }) => method === "addReaction"),
        [
          {
            method: "addReaction",
            args: { channel: "C123", name: "white_check_mark", timestamp: "20.000" },
          },
          {
            method: "addReaction",
            args: { channel: "C123", name: "white_check_mark", timestamp: "21.000" },
          },
        ],
      );
    });
  });

  it("assigns and unassigns by bare username and me", async () => {
    await withStore(async (store) => {
      const task = store.upsertTaskFromEvent({
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      store.setParentMessage(task.id, "C123", "10.000", "{}");
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls, {
        UHIROPPY: "hiroppy",
        UREQUESTER: "requester",
      });

      for (const [ts, command, assignee, expected] of [
        ["20.000", "assign", "Hiroppy", ["<@UHIROPPY>"]],
        ["21.000", "assign", "me", ["<@UHIROPPY>", "<@UREQUESTER>"]],
        ["22.000", "unassign", "hiroppy", ["<@UREQUESTER>"]],
        ["23.000", "unassign", "ME", []],
      ] as const) {
        await handleAppMention(
          {
            event: {
              channel: "C123",
              thread_ts: "10.000",
              ts,
              user: "UREQUESTER",
              text: `<@UBOT> ${command} ${assignee}`,
            },
            client,
            logger: { error: (error: unknown) => assert.fail(String(error)) },
          },
          store,
          "UBOT",
        );

        assert.deepEqual(store.getTaskAssignees(task.id), expected);
      }

      assert.equal(calls.filter(({ method }) => method === "usersList").length, 2);
      assert.equal(calls.filter(({ method }) => method === "addReaction").length, 4);
    });
  });

  it("serializes assignment refreshes behind watcher card updates", async () => {
    await withStore(async (store) => {
      const task = store.upsertTaskFromEvent({
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      store.setParentMessage(
        task.id,
        "C123",
        "10.000",
        JSON.stringify(buildTaskCard(task, ["In Progress", "In Review"])),
      );
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);
      const firstUpdateStarted = Promise.withResolvers<void>();
      const releaseFirstUpdate = Promise.withResolvers<void>();
      const update = client.chat.update;
      let updateCount = 0;
      client.chat.update = async (args) => {
        updateCount += 1;
        if (updateCount === 1) {
          firstUpdateStarted.resolve();
          await releaseFirstUpdate.promise;
        }
        return update(args);
      };

      const publish = publishWatcherEvent(client, store, "C123", {
        type: "updated",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Review",
      });
      await firstUpdateStarted.promise;
      const assign = handleAppMention(
        {
          event: {
            channel: "C123",
            thread_ts: "10.000",
            ts: "20.000",
            user: "U123",
            text: "<@UBOT> assign <@U123>",
          },
          client,
          logger: { error: (error: unknown) => assert.fail(String(error)) },
        },
        store,
        "UBOT",
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(updateCount, 1);

      releaseFirstUpdate.resolve();
      await Promise.all([publish, assign]);

      const lastUpdate = calls.filter(({ method }) => method === "update").at(-1);
      assert.match(JSON.stringify(lastUpdate?.args), /In Review/);
      assert.equal(
        calls.some(({ method, args }) => method === "update" && /@U123/.test(JSON.stringify(args))),
        true,
      );
    });
  });

  it("rejects assign commands outside tracked threads and with invalid arguments", async () => {
    await withStore(async (store) => {
      const task = store.upsertTaskFromEvent({
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      store.setParentMessage(task.id, "C123", "10.000", "{}");
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);
      const events = [
        { channel: "C123", ts: "20.000", text: "<@UBOT> assign <@U123>" },
        {
          channel: "C123",
          thread_ts: "99.000",
          ts: "21.000",
          text: "<@UBOT> assign <@U123>",
        },
        { channel: "C123", thread_ts: "10.000", ts: "22.000", text: "<@UBOT> assign" },
        {
          channel: "C123",
          thread_ts: "10.000",
          ts: "23.000",
          text: "<@UBOT> assign hiroppy",
        },
        {
          channel: "C123",
          thread_ts: "10.000",
          ts: "24.000",
          text: "<@UBOT> assign <@U123> <@U456>",
        },
      ];

      for (const event of events) {
        await handleAppMention(
          {
            event,
            client,
            logger: { error: (error: unknown) => assert.fail(String(error)) },
          },
          store,
        );
      }

      assert.deepEqual(store.getTaskAssignees(task.id), []);
      assert.equal(calls.length, events.length - 1);
      assert.match(String(calls[0].args.text), /tracked task thread/);
      for (const call of calls.slice(1)) {
        assert.equal(call.args.text, "[error] Usage: <@UBOT> `assign @user-or-group|username|me`");
        assert.equal(call.args.thread_ts, "10.000");
      }
    });
  });

  for (const [name, existingLength, target, added] of [
    ["accepts a user at 1988 characters", 1_980, "<@U123>", "<@U123>"],
    ["accepts a group at 1988 characters", 1_972, "<!subteam^S123|@team>", "<!subteam^S123>"],
    ["rejects a user at 1989 characters", 1_981, "<@U123>", null],
  ] as const) {
    it(name, async () => {
      await withStore(async (store) => {
        const task = store.upsertTaskFromEvent({
          type: "started",
          service: "service-a",
          issueIdentifier: "ENG-66",
          state: "In Progress",
        });
        store.setParentMessage(task.id, "C123", "10.000", "{}");
        const existingId = `U${"X".repeat(existingLength - 4)}`;
        store.assignTask(task.id, existingId);
        const calls: Array<{ method: string; args: Record<string, unknown> }> = [];

        await handleAppMention(
          {
            event: {
              channel: "C123",
              thread_ts: "10.000",
              ts: "20.000",
              user: "UREQUESTER",
              text: `<@UBOT> assign ${target}`,
            },
            client: fakeClient(calls),
            logger: { error: (error: unknown) => assert.fail(String(error)) },
          },
          store,
          "UBOT",
        );

        const assignees = store.getTaskAssignees(task.id);
        if (added === null) {
          assert.deepEqual(assignees, [`<@${existingId}>`]);
          assert.deepEqual(calls, [
            {
              method: "postMessage",
              args: {
                channel: "C123",
                thread_ts: "10.000",
                text: "[error] Cannot assign <@U123>: task assignees reached Slack's text limit.",
              },
            },
          ]);
          return;
        }

        assert.deepEqual(assignees.toSorted(), [`<@${existingId}>`, added].toSorted());
        const methods = calls.map(({ method }) => method);
        assert.deepEqual(methods, ["update", "addReaction"]);
        assert.equal(calls[0].args.channel, "C123");
        assert.equal(calls[0].args.ts, "10.000");
        assert.deepEqual(calls[1].args, {
          channel: "C123",
          name: "white_check_mark",
          timestamp: "20.000",
        });
      });
    });
  }

  it("rejects an assignment that would exceed Slack's mention field limit", async () => {
    await withStore(async (store) => {
      const task = store.upsertTaskFromEvent({
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      store.setParentMessage(task.id, "C123", "10.000", "{}");
      store.assignTask(task.id, `U${"X".repeat(1_990)}`);
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];

      await handleAppMention(
        {
          event: {
            channel: "C123",
            thread_ts: "10.000",
            ts: "20.000",
            user: "U123",
            text: "<@UBOT> assign <@U123>",
          },
          client: fakeClient(calls),
          logger: { error: (error: unknown) => assert.fail(String(error)) },
        },
        store,
        "UBOT",
      );

      assert.equal(store.getTaskAssignees(task.id).length, 1);
      assert.match(String(calls[0].args.text), /reached Slack's text limit/);
    });
  });

  it("reports an assign-specific error when persistence fails", async () => {
    await withStore(async (store) => {
      const task = store.upsertTaskFromEvent({
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      store.setParentMessage(task.id, "C123", "10.000", "{}");
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const errors: unknown[] = [];
      const originalAssign = store.assignTask.bind(store);
      store.assignTask = () => {
        throw new Error("database unavailable");
      };

      await handleAppMention(
        {
          event: {
            channel: "C123",
            thread_ts: "10.000",
            ts: "20.000",
            user: "U123",
            text: "<@UBOT> assign <@U123>",
          },
          client: fakeClient(calls),
          logger: { error: (error: unknown) => errors.push(error) },
        },
        store,
        "UBOT",
      );

      store.assignTask = originalAssign;
      assert.deepEqual(store.getTaskAssignees(task.id), []);
      assert.equal(errors.length, 1);
      assert.equal(calls.length, 1);
      assert.equal(
        calls[0].args.text,
        "[error] Failed to assign the user to the task. No assignment was changed.",
      );
    });
  });

  it("reports an assign-specific error when user lookup fails", async () => {
    await withStore(async (store) => {
      const task = store.upsertTaskFromEvent({
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      store.setParentMessage(task.id, "C123", "10.000", "{}");
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const errors: unknown[] = [];
      const client = fakeClient(calls, { UHIROPPY: "hiroppy" });
      client.users.list = async () => {
        throw new Error("users.list unavailable");
      };

      await handleAppMention(
        {
          event: {
            channel: "C123",
            thread_ts: "10.000",
            ts: "20.000",
            user: "UREQUESTER",
            text: "<@UBOT> assign hiroppy",
          },
          client,
          logger: { error: (error: unknown) => errors.push(error) },
        },
        store,
        "UBOT",
      );

      assert.deepEqual(store.getTaskAssignees(task.id), []);
      assert.equal(errors.length, 1);
      assert.equal(calls.length, 1);
      assert.equal(
        calls[0].args.text,
        "[error] Failed to assign the user to the task. No assignment was changed.",
      );
    });
  });

  it("reports a confirmation failure without misreporting the completed assignment", async () => {
    await withStore(async (store) => {
      const task = store.upsertTaskFromEvent({
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      store.setParentMessage(task.id, "C123", "10.000", "{}");
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const errors: unknown[] = [];

      await handleAppMention(
        {
          event: {
            channel: "C123",
            thread_ts: "10.000",
            ts: "20.000",
            user: "U123",
            text: "<@UBOT> assign <@U123>",
          },
          client: {
            reactions: {
              add: async () => {
                throw new Error("reaction unavailable");
              },
            },
            chat: {
              update: async () => ({ ok: true }),
              postMessage: async (args: Record<string, unknown>) => {
                calls.push({ method: "postMessage", args });
                return { ok: true };
              },
            },
          } as never,
          logger: { error: (error: unknown) => errors.push(error) },
        },
        store,
      );

      assert.deepEqual(store.getTaskAssignees(task.id), ["<@U123>"]);
      assert.equal(errors.length, 1);
      assert.deepEqual(calls, [
        {
          method: "postMessage",
          args: {
            channel: "C123",
            thread_ts: "10.000",
            text: "[error] The user was assigned, but the confirmation reaction could not be added.",
          },
        },
      ]);
    });
  });
});

describe("Slack assignment by multiword name", () => {
  const kenjiro = { id: "UKENJIRO", name: "kenjiro", profile: { display_name: "Kenjiro Hino" } };

  function checkCommands(
    members: UsersListResponse["members"],
    commands: Array<[ts: string, command: string, assignees: string[], error?: string]>,
    initial: string[] = [],
  ) {
    return withStore(async (store) => {
      const task = store.upsertTaskFromEvent({
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      store.setParentMessage(task.id, "C123", "10.000", "{}");
      for (const id of initial) store.assignTask(task.id, id);
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls, { UKENJIRO: "Kenjiro Hino" });
      client.users.list = async () => ({ ok: true, members });
      const logger = { error: (error: unknown) => assert.fail(String(error)) };

      const messages = (method: string) =>
        calls.filter((call) => call.method === method).map((call) => call.args);
      for (const [ts, command, expected, error] of commands) {
        calls.length = 0;
        const event = {
          channel: "C123",
          thread_ts: "10.000",
          ts,
          user: "UREQUESTER",
          text: `<@UBOT> ${command}`,
        };
        await handleAppMention({ event, client, logger }, store, "UBOT");
        assert.deepEqual(store.getTaskAssignees(task.id), expected, command);
        assert.deepEqual(
          messages("postMessage"),
          error ? [{ channel: "C123", thread_ts: "10.000", text: error }] : [],
        );
        assert.deepEqual(
          messages("addReaction"),
          error ? [] : [{ channel: "C123", name: "white_check_mark", timestamp: ts }],
        );
        assert.equal(messages("update").length, error ? 0 : 1);
      }
    });
  }

  it("assigns the full display name and rejects an extra mention", async () => {
    await checkCommands(
      [kenjiro, { id: "UOTHER", name: "kenjiro.hino", profile: { display_name: "Kenjiro" } }],
      [
        ["20.000", "assign Kenjiro Hino", ["<@UKENJIRO>"]],
        [
          "27.000",
          "assign Kenjiro Hino <@U456>",
          ["<@UKENJIRO>"],
          "[error] Usage: <@UBOT> `assign @user-or-group|username|me`",
        ],
        [
          "28.000",
          "unassign Kenjiro <link> Hino",
          ["<@UKENJIRO>"],
          "[error] Usage: <@UBOT> `unassign @user-or-group|username|me`",
        ],
      ],
    );
  });

  it("unassigns only the matching real name regardless of case", async () => {
    await checkCommands(
      [{ id: "UKENJIRO", name: "kenjiro", real_name: "Kenjiro Hino", profile: {} }],
      [["21.000", "unassign kenjiro HINO", ["<@U456>"]]],
      ["UKENJIRO", "U456"],
    );
  });

  it("matches profile names with @, full-width spaces, or me as part of a name", async () => {
    await checkCommands(
      [
        { id: "UKENJIRO", profile: { real_name: "Kenjiro Hino" } },
        { id: "UHINO", profile: { display_name: "日野\u3000健次郎" } },
        { id: "UTOO", name: "me too" },
      ],
      [
        ["22.000", "assign @Kenjiro Hino", ["<@UKENJIRO>"]],
        ["23.000", "unassign Kenjiro Hino", []],
        ["24.000", "assign 日野 健次郎", ["<@UHINO>"]],
        ["25.000", "unassign 日野 健次郎", []],
        ["26.000", "assign me too", ["<@UTOO>"]],
      ],
    );
  });

  it("normalizes whitespace only for lookup and skips blank names", async () => {
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const client = fakeClient(calls, { UKENJIRO: "  Kenjiro\u00a0 Hino ", UBLANK: " " });
    assert.deepEqual(await resolveSlackAssignee(client, "@\u3000 "), { kind: "invalid" });
    assert.deepEqual(calls, []);
    assert.deepEqual(await resolveSlackAssignee(client, "kenjiro   hino"), {
      kind: "resolved",
      id: "UKENJIRO",
    });
    assert.deepEqual(await resolveSlackAssignee(client, "@Nobody  Here"), {
      kind: "not-found",
      name: "Nobody  Here",
    });
  });

  it("reports missing and ambiguous names in the task thread", async () => {
    await checkCommands(
      [kenjiro, { id: "USECOND", real_name: "kenjiro\t hino" }],
      [
        [
          "24.000",
          "assign Nobody Here",
          [],
          "[error] No active Slack user is named `Nobody Here`. Mention the user with @ instead.",
        ],
        [
          "25.000",
          "assign Kenjiro Hino",
          [],
          "[error] More than one active Slack user is named `Kenjiro Hino`. Mention the user with @ instead.",
        ],
      ],
    );
  });
});
