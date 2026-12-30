import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Task } from "../domain/task.ts";
import type { WatcherStore } from "../persistence/store.ts";
import { handleAppMention } from "./app.ts";
import { fakeClient, withStore } from "./app.test-support.ts";
import { handleSlackCommand } from "./commands/slack-command.ts";
import { buildStatusSummary, buildStatusSummaryBlocks } from "./views.ts";

describe("Slack status duration", () => {
  const now = new Date("2026-08-12T11:00:00.000Z");
  const task: Task = {
    id: "service-a:ENG-1",
    serviceName: "service-a",
    issueIdentifier: "ENG-1",
    title: "Review",
    status: "In Review",
    updatedAt: now.toISOString(),
  };
  const label = "• [service-a] ENG-1: Review";

  function assertReviewRow(item: Task, at: Date, row: string) {
    const links = new Map<string, string>();
    const parts = ["*Todo (0)*\n• None", "*In Progress (0)*\n• None", `*In Review (1)*\n${row}`];
    assert.equal(buildStatusSummary([item], links, undefined, at), parts.join("\n\n"));
    assert.deepEqual(
      buildStatusSummaryBlocks([item], links, undefined, at).map((block) => block.text?.text),
      parts,
    );
  }

  it("rounds down at minute, hour and day boundaries in text and blocks", () => {
    for (const [elapsed, expected] of [
      [0, "1 分未満"],
      [59_999, "1 分未満"],
      [60_000, "1 分"],
      [3_599_999, "59 分"],
      [3_600_000, "1 時間"],
      [86_399_999, "23 時間"],
      [86_400_000, "1 日"],
      [45 * 86_400_000 + 3 * 3_600_000, "45 日"],
    ] as const) {
      const statusChangedAt = new Date(now.getTime() - elapsed).toISOString();
      assertReviewRow({ ...task, statusChangedAt }, now, `${label}（この状態で ${expected}）`);
    }
  });

  it("places the duration after the escaped label and keeps links on the next line", () => {
    const tasks = [
      {
        ...task,
        title: "<a> & b",
        statusChangedAt: "2026-08-12T10:55:00Z",
        linkUrl: "linear",
        pullRequest: { url: "pr", number: 7 },
      },
    ];
    const links = new Map([[task.id, "slack"]]);
    const context = { serviceNames: ["service-a"], startedAt: new Date(2026, 7, 12, 11, 0) };
    const sections = [
      "*Running services (Started at 08/12 11:00)*\n• service-a",
      "*Todo (0)*\n• None",
      "*In Progress (0)*\n• None",
      "*In Review (1)*\n• [service-a] ENG-1: &lt;a&gt; &amp; b（この状態で 5 分）\n  <slack|Slack> | <linear|Linear> | <pr|PR#7>",
    ];
    assert.equal(buildStatusSummary(tasks, links, context, now), sections.join("\n\n"));
    assert.deepEqual(
      buildStatusSummaryBlocks(tasks, links, context, now).map((block) => block.text?.text),
      sections,
    );
  });

  it("omits the duration for missing, invalid or future timestamps and invalid clocks", () => {
    assertReviewRow(task, now, label);
    const future = new Date(now.getTime() + 1).toISOString();
    for (const statusChangedAt of [null, 0, now, "", "invalid", future]) {
      assertReviewRow({ ...task, statusChangedAt } as Task, now, label);
    }
    for (const invalid of [new Date(NaN), now.toISOString(), now.getTime(), null]) {
      assertReviewRow({ ...task, statusChangedAt: now.toISOString() }, invalid as Date, label);
    }
  });

  it("counts the duration toward the section limit", () => {
    const title = "x".repeat(3_000 - "*In Review (1)*\n• [service-a] ENG-1: ".length);
    const item = { ...task, title };
    assertReviewRow(item, now, `• [service-a] ENG-1: ${title}`);
    assertReviewRow({ ...item, statusChangedAt: now.toISOString() }, now, "• … 1 more");
  });
});

describe("Slack status ordering", () => {
  const now = new Date("2026-08-12T11:00:00Z");
  const startedAt = new Date(2026, 7, 12, 9, 0);
  const heading = "*Running services (Started at 08/12 09:00)*";

  function task(issueIdentifier: string, serviceName = "service-a", status = "Todo"): Task {
    return {
      id: `${serviceName}:${issueIdentifier}`,
      serviceName,
      issueIdentifier,
      title: "Work",
      status,
      updatedAt: now.toISOString(),
    };
  }

  function assertTodo(tasks: Task[], expected: string) {
    const links = new Map<string, string>();
    const todo = buildStatusSummary(tasks, links).split("\n\n")[0];
    assert.ok(todo.length <= 3_000);
    assert.equal(todo, expected);
    assert.equal(buildStatusSummaryBlocks(tasks, links)[0].text?.text, expected);
  }

  it("orders issue numbers across digit boundaries in text and blocks", () => {
    const numbers = [1002, 100, 10, 998, 9, 1000];
    assertTodo(
      numbers.map((number) => task(`ENG-${number}`)),
      [
        "*Todo (6)*",
        ...[9, 10, 100, 998, 1000, 1002].map((number) => `• [service-a] ENG-${number}: Work`),
      ].join("\n"),
    );
  });

  it("groups by service and then issue key before comparing numbers", () => {
    assertTodo(
      [task("ENG-2", "service-b"), task("OPS-12"), task("ENG-10"), task("OPS-3"), task("ENG-9")],
      [
        "*Todo (5)*",
        "• [service-a] ENG-9: Work",
        "• [service-a] ENG-10: Work",
        "• [service-a] OPS-3: Work",
        "• [service-a] OPS-12: Work",
        "• [service-b] ENG-2: Work",
      ].join("\n"),
    );
  });

  it("compares large numbers after the last hyphen and retains non-issue tasks", () => {
    const ids = ["A-B-9007199254740993", "watcher:sync", "A-B-9007199254740992"];
    const tasks = ids.map((id) => task(id));
    const links = new Map<string, string>();
    const todo = buildStatusSummary(tasks, links).split("\n\n")[0];
    assert.equal(buildStatusSummaryBlocks(tasks, links)[0].text?.text, todo);
    assert.ok(todo.includes("• [service-a] watcher:sync: Work"));
    assert.deepEqual(
      todo.split("\n").filter((line) => line.includes("A-B-")),
      ["• [service-a] A-B-9007199254740992: Work", "• [service-a] A-B-9007199254740993: Work"],
    );
  });

  it("keeps the lowest issue numbers when a section exceeds 3,000 characters", () => {
    const title = "x".repeat(650);
    const tasks = Array.from({ length: 12 }, (_, i) => ({ ...task(`ENG-${12 - i}`), title }));
    const expected = [
      "*Todo (12)*",
      ...[1, 2, 3, 4].map((number) => `• [service-a] ENG-${number}: ${title}`),
      "• … 8 more",
    ].join("\n");
    assertTodo(tasks, expected);
  });

  it("keeps each duration and link row with its issue after sorting", () => {
    const tasks = [10, 9].map((number) => ({
      ...task(`ENG-${number}`, "service-a", "In Progress"),
      statusChangedAt: number === 9 ? "2026-08-12T10:55:00Z" : "2026-08-12T09:00:00Z",
      linkUrl: `linear${number}`,
      pullRequest: { url: `pr${number}`, number },
    }));
    const links = new Map([
      ["service-a:ENG-9", "slack9"],
      ["service-a:ENG-10", "slack10"],
    ]);
    const context = { serviceNames: ["service-a"], startedAt };
    const sections = [
      `${heading}\n• service-a`,
      "*Todo (0)*\n• None",
      [
        "*In Progress (2)*",
        "• [service-a] ENG-9: Work（この状態で 5 分）",
        "  <slack9|Slack> | <linear9|Linear> | <pr9|PR#9>",
        "• [service-a] ENG-10: Work（この状態で 2 時間）",
        "  <slack10|Slack> | <linear10|Linear> | <pr10|PR#10>",
      ].join("\n"),
      "*In Review (0)*\n• None",
    ];
    assert.equal(buildStatusSummary(tasks, links, context, now), sections.join("\n\n"));
    assert.deepEqual(
      buildStatusSummaryBlocks(tasks, links, context, now).map((block) => block.text?.text),
      sections,
    );
  });

  for (const command of ["status", "status service-b"]) {
    it(`posts numerically ordered In Review rows for ${command}`, async () => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const tasks = [101, 99, 100].map((n) => task(`AXL-${n}`, "service-a", "In Review"));
      tasks.push(...[100, 9, 58].map((n) => task(`AXL-${n}`, "service-b", "In Review")));
      await handleAppMention(
        {
          event: { channel: "C999", ts: "20.000", text: `<@UBOT> ${command}` },
          client: fakeClient(calls),
          logger: { error: (error) => assert.fail(String(error)) },
        },
        { getTasksForLinearSync: () => tasks } as never,
        undefined,
        undefined,
        { serviceNames: ["service-a", "service-b"], startedAt },
      );
      const all = command === "status";
      const sections = [
        all ? `${heading}\n• service-a\n• service-b` : `${heading}\n• service-b`,
        "*Todo (0)*\n• None",
        "*In Progress (0)*\n• None",
        [
          all ? "*In Review (6)*" : "*In Review (3)*",
          ...(all ? [99, 100, 101].map((n) => `• [service-a] AXL-${n}: Work`) : []),
          ...[9, 58, 100].map((n) => `• [service-b] AXL-${n}: Work`),
        ].join("\n"),
      ];
      assert.deepEqual(calls, [
        {
          method: "postMessage",
          args: {
            channel: "C999",
            text: sections.join("\n\n"),
            blocks: sections.map((text) => ({ type: "section", text: { type: "mrkdwn", text } })),
            unfurl_links: false,
            unfurl_media: false,
          },
        },
      ]);
    });
  }
});

