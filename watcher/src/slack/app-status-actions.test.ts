import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { updateLinearIssueStatus } from "../integrations/linear/status.ts";
import { handleStatusAction, publishWatcherEvent, type SlackClient } from "./app.ts";
import { fakeClient, waitFor, withStore } from "./app.test-support.ts";

describe("Slack status actions", () => {
  it("acks first, accepts backward transitions, updates the card, and writes thread history", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);
      await publishWatcherEvent(client, store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        issueUrl: "https://linear.app/example/issue/ENG-62/title",
        state: "In Review",
        pullRequest: {
          url: "https://github.com/example/app/pull/42",
          number: 42,
          labels: ["stg-deploy"],
        },
      });
      store.assignTask("service-a:ENG-62", "U123");
      calls.length = 0;
      let acknowledged = false;
      const linearUpdates: string[] = [];
      const hookTransitions: string[] = [];

      await handleStatusAction(
        {
          ack: async () => {
            acknowledged = true;
          },
          action: { selected_option: { value: "Rework" } },
          body: {
            user: { id: "U123" },
            message: {
              metadata: {
                event_payload: { task_id: "service-a:ENG-62" },
              },
            },
          },
          client: {
            chat: {
              postMessage: async (args) => {
                assert.equal(acknowledged, true);
                return client.chat.postMessage(args);
              },
              update: async (args) => {
                assert.equal(acknowledged, true);
                return client.chat.update(args);
              },
            },
            users: {
              info: async ({ user }) => ({
                ok: true,
                user: {
                  id: user,
                  profile: { display_name: "Example User" },
                },
              }),
            },
          },
          logger: { error: (error) => assert.fail(String(error)) },
        },
        store,
        async (task, status) => {
          assert.equal(task.issueIdentifier, "ENG-62");
          linearUpdates.push(status);
        },
        async (task, fromStatus, toStatus) => {
          assert.equal(task.status, "Rework");
          hookTransitions.push(`${fromStatus} -> ${toStatus}`);
        },
        (task) => {
          assert.deepEqual(task.pullRequest?.labels, ["stg-deploy"]);
          return undefined;
        },
      );

      assert.deepEqual(linearUpdates, ["Rework"]);
      assert.deepEqual(hookTransitions, ["In Review -> Rework"]);
      assert.equal(store.getTask("service-a:ENG-62")?.status, "Rework");
      assert.equal(calls.filter(({ method }) => method === "update").length, 2);
      assert.match(
        JSON.stringify(
          calls.find(({ method, args }) => method === "update" && args.ts === "1.000")?.args.blocks,
        ),
        /linear\.app/,
      );
      assert.match(
        String(
          calls.find(({ method, args }) => method === "update" && args.ts === "2.000")?.args.text,
        ),
        /\*In Review\* → \*Rework\* by Example User/,
      );
      assert.match(
        JSON.stringify(
          calls.find(({ method, args }) => method === "update" && args.ts === "2.000")?.args.blocks,
        ),
        /\*Updated at\*\\n`\d{2}:\d{2}`/,
      );
    });
  });

  it("keeps the database unchanged when the Slack card update fails", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);
      await publishWatcherEvent(client, store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      const errors: unknown[] = [];
      let linearUpdated = false;

      await handleStatusAction(
        {
          ack: async () => {},
          action: { selected_option: { value: "Done" } },
          body: {
            user: { id: "U123" },
            message: {
              metadata: {
                event_payload: { task_id: "service-a:ENG-62" },
              },
            },
          },
          client: {
            chat: {
              postMessage: client.chat.postMessage,
              update: async () => {
                throw new Error("Slack update failed");
              },
            },
          },
          logger: { error: (error) => errors.push(error) },
        },
        store,
        async () => {
          linearUpdated = true;
        },
      );

      assert.equal(linearUpdated, true);
      assert.equal(store.getTask("service-a:ENG-62")?.status, "In Progress");
      assert.equal(errors.length, 1);
    });
  });

  it("reports a Linear status update failure in the task thread", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);
      await publishWatcherEvent(client, store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Review",
      });
      calls.length = 0;
      const errors: unknown[] = [];

      await handleStatusAction(
        {
          ack: async () => {},
          action: { selected_option: { value: "Rework" } },
          body: {
            user: { id: "U123" },
            message: {
              metadata: {
                event_payload: { task_id: "service-a:ENG-62" },
              },
            },
          },
          client,
          logger: { error: (error) => errors.push(error) },
        },
        store,
        async () => {
          throw new Error("Linear returned HTTP 400.");
        },
      );

      assert.equal(store.getTask("service-a:ENG-62")?.status, "In Review");
      assert.equal(calls.filter(({ method }) => method === "update").length, 0);
      const failure = calls.find(({ method }) => method === "postMessage");
      assert.equal(failure?.args.thread_ts, "1.000");
      assert.equal(
        failure?.args.text,
        "[error] Failed to confirm the Linear status update to Rework. The watcher still shows In Review; the Linear status may have changed. Error: Linear returned HTTP 400. Please check Linear before trying again.",
      );
      assert.equal(errors.length, 1);
    });
  });

  it("keeps unsafe Linear error details out of the task thread", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);
      await publishWatcherEvent(client, store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Review",
      });
      calls.length = 0;

      await handleStatusAction(
        {
          ack: async () => {},
          action: { selected_option: { value: "Rework" } },
          body: {
            user: { id: "U123" },
            message: { metadata: { event_payload: { task_id: "service-a:ENG-62" } } },
          },
          client,
          logger: { error: () => {} },
        },
        store,
        async () => {
          throw new Error("Linear unavailable: <!channel> secret-token");
        },
      );

      const text = String(calls.find(({ method }) => method === "postMessage")?.args.text);
      assert.doesNotMatch(text, /<!channel>|secret-token/);
      assert.match(text, /See the watcher logs for error details\./);
    });
  });

  it("escapes unsafe status markup in the failure notice", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);
      await publishWatcherEvent(client, store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "<!channel> In Review",
      });
      calls.length = 0;

      await handleStatusAction(
        {
          ack: async () => {},
          action: { selected_option: { value: "Rework" } },
          body: {
            user: { id: "U123" },
            message: { metadata: { event_payload: { task_id: "service-a:ENG-62" } } },
          },
          client,
          logger: { error: () => {} },
        },
        store,
        async () => {
          throw new Error("Linear returned HTTP 400.");
        },
      );

      const text = String(calls.find(({ method }) => method === "postMessage")?.args.text);
      assert.doesNotMatch(text, /<!channel>/);
      assert.match(text, /&lt;!channel&gt; In Review/);
    });
  });

  it("allows status transition handling to publish the same task without deadlocking", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);
      await publishWatcherEvent(client, store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
        resolvedStateType: "started",
      });

      await handleStatusAction(
        {
          ack: async () => {},
          action: { selected_option: { value: "Done" } },
          body: {
            user: { id: "U123" },
            message: {
              metadata: { event_payload: { task_id: "service-a:ENG-62" } },
            },
          },
          client,
          logger: { error: (error) => assert.fail(String(error)) },
        },
        store,
        async () => {},
        async (task) => {
          await publishWatcherEvent(client, store, "C123", {
            type: "updated",
            service: task.serviceName,
            issueIdentifier: task.issueIdentifier,
            resolvedState: "Done",
            resolvedStateType: "completed",
          });
        },
      );

      assert.equal(store.getTask("service-a:ENG-62")?.linearStateType, "completed");
      assert.equal(
        calls.filter(({ method, args }) => method === "postMessage" && !args.thread_ts).length,
        2,
      );
    });
  });

  it("serializes concurrent status changes for the same task", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);
      await publishWatcherEvent(client, store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      calls.length = 0;

      let releaseFirst!: () => void;
      const firstUpdate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const linearUpdates: string[] = [];
      const updateLinearStatus = async (_task: unknown, status: string) => {
        linearUpdates.push(status);
        if (status === "Rework") await firstUpdate;
      };
      const action = (status: string) =>
        handleStatusAction(
          {
            ack: async () => {},
            action: { selected_option: { value: status } },
            body: {
              user: { id: "U123" },
              message: {
                metadata: {
                  event_payload: { task_id: "service-a:ENG-62" },
                },
              },
            },
            client,
            logger: { error: (error) => assert.fail(String(error)) },
          },
          store,
          updateLinearStatus,
        );

      const first = action("Rework");
      const second = action("Done");
      await waitFor(() => linearUpdates.length === 1);
      assert.deepEqual(linearUpdates, ["Rework"]);

      releaseFirst();
      await Promise.all([first, second]);

      assert.deepEqual(linearUpdates, ["Rework", "Done"]);
      assert.equal(store.getTask("service-a:ENG-62")?.status, "Done");
    });
  });
});

