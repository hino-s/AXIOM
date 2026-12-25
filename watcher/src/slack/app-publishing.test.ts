import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { KnownBlock } from "@slack/web-api";

import type { PullRequest } from "../domain/github.ts";
import type { WatcherEvent } from "../domain/watcher-event.ts";
import type { WatcherStore } from "../persistence/store.ts";
import { publishTaskActivities } from "../watcher/task-activity.ts";
import { handleAppMention, publishWatcherEvent } from "./app.ts";
import { fakeClient, withStore } from "./app.test-support.ts";
import type { SlackClient } from "./client-types.ts";

describe("Slack event publishing", () => {
  it("updates one parent while suppressing routine lifecycle thread noise", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);

      await publishWatcherEvent(client, store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      await publishWatcherEvent(client, store, "C123", {
        type: "updated",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Review",
      });
      await publishWatcherEvent(client, store, "C123", {
        type: "ended",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Review",
      });

      const topLevelPosts = calls.filter(
        ({ method, args }) => method === "postMessage" && !args.thread_ts,
      );
      const threadPosts = calls.filter(
        ({ method, args }) => method === "postMessage" && args.thread_ts,
      );
      const updates = calls.filter(({ method }) => method === "update");

      assert.equal(topLevelPosts.length, 1);
      assert.equal(threadPosts.length, 1);
      assert.equal(updates.length, 3);
      assert.equal(updates[0].args.ts, "1.000");
      assert.deepEqual(
        (threadPosts[0].args.blocks as Array<{ type: string }>).map(({ type }) => type),
        ["section", "section", "divider", "section"],
      );
      assert.doesNotMatch(
        JSON.stringify(threadPosts[0].args.blocks),
        /\*Timeline\*.*In Progress → In Progress/,
      );
      assert.match(JSON.stringify(updates[1].args.blocks), /\*Timeline\*.*In Progress → In Review/);

      const initialActions = (topLevelPosts[0].args.blocks as Array<Record<string, unknown>>).find(
        ({ type }) => type === "actions",
      ) as {
        block_id: string;
      };
      const updatedActions = (updates[0].args.blocks as Array<Record<string, unknown>>).find(
        ({ type }) => type === "actions",
      ) as {
        block_id: string;
        elements: Array<{ initial_option: { value: string } }>;
      };
      assert.notEqual(updatedActions.block_id, initialActions.block_id);
      assert.equal(updatedActions.elements[0].initial_option.value, "In Review");
    });
  });

  it("creates an initial Timeline anchor and removes stopped activity from it", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);

      await publishWatcherEvent(client, store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      await publishTaskActivities(
        client,
        store,
        {
          "service-a": {
            running: [{ issue_identifier: "ENG-62", last_message: "Running tests" }],
            retrying: [],
            blocked: [],
          },
        },
        new Date(0),
      );
      const publishedAt = store.getTask("service-a:ENG-62")?.activityPublishedAt;
      assert.ok(publishedAt);
      assert.ok(Date.parse(publishedAt) > 0);
      await publishWatcherEvent(client, store, "C123", {
        type: "blocked",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });

      const threadPosts = calls.filter(
        ({ method, args }) => method === "postMessage" && args.thread_ts,
      );
      const timelineUpdates = calls.filter(
        ({ method, args }) => method === "update" && args.ts === "2.000",
      );
      const task = store.getTask("service-a:ENG-62");

      assert.equal(threadPosts.length, 2);
      assert.equal(timelineUpdates.length, 2);
      assert.match(
        JSON.stringify(timelineUpdates[0].args.blocks),
        /Current activity.*Running tests/,
      );
      assert.doesNotMatch(JSON.stringify(timelineUpdates[1].args.blocks), /Current activity/);
      assert.equal(task?.currentActivity, undefined);
      assert.equal(task?.activityPublishedAt, undefined);
    });
  });

  it("backfills a missing Timeline anchor for an existing running task", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);
      const { task } = store.upsertTaskFromEventAtomically(
        {
          type: "started",
          service: "service-a",
          issueIdentifier: "ENG-62",
          state: "In Progress",
        },
        () => undefined,
      );
      store.setParentMessage(task.id, "C123", "1.000", "existing parent");

      await publishTaskActivities(
        client,
        store,
        {
          "service-a": {
            running: [{ issue_identifier: "ENG-62", last_message: "Running tests" }],
            retrying: [],
            blocked: [],
          },
        },
        new Date("2026-08-16T01:00:00.000Z"),
      );

      const timelinePosts = calls.filter(
        ({ method, args }) => method === "postMessage" && args.thread_ts === "1.000",
      );
      assert.equal(timelinePosts.length, 1);
      assert.match(
        JSON.stringify(timelinePosts[0]?.args.blocks),
        /Current activity.*Running tests/,
      );
      assert.ok(store.getTask(task.id)?.activityPublishedAt);
    });
  });

  it("retries clearing stopped activity after a Timeline update fails", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);
      await publishWatcherEvent(client, store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      store.setTaskActivity("service-a:ENG-62", {
        message: "Running tests",
        changedFiles: [],
        changedFileCount: 0,
        additions: 0,
        deletions: 0,
      });
      store.markTaskActivityPublished("service-a:ENG-62", new Date("2026-08-16T01:00:00.000Z"));

      const update = client.chat.update;
      let failTimelineUpdate = true;
      client.chat.update = async (args) => {
        if (failTimelineUpdate && args.ts === "2.000") {
          throw new Error("Simulated Timeline failure");
        }
        return update(args);
      };
      const blocked = {
        type: "blocked" as const,
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      };

      await assert.rejects(publishWatcherEvent(client, store, "C123", blocked));
      assert.equal(store.getTask("service-a:ENG-62")?.currentActivity?.message, "Running tests");
      assert.equal(
        store.getTask("service-a:ENG-62")?.activityPublishedAt,
        "2026-08-16T01:00:00.000Z",
      );

      failTimelineUpdate = false;
      await publishWatcherEvent(client, store, "C123", blocked);
      assert.equal(store.getTask("service-a:ENG-62")?.currentActivity, undefined);
      assert.equal(store.getTask("service-a:ENG-62")?.activityPublishedAt, undefined);
    });
  });

  it("preserves the last activity during a synthetic observability outage", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);

      await publishWatcherEvent(client, store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      store.setTaskActivity("service-a:ENG-62", {
        message: "Useful activity before outage",
        changedFiles: [],
        changedFileCount: 0,
        additions: 0,
        deletions: 0,
      });
      store.markTaskActivityPublished("service-a:ENG-62", new Date(0));
      calls.length = 0;

      await publishTaskActivities(client, store, {
        "service-a": {
          running: [{ issue_identifier: "ENG-62", state: "In Progress" }],
          retrying: [
            {
              issue_identifier: "watcher:service-a",
              state: "unavailable",
              error: "connection failed",
            },
          ],
          blocked: [],
        },
      });

      assert.equal(
        store.getTask("service-a:ENG-62")?.currentActivity?.message,
        "Useful activity before outage",
      );
      assert.equal(calls.length, 0);
    });
  });

  it("records a status transition before Slack update failure and delivers after recovery", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      let failUpdate = false;
      const client = fakeClient(calls);
      const update = client.chat.update;
      client.chat.update = async (args) => {
        if (failUpdate) throw new Error("Simulated Slack failure");
        return update(args);
      };
      await publishWatcherEvent(client, store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
        resolvedStateType: "started",
      });

      const transitions: string[] = [];
      const deliveries: string[] = [];
      const event = {
        type: "updated" as const,
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Review",
      };
      const options = {
        onStatusTransition: async (task: { status: string }, fromStatus: string) => {
          transitions.push(`${fromStatus} -> ${task.status}`);
        },
        afterPublish: async (task: { status: string }) => {
          deliveries.push(task.status);
        },
      };

      failUpdate = true;
      await assert.rejects(publishWatcherEvent(client, store, "C123", event, options));
      assert.equal(store.getTask("service-a:ENG-62")?.status, "In Review");
      assert.equal(store.getTask("service-a:ENG-62")?.linearStateType, "started");
      assert.deepEqual(transitions, ["In Progress -> In Review"]);
      assert.deepEqual(deliveries, []);

      failUpdate = false;
      await publishWatcherEvent(client, store, "C123", event, options);
      assert.deepEqual(transitions, ["In Progress -> In Review"]);
      assert.deepEqual(deliveries, ["In Review"]);
    });
  });

  it("delivers a transition hook after Slack omits the new parent's channel and timestamp", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);
      const postMessage = client.chat.postMessage;
      let postFailure: "throw" | "malformed" | undefined = "throw";
      client.chat.postMessage = async (args) => {
        if (postFailure === "throw") throw new Error("Simulated Slack failure");
        if (postFailure === "malformed") return { ok: true };
        return postMessage(args);
      };

      await assert.rejects(
        publishWatcherEvent(client, store, "C123", {
          type: "started",
          service: "service-a",
          issueIdentifier: "ENG-62",
          state: "In Progress",
          resolvedStateType: "started",
        }),
      );
      assert.equal(store.getTask("service-a:ENG-62")?.parentMessageTs, undefined);
      postFailure = "malformed";

      const transitions: string[] = [];
      const deliveries: string[] = [];
      const event = {
        type: "updated" as const,
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Review",
      };
      const options = {
        onStatusTransition: async (
          task: { status: string; parentMessageTs?: string },
          fromStatus: string,
        ) => {
          transitions.push(`${fromStatus} -> ${task.status}@${task.parentMessageTs}`);
        },
        afterPublish: async (task: { status: string }) => {
          deliveries.push(task.status);
        },
      };

      await assert.rejects(publishWatcherEvent(client, store, "C123", event, options));
      assert.equal(store.getTask("service-a:ENG-62")?.status, "In Review");
      assert.equal(store.getTask("service-a:ENG-62")?.linearStateType, "started");
      assert.deepEqual(transitions, ["In Progress -> In Review@undefined"]);
      assert.deepEqual(deliveries, []);

      postFailure = undefined;
      await publishWatcherEvent(client, store, "C123", event, options);

      assert.deepEqual(transitions, ["In Progress -> In Review@undefined"]);
      assert.deepEqual(deliveries, ["In Review"]);
    });
  });

  it("records a transition before Slack Timeline failure and delivers after recovery", async () => {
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

      const update = client.chat.update;
      let failTimeline = true;
      client.chat.update = async (args) => {
        if (failTimeline && args.ts === "2.000") throw new Error("Simulated Slack failure");
        return update(args);
      };
      const transitions: string[] = [];
      const deliveries: string[] = [];
      const event = {
        type: "updated" as const,
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Review",
      };
      const options = {
        onStatusTransition: async (task: { status: string }, fromStatus: string) => {
          transitions.push(`${fromStatus} -> ${task.status}`);
        },
        afterPublish: async (task: { status: string }) => {
          deliveries.push(task.status);
        },
      };

      await assert.rejects(publishWatcherEvent(client, store, "C123", event, options));
      assert.equal(store.getTask("service-a:ENG-62")?.status, "In Review");
      assert.equal(store.getTask("service-a:ENG-62")?.linearStateType, "started");
      assert.deepEqual(transitions, ["In Progress -> In Review"]);
      assert.deepEqual(deliveries, []);

      failTimeline = false;
      await publishWatcherEvent(client, store, "C123", event, options);
      assert.deepEqual(transitions, ["In Progress -> In Review"]);
      assert.deepEqual(deliveries, ["In Review"]);
    });
  });

  it("posts an existing parent permalink once when the issue enters a terminal state", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);
      const issueUrl = "https://linear.app/example/issue/ENG-62/example";

      await publishWatcherEvent(client, store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        issueTitle: "Merge | <deploy> & _verify_",
        issueUrl,
        resolvedState: "In Progress",
        resolvedStateType: "started",
      });
      await publishWatcherEvent(client, store, "C123", {
        type: "updated",
        service: "service-a",
        issueIdentifier: "ENG-62",
        issueTitle: "Merge | <deploy> & _verify_",
        issueUrl,
        resolvedState: "Done",
        resolvedStateType: "completed",
        relatedIssues: [
          {
            identifier: "ENG-63",
            title: "Deploy the merged change",
            url: "https://linear.app/example/issue/ENG-63/deploy",
          },
          {
            identifier: "ENG-64",
            title: "Verify production",
            url: "https://linear.app/example/issue/ENG-64/verify",
          },
        ],
      });
      await publishWatcherEvent(client, store, "C123", {
        type: "updated",
        service: "service-a",
        issueIdentifier: "ENG-62",
        issueTitle: "Merge the pull request",
        issueUrl,
        resolvedState: "Done",
        resolvedStateType: "completed",
      });

      const topLevelPosts = calls.filter(
        ({ method, args }) => method === "postMessage" && !args.thread_ts,
      );
      assert.equal(topLevelPosts.length, 2);
      assert.match(JSON.stringify(topLevelPosts[0].args.blocks), new RegExp(issueUrl));
      assert.deepEqual(topLevelPosts[1].args, {
        channel: "C123",
        text: "Task closed | *Done*\n<https://example.slack.com/archives/C123/p1000|Merge ｜ &lt;deploy&gt; &amp; _verify_>",
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: "*Task closed*" } },
          {
            type: "section",
            fields: [
              { type: "mrkdwn", text: "*Status*\nDone" },
              {
                type: "mrkdwn",
                text: "*Task*\n<https://example.slack.com/archives/C123/p1000|Merge ｜ &lt;deploy&gt; &amp; _verify_>",
              },
            ],
          },
        ],
        unfurl_links: false,
        unfurl_media: false,
      });
      const nextTaskPosts = calls.filter(
        ({ method, args }) => method === "postMessage" && String(args.text).startsWith("Next task"),
      );
      assert.equal(nextTaskPosts.length, 1);
      assert.equal(
        nextTaskPosts[0].args.text,
        "Next task | <https://linear.app/example/issue/ENG-63/deploy|ENG-63: Deploy the merged change> | <https://linear.app/example/issue/ENG-64/verify|ENG-64: Verify production>",
      );
      const nextTaskBlocks = nextTaskPosts[0].args.blocks as Array<Record<string, unknown>>;
      assert.deepEqual(
        nextTaskBlocks.map(({ type }) => type),
        ["section", "section", "section"],
      );
      assert.equal(
        nextTaskBlocks.some(({ fields }) => fields !== undefined),
        false,
      );
      assert.match(JSON.stringify(nextTaskBlocks[1]), /ENG-63/);
      assert.match(JSON.stringify(nextTaskBlocks[2]), /ENG-64/);
      assert.equal(store.getTask("service-a:ENG-62")?.parentMessageTs, "1.000");
      assert.deepEqual(
        calls.filter(({ method }) => method === "update").map(({ args }) => args.ts),
        ["1.000", "2.000", "1.000"],
      );
    });
  });
});