describe("Slack help replies", () => {
  const event = { channel: "C999", ts: "20.000", user: "UREQUESTER", text: "<@UBOT> help" };
  const reply = { ...event, thread_ts: "10.000" };
  const logger = { error: (error: unknown) => assert.fail(String(error)) };

  async function requestHelp(store: WatcherStore, mention: typeof event & { thread_ts?: string }) {
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const client = fakeClient(calls, { UBOT: "Project Bot" });
    await handleAppMention({ event: mention, client, logger }, store, "UBOT");

    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], { method: "usersInfo", args: { user: "UBOT" } });
    assert.equal(calls[1].method, "postMessage");
    assert.equal(calls[1].args.channel, mention.channel);
    assert.match(String(calls[1].args.text), /^\*Available commands\*\n/);
    return calls[1].args;
  }

  it("posts the same help once in the originating thread or at the channel root", async () => {
    await withStore(async (store) => {
      const threaded = await requestHelp(store, reply);
      assert.equal(threaded.thread_ts, "10.000");
      assert.match(String(threaded.text), /• `@Project Bot help`\n  Show this help message\./);
      const root = await requestHelp(store, event);
      assert.equal(Object.hasOwn(root, "thread_ts"), false);
      assert.equal(threaded.text, root.text);
      assert.deepEqual(threaded.blocks, root.blocks);
    });
  });

  it("uses the same normalized bot name for issue lookup in help text and blocks", async () => {
    const store = {} as WatcherStore;
    const root = await requestHelp(store, event);
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const client = fakeClient(calls, { UBOT: "Pro`ject \t  Bot" });
    await handleAppMention({ event: reply, client, logger }, store, "UBOT");

    const text = String(root.text).replaceAll("@Project Bot", "@Pro'ject Bot");
    assert.match(text, /• `@Pro'ject Bot status <issue>`\n/);
    assert.deepEqual(calls[1].args, {
      channel: reply.channel,
      thread_ts: reply.thread_ts,
      text,
      blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
    });
  });

  for (const text of ["<@UBOT>help", "<@UCOLLEAGUE> hello <@UBOT> HELP"]) {
    it(`replies once in the same thread for ${text}`, async () => {
      await withStore(async (store) => {
        const message = await requestHelp(store, { ...reply, text });
        assert.equal(message.thread_ts, "10.000");
      });
    });
  }

  it("keeps help in a tracked task thread", async () => {
    await withStore(async (store) => {
      const task = store.upsertTaskFromEvent({
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-66",
        resolvedState: "In Progress",
      });
      store.setParentMessage(task.id, "C123", "10.000", "{}");

      const message = await requestHelp(store, { ...reply, channel: "C123" });
      assert.equal(message.thread_ts, "10.000");
    });
  });

  it("keeps both the failed help post and its error in the same thread", async () => {
    await withStore(async (store) => {
      const messages: Array<Record<string, unknown>> = [];
      const client = {
        users: {
          info: async () => ({ ok: true, user: { profile: { display_name: "Project Bot" } } }),
        },
        chat: {
          postMessage: async (message: Record<string, unknown>) => {
            messages.push(message);
            if (messages.length === 1) throw new Error("help unavailable");
            return { ok: true };
          },
        },
      } as never;
      await handleAppMention({ event: reply, client, logger: { error: () => {} } }, store, "UBOT");

      assert.equal(messages.length, 2);
      assert.match(String(messages[0].text), /^\*Available commands\*\n/);
      assert.equal(messages[0].thread_ts, "10.000");
      assert.equal(messages[1].text, "[error] Failed to show the available commands.");
      assert.equal(messages[1].thread_ts, "10.000");
    });
  });

  it("ignores unsupported help arguments in a thread without calling Slack", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls, { UBOT: "Project Bot" });
      await handleAppMention({ event: reply, client, logger }, store, "UBOT");
      assert.equal(calls[1].args.thread_ts, "10.000");

      calls.length = 0;
      const invalid = { ...reply, text: "<@UBOT> help please" };
      await handleAppMention({ event: invalid, client, logger }, store, "UBOT");
      assert.deepEqual(calls, []);
    });
  });
});