describe("Slack selections of unavailable statuses", () => {
  const taskId = "service-a:ENG-62";
  const body = {
    user: { id: "U123" },
    message: { metadata: { event_payload: { task_id: taskId } } },
  };

  it("rejects the old name and accepts the new name after syncing definitions", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);
      await publishWatcherEvent(client, store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      calls.length = 0;
      store.syncDefinitions(
        [{ name: "service-a", url: "https://service.test/state", linearTeam: "workspace-a-eng" }],
        {
          "workspace-a-eng": {
            apiKey: "lin_test",
            teamId: "team-a",
            statuses: ["Todo", "In Progress", "Changes Requested", "In Review", "Done"],
          },
        },
      );
      const errors: unknown[] = [];
      const linearUpdates: string[] = [];
      const select = (value: string) =>
        handleStatusAction(
          {
            ack: async () => {},
            action: { selected_option: { value } },
            body,
            client,
            logger: { error: (error) => errors.push(error) },
          },
          store,
          async (_task, status) => {
            linearUpdates.push(status);
          },
        );

      await select("Rework");
      assert.deepEqual(calls, [
        {
          method: "postMessage",
          args: {
            channel: "C123",
            thread_ts: "1.000",
            text: "[error] Could not change the Linear status to Rework: Rework is not a selectable status for service-a. The Linear status was not changed, and the watcher still shows In Progress.",
          },
        },
      ]);
      assert.deepEqual(linearUpdates, []);
      assert.equal(store.getTask(taskId)?.status, "In Progress");
      assert.equal(errors.length, 1);
      assert.ok(errors[0] instanceof Error);

      calls.length = 0;
      errors.length = 0;
      await select("Changes Requested");
      assert.deepEqual(linearUpdates, ["Changes Requested"]);
      assert.ok(calls.some(({ method, args }) => method === "update" && args.ts === "1.000"));
      assert.equal(store.getTask(taskId)?.status, "Changes Requested");
      assert.ok(!calls.some(({ args }) => String(args.text).startsWith("[error]")));
      assert.deepEqual(errors, []);
    });
  });

  const notice =
    "[error] Could not change the Linear status to Done: Done is not a selectable status for service-b. The Linear status was not changed, and the watcher still shows In Review.";

  for (const scenario of [
    { name: "reports an empty list in the task thread", text: notice },
    {
      name: "escapes the selection, service and current status",
      selected: "<!here> Q&A",
      service: "A&B <team>",
      current: "<!channel> In Review",
      text: "[error] Could not change the Linear status to &lt;!here&gt; Q&amp;A: &lt;!here&gt; Q&amp;A is not a selectable status for A&amp;B &lt;team&gt;. The Linear status was not changed, and the watcher still shows &lt;!channel&gt; In Review.",
    },
    {
      name: "checks exact membership even for the current status",
      selected: "In Review",
      statuses: ["in review"],
      text: "[error] Could not change the Linear status to In Review: In Review is not a selectable status for service-b. The Linear status was not changed, and the watcher still shows In Review.",
    },
    {
      name: "logs the posting error and the selection error",
      postError: new Error("channel_not_found"),
      text: notice,
    },
    { name: "skips Slack without a parent channel", missing: "channel" },
    { name: "skips Slack without a parent timestamp", missing: "timestamp" },
    { name: "skips Slack without chat", missing: "chat" },
    { name: "logs both errors without postMessage", missing: "postMessage" },
  ]) {
    it(scenario.name, async (context) => {
      const task = {
        id: taskId,
        serviceName: scenario.service ?? "service-b",
        status: scenario.current ?? "In Review",
        parentChannelId: scenario.missing === "channel" ? undefined : "C777",
        parentMessageTs: scenario.missing === "timestamp" ? undefined : "7.000",
      };
      const store = {
        getTask: () => task,
        getSelectableStatuses: () => scenario.statuses ?? [],
        updateTaskStatusAtomically: context.mock.fn(),
        setRenderedSummary: context.mock.fn(),
        addEvent: context.mock.fn(),
      };
      const calls: unknown[] = [];
      const errors: unknown[] = [];
      const post: SlackClient["chat"]["postMessage"] = async ({ channel, thread_ts, text }) => {
        calls.push({ channel, thread_ts, text });
        if (scenario.postError) throw scenario.postError;
        return { ok: true };
      };
      const chat = {
        postMessage: scenario.missing === "postMessage" ? undefined : post,
        update: context.mock.fn(),
      };
      const updateLinear = context.mock.fn(async () => {});
      const onTransition = context.mock.fn(async () => {});
      const createEvent = context.mock.fn(() => undefined);

      await handleStatusAction(
        {
          ack: async () => calls.push("ack"),
          action: { selected_option: { value: scenario.selected ?? "Done" } },
          body,
          client: (scenario.missing === "chat" ? {} : { chat }) as SlackClient,
          logger: { error: (error) => errors.push(error) },
        },
        store as never,
        updateLinear,
        onTransition,
        createEvent,
      );

      const message = { channel: "C777", thread_ts: "7.000", text: scenario.text };
      assert.deepEqual(calls, scenario.text ? ["ack", message] : ["ack"]);
      const postFailed = scenario.postError || scenario.missing === "postMessage";
      assert.equal(errors.length, postFailed ? 2 : 1);
      assert.ok(errors.every((error) => error instanceof Error));
      if (scenario.postError) {
        assert.ok(errors.includes(scenario.postError));
        assert.ok(errors.some((error) => error !== scenario.postError));
      }
      assert.equal(chat.update.mock.callCount(), 0);
      assert.equal(updateLinear.mock.callCount(), 0);
      assert.equal(store.updateTaskStatusAtomically.mock.callCount(), 0);
      assert.equal(store.setRenderedSummary.mock.callCount(), 0);
      assert.equal(store.addEvent.mock.callCount(), 0);
      assert.equal(onTransition.mock.callCount(), 0);
      assert.equal(createEvent.mock.callCount(), 0);
    });
  }
});