describe("Next task replies", () => {
  const deploy = {
    identifier: "ENG-63",
    title: "Deploy the merged change",
    url: "https://linear.app/example/issue/ENG-63/deploy",
  };
  const verify = {
    identifier: "ENG-64",
    title: "Verify production",
    url: "https://linear.app/example/issue/ENG-64/verify",
  };
  const deployLink =
    "<https://linear.app/example/issue/ENG-63/deploy|ENG-63: Deploy the merged change>";
  const verifyLink = "<https://linear.app/example/issue/ENG-64/verify|ENG-64: Verify production>";
  const task = { service: "service-a", issueIdentifier: "ENG-62", issueTitle: "Merge the change" };
  const started = {
    ...task,
    type: "started" as const,
    resolvedState: "In Progress",
    resolvedStateType: "started",
  };
  const completed = {
    ...task,
    type: "updated" as const,
    resolvedState: "Done",
    resolvedStateType: "completed",
  };

  function setup(store: WatcherStore) {
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const client: SlackClient = fakeClient(calls);
    const publish = (event: WatcherEvent) => publishWatcherEvent(client, store, "C123", event);

    function posts(prefix: string) {
      return calls
        .filter(({ method }) => method === "postMessage")
        .map(({ args }, index) => ({ args, ts: `${index + 1}.000` }))
        .filter(({ args }) => String(args.text).startsWith(prefix));
    }

    function nextTask() {
      const replies = posts("Next task");
      assert.equal(replies.length, 1);
      const { args } = replies[0];
      assert.equal(args.unfurl_links, false);
      assert.equal(args.unfurl_media, false);
      return args;
    }

    return { client, publish, posts, nextTask };
  }

  it("keeps both linked issues in one reply under the Task closed message", async () => {
    await withStore(async (store) => {
      const { publish, posts, nextTask } = setup(store);
      await publish(started);
      await publish({ ...completed, relatedIssues: [deploy, verify] });

      const closed = posts("Task closed");
      assert.equal(closed.length, 1);
      assert.equal(Object.hasOwn(closed[0].args, "thread_ts"), false);
      assert.equal(closed[0].args.unfurl_links, false);
      assert.equal(closed[0].args.unfurl_media, false);
      const reply = nextTask();
      assert.equal(reply.thread_ts, closed[0].ts);
      assert.equal(reply.text, `Next task | ${deployLink} | ${verifyLink}`);
    });
  });

  it("sends exactly the threaded Slack payload for a single link", async () => {
    await withStore(async (store) => {
      const { publish, posts } = setup(store);
      await publish(started);
      await publish({ ...completed, relatedIssues: [deploy] });

      const closed = posts("Task closed");
      assert.equal(closed.length, 1);
      const replies = posts("Next task");
      assert.equal(replies.length, 1);
      assert.deepEqual(replies[0].args, {
        channel: "C123",
        thread_ts: closed[0].ts,
        text: `Next task | ${deployLink}`,
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: "*Next task*" } },
          { type: "section", text: { type: "mrkdwn", text: deployLink } },
        ],
        unfurl_links: false,
        unfurl_media: false,
      });
    });
  });

  const unlinked = { identifier: "ENG-69", title: "C | D & <E>", url: null };
  for (const scenario of [
    {
      name: "mixed links and plain text",
      event: { ...completed, relatedIssues: [{ ...deploy, title: "A | B" }, unlinked] },
      text: "Next task | <https://linear.app/example/issue/ENG-63/deploy|ENG-63: A ｜ B> | ENG-69: C | D &amp; &lt;E&gt;",
    },
    {
      name: "plain text only",
      event: { ...completed, relatedIssues: [unlinked] },
      text: "Next task | ENG-69: C | D &amp; &lt;E&gt;",
    },
    ...["Canceled", "Duplicate"].map((resolvedState) => ({
      name: resolvedState,
      event: {
        ...completed,
        resolvedState,
        resolvedStateType: resolvedState.toLowerCase(),
        relatedIssues: [verify],
      },
      text: `Next task | ${verifyLink}`,
    })),
  ]) {
    it(`disables previews for ${scenario.name}`, async () => {
      await withStore(async (store) => {
        const { publish, nextTask } = setup(store);
        await publish(started);
        await publish(scenario.event);
        assert.equal(nextTask().text, scenario.text);
      });
    });
  }

  for (const count of [48, 50]) {
    it(`shows up to 48 links without previews for ${count} issues`, async () => {
      await withStore(async (store) => {
        const { publish, nextTask } = setup(store);
        const relatedIssues = Array.from({ length: count }, (_, index) => ({
          identifier: `ENG-${100 + index}`,
          title: "Follow up",
          url: `https://linear.app/example/issue/ENG-${100 + index}/follow-up`,
        }));
        await publish(started);
        await publish({ ...completed, relatedIssues });

        const blocks = nextTask().blocks as Array<{ text: { text: string } }>;
        assert.equal(blocks.length, count === 48 ? 49 : 50);
        assert.equal(blocks[0].text.text, "*Next task*");
        assert.match(blocks[48].text.text, /ENG-147/);
        if (count === 50) assert.equal(blocks[49].text.text, "_and 2 more…_");
      });
    });
  }

  it("skips closure notifications when the first event is already terminal", async () => {
    await withStore(async (store) => {
      const { publish, posts } = setup(store);
      await publish({ ...completed, relatedIssues: [deploy] });
      assert.equal(posts("Task closed").length, 0);
      assert.equal(posts("Next task").length, 0);
    });
  });

  it("skips repeated closures and closures without related issues", async () => {
    await withStore(async (store) => {
      const { publish, posts, nextTask } = setup(store);
      await publish(started);
      await publish({ ...completed, relatedIssues: [deploy] });
      await publish({ ...completed, relatedIssues: [deploy, verify] });
      await publish({ ...started, issueIdentifier: "ENG-70" });
      await publish({ ...completed, issueIdentifier: "ENG-70" });
      await publish({ ...started, issueIdentifier: "ENG-71" });
      await publish({ ...completed, issueIdentifier: "ENG-71", relatedIssues: [] });

      assert.equal(posts("Task closed").length, 3);
      assert.equal(nextTask().text, `Next task | ${deployLink}`);
    });
  });

  it("logs a failed reply once and keeps the task closed without retrying", async (context) => {
    await withStore(async (store) => {
      const { client, publish, posts } = setup(store);
      const errors = context.mock.method(console, "error", () => {});
      const failure = new Error("Slack rejected the reply");
      const postMessage = client.chat.postMessage;
      const attempts: Array<Parameters<typeof postMessage>[0]> = [];
      client.chat.postMessage = async (args) => {
        if (String(args.text).startsWith("Next task")) {
          attempts.push(args);
          throw failure;
        }
        return postMessage(args);
      };

      const event = { ...completed, relatedIssues: [deploy, verify] };
      await publish(started);
      await publish(event);
      assert.equal(store.getTask("service-a:ENG-62")?.linearStateType, "completed");
      await publish(event);

      assert.equal(posts("Task closed").length, 1);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].text, `Next task | ${deployLink} | ${verifyLink}`);
      assert.equal(attempts[0].unfurl_links, false);
      assert.equal(attempts[0].unfurl_media, false);
      assert.equal(errors.mock.callCount(), 1);
      const [message, error] = errors.mock.calls[0].arguments;
      assert.match(String(message), /Failed to post related issues/);
      assert.equal(error, failure);
    });
  });

  it("logs a missing closure timestamp and skips the reply", async (context) => {
    await withStore(async (store) => {
      const { client, publish, posts } = setup(store);
      const errors = context.mock.method(console, "error", () => {});
      const postMessage = client.chat.postMessage;
      client.chat.postMessage = async (args) => {
        const response = await postMessage(args);
        return String(args.text).startsWith("Task closed") ? { ok: true } : response;
      };
      await publish(started);
      await publish({ ...completed, relatedIssues: [deploy] });

      assert.equal(posts("Task closed").length, 1);
      assert.equal(posts("Next task").length, 0);
      assert.equal(errors.mock.callCount(), 1);
      assert.match(String(errors.mock.calls[0].arguments[0]), /did not return a timestamp/);
    });
  });
});