describe("Slack mention commands", () => {
  it("replies to an exact help mention with the available commands", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];

      await handleAppMention(
        {
          event: { channel: "C999", ts: "20.000", text: "<@U123> help" },
          client: fakeClient(calls, { U123: "Project Bot" }),
          logger: { error: (error: unknown) => assert.fail(String(error)) },
        },
        store,
      );

      assert.deepEqual(calls[0], { method: "usersInfo", args: { user: "U123" } });
      assert.equal(calls.length, 2);
      assert.equal(calls[1].method, "postMessage");
      assert.equal(calls[1].args.channel, "C999");
      assert.equal(
        calls[1].args.text,
        [
          "*Available commands*",
          "• `@Project Bot status [service]`",
          "  Show tracked Todo, In Progress, and In Review tasks. Add a service name to show only that service.",
          "• `@Project Bot status <issue>`",
          "  Show one tracked task by its issue ID (e.g. AXL-51), including finished ones: its status, time in that status, and Slack, Linear, and PR links.",
          "• `@Project Bot assign @user-or-group|username|me`",
          "  Add a user or user group to notifications for a tracked task. Run this in the task thread.",
          "• `@Project Bot unassign @user-or-group|username|me`",
          "  Remove a user or user group from notifications for a tracked task. Run this in the task thread.",
          "• `@Project Bot take-pr <GitHub PR URL>`",
          "  Create a Linear issue for an existing open pull request.",
          "• `@Project Bot help`",
          "  Show this help message.",
        ].join("\n"),
      );
      assert.deepEqual(calls[1].args.blocks, [
        { type: "section", text: { type: "mrkdwn", text: calls[1].args.text } },
      ]);
    });
  });

  it("parses the command after the configured bot mention", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];

      await handleAppMention(
        {
          event: {
            channel: "C999",
            ts: "20.000",
            text: "<@UCOLLEAGUE> hello <@UBOT> help",
          },
          client: fakeClient(calls, { UBOT: "Project Bot" }),
          logger: { error: (error: unknown) => assert.fail(String(error)) },
        },
        store,
        "UBOT",
      );

      assert.deepEqual(calls[0], { method: "usersInfo", args: { user: "UBOT" } });
      assert.equal(calls[1].method, "postMessage");
      assert.match(String(calls[1].args.text), /@Project Bot help/);
    });
  });

  it("reports a help-specific error when the help response cannot be posted", async () => {
    await withStore(async (store) => {
      const messages: Array<Record<string, unknown>> = [];
      let postAttempts = 0;

      await handleAppMention(
        {
          event: { channel: "C999", ts: "20.000", text: "<@UBOT> help" },
          client: {
            users: {
              info: async () => ({
                ok: true,
                user: { profile: { display_name: "Project Bot" } },
              }),
            },
            chat: {
              postMessage: async (message: Record<string, unknown>) => {
                postAttempts += 1;
                if (postAttempts === 1) throw new Error("help unavailable");
                messages.push(message);
                return { ok: true };
              },
            },
          } as never,
          logger: { error: () => {} },
        },
        store,
      );

      assert.equal(messages.length, 1);
      assert.equal(messages[0].text, "[error] Failed to show the available commands.");
      assert.doesNotMatch(String(messages[0].text), /current task status/);
    });
  });

  it("replies to an exact status mention with tracked tasks grouped by status", async () => {
    await withStore(async (store) => {
      const todo = store.upsertTaskFromEvent({
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-60",
        issueTitle: "Plan the change",
        issueUrl: "https://linear.app/example/issue/ENG-60/plan",
        resolvedState: "Todo",
        resolvedStateType: "unstarted",
      });
      store.setParentMessage(todo.id, "C123", "10.000", "{}");
      store.upsertTaskFromEvent({
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-61",
        issueTitle: "Build the change",
        issueUrl: "https://linear.app/example/issue/ENG-61/build",
        resolvedState: "In Progress",
        resolvedStateType: "started",
      });
      store.upsertTaskFromEvent({
        type: "ended",
        service: "service-a",
        issueIdentifier: "ENG-99",
        issueTitle: "Already shipped",
        resolvedState: "Done",
        resolvedStateType: "completed",
      });
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];

      await handleAppMention(
        {
          event: { channel: "C999", ts: "20.000", text: "<@U123> status" },
          client: fakeClient(calls),
          logger: { error: (error: unknown) => assert.fail(String(error)) },
        },
        store,
        undefined,
        undefined,
        {
          serviceNames: ["service-a", "service-b"],
          startedAt: new Date(2026, 7, 12, 11, 0),
        },
      );

      assert.deepEqual(calls[0], {
        method: "getPermalink",
        args: { channel: "C123", message_ts: "10.000" },
      });
      assert.equal(calls[1].method, "postMessage");
      assert.equal(calls[1].args.channel, "C999");
      assert.equal(calls[1].args.unfurl_links, false);
      assert.equal(calls[1].args.unfurl_media, false);
      assert.equal(
        calls[1].args.text,
        [
          "*Running services (Started at 08/12 11:00)*",
          "• service-a",
          "• service-b",
          "",
          "*Todo (1)*",
          "• [service-a] ENG-60: Plan the change（この状態で 1 分未満）",
          "  <https://example.slack.com/archives/C123/p10000|Slack> | <https://linear.app/example/issue/ENG-60/plan|Linear>",
          "",
          "*In Progress (1)*",
          "• [service-a] ENG-61: Build the change（この状態で 1 分未満）",
          "  <https://linear.app/example/issue/ENG-61/build|Linear>",
          "",
          "*In Review (0)*",
          "• None",
        ].join("\n"),
      );
      const blocks = calls[1].args.blocks as Array<{ type: string; text: { text: string } }>;
      assert.deepEqual(
        blocks.map(({ type }) => type),
        ["section", "section", "section", "section"],
      );
      assert.equal(blocks.map((block) => block.text.text).join("\n\n"), calls[1].args.text);
    });
  });

  describe("status by service", () => {
    const startedAt = new Date(2026, 11, 23, 9, 5);
    const serviceNames = ["axiom-lab", "axiom-self", "axiom-docs"];
    const heading = "*Running services (Started at 12/23 09:05)*";
    const progress =
      "*In Progress (1)*\n• [axiom-self] AXL-2: Work AXL-2\n  <https://example.slack.com/archives/CSELF/p2000|Slack>";
    const review = "*In Review (1)*\n• [axiom-self] AXL-3: Work AXL-3";
    const labLink = { method: "getPermalink", args: { channel: "CLAB", message_ts: "1.000" } };
    const selfLink = { method: "getPermalink", args: { channel: "CSELF", message_ts: "2.000" } };

    function task(id: number, serviceName: string, status: string): Task {
      return {
        id: `AXL-${id}`,
        serviceName,
        issueIdentifier: `AXL-${id}`,
        title: `Work AXL-${id}`,
        status,
        updatedAt: startedAt.toISOString(),
        parentChannelId: "CSELF",
        parentMessageTs: `${id}.000`,
      };
    }

    async function status(command: string) {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const tasks = [
        { ...task(1, "axiom-lab", "Todo"), parentChannelId: "CLAB" },
        task(2, "axiom-self", "In Progress"),
        { ...task(3, "axiom-self", "In Review"), parentMessageTs: undefined },
        task(4, "axiom-self", "Done"),
        { ...task(5, "axiom-self", "Todo"), parentChannelId: undefined },
      ];
      await handleAppMention(
        {
          event: { channel: "C999", ts: "20.000", thread_ts: "10.000", text: `<@UBOT> ${command}` },
          client: fakeClient(calls),
          logger: { error: (error) => assert.fail(String(error)) },
        },
        { getTasksForLinearSync: () => tasks } as never,
        undefined,
        undefined,
        { serviceNames: [...serviceNames], startedAt },
      );
      return calls;
    }

    function summary(...sections: string[]) {
      return {
        method: "postMessage",
        args: {
          channel: "C999",
          text: sections.join("\n\n"),
          blocks: sections.map((text) => ({ type: "section", text: { type: "mrkdwn", text } })),
          unfurl_links: false,
          unfurl_media: false,
        },
      };
    }

    it("keeps all services and their links when no service is specified", async () => {
      assert.deepEqual(await status("status"), [
        labLink,
        selfLink,
        summary(
          `${heading}\n• axiom-lab\n• axiom-self\n• axiom-docs`,
          "*Todo (2)*\n• [axiom-lab] AXL-1: Work AXL-1\n  <https://example.slack.com/archives/CLAB/p1000|Slack>\n• [axiom-self] AXL-5: Work AXL-5",
          progress,
          review,
        ),
      ]);
    });

    it("only shows and fetches links for visible tasks of the requested service", async () => {
      assert.deepEqual(await status("status axiom-self"), [
        selfLink,
        summary(
          `${heading}\n• axiom-self`,
          "*Todo (1)*\n• [axiom-self] AXL-5: Work AXL-5",
          progress,
          review,
        ),
      ]);
    });

    it("shows empty sections for a configured service without tasks", async () => {
      assert.deepEqual(await status("status axiom-docs"), [
        summary(
          `${heading}\n• axiom-docs`,
          "*Todo (0)*\n• None",
          "*In Progress (0)*\n• None",
          "*In Review (0)*\n• None",
        ),
      ]);
    });

    const usage = "[error] Usage: <@UBOT> `status [service]`";
    const withIssue = usage + " or `status <issue>`";
    const withServices = withIssue + ". Services: `axiom-lab`, `axiom-self`, `axiom-docs`";
    for (const [args, names, text, thread_ts] of [
      ["please", serviceNames, withServices, "10.000"],
      ["AXIOM-SELF", serviceNames, withServices],
      ["axiom", serviceNames, withServices],
      ["self", serviceNames, withServices],
      ["axiom-self axiom-lab", serviceNames, withServices],
      ["unknown", ["a&b"], withIssue + ". Services: `a&b`"],
      ["axiom-self", undefined, usage],
      ["please", [], withIssue],
    ] as const) {
      const count = names?.length ?? "unset";
      it(`shows usage for status ${args} (service count: ${count})`, async () => {
        const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
        await handleAppMention(
          {
            event: { channel: "C999", ts: "20.000", thread_ts, text: `<@UBOT> status ${args}` },
            client: fakeClient(calls),
            logger: { error: (error) => assert.fail(String(error)) },
          },
          { getTasksForLinearSync: () => assert.fail("unexpected task read") } as never,
          undefined,
          undefined,
          names && { serviceNames: [...names], startedAt },
        );
        assert.deepEqual(calls, [
          {
            method: "postMessage",
            args: { channel: "C999", ...(thread_ts && { thread_ts }), text },
          },
        ]);
      });
    }

    it("reports a status error in the thread if posting usage fails", async () => {
      const failure = new Error("usage post failed");
      const messages: unknown[] = [];
      const errors: unknown[] = [];
      await handleAppMention(
        {
          event: { channel: "C999", ts: "20.000", thread_ts: "10.000", text: "<@UBOT> status x" },
          client: {
            chat: {
              async postMessage(message: unknown) {
                messages.push(message);
                if (messages.length === 1) throw failure;
              },
            },
          } as never,
          logger: { error: (error) => errors.push(error) },
        },
        {} as never,
      );
      assert.deepEqual(errors, [failure]);
      assert.deepEqual(messages, [
        { channel: "C999", thread_ts: "10.000", text: usage },
        {
          channel: "C999",
          thread_ts: "10.000",
          text: "[error] Failed to load the current task status.",
        },
      ]);
    });
  });

  it("ignores unknown commands and unsupported help arguments", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];

      await handleAppMention(
        {
          event: { channel: "C999", ts: "20.500", text: "<@U123> help please" },
          client: fakeClient(calls),
          logger: { error: (error: unknown) => assert.fail(String(error)) },
        },
        store,
      );
      await handleAppMention(
        {
          event: { channel: "C999", ts: "21.000", text: "<@U123> unknown" },
          client: fakeClient(calls),
          logger: { error: (error: unknown) => assert.fail(String(error)) },
        },
        store,
      );

      assert.deepEqual(calls, []);
    });
  });

  it("runs the Slack command provided by the task service", async () => {
    await withStore(async (store) => {
      const task = store.upsertTaskFromEvent({
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-60",
        issueTitle: "Build a preview",
        issueUrl: "https://linear.app/example/issue/ENG-60/preview",
        resolvedState: "In Progress",
        resolvedStateType: "started",
        pullRequest: {
          url: "https://github.com/example/service-a/pull/42",
          number: 42,
          title: "Build a preview",
          labels: ["preview"],
        },
      });
      store.setParentMessage(task.id, "C123", "10.000", "{}");
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      let received: unknown;

      await handleAppMention(
        {
          event: {
            channel: "C123",
            ts: "20.000",
            thread_ts: "10.000",
            text: "<@UBOT> preview staging now",
            user: "U456",
          },
          client: fakeClient(calls),
          logger: { error: (error: unknown) => assert.fail(String(error)) },
        },
        store,
        "UBOT",
        undefined,
        undefined,
        (serviceName) =>
          serviceName === "service-a"
            ? [
                {
                  command: "preview",
                  run: async (context, helpers) => {
                    received = context;
                    assert.equal(helpers.slack.channelId, "C123");
                    assert.equal(helpers.slack.messageTs, "20.000");
                    assert.equal(helpers.slack.threadTs, "10.000");
                    await helpers.slack.client.reactions.add({
                      channel: helpers.slack.channelId,
                      timestamp: helpers.slack.messageTs,
                      name: "eyes",
                    });
                    await helpers.slack.postMessage({ text: "Starting preview" });
                    return "Preview ready";
                  },
                },
              ]
            : [],
      );

      assert.deepEqual(received, {
        service: "service-a",
        command: "preview",
        args: ["staging", "now"],
        user: "U456",
        issue: {
          identifier: "ENG-60",
          url: "https://linear.app/example/issue/ENG-60/preview",
          title: "Build a preview",
          status: "In Progress",
        },
        pullRequest: {
          url: "https://github.com/example/service-a/pull/42",
          number: 42,
          title: "Build a preview",
          labels: ["preview"],
        },
      });
      assert.deepEqual(
        calls.map(({ args }) => args),
        [
          { channel: "C123", timestamp: "20.000", name: "eyes" },
          { channel: "C123", text: "Starting preview" },
          { channel: "C123", thread_ts: "10.000", text: "Preview ready" },
        ],
      );
    });
  });

  it("exposes only public pull request fields to Slack commands", async () => {
    await withStore(async (store) => {
      let received: unknown;

      await handleSlackCommand(
        {
          command: "preview",
          run: ({ pullRequest }) => {
            received = pullRequest;
          },
        },
        {
          id: "service-a:ENG-60",
          serviceName: "service-a",
          issueIdentifier: "ENG-60",
          title: "Build a preview",
          status: "In Progress",
          updatedAt: "2026-08-19T00:00:00.000Z",
          pullRequest: {
            url: "https://github.com/example/service-a/pull/42",
            number: 42,
            title: "Build a preview",
            body: "Internal PR body",
            state: "OPEN",
            isDraft: false,
            reviewDecision: "APPROVED",
            mergeable: "MERGEABLE",
            headRefName: "feature/preview",
            headRefOid: "abc123",
            baseRefName: "main",
            repository: "example/service-a",
            labels: ["preview"],
            reactions: ["ROCKET"],
            latestReviewCommentAt: "2026-08-19T01:00:00.000Z",
          },
        },
        {
          event: {
            channel: "C123",
            ts: "20.000",
            threadTs: "10.000",
            text: "<@UBOT> preview",
            botMention: "<@UBOT>",
            botUserId: "UBOT",
          },
          client: fakeClient([]),
          logger: { error: (error: unknown) => assert.fail(String(error)) },
          store,
          args: [],
        },
      );

      assert.deepEqual(received, {
        url: "https://github.com/example/service-a/pull/42",
        number: 42,
        title: "Build a preview",
        state: "OPEN",
        isDraft: false,
        reviewDecision: "APPROVED",
        headRefName: "feature/preview",
        headRefOid: "abc123",
        labels: ["preview"],
      });
    });
  });

  it("runs Slack commands whose names match Object prototype properties", async () => {
    await withStore(async (store) => {
      const task = store.upsertTaskFromEvent({
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-60",
        resolvedState: "In Progress",
      });
      store.setParentMessage(task.id, "C123", "10.000", "{}");
      let runs = 0;

      await handleAppMention(
        {
          event: {
            channel: "C123",
            ts: "20.000",
            thread_ts: "10.000",
            text: "<@UBOT> constructor",
          },
          client: fakeClient([]),
          logger: { error: (error: unknown) => assert.fail(String(error)) },
        },
        store,
        "UBOT",
        undefined,
        undefined,
        () => [
          {
            command: "constructor",
            run: () => {
              runs += 1;
            },
          },
        ],
      );

      assert.equal(runs, 1);
    });
  });

  it("does not run a service Slack command outside its tracked task thread", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      let runs = 0;
      const commands = () => [
        {
          command: "preview",
          run: () => {
            runs += 1;
          },
        },
      ];

      await handleAppMention(
        {
          event: { channel: "C123", ts: "20.000", text: "<@UBOT> preview" },
          client: fakeClient(calls),
          logger: { error: (error: unknown) => assert.fail(String(error)) },
        },
        store,
        "UBOT",
        undefined,
        undefined,
        commands,
      );

      assert.equal(runs, 0);
      assert.deepEqual(calls, []);
    });
  });
});