describe("Slack card failures after a Linear status change", () => {
  const notice =
    "[error] The Linear status was changed to Rework, but the task card could not be updated. The watcher still shows In Review.";

  for (const scenario of [
    {
      name: "reports both statuses once in the task thread",
      current: "In Review",
      selected: "Rework",
      text: notice,
    },
    {
      name: "escapes both status names in the task thread",
      current: "<!channel> In Review",
      selected: "R&D",
      text: "[error] The Linear status was changed to R&amp;D, but the task card could not be updated. The watcher still shows &lt;!channel&gt; In Review.",
    },
    {
      name: "logs both errors when posting the notice also fails",
      current: "In Review",
      selected: "Rework",
      text: notice,
      postError: new Error("channel_not_found"),
    },
  ]) {
    it(scenario.name, async (context) => {
      const task = {
        id: "service-a:ENG-62",
        issueIdentifier: "ENG-62",
        serviceName: "service-a",
        parentChannelId: "C777",
        parentMessageTs: "7.000",
        status: scenario.current,
      };
      const store = {
        getTask: () => task,
        getSelectableStatuses: () => [scenario.current, scenario.selected],
        getTaskAssignees: () => [],
        updateTaskStatusAtomically: context.mock.fn(),
        setRenderedSummary: context.mock.fn(),
        addEvent: context.mock.fn(),
      };
      const onTransition = context.mock.fn(async () => {});
      const createEvent = context.mock.fn(() => undefined);
      const updateError = new Error("message_not_found");
      const errors: unknown[] = [];
      const calls: unknown[] = [];

      await handleStatusAction(
        {
          ack: async () => calls.push("ack"),
          action: { selected_option: { value: scenario.selected } },
          body: {
            user: { id: "U123" },
            message: { metadata: { event_payload: { task_id: task.id } } },
          },
          client: {
            chat: {
              update: async ({ channel, ts }) => {
                calls.push({ channel, ts });
                throw updateError;
              },
              postMessage: async ({ channel, thread_ts, text }) => {
                calls.push({ channel, thread_ts, text });
                if (scenario.postError) throw scenario.postError;
                return { ok: true };
              },
            },
          } as SlackClient,
          logger: { error: (error) => errors.push(error) },
        },
        store as never,
        async (_task, status) => {
          calls.push(status);
        },
        onTransition,
        createEvent,
      );

      assert.deepEqual(calls, [
        "ack",
        scenario.selected,
        { channel: "C777", ts: "7.000" },
        { channel: "C777", thread_ts: "7.000", text: scenario.text },
      ]);
      assert.equal(errors.length, scenario.postError ? 2 : 1);
      assert.ok(errors.includes(updateError));
      if (scenario.postError) assert.ok(errors.includes(scenario.postError));
      assert.equal(store.updateTaskStatusAtomically.mock.callCount(), 0);
      assert.equal(store.setRenderedSummary.mock.callCount(), 0);
      assert.equal(store.addEvent.mock.callCount(), 0);
      assert.equal(onTransition.mock.callCount(), 0);
      assert.equal(createEvent.mock.callCount(), 0);
    });
  }
});