describe("Pull requests on event-driven task cards", () => {
  const id = "service-a:ENG-62";
  const url = "https://github.com/example/app/pull/42";
  const pullRequest = { url, number: 42, title: "Fix login" };
  const expected = "*PR#42*\n<https://github.com/example/app/pull/42|Fix login>";
  const started = {
    type: "started" as const,
    service: "service-a",
    issueIdentifier: "ENG-62",
    issueTitle: "Fix login",
    issueUrl: "https://linear.app/example/issue/ENG-62/fix-login",
    state: "In Progress",
  };
  const updated = {
    type: "updated" as const,
    service: "service-a",
    issueIdentifier: "ENG-62",
    state: "In Review",
  };

  function setup(store: WatcherStore) {
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const client = fakeClient(calls, { U123: "Example User", U456: "Second User" });

    function start(pr?: PullRequest, issueIdentifier = "ENG-62") {
      return publishWatcherEvent(client, store, "C123", {
        ...started,
        issueIdentifier,
        pullRequest: pr,
      });
    }

    function update(issueIdentifier = "ENG-62") {
      return publishWatcherEvent(client, store, "C123", { ...updated, issueIdentifier });
    }

    function parentCard(taskId = id, method: "update" | "postMessage" = "update") {
      const task = store.getTask(taskId);
      assert.ok(task?.parentChannelId && task.parentMessageTs);
      const call = calls.findLast(
        (call) =>
          call.method === method &&
          call.args.channel === task.parentChannelId &&
          (method === "update" ? call.args.ts === task.parentMessageTs : !call.args.thread_ts),
      );
      assert.ok(call);
      const { text, metadata } = call.args;
      const blocks = call.args.blocks as KnownBlock[];
      assert.ok(task.lastRenderedSummary);
      assert.deepEqual(JSON.parse(task.lastRenderedSummary), { blocks, text, metadata });
      const sections = blocks.flatMap((block) => {
        if (block.type !== "section") return [];
        const fields = block.fields?.map((field) => field.text) ?? [];
        return block.text ? [block.text.text, ...fields] : fields;
      });
      const prs = sections.filter((field) => field.startsWith("*PR"));
      return { sections, prs, blocks, text, metadata };
    }

    return { client, start, update, parentCard };
  }

  for (const scenario of [
    { name: "keeps the saved PR exactly once", pr: pullRequest, expected },
    {
      name: "uses the saved number and trims the title",
      pr: { url, number: 9, title: "  Fix login  " },
      expected: "*PR#9*\n<https://github.com/example/app/pull/42|Fix login>",
    },
    {
      name: "uses the default link label without a title",
      pr: { url: "https://github.com/example/app/pull/7", number: 7 },
      expected: "*PR#7*\n<https://github.com/example/app/pull/7|View pull request>",
    },
    {
      name: "escapes the saved PR title",
      pr: { ...pullRequest, title: "Fix | <@U999> & >" },
      expected: "*PR#42*\n<https://github.com/example/app/pull/42|Fix ｜ &lt;@U999&gt; &amp; &gt;>",
    },
    {
      name: "handles an unnumbered PR with a blank title",
      pr: { url: "https://example.com/review", title: "  " },
      expected: "*PR*\n<https://example.com/review|View pull request>",
    },
  ]) {
    it(scenario.name, async () => {
      await withStore(async (store) => {
        const { start, update, parentCard } = setup(store);
        await start(scenario.pr);
        await update();
        assert.deepEqual(parentCard().prs, [scenario.expected]);
      });
    });
  }

  it("includes a previously saved PR in the first parent post", async () => {
    await withStore(async (store) => {
      store.upsertTaskFromEvent({ ...started, pullRequest });
      const { update, parentCard } = setup(store);
      await update();
      assert.deepEqual(parentCard(id, "postMessage").prs, [expected]);
    });
  });

  it("keeps the numbered heading on the posted, stored and updated parent", async () => {
    await withStore(async (store) => {
      const { start, update, parentCard } = setup(store);
      const heading = `*<${started.issueUrl}|[service-a] ENG-62: Fix login>*`;

      await start();
      const posted = parentCard(id, "postMessage");
      assert.equal(posted.sections[0], heading);
      assert.equal(posted.text, "[service-a] Fix login");
      assert.equal(store.getTask(id)?.parentMessageTs, "1.000");

      await update();
      const updatedCard = parentCard();
      assert.equal(updatedCard.sections[0], heading);
      assert.equal(updatedCard.text, posted.text);
    });
  });

  it("keeps the heading, status, event and assignee alongside the PR", async () => {
    await withStore(async (store) => {
      const { start, update, parentCard } = setup(store);
      await start(pullRequest);
      store.assignTask(id, "U123");
      await update();

      const { sections, prs, blocks, text, metadata } = parentCard();
      assert.deepEqual(prs, [expected]);
      const heading =
        "*<https://linear.app/example/issue/ENG-62/fix-login|[service-a] ENG-62: Fix login>*";
      assert.ok(sections.includes(heading));
      assert.ok(sections.includes("*Event*\nUpdated"));
      assert.ok(sections.includes("*Assignees*\n@Example User"));
      const actions = blocks.find((block) => block.type === "actions");
      const select = actions?.elements.find((element) => element.type === "static_select");
      assert.equal(select?.initial_option?.value, "In Review");
      assert.equal(text, "[service-a] Fix login. Assigned to @Example User");
      assert.deepEqual(metadata, { event_type: "watcher_task", event_payload: { task_id: id } });
    });
  });

  it("reads the number from the URL of a PR saved after posting", async () => {
    await withStore(async (store) => {
      const { start, update, parentCard } = setup(store);
      await start();
      store.setTaskPullRequest(id, {
        url: "https://github.com/example/app/pull/13",
        title: "Retry the deploy",
      });
      await update();
      assert.deepEqual(parentCard().prs, [
        "*PR#13*\n<https://github.com/example/app/pull/13|Retry the deploy>",
      ]);
    });
  });

  it("uses only the incoming PR when it replaces a saved PR", async () => {
    await withStore(async (store) => {
      const { client, start, update, parentCard } = setup(store);
      await start(pullRequest);
      await update();
      assert.deepEqual(parentCard().prs, [expected]);

      await publishWatcherEvent(client, store, "C123", {
        ...updated,
        pullRequest: {
          url: "https://github.com/example/app/pull/43",
          number: 43,
          title: "Second try",
        },
      });
      assert.deepEqual(parentCard().prs, [
        "*PR#43*\n<https://github.com/example/app/pull/43|Second try>",
      ]);
      await publishWatcherEvent(client, store, "C123", {
        ...updated,
        pullRequest: { url: "https://github.com/example/app/pull/45" },
      });
      assert.deepEqual(parentCard().prs, [
        "*PR#45*\n<https://github.com/example/app/pull/45|View pull request>",
      ]);
    });
  });

  it("omits missing and cleared PRs without affecting another task", async () => {
    await withStore(async (store) => {
      const { start, update, parentCard } = setup(store);
      await start(pullRequest);
      await start(undefined, "ENG-63");
      await start(
        { url: "https://github.com/example/app/pull/44", number: 44, title: "Removed" },
        "ENG-64",
      );
      store.setTaskPullRequest("service-a:ENG-64", undefined);

      await update();
      await update("ENG-63");
      await update("ENG-64");
      assert.deepEqual(parentCard().prs, [expected]);
      for (const taskId of ["service-a:ENG-63", "service-a:ENG-64"]) {
        const { sections, prs } = parentCard(taskId);
        assert.ok(sections.includes("*Event*\nUpdated"));
        assert.deepEqual(prs, []);
      }
    });
  });

  it("keeps the PR through subsequent assign and unassign commands", async () => {
    await withStore(async (store) => {
      const { client, start, update, parentCard } = setup(store);
      await start(pullRequest);
      await update();
      const thread = store.getTask(id)?.parentMessageTs;
      for (const command of ["assign", "unassign"]) {
        await handleAppMention(
          {
            event: {
              channel: "C123",
              ts: command === "assign" ? "30.000" : "31.000",
              thread_ts: thread,
              user: "U123",
              text: `<@UBOT> ${command} <@U456>`,
            },
            client,
            logger: { error: (error: unknown) => assert.fail(String(error)) },
          },
          store,
          "UBOT",
        );
        const { sections, prs } = parentCard();
        assert.deepEqual(prs, [expected]);
        assert.equal(sections.includes("*Assignees*\n@Second User"), command === "assign");
      }
    });
  });
});