describe("Slack status by issue", () => {
  const serviceNames = ["axiom-self", "axiom-lab"];
  const thread = { thread_ts: "10.000" };
  const task: Task = {
    id: "axiom-self:AXL-51",
    serviceName: "axiom-self",
    issueIdentifier: "AXL-51",
    title: "Status lookup",
    status: "GitLab Merged",
    updatedAt: "2026-12-23T00:05:00Z",
  };
  const merged = {
    ...task,
    statusChangedAt: new Date(Date.now() - 185 * 60_000).toISOString(),
    parentChannelId: "CSELF",
    parentMessageTs: "51.000",
    linkUrl: "https://linear.app/team/issue/AXL-51",
    pullRequest: { url: "https://github.com/o/r/pull/7", number: 7 },
  };
  const label = "• [axiom-self] AXL-51: Status lookup\n  状態: GitLab Merged";
  const heading = label + "（この状態で 3 時間）";
  const links =
    "<https://linear.app/team/issue/AXL-51|Linear> | <https://github.com/o/r/pull/7|PR#7>";
  const detail = `${heading}\n  <https://slack.example/archives/CSELF/p51000|Slack> | ${links}`;
  const parent = { channel: "CSELF", message_ts: "51.000" };

  async function lookup(
    args: string,
    tasks: Task[],
    options: {
      thread_ts?: string;
      services?: string[] | null;
      permalinkResponse?: { ok?: boolean; permalink?: unknown } | Error;
      postFailure?: Error;
    } = {},
  ) {
    const calls: unknown[] = [];
    const errors: unknown[] = [];
    const reads: string[] = [];
    const services = options.services === undefined ? serviceNames : options.services;
    const startedAt = new Date(2026, 11, 23, 9, 5);
    let postFailure = options.postFailure;
    const chat = {
      async getPermalink(request: { channel: string; message_ts: string }) {
        calls.push(request);
        if (options.permalinkResponse instanceof Error) throw options.permalinkResponse;
        if (options.permalinkResponse) return options.permalinkResponse;
        const ts = request.message_ts.replace(".", "");
        return { permalink: `https://slack.example/archives/${request.channel}/p${ts}` };
      },
      async postMessage(message: unknown) {
        calls.push(message);
        if (postFailure) {
          const error = postFailure;
          postFailure = undefined;
          throw error;
        }
      },
    };
    await handleAppMention(
      {
        event: {
          channel: "C999",
          ts: "30.000",
          user: "U123",
          thread_ts: options.thread_ts,
          text: `<@UBOT> status ${args}`,
        },
        client: { chat } as never,
        logger: { error: (error) => errors.push(error) },
      },
      {
        getTask(id: string) {
          reads.push(id);
          return tasks.find((item) => item.id === id);
        },
        getTasksForLinearSync() {
          reads.push("summary");
          return tasks;
        },
      } as WatcherStore,
      "UBOT",
      undefined,
      services ? { serviceNames: services, startedAt } : undefined,
    );
    return { calls, errors, reads };
  }

  function reply(text: string, sections = [text]) {
    return {
      channel: "C999",
      text,
      blocks: sections.map((text) => ({ type: "section", text: { type: "mrkdwn", text } })),
      unfurl_links: false,
      unfurl_media: false,
    };
  }

  it("marks the latest change down to the millisecond before the link line", async (t) => {
    const now = Date.parse("2026-12-23T09:05:00Z");
    t.mock.timers.enable({ apis: ["Date"], now });
    const latest = { ...merged, statusChangedAt: "2026-12-23T06:00:00.001Z" };
    const older = {
      ...task,
      id: "axiom-self:AXL-24",
      issueIdentifier: "AXL-24",
      statusChangedAt: "2026-12-23T15:00:00.000+09:00",
      updatedAt: new Date(now).toISOString(),
    };
    const sections = [
      `${heading} 【最新】\n  <https://slack.example/archives/CSELF/p51000|Slack> | ${links}`,
      heading.replace("AXL-51", "AXL-24"),
    ];
    assert.deepEqual(await lookup("axl-51 AXL-24", [older, latest], thread), {
      reads: ["axiom-self:AXL-51", "axiom-lab:AXL-51", "axiom-self:AXL-24", "axiom-lab:AXL-24"],
      calls: [parent, { ...reply(sections.join("\n\n"), sections), ...thread }],
      errors: [],
    });
  });

  it("marks every service tied at the reply time across tracked issues", async (t) => {
    const now = Date.parse("2026-12-23T09:05:00Z");
    t.mock.timers.enable({ apis: ["Date"], now });
    const older = { ...task, statusChangedAt: new Date(now - 1).toISOString() };
    const lab = {
      ...task,
      id: "axiom-lab:AXL-51",
      serviceName: "axiom-lab",
      statusChangedAt: "2026-12-23T18:05:00+09:00",
    };
    const other = {
      ...task,
      id: "axiom-self:E2-7",
      issueIdentifier: "E2-7",
      statusChangedAt: new Date(now).toISOString(),
    };
    const row = `${label}（この状態で 1 分未満）`;
    const sections = [
      `${row}\n${row.replace("axiom-self", "axiom-lab")} 【最新】`,
      "No tracked task for AXL-24.",
      `${row.replace("AXL-51", "E2-7")} 【最新】`,
    ];
    const { calls } = await lookup("axl-51 AXL-24 e2-7", [lab, other, older]);
    assert.deepEqual(calls, [reply(sections.join("\n\n"), sections)]);
  });

  it("requires valid changes on two distinct issues even with multiple services", async (t) => {
    const now = Date.parse("2026-12-23T09:05:00Z");
    t.mock.timers.enable({ apis: ["Date"], now });
    const self = { ...task, statusChangedAt: "2026-12-23T06:00:00Z" };
    const lab = { ...self, id: "axiom-lab:AXL-51", serviceName: "axiom-lab" };
    const first = `${heading}\n${heading.replace("axiom-self", "axiom-lab")}`;
    assert.deepEqual((await lookup("AXL-51 axl-51", [self, lab])).calls, [reply(first)]);

    const other = { ...task, id: "axiom-self:AXL-24", issueIdentifier: "AXL-24" };
    const sections = [first, label.replace("AXL-51", "AXL-24")];
    const future = new Date(now + 1).toISOString();
    for (const statusChangedAt of [undefined, null, 0, "invalid", future]) {
      const { calls } = await lookup("AXL-51 axl-51 AXL-24", [
        self,
        lab,
        { ...other, statusChangedAt } as Task,
      ]);
      assert.deepEqual(calls, [reply(sections.join("\n\n"), sections)]);
    }
  });

  it("keeps issue and service order with an untracked issue in the middle", async () => {
    const lab = {
      ...task,
      id: "axiom-lab:AXL-51",
      serviceName: "axiom-lab",
      title: "Copy & <test>",
      status: "Done",
    };
    const other = { ...lab, id: "axiom-lab:E2-7", issueIdentifier: "E2-7", status: "Todo" };
    const sections = [
      `${detail}\n• [axiom-lab] AXL-51: Copy &amp; &lt;test&gt;\n  状態: Done`,
      "No tracked task for AXL-24.",
      "• [axiom-lab] E2-7: Copy &amp; &lt;test&gt;\n  状態: Todo",
    ];
    assert.deepEqual(await lookup("axl-51 AxL-24 e2-7", [other, lab, merged], thread), {
      reads: [
        "axiom-self:AXL-51",
        "axiom-lab:AXL-51",
        "axiom-self:AXL-24",
        "axiom-lab:AXL-24",
        "axiom-self:E2-7",
        "axiom-lab:E2-7",
      ],
      calls: [parent, { ...reply(sections.join("\n\n"), sections), ...thread }],
      errors: [],
    });
  });

  it("posts untracked comparisons even after deduplicating to one issue", async () => {
    const services = ["web-1"];
    for (const [args, ids] of [
      ["WEB-1 WEB-1", ["WEB-1"]],
      ["WEB-1 a-0 Web-1", ["WEB-1", "A-0"]],
    ] as const) {
      const sections = ids.map((id) => `No tracked task for ${id}.`);
      assert.deepEqual(await lookup(args, [], { services }), {
        reads: ids.map((id) => `web-1:${id}`),
        calls: [reply(sections.join("\n\n"), sections)],
        errors: [],
      });
    }
  });

  it("keeps comparison details when a permalink fails", async () => {
    const failure = new Error("permalink failed");
    const sections = ["No tracked task for AXL-24.", `${heading}\n  ${links}`];
    assert.deepEqual(await lookup("AXL-24 axl-51", [merged], { permalinkResponse: failure }), {
      reads: ["axiom-self:AXL-24", "axiom-lab:AXL-24", "axiom-self:AXL-51", "axiom-lab:AXL-51"],
      calls: [parent, reply(sections.join("\n\n"), sections)],
      errors: [failure],
    });
  });

  it("rejects invalid comparisons before any task or permalink lookup", async () => {
    const usage = "[error] Usage: <@UBOT> `status [service]`";
    const services = ["axiom-self", "web-1"];
    const withServices = usage + " or `status <issue>`. Services: `axiom-self`, `web-1`";
    for (const args of [
      "AXL-51 axl-51 AXL-51 AXL-51",
      "AXL-51 web-1",
      "web-1 AXL-51 AXL-24",
      "AXL-51 AXL-24 2E-7",
      "AXL-51 ＡXL-24",
      "AXL-51 AXL-２４",
      "AXL-51 AXL–24",
    ]) {
      assert.deepEqual(await lookup(args, [merged], { ...thread, services }), {
        reads: [],
        calls: [{ channel: "C999", ...thread, text: withServices }],
        errors: [],
      });
    }
    assert.deepEqual(await lookup("AXL-51 AXL-24", [merged], { services: null }), {
      reads: [],
      calls: [{ channel: "C999", text: usage }],
      errors: [],
    });
  });

  it("finds a merged issue at the root and normalizes issue keys in threads", async () => {
    const other = {
      ...merged,
      id: "axiom-lab:AXL-8",
      serviceName: "axiom-lab",
      issueIdentifier: "AXL-8",
    };
    for (const [args, location] of [
      ["AXL-51", {}],
      ["axl-51", thread],
      ["Axl-51", thread],
      ["AXL-51", thread],
    ] as const) {
      assert.deepEqual(await lookup(args, [other, merged], location), {
        reads: ["axiom-self:AXL-51", "axiom-lab:AXL-51"],
        calls: [parent, { ...reply(detail), ...location }],
        errors: [],
      });
    }
  });

  it("keeps service order across missing and canceled copies", async () => {
    const lab = {
      ...task,
      id: "axiom-lab:AXL-9",
      serviceName: "axiom-lab",
      issueIdentifier: "AXL-9",
      title: "Lab copy",
      status: "Canceled",
      statusChangedAt: new Date(Date.now() - 49 * 3_600_000).toISOString(),
    };
    const self = {
      ...task,
      id: "axiom-self:AXL-9",
      issueIdentifier: "AXL-9",
      title: "Self copy",
      status: "In Review",
      statusChangedAt: new Date(Date.now() - 30_000).toISOString(),
      parentChannelId: "CSELF",
      parentMessageTs: "9.000",
    };
    const services = ["axiom-self", "axiom-docs", "axiom-lab"];
    const text = [
      "• [axiom-self] AXL-9: Self copy",
      "  状態: In Review（この状態で 1 分未満）",
      "  <https://slack.example/archives/CSELF/p9000|Slack>",
      "• [axiom-lab] AXL-9: Lab copy",
      "  状態: Canceled（この状態で 2 日）",
    ].join("\n");
    assert.deepEqual(await lookup("AXL-9", [lab, self], { services }), {
      reads: ["axiom-self:AXL-9", "axiom-docs:AXL-9", "axiom-lab:AXL-9"],
      calls: [{ channel: "CSELF", message_ts: "9.000" }, reply(text)],
      errors: [],
    });
  });

  it("omits missing links and prefers explicit PR numbers over numbers in URLs", async () => {
    const url = "https://github.com/o/r/pull/12/files";
    const merge = "https://git.example/merge/3";
    for (const [fields, suffix] of [
      [{}, ""],
      [{ parentChannelId: "CSELF" }, ""],
      [{ parentMessageTs: "51.000" }, ""],
      [{ pullRequest: { url } }, `\n  <${url}|PR#12>`],
      [{ pullRequest: { url, number: 8 } }, `\n  <${url}|PR#8>`],
      [{ linkUrl: "linear", pullRequest: { url: merge } }, `\n  <linear|Linear> | <${merge}|PR>`],
    ] as const) {
      const { calls } = await lookup("AXL-51", [{ ...task, ...fields }]);
      assert.deepEqual(calls, [reply(label + suffix)]);
    }
  });

  it("escapes text and rounds elapsed time down at each boundary", async (t) => {
    const now = Date.parse("2026-12-23T09:05:00Z");
    t.mock.timers.enable({ apis: ["Date"], now });
    const item = {
      ...task,
      id: "axiom-self:ENG2-7",
      issueIdentifier: "ENG2-7",
      title: "a & <b> | c",
      status: "Done <x>",
    };
    const text = "• [axiom-self] ENG2-7: a &amp; &lt;b&gt; | c\n  状態: Done &lt;x&gt;";
    for (const [elapsed, duration] of [
      [0, "1 分未満"],
      [30_000, "1 分未満"],
      [59_999, "1 分未満"],
      [60_000, "1 分"],
      [2_710_000, "45 分"],
      [3_599_999, "59 分"],
      [3_600_000, "1 時間"],
      [19_200_000, "5 時間"],
      [86_399_999, "23 時間"],
      [86_400_000, "1 日"],
      [51 * 3_600_000, "2 日"],
    ] as const) {
      const statusChangedAt = new Date(now - elapsed).toISOString();
      const { calls } = await lookup("eng2-7", [{ ...item, statusChangedAt }]);
      assert.deepEqual(calls, [reply(`${text}（この状態で ${duration}）`)]);
    }
    for (const statusChangedAt of [undefined, "not a date", new Date(now + 1).toISOString(), 0]) {
      const { calls } = await lookup("ENG2-7", [{ ...item, statusChangedAt } as Task]);
      assert.deepEqual(calls, [reply(text)]);
    }
  });

  it("reports untracked issues where asked and searches only configured services", async () => {
    const docs = { ...task, id: "axiom-docs:AXL-51", serviceName: "axiom-docs" };
    for (const [args, tasks, location] of [
      ["AXL-999", [merged], {}],
      ["axl-999", [merged], thread],
      ["AXL-51", [docs], {}],
    ] as const) {
      const id = args.toUpperCase();
      assert.deepEqual(await lookup(args, [...tasks], location), {
        reads: [`axiom-self:${id}`, `axiom-lab:${id}`],
        calls: [{ channel: "C999", ...location, text: `[error] No tracked task for ${id}.` }],
        errors: [],
      });
    }
  });

  it("keeps Linear and PR links when the Slack link is unavailable", async () => {
    const failure = new Error("permalink failed");
    for (const permalinkResponse of [failure, { ok: true }, { permalink: "" }, { permalink: 1 }]) {
      const { calls, errors } = await lookup("AXL-51", [merged], { permalinkResponse });
      assert.deepEqual(calls, [parent, reply(`${heading}\n  ${links}`)]);
      assert.deepEqual(errors, permalinkResponse === failure ? [failure] : []);
    }
  });

  it("keeps exact service matches as root summaries even in a thread", async () => {
    const web = { ...task, id: "web-1:AXL-51", serviceName: "web-1", status: "Todo" };
    const sections = [
      "*Running services (Started at 12/23 09:05)*\n• web-1",
      "*Todo (1)*\n• [web-1] AXL-51: Status lookup",
      "*In Progress (0)*\n• None",
      "*In Review (0)*\n• None",
    ];
    const options = { ...thread, services: ["web-1", "axiom-self"] };
    assert.deepEqual(await lookup("web-1", [web, merged], options), {
      reads: ["summary"],
      calls: [reply(sections.join("\n\n"), sections)],
      errors: [],
    });
  });

  it("shows usage without reading the store for invalid arguments or absent context", async () => {
    const usage = "[error] Usage: <@UBOT> `status [service]`";
    assert.deepEqual(await lookup("AXL-51", [merged], { services: null }), {
      reads: [],
      calls: [{ channel: "C999", text: usage }],
      errors: [],
    });
    const text = usage + " or `status <issue>`. Services: `axiom-self`, `axiom-lab`";
    for (const args of ["AXL-", "AXL-5x", "-51", "AXL_51", "51-AXL", "AXL-51-2", "AXL-51 now"]) {
      assert.deepEqual(await lookup(args, [merged], thread), {
        reads: [],
        calls: [{ channel: "C999", ...thread, text }],
        errors: [],
      });
    }
  });

  it("advertises issue lookup only when the current request has service context", async () => {
    const usage = "[error] Usage: <@UBOT> `status [service]`";
    const withIssue = usage + " or `status <issue>`";
    const withServices = withIssue + ". Services: `axiom-self`, `axiom-lab`";
    for (const location of [{}, thread]) {
      for (const [args, services, text] of [
        ["please", serviceNames, withServices],
        ["please", null, usage],
        ["AXL-51", null, usage],
      ] as const) {
        assert.deepEqual(await lookup(args, [merged], { ...location, services }), {
          reads: [],
          calls: [{ channel: "C999", ...location, text }],
          errors: [],
        });
      }
    }
  });

  it("reports a failed lookup post in the original thread", async () => {
    const postFailure = new Error("post failed");
    const { calls, errors } = await lookup("AXL-51", [task], { ...thread, postFailure });
    assert.deepEqual(errors, [postFailure]);
    assert.deepEqual(calls, [
      { ...reply(label), ...thread },
      { channel: "C999", ...thread, text: "[error] Failed to load the current task status." },
    ]);
  });

  describe("bare issue mentions", () => {
    interface LookupOptions {
      thread_ts?: string;
      bot_id?: string;
      services?: string[] | null;
      permalinkResponse?: { ok?: boolean; permalink?: unknown } | Error;
      postFailure?: Error;
      readFailure?: Error;
      slackCommandsForService?: Parameters<typeof handleAppMention>[5];
    }

    function mentionLookup(args: string, tasks: Task[], options?: LookupOptions) {
      return mention(`<@UBOT> status ${args}`, tasks, options);
    }

    async function mention(text: string, tasks: Task[], options: LookupOptions = {}) {
      const calls: unknown[] = [];
      const errors: unknown[] = [];
      const reads: string[] = [];
      const services = options.services === undefined ? serviceNames : options.services;
      const startedAt = new Date(2026, 11, 23, 9, 5);
      let postFailure = options.postFailure;
      const chat = {
        async getPermalink(request: { channel: string; message_ts: string }) {
          calls.push(request);
          if (options.permalinkResponse instanceof Error) throw options.permalinkResponse;
          if (options.permalinkResponse) return options.permalinkResponse;
          const ts = request.message_ts.replace(".", "");
          return { permalink: `https://slack.example/archives/${request.channel}/p${ts}` };
        },
        async postMessage(message: unknown) {
          calls.push(message);
          if (postFailure) {
            const error = postFailure;
            postFailure = undefined;
            throw error;
          }
        },
      };
      await handleAppMention(
        {
          event: {
            channel: "C999",
            ts: "30.000",
            user: "U123",
            thread_ts: options.thread_ts,
            bot_id: options.bot_id,
            text,
          },
          client: { chat } as never,
          logger: { error: (error) => errors.push(error) },
        },
        {
          getTaskBySlackThread(channel: string, threadTs: string) {
            return tasks.find(
              (item) => item.parentChannelId === channel && item.parentMessageTs === threadTs,
            );
          },
          getTask(id: string) {
            reads.push(id);
            if (options.readFailure) throw options.readFailure;
            return tasks.find((item) => item.id === id);
          },
          getTasksForLinearSync() {
            reads.push("summary");
            return tasks;
          },
        } as WatcherStore,
        "UBOT",
        undefined,
        services ? { serviceNames: services, startedAt } : undefined,
        options.slackCommandsForService,
      );
      return { calls, errors, reads };
    }

    it("posts Done details once at the root with escaped text and status links", async () => {
      const done = {
        ...merged,
        statusChangedAt: undefined,
        title: "Fix <a> & b",
        status: "Done",
      };
      const text =
        "• [axiom-self] AXL-51: Fix &lt;a&gt; &amp; b\n  状態: Done\n" +
        `  <https://slack.example/archives/CSELF/p51000|Slack> | ${links}`;
      assert.deepEqual(await mention("<@UBOT> AXL-51", [done]), {
        reads: ["axiom-self:AXL-51", "axiom-lab:AXL-51"],
        calls: [parent, reply(text)],
        errors: [],
      });
    });

    it("preserves digits and combines copies in service order in the original thread", async () => {
      const issueIdentifier = "A2B-00081";
      const tasks = ["axiom-lab", "other", "axiom-self"].map((serviceName) => ({
        ...task,
        serviceName,
        issueIdentifier,
        id: `${serviceName}:${issueIdentifier}`,
      }));
      const text = [
        "• [axiom-self] A2B-00081: Status lookup\n  状態: GitLab Merged",
        "• [axiom-lab] A2B-00081: Status lookup\n  状態: GitLab Merged",
      ].join("\n");
      assert.deepEqual(await mention("<@U123> <@UBOT> \t a2B-00081 \n", tasks, thread), {
        reads: ["axiom-self:A2B-00081", "axiom-lab:A2B-00081"],
        calls: [{ ...reply(text), ...thread }],
        errors: [],
      });
    });

    it("reports an untracked issue where asked even with a lowercase service match", async () => {
      for (const location of [{}, thread]) {
        const options = { ...location, services: ["a-0"] };
        assert.deepEqual(await mention("<@UBOT> a-0", [], options), {
          reads: ["a-0:A-0"],
          calls: [{ channel: "C999", ...location, text: "[error] No tracked task for A-0." }],
          errors: [],
        });
      }
    });

    it("ignores invalid original tokens, extra arguments and ineligible mentions", async () => {
      const ignored = { calls: [], reads: [], errors: [] };
      for (const token of [
        "1A-1",
        "A_1",
        "A-",
        "-1",
        "A-1B",
        "A-1-2",
        "A-１",
        "K-1",
        "ı-1",
        "ß-1",
        "AXL-51 now",
        "AXL-51\nAXL-52",
      ]) {
        assert.deepEqual(await mention(`<@UBOT> ${token}`, [task]), ignored, token);
      }
      assert.deepEqual(await mention("<@OTHER> AXL-51", [task]), ignored);
      assert.deepEqual(await mention("<@UBOT> AXL-51", [task], { bot_id: "B1" }), ignored);
      assert.deepEqual(await mention("<@UBOT> AXL-51", [task], { services: null }), ignored);
      const options = { ...thread, services: ["axiom-self", "AXL-51"] };
      assert.deepEqual(await mention("<@UBOT> aXl-51", [task], options), ignored);
    });

    it("gives the thread's service command priority only for a matching name", async () => {
      const tracked = { ...task, parentChannelId: "C999", parentMessageTs: thread.thread_ts };
      const options: LookupOptions = {
        ...thread,
        slackCommandsForService: (name) =>
          name === task.serviceName ? [{ command: "axl-51", run: () => "Custom reply" }] : [],
      };
      assert.deepEqual(await mention("<@UBOT> Axl-51", [tracked], options), {
        reads: [],
        calls: [{ channel: "C999", ...thread, text: "Custom reply" }],
        errors: [],
      });
      assert.deepEqual(
        await mention("<@UBOT> AXL-81", [tracked], options),
        await mentionLookup("AXL-81", [tracked], options),
      );
    });

    it("logs read and post failures and uses the status error reply", async () => {
      const failure = new Error("lookup failed");
      for (const options of [{ readFailure: failure }, { ...thread, postFailure: failure }]) {
        const result = await mention("<@UBOT> AXL-51", [task], options);
        assert.deepEqual(result, await mentionLookup("AXL-51", [task], options));
        assert.equal(result.errors[0], failure);
      }
    });
  });
});