describe("Linear failures during Slack status selection", () => {
  const target = () =>
    Response.json({
      data: {
        issue: {
          id: "issue-uuid",
          team: { states: { nodes: [{ id: "state-rd", name: "  r&d  " }] } },
        },
      },
    });
  const missingKey =
    "[error] Could not change the Linear status to R&amp;D: the Linear API key is not configured for this service. The Linear status was not changed, and the watcher still shows &lt;!channel&gt; In Review.";
  const rateLimited =
    "[error] Could not change the Linear status to R&amp;D: the Linear API rate limit was reached. The Linear status was not changed, and the watcher still shows &lt;!channel&gt; In Review. Please try again later.";
  const timeout = unconfirmed("Error: Linear did not respond in time.");
  const hidden = unconfirmed("See the watcher logs for error details.");

  function unconfirmed(detail: string): string {
    return `[error] Failed to confirm the Linear status update to R&amp;D. The watcher still shows &lt;!channel&gt; In Review; the Linear status may have changed. ${detail} Please check Linear before trying again.`;
  }

  for (const scenario of [
    {
      name: "missing team status",
      status: "<!here> QA",
      responses: [target()],
      error: "Linear status not found for ENG<&>62: <!here> QA",
      text: "[error] Could not change the Linear status to &lt;!here&gt; QA: the Linear team of ENG&lt;&amp;&gt;62 has no status named &lt;!here&gt; QA. The Linear status was not changed, and the watcher still shows &lt;!channel&gt; In Review.",
    },
    {
      name: "missing API key",
      apiKey: undefined,
      responses: [],
      error: "Linear API key is not configured.",
      text: missingKey,
    },
    {
      name: "empty API key",
      apiKey: "",
      responses: [],
      error: "Linear API key is not configured.",
      text: missingKey,
    },
    {
      name: "HTTP 429 on lookup",
      responses: [new Response(null, { status: 429 })],
      text: rateLimited,
    },
    {
      name: "GraphQL rate limit on update",
      responses: [target(), Response.json({ errors: [{ extensions: { code: "RATELIMITED" } }] })],
      text: rateLimited,
    },
    {
      name: "timeout on update",
      responses: [target(), new DOMException("timeout", "TimeoutError")],
      text: timeout,
    },
    {
      name: "abort on lookup",
      responses: [new DOMException("aborted", "AbortError")],
      text: timeout,
    },
    {
      name: "plain HTTP failure",
      responses: [new Response(null, { status: 503 })],
      text: unconfirmed("Error: Linear returned HTTP 503."),
    },
    {
      name: "network failure",
      responses: [new TypeError("fetch failed")],
      text: hidden,
    },
    {
      name: "HTTP failure with unsafe GraphQL details",
      responses: [Response.json({ errors: [{ message: "<!channel>" }] }, { status: 400 })],
      text: hidden,
    },
    {
      name: "ordinary error named TimeoutError",
      responses: [Object.assign(new Error("timeout"), { name: "TimeoutError" })],
      text: hidden,
    },
  ]) {
    it(`reports ${scenario.name} once without changing the task`, async (context) => {
      const task = {
        id: "service-a:ENG<&>62",
        issueIdentifier: "ENG<&>62",
        serviceName: "service-a",
        parentChannelId: "C123",
        parentMessageTs: "1.000",
        status: "<!channel> In Review",
      };
      const store = {
        getTask: () => task,
        getSelectableStatuses: () => ["<!here> QA", "R&D"],
        getTaskAssignees: () => [],
        updateTaskStatusAtomically: context.mock.fn(),
        addEvent: context.mock.fn(),
      };
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const errors: unknown[] = [];
      const onTransition = context.mock.fn(async () => {});
      const apiKey = "apiKey" in scenario ? scenario.apiKey : "lin_test";
      const requests: string[] = [];
      context.mock.method(globalThis, "fetch", async (_url, options) => {
        const response = scenario.responses[requests.length];
        requests.push(JSON.parse(String(options?.body)).query.trim().split(" ")[0]);
        if (response instanceof Error) throw response;
        return response;
      });

      await handleStatusAction(
        {
          ack: async () => {},
          action: { selected_option: { value: scenario.status ?? "R&D" } },
          body: {
            user: { id: "U123" },
            message: { metadata: { event_payload: { task_id: task.id } } },
          },
          client: fakeClient(calls),
          logger: { error: (error) => errors.push(error) },
        },
        store as never,
        (task, status) => updateLinearIssueStatus(task.issueIdentifier, status, { apiKey }),
        onTransition,
      );

      assert.deepEqual(requests, ["query", "mutation"].slice(0, scenario.responses.length));
      assert.equal(errors.length, 1);
      assert.ok(errors[0] instanceof Error);
      if (scenario.error) assert.equal(errors[0].message, scenario.error);
      assert.equal(task.status, "<!channel> In Review");
      assert.equal(store.updateTaskStatusAtomically.mock.callCount(), 0);
      assert.equal(store.addEvent.mock.callCount(), 0);
      assert.equal(onTransition.mock.callCount(), 0);
      assert.deepEqual(calls, [
        {
          method: "postMessage",
          args: { channel: "C123", thread_ts: "1.000", text: scenario.text },
        },
      ]);
    });
  }
});