describe("Slack help issue examples", () => {
  const event = { channel: "C999", ts: "20.000", text: "<@UBOT> help" };
  const store = new Proxy({} as WatcherStore, {
    get: (_, key) => assert.fail(`Unexpected store access: ${String(key)}`),
  });
  const logger = { error: (error: unknown) => assert.fail(String(error)) };

  async function requestHelp(name: string, serviceNames?: string[], thread_ts?: string) {
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const client = fakeClient(calls, { UBOT: name });
    await handleAppMention(
      { event: { ...event, thread_ts }, client, logger },
      store,
      "UBOT",
      undefined,
      serviceNames && { serviceNames, startedAt: new Date(0) },
    );

    assert.deepEqual(calls[0], { method: "usersInfo", args: { user: "UBOT" } });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].method, "postMessage");
    const text = String(calls[1].args.text);
    assert.deepEqual(calls[1].args, {
      channel: event.channel,
      ...(thread_ts === undefined ? {} : { thread_ts }),
      text,
      blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
    });
    return text;
  }

  it("keeps the original help when no services are configured", async () => {
    assert.equal(await requestHelp("Bot", []), await requestHelp("Bot"));
  });

  for (const { name, prefix, services, thread } of [
    { name: "A`B \t  Bot", prefix: "@A'B Bot", services: ["axiom-self"], thread: "10.000" },
    { name: "", prefix: "@UBOT", services: ["axiom-self", "axiom-lab"], thread: undefined },
  ]) {
    it(`inserts both examples once before assign for ${prefix}`, async () => {
      const lines = (await requestHelp(name)).split("\n");
      const assign = lines.indexOf(`• \`${prefix} assign @user-or-group|username|me\``);
      assert.equal(lines[assign - 2], `• \`${prefix} status <issue>\``);
      lines.splice(
        assign,
        0,
        `• \`${prefix} AXL-51\``,
        "  Look up one issue without typing status.",
        `• \`${prefix} status AXL-51 AXL-52\``,
        "  Compare 2 or 3 issue IDs separated by spaces.",
      );
      assert.equal(await requestHelp(name, services, thread), lines.join("\n"));
    });
  }

  it("ignores help arguments even with a configured service", async () => {
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const client = fakeClient(calls, { UBOT: "Bot" });
    await handleAppMention(
      { event: { ...event, text: "<@UBOT> help AXL-51" }, client, logger },
      store,
      "UBOT",
      undefined,
      { serviceNames: ["axiom-self"], startedAt: new Date(0) },
    );
    assert.deepEqual(calls, []);
  });
});
