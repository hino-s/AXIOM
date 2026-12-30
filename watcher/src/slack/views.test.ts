import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { TASK_STATUS_ACTION_ID, taskIdFromBlockId } from "./interactions.ts";
import { buildStatusCard } from "./status-timeline.ts";
import { buildInReviewReminder, type InReviewReminderEntry } from "./views/in-review-reminder.ts";
import {
  buildRelatedIssuesMessage,
  buildRelatedIssuesMessageBlocks,
  buildStatusChangedMessage,
  buildStatusSummary,
  buildStatusSummaryBlocks,
  buildTaskCard,
  buildThreadMessage,
  buildThreadMessageBlocks,
  dashboardProofUrl,
  formatMergeRequestField,
  formatParentPullRequestField,
  replaceTaskCardAssignees,
  STATUS_SUMMARY_STATUSES,
  type MergeRequestFact,
  type SectionBlock,
  type TaskCard,
  type VerificationFact,
} from "./views.ts";

describe("In Review reminder", () => {
  const heading = "*Tasks in In Review for 3+ days*";

  function entry(
    issueIdentifier: string,
    title: string,
    assignees = ["<@U123>"],
  ): InReviewReminderEntry {
    return { issueIdentifier, title, assignees };
  }

  function reminder(entries: InReviewReminderEntry[]) {
    return buildInReviewReminder(entries, "In Review", 3).split("\n");
  }

  it("orders tasks numerically without changing the input", () => {
    const entries = [
      entry("ENG-10", "Ten"),
      entry("ENG-9", "Nine"),
      entry("ENG-100", "Hundred"),
      entry("ENG-2", "Two"),
    ];
    const original = structuredClone(entries);
    assert.deepEqual(reminder(entries), [
      heading,
      "• <@U123>",
      "  ◦ ENG-2: Two",
      "  ◦ ENG-9: Nine",
      "  ◦ ENG-10: Ten",
      "  ◦ ENG-100: Hundred",
    ]);
    assert.deepEqual(entries, original);
  });

  it("orders tasks by key before number", () => {
    assert.deepEqual(
      reminder([entry("OPS-3", "Ops"), entry("ENG-12", "Twelve"), entry("ENG-3", "Three")]),
      [heading, "• <@U123>", "  ◦ ENG-3: Three", "  ◦ ENG-12: Twelve", "  ◦ OPS-3: Ops"],
    );
  });

  it("puts Unassigned last even when it has the lowest issue number", () => {
    const entries = [entry("ENG-1", "Nobody", []), entry("ENG-2", "Someone")];
    assert.deepEqual(reminder(entries), [
      heading,
      "• <@U123>",
      "  ◦ ENG-2: Someone",
      "• Unassigned",
      "  ◦ ENG-1: Nobody",
    ]);
  });

  it("orders groups by their first sorted task", () => {
    const entries = [entry("ENG-10", "Ten", ["<@U456>"]), entry("ENG-2", "Two")];
    assert.deepEqual(reminder(entries), [
      heading,
      "• <@U123>",
      "  ◦ ENG-2: Two",
      "• <@U456>",
      "  ◦ ENG-10: Ten",
    ]);
  });

  it("lists a shared task under each assignee in mention order", () => {
    const shared = entry("ENG-5", "Shared", ["<@U456>", "<!subteam^S123>"]);
    const own = entry("ENG-1", "Own", ["<@U789>"]);
    assert.deepEqual(reminder([shared, own]), [
      heading,
      "• <@U789>",
      "  ◦ ENG-1: Own",
      "• <@U456>",
      "  ◦ ENG-5: Shared",
      "• <!subteam^S123>",
      "  ◦ ENG-5: Shared",
    ]);
  });

  it("preserves the escaped heading and linked and plain labels", () => {
    const threadLink = "https://example.slack.com/archives/C123/p12000";
    const linked = { ...entry("ENG-12", "Fix | <a> & b"), threadLink };
    assert.equal(
      buildInReviewReminder([linked, entry("ENG-3", "Plain <x>")], "QA <Review>", 5),
      [
        "*Tasks in QA &lt;Review&gt; for 5+ days*",
        "• <@U123>",
        "  ◦ ENG-3: Plain &lt;x&gt;",
        `  ◦ <${threadLink}|ENG-12: Fix ｜ &lt;a&gt; &amp; b>`,
      ].join("\n"),
    );
  });

  it("keeps input order for duplicate identifiers and equal numeric suffixes", () => {
    const entries = [
      entry("ENG-5", "From service-b"),
      entry("ENG-2", "Two"),
      entry("ENG-5", "From service-a"),
      entry("ENG-005", "Padded"),
    ];
    assert.deepEqual(reminder(entries), [
      heading,
      "• <@U123>",
      "  ◦ ENG-2: Two",
      "  ◦ ENG-5: From service-b",
      "  ◦ ENG-5: From service-a",
      "  ◦ ENG-005: Padded",
    ]);
  });

  it("compares large numbers exactly and sorts malformed identifiers last by code unit", () => {
    const entries = [
      entry("abc", "Lowercase"),
      entry("ENG-API-9007199254740993", "Larger"),
      entry("-1", "Missing key"),
      entry("ENG-API-9007199254740992", "Smaller"),
      entry("Z-", "Missing number"),
      entry("A\nB-0", "Multiline"),
    ];
    assert.equal(
      buildInReviewReminder(entries, "In Review", 3),
      [
        heading,
        "• <@U123>",
        "  ◦ A\nB-0: Multiline",
        "  ◦ ENG-API-9007199254740992: Smaller",
        "  ◦ ENG-API-9007199254740993: Larger",
        "  ◦ -1: Missing key",
        "  ◦ Z-: Missing number",
        "  ◦ abc: Lowercase",
      ].join("\n"),
    );
  });

  it("omits empty groups and sorts unassigned tasks with plain pipes intact", () => {
    assert.deepEqual(reminder([]), [heading]);
    const entries = [entry("a-1", "A | B", []), entry("Z-2", "Z", [])];
    assert.deepEqual(reminder(entries), [heading, "• Unassigned", "  ◦ Z-2: Z", "  ◦ a-1: A | B"]);
  });
});

describe("Task card update labels", () => {
  const task = {
    id: "service-a:ENG-85",
    serviceName: "service-a",
    issueIdentifier: "ENG-85",
    title: "Update the card",
    status: "In Progress",
    linearStateType: "started",
    updatedAt: "2026-07-28T00:00:00.000Z",
  };
  const updated = {
    type: "updated",
    service: task.serviceName,
    issueIdentifier: task.issueIdentifier,
    state: "In Progress",
    resolvedState: "Done",
    resolvedStateType: "completed",
  } as const;

  for (const status of ["GitLab Merged", "Canceled"]) {
    const target = { ...task, status };
    const eventField = { type: "mrkdwn", text: `*Event*\nUpdated (${status})` };

    it(`shows ${status} alone on a non-interactive update without status options`, () => {
      const options = { interactive: false };
      const baseline = buildTaskCard(target, [], undefined, [], options);
      assert.equal(baseline.blocks.length, 1);
      assert.deepEqual(buildTaskCard(target, [], updated, [], options), {
        ...baseline,
        blocks: [...baseline.blocks, { type: "section", text: eventField }],
      });
    });

    it(`shows ${status} before assignees and preserves the rest of the card`, () => {
      const assignees = ["<@U123>"];
      const baseline = buildTaskCard(target, [status], undefined, assignees);
      assert.deepEqual(buildTaskCard(target, [status], updated, assignees), {
        ...baseline,
        blocks: [
          ...baseline.blocks.slice(0, 2),
          {
            type: "section",
            fields: [eventField, { type: "mrkdwn", text: "*Assignees*\n@U123" }],
          },
        ],
      });
    });

    it(`keeps Started and connection updates unchanged for ${status}`, () => {
      const started = buildTaskCard(target, [], { ...updated, type: "started" });
      assert.deepEqual(started.blocks.slice(2), [
        { type: "section", text: { type: "mrkdwn", text: "*Event*\nStarted" } },
      ]);
      const connection = buildTaskCard({ ...target, issueIdentifier: "watcher:a" }, [], updated);
      assert.deepEqual(connection.blocks.slice(1), [
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: `*Status*\n${status}` },
            { type: "mrkdwn", text: "*Event*\nUpdated" },
          ],
        },
      ]);
    });
  }

  it("ignores event states and requires an exact task status match", () => {
    const event = { ...updated, state: "GitLab Merged", resolvedState: "Canceled" };
    for (const status of ["Done", " GitLab Merged", "Canceled ", "gitlab merged", "canceled"]) {
      const card = buildTaskCard({ ...task, status }, [status], event);
      assert.deepEqual(card.blocks.slice(2), [
        { type: "section", text: { type: "mrkdwn", text: "*Event*\nUpdated" } },
      ]);
    }
  });
});

it("posts one sorted reminder for stale tasks in the store", async () => {
  const { sendInReviewReminder } = await import("../watcher/in-review-reminder.ts");
  const support = await import("../watcher/runner.test-support.ts");
  await support.withStore(async (store) => {
    store.syncDefinitions([{ name: "service-a", url: "", linearTeam: "team" }], {
      team: support.linearTeams(["In Review"])["workspace-a-eng"],
    });
    const enteredReview = new Date("2026-08-26T00:00:00Z");
    for (const number of [3, 10, 9]) {
      const issueIdentifier = `ENG-${number}`;
      const task = store.upsertTaskFromEvent(
        {
          type: "started",
          service: "service-a",
          issueIdentifier,
          issueTitle: `Review ${issueIdentifier}`,
          issueUrl: `https://linear.app/acme/issue/${issueIdentifier}`,
          resolvedState: "In Review",
        },
        enteredReview,
      );
      store.addEvent({
        taskId: task.id,
        type: "status_timeline",
        fromStatus: "In Progress",
        toStatus: "In Review",
        createdAt: enteredReview,
      });
      if (number !== 3) store.assignTask(task.id, "U123");
      store.setParentMessage(task.id, "C123", `${number}.000`, "summary");
    }

    const calls: Array<Record<string, unknown>> = [];
    await sendInReviewReminder({
      store,
      slackClient: support.fakeSlackClient(calls),
      channelId: "C123",
      config: { status: "In Review", afterDays: 3, postAt: "09:00", timeZone: "Asia/Tokyo" },
      now: new Date("2026-08-31T00:00:00Z"),
    });

    const posts = calls.filter(({ method }) => method === "postMessage");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].unfurl_links, false);
    assert.equal(posts[0].unfurl_media, false);
    assert.equal(
      posts[0].text,
      [
        "*Tasks in In Review for 3+ days*",
        "• <@U123>",
        "  ◦ <https://example.slack.com/archives/C123/p9000|ENG-9: Review ENG-9>",
        "  ◦ <https://example.slack.com/archives/C123/p10000|ENG-10: Review ENG-10>",
        "• Unassigned",
        "  ◦ <https://example.slack.com/archives/C123/p3000|ENG-3: Review ENG-3>",
      ].join("\n"),
    );
  });
});

describe("Next task", () => {
  const deploy = {
    identifier: "ENG-67",
    title: "Deploy | verify",
    url: "https://linear.app/acme/issue/ENG-67/deploy",
  };
  const verify = {
    identifier: "ENG-68",
    title: "Verify production",
    url: "https://linear.app/acme/issue/ENG-68/verify",
  };

  it("replaces every pipe in link labels and preserves the fallback separators", () => {
    assert.equal(
      buildRelatedIssuesMessage([{ ...deploy, title: "A | B|C" }, verify]),
      `Next task | <${deploy.url}|ENG-67: A ｜ B｜C> | <${verify.url}|ENG-68: Verify production>`,
    );
    assert.equal(
      buildRelatedIssuesMessageBlocks([deploy])[1].text?.text,
      `<${deploy.url}|ENG-67: Deploy ｜ verify>`,
    );
  });

  it("escapes Slack markup once in both versions of the link", () => {
    const issues = [{ ...deploy, title: "Fix | <@U999> & >" }];
    const link = `<${deploy.url}|ENG-67: Fix ｜ &lt;@U999&gt; &amp; &gt;>`;
    assert.equal(buildRelatedIssuesMessage(issues), `Next task | ${link}`);
    assert.equal(buildRelatedIssuesMessageBlocks(issues)[1].text?.text, link);
  });

  it("preserves pipes in unlinked issues alongside escaped links", () => {
    const issues = [
      { ...deploy, title: "A | B" },
      { identifier: "ENG-69", title: "C | D & <E>", url: null },
    ];
    const link = `<${deploy.url}|ENG-67: A ｜ B>`;
    const plain = "ENG-69: C | D &amp; &lt;E&gt;";
    assert.deepEqual(
      buildRelatedIssuesMessageBlocks(issues).map((block) => block.text?.text),
      ["*Next task*", link, plain],
    );
    assert.equal(buildRelatedIssuesMessage(issues), `Next task | ${link} | ${plain}`);
  });

  it("posts the escaped links once in the task closed thread", async () => {
    const { publishWatcherEvent } = await import("./app.ts");
    const { fakeClient, withStore } = await import("./app.test-support.ts");
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);
      const issue = {
        service: "service-a",
        issueIdentifier: "ENG-66",
        issueTitle: "Merge the change",
        issueUrl: "https://linear.app/acme/issue/ENG-66/merge",
      };
      await publishWatcherEvent(client, store, "C123", {
        ...issue,
        type: "started",
        resolvedState: "In Progress",
        resolvedStateType: "started",
      });
      await publishWatcherEvent(client, store, "C123", {
        ...issue,
        type: "updated",
        resolvedState: "Done",
        resolvedStateType: "completed",
        relatedIssues: [deploy, verify],
      });

      const posts = calls.filter(({ method }) => method === "postMessage");
      const closed = posts.findIndex(({ args }) => String(args.text).startsWith("Task closed"));
      const replies = posts.filter(({ args }) => String(args.text).startsWith("Next task"));
      assert.ok(closed >= 0);
      assert.equal(replies.length, 1);
      const { args } = replies[0];
      assert.equal(args.channel, "C123");
      assert.equal(args.thread_ts, `${closed + 1}.000`);
      const link = `<${deploy.url}|ENG-67: Deploy ｜ verify>`;
      assert.equal(args.text, `Next task | ${link} | <${verify.url}|ENG-68: Verify production>`);
      assert.equal((args.blocks as SectionBlock[])[1].text?.text, link);
    });
  });
});

describe("dashboardProofUrl", () => {
  it("preserves the host, port and path and removes all trailing slashes", () => {
    assert.equal(
      dashboardProofUrl("http://192.168.200.48:8090/", "AXL-39"),
      "http://192.168.200.48:8090/#ev-AXL-39",
    );
    assert.equal(
      dashboardProofUrl("https://h/team//dashboard///", "ENG2-105"),
      "https://h/team//dashboard/#ev-ENG2-105",
    );
    assert.equal(dashboardProofUrl("http://h", "A-1"), "http://h/#ev-A-1");
  });

  it("requires an HTTP(S) host and rejects unsafe characters, queries and fragments", () => {
    for (const base of [undefined, "", "h", "ftp://h", "HTTPS://h", "http://", "https:///path"]) {
      assert.equal(dashboardProofUrl(base, "AXL-39"), undefined, base);
    }
    for (const char of [" ", "\t", "\n", "<", ">", "|", "#", "?"]) {
      const base = `https://h/path${char}x/`;
      assert.equal(dashboardProofUrl(base, "AXL-39"), undefined, base);
    }
  });

  it("requires an uppercase issue key and a positive number without leading zeros", () => {
    for (const id of [
      "",
      "1A-1",
      "axl-9",
      "Ax-1",
      "A_B-1",
      "A-0",
      "A-09",
      "A-",
      "A--1",
      "A-1.5",
      " A-1",
      "A-1\n",
    ]) {
      assert.equal(dashboardProofUrl("https://h", id), undefined, id);
    }
  });
});

describe("formatMergeRequestField", () => {
  const head = "0123456789abcdef0123456789abcdef01234567";
  const invalidHeads = [
    "",
    head.slice(1),
    head + "0",
    head.toUpperCase(),
    head + "\n",
    "g".repeat(40),
  ];
  const url = "https://gitlab.example/root/p/-/merge_requests/3";
  const verification: VerificationFact = {
    passed: true,
    head: "56c06d2f2bdd0824524030c4e5a21cbd37d49df5",
    attempt: 2,
  };

  it("shows the MR number followed by the short head and link when supplied", () => {
    assert.equal(formatMergeRequestField({ iid: 1 }), "*MR !1*");
    assert.equal(
      formatMergeRequestField({ iid: 3, head, url }),
      `*MR !3*\nhead \`0123456789ab\`\n<${url}|Open merge request>`,
    );
  });

  it("shows the confirmed revision after the last detail and before both links", () => {
    const mergedHead = "a08b9f66b3e4e47a6a1e6796515871594197f6f4";
    const merge = "マージ: 確認済み（`a08b9f66b3e4`）";
    const mr: MergeRequestFact = { iid: 3, mergedHead };
    const title = "*MR !3*\nhead `0123456789ab`";
    assert.equal(formatMergeRequestField(mr), `*MR !3*\n${merge}`);
    assert.equal(formatMergeRequestField({ ...mr, head }), `${title}\n${merge}`);
    assert.equal(
      formatMergeRequestField({ ...mr, verification }),
      `*MR !3*\n検証: 合格（2 回目、\`56c06d2f2bdd\`）\n${merge}`,
    );

    const proofUrl = "https://h/#ev-AXL-9";
    const failed = { ...verification, passed: false, reason: "timeout" };
    const details = { ...mr, head, verification: failed, url, proofUrl };
    const prefix = `${title}\n検証: 不合格（2 回目、\`56c06d2f2bdd\`）\n理由: timeout`;
    const links = `<${url}|Open merge request>\n<${proofUrl}|完了の証拠>`;
    assert.equal(formatMergeRequestField(details), `${prefix}\n${merge}\n${links}`);
    assert.equal(
      formatMergeRequestField({ ...details, durationMs: 420_000 }),
      `${prefix}\n所要: 7 分\n${merge}\n${links}`,
    );
  });

  it("leaves the MR field unchanged for invalid merged heads", () => {
    const mr = { iid: 3, head, verification, durationMs: 0, url, proofUrl: "https://h" };
    for (const value of [...invalidHeads, " " + head, head + " ", null, 42, [head]]) {
      assert.equal(
        formatMergeRequestField({ ...mr, mergedHead: value as string }),
        formatMergeRequestField(mr),
      );
    }
  });

  it("shows the verdict, attempt and verified revision between the MR head and links", () => {
    const proofUrl = "https://h/#ev-AXL-9";
    assert.equal(
      formatMergeRequestField({ iid: 3, head, verification, url, proofUrl }),
      `*MR !3*\nhead \`0123456789ab\`\n検証: 合格（2 回目、\`56c06d2f2bdd\`）\n<${url}|Open merge request>\n<${proofUrl}|完了の証拠>`,
    );
    assert.equal(
      formatMergeRequestField({ iid: 3, verification: { passed: false, head, attempt: 1 } }),
      "*MR !3*\n検証: 不合格（1 回目、`0123456789ab`）",
    );
    assert.equal(
      formatMergeRequestField({ iid: 3, verification: { passed: true, head } }),
      "*MR !3*\n検証: 合格（`0123456789ab`）",
    );
  });

  it("rounds durations to minutes without requiring a verdict or converting to hours", () => {
    for (const [durationMs, expected] of [
      [0, "1 分未満"],
      [29_999, "1 分未満"],
      [30_000, "1 分"],
      [89_999, "1 分"],
      [90_000, "2 分"],
      [150_000, "3 分"],
      [7_230_000, "121 分"],
      [7_500_000, "125 分"],
    ] as const) {
      const mr: MergeRequestFact = { iid: 3, durationMs };
      assert.equal(formatMergeRequestField(mr), `*MR !3*\n所要: ${expected}`, String(durationMs));
    }
  });

  it("places duration after the head, verdict or reason and before links", () => {
    const proofUrl = "https://h/#ev-AXL-9";
    const mr = { iid: 3, head, durationMs: 720_000, url, proofUrl };
    const links = `<${url}|Open merge request>\n<${proofUrl}|完了の証拠>`;
    const title = "*MR !3*\nhead `0123456789ab`";
    assert.equal(formatMergeRequestField(mr), `${title}\n所要: 12 分\n${links}`);
    assert.equal(
      formatMergeRequestField({ ...mr, verification }),
      `${title}\n検証: 合格（2 回目、\`56c06d2f2bdd\`）\n所要: 12 分\n${links}`,
    );
    const failed = { ...verification, passed: false, reason: "timeout" };
    assert.equal(
      formatMergeRequestField({ ...mr, verification: failed }),
      `${title}\n検証: 不合格（2 回目、\`56c06d2f2bdd\`）\n理由: timeout\n所要: 12 分\n${links}`,
    );
  });

  it("leaves the field unchanged for invalid durations", () => {
    const mr = { iid: 3, head, verification, url };
    for (const value of [-1, NaN, Infinity, -Infinity, "60000", null, true, {}]) {
      assert.equal(
        formatMergeRequestField({ ...mr, durationMs: value as number }),
        formatMergeRequestField(mr),
      );
    }
  });

  it("shows only the first nonblank reason line after a failure and before both links", () => {
    const proofUrl = "https://h/#ev-AXL-9";
    const reason = "\n \t\r\n  `npm test` <failed> & *exit_1* ~again~  \r\nignored";
    const failed = { ...verification, passed: false, reason };
    assert.equal(
      formatMergeRequestField({ iid: 3, head, verification: failed, url, proofUrl }),
      [
        "*MR !3*",
        "head `0123456789ab`",
        "検証: 不合格（2 回目、`56c06d2f2bdd`）",
        "理由: 'npm test' &lt;failed&gt; &amp; ＊exit＿1＊ ～again～",
        `<${url}|Open merge request>`,
        `<${proofUrl}|完了の証拠>`,
      ].join("\n"),
    );
  });

  it("keeps 80 UTF-16 units before escaping and adds an ellipsis only for longer lines", () => {
    for (const [reason, expected] of [
      ["あ".repeat(80), "あ".repeat(80)],
      ["x".repeat(81), "x".repeat(80) + "…"],
      ["😀".repeat(40) + "x", "😀".repeat(40) + "…"],
      ["&".repeat(80), "&amp;".repeat(80)],
      ["&".repeat(81), "&amp;".repeat(80) + "…"],
    ]) {
      assert.equal(
        formatMergeRequestField({ iid: 3, verification: { passed: false, head, reason } }),
        `*MR !3*\n検証: 不合格（\`0123456789ab\`）\n理由: ${expected}`,
      );
    }
  });

  it("omits the reason for a pass or a blank or non-string reason", () => {
    assert.equal(
      formatMergeRequestField({ iid: 3, verification: { ...verification, reason: "old" } }),
      formatMergeRequestField({ iid: 3, verification }),
    );
    for (const reason of ["", " \r\n\t ", null, 42, true, ["error"], {}]) {
      const failed = { passed: false, head, reason } as VerificationFact;
      assert.equal(
        formatMergeRequestField({ iid: 3, verification: failed }),
        "*MR !3*\n検証: 不合格（`0123456789ab`）",
      );
    }
  });

  it("omits the verdict and reason when the verification is invalid", () => {
    const mr = { iid: 3, head, url, proofUrl: "https://h/#ev-AXL-9" };
    const invalidAttempts = [0, -1, 1.5, NaN, Infinity, "2", null];
    const invalid = [
      { passed: "false", head },
      { passed: 1, head },
      { head },
      { passed: true },
      { passed: true, head: null },
      ...invalidHeads.map((head) => ({ passed: true, head })),
      ...invalidAttempts.map((attempt) => ({ passed: true, head, attempt })),
      { passed: false, head: head.toUpperCase(), reason: "invalid head" },
      { passed: false, head, attempt: 0, reason: "invalid attempt" },
      { passed: 0, head, reason: "invalid verdict" },
    ];
    for (const value of invalid) {
      assert.equal(
        formatMergeRequestField({ ...mr, verification: value as VerificationFact }),
        formatMergeRequestField(mr),
      );
    }
  });

  it("places the proof link last with or without a head and MR link", () => {
    assert.equal(
      formatMergeRequestField({ iid: 5, proofUrl: "http://h:8090/#ev-AXL-9" }),
      "*MR !5*\n<http://h:8090/#ev-AXL-9|完了の証拠>",
    );
    const proofUrl = "https://h/path?x=1#ev-AXL-9";
    assert.equal(
      formatMergeRequestField({ iid: 3, head, url, proofUrl }),
      `*MR !3*\nhead \`0123456789ab\`\n<${url}|Open merge request>\n<${proofUrl}|完了の証拠>`,
    );
  });

  it("checks only the HTTP(S) prefix and Slack delimiters for a supplied proof link", () => {
    assert.equal(
      formatMergeRequestField({ iid: 1, url: "http://", proofUrl: "https://" }),
      "*MR !1*\n<https://|完了の証拠>",
    );
  });

  it("omits invalid heads and keeps the HTTP link", () => {
    const http = "http://localhost:8929/p/-/merge_requests/3";
    for (const invalid of invalidHeads) {
      assert.equal(
        formatMergeRequestField({ iid: 3, head: invalid, url: http }),
        `*MR !3*\n<${http}|Open merge request>`,
      );
    }
  });

  it("omits non-HTTP links, whitespace and Slack delimiters while keeping the head", () => {
    const unsafe = [" ", "\t", "\n", "<", ">", "|label"].map((suffix) => url + suffix);
    for (const invalid of ["", "ftp://gitlab.example", "prefix" + url, ...unsafe]) {
      assert.equal(
        formatMergeRequestField({ iid: 3, head, url: invalid }),
        "*MR !3*\nhead `0123456789ab`",
      );
      assert.equal(
        formatMergeRequestField({ iid: 3, head, url, proofUrl: invalid }),
        `*MR !3*\nhead \`0123456789ab\`\n<${url}|Open merge request>`,
      );
    }
  });

  it("rejects any iid that is not a positive integer", () => {
    for (const iid of [0, -1, 1.5, NaN, Infinity]) {
      assert.throws(() => formatMergeRequestField({ iid }), RangeError);
      assert.throws(() => formatMergeRequestField({ iid, verification }), RangeError);
      assert.throws(() => formatMergeRequestField({ iid, durationMs: 0 }), RangeError);
      assert.throws(() => formatMergeRequestField({ iid, mergedHead: head }), RangeError);
      assert.throws(() => formatMergeRequestField({ iid, proofUrl: "https://h" }), RangeError);
    }
  });
});

describe("Slack rendering", () => {
  const task = {
    id: "service-a:ENG-62",
    serviceName: "service-a",
    issueIdentifier: "ENG-62",
    title: "Build the Slack control plane",
    status: "In Progress",
    updatedAt: "2026-07-28T00:00:00.000Z",
  };

  it("renders one accessible task card with metadata and a service-specific status select", () => {
    const card = buildTaskCard(task, ["Todo", "In Progress", "QA", "Done"], {
      type: "started",
      service: "service-a",
      issueIdentifier: "ENG-62",
      issueUrl: "https://linear.app/acme/issue/ENG-62/example",
      state: "In Progress",
      activity: "Running tests",
      turnCount: 1,
      tokens: { total: 74_400 },
      pullRequest: {
        url: "https://github.com/acme/example/pull/42",
        number: 42,
        title: "Improve the Slack card",
      },
    });
    const actions = card.blocks.find((block) => block.type === "actions") as {
      block_id: string;
      elements: Array<{
        type: string;
        action_id: string;
        options?: Array<{ value: string }>;
        initial_option?: { value: string };
      }>;
    };

    assert.equal(card.text, "[service-a] Build the Slack control plane");
    assert.equal(
      (card.blocks[0].text as { text: string }).text,
      "*<https://linear.app/acme/issue/ENG-62/example|[service-a] ENG-62: Build the Slack control plane>*",
    );
    assert.deepEqual(
      card.blocks.map(({ type }) => type),
      ["section", "actions", "section", "section"],
    );
    const overview = card.blocks.filter(
      (block) => block.type === "section" && "fields" in block,
    ) as Array<{ fields: Array<{ text: string }> }>;
    assert.deepEqual(overview, []);
    assert.deepEqual(card.blocks[2], {
      type: "section",
      text: { type: "mrkdwn", text: "*Event*\nStarted" },
    });
    assert.deepEqual(card.blocks[3], {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*PR#42*\n<https://github.com/acme/example/pull/42|Improve the Slack card>",
      },
    });
    assert.doesNotMatch(JSON.stringify(card.blocks), /Turns:|Tokens:/);
    assert.equal(actions.elements.length, 1);
    assert.equal(card.metadata.event_payload.task_id, task.id);
    assert.equal(
      new Set(card.blocks.map((block) => block.block_id).filter(Boolean)).size,
      card.blocks.filter((block) => block.block_id).length,
    );
    assert.equal(actions.elements[0].action_id, TASK_STATUS_ACTION_ID);
    assert.deepEqual(
      actions.elements[0].options?.map(({ value }) => value),
      ["Todo", "In Progress", "QA", "Done"],
    );
    assert.equal(actions.elements[0].initial_option?.value, "In Progress");
    assert.equal(taskIdFromBlockId(actions.block_id), task.id);

    const updatedCard = buildTaskCard({ ...task, status: "In Review" }, [
      "Todo",
      "In Progress",
      "In Review",
      "Done",
    ]);
    const updatedActions = updatedCard.blocks.find((block) => block.type === "actions") as {
      block_id: string;
    };
    assert.notEqual(updatedActions.block_id, actions.block_id);
    assert.equal(taskIdFromBlockId(updatedActions.block_id), task.id);
  });

  it("escapes the fallback and linked title once and keeps status options plain", () => {
    const linkUrl = "https://linear.app/acme/issue/ENG-62/example";
    const title = "Fix <!channel> & <script> handling";
    const status = "Q&A <Ops>";
    const statuses = ["Todo", status, "Done"];
    const card = buildTaskCard({ ...task, title, linkUrl, status }, statuses);

    assert.equal(card.text, "[service-a] Fix &lt;!channel&gt; &amp; &lt;script&gt; handling");
    assert.deepEqual(card.blocks[0].text, {
      type: "mrkdwn",
      text: `*<${linkUrl}|[service-a] ENG-62: Fix &lt;!channel&gt; &amp; &lt;script&gt; handling>*`,
    });
    const [select] = card.blocks[1].elements as Array<Record<string, unknown>>;
    const options = statuses.map((value) => ({ text: { type: "plain_text", text: value }, value }));
    assert.deepEqual(select.options, options);
    assert.deepEqual(select.initial_option, options[1]);
  });

  it("escapes the title prefix and service name in the fallback", () => {
    const card = buildTaskCard(
      { ...task, serviceName: "ops<&>", title: "Plain title" },
      [],
      undefined,
      [],
      { titlePrefix: "<Replay>" },
    );

    assert.equal(card.text, "&lt;Replay&gt; [ops&lt;&amp;&gt;] Plain title");
  });

  it("converts assignee mentions before escaping the fallback", () => {
    const card = buildTaskCard({ ...task, title: "A < B" }, [], undefined, [
      "<@UHIROPPY>",
      "@Tom & Jerry",
      "<!subteam^SXXXXXXXX>",
    ]);

    assert.equal(
      card.text,
      "[service-a] A &lt; B. Assigned to @UHIROPPY @Tom &amp; Jerry @SXXXXXXXX",
    );
  });

  describe("Slack link labels", () => {
    const issueUrl = "https://linear.app/acme/issue/ENG-65/example";
    const prUrl = "https://github.com/acme/example/pull/42";
    const issue = {
      ...task,
      id: "service-a:ENG-65",
      issueIdentifier: "ENG-65",
      title: "Merge | <deploy> & _verify_",
    };

    function heading(card: TaskCard) {
      assert.equal(card.blocks[0].type, "section");
      return (card.blocks[0] as SectionBlock).text?.text;
    }

    function prFields(blocks: TaskCard["blocks"] | ReturnType<typeof buildStatusCard>) {
      return blocks
        .filter((block): block is SectionBlock => block.type === "section")
        .flatMap((block) => [block.text, ...(block.fields ?? [])])
        .map((field) => field?.text)
        .filter((text) => text?.startsWith("*PR"));
    }

    it("distinguishes same-title tasks in headings while preserving notification text", () => {
      const title = "文章を指定幅で折り返す wrapText を実装する";
      const service = "axiom-lab";
      for (const issueIdentifier of ["AXL-24", "AXL-25", "AXL-26"]) {
        const url = `https://linear.app/hino-s/issue/${issueIdentifier}/wraptext`;
        const event =
          issueIdentifier === "AXL-26"
            ? { type: "updated" as const, service, issueIdentifier, issueUrl: url }
            : undefined;
        const linked = {
          ...task,
          id: `${service}:${issueIdentifier}`,
          serviceName: service,
          issueIdentifier,
          title,
          linkUrl: event ? `${url}?old=1` : url,
        };
        const card = buildTaskCard(linked, [], event);
        assert.deepEqual(card.blocks[0], {
          type: "section",
          block_id: `task_summary:axiom-lab%3A${issueIdentifier}`,
          text: {
            type: "mrkdwn",
            text: `*<${url}|[axiom-lab] ${issueIdentifier}: ${title}>*`,
          },
        });
        assert.equal(card.text, `[axiom-lab] ${title}`);
        const assigned = buildTaskCard(linked, [], event, ["@Example User"]);
        assert.equal(assigned.text, `[axiom-lab] ${title}. Assigned to @Example User`);
      }
    });

    it("escapes the issue identifier according to whether the heading is linked", () => {
      const special = { ...task, issueIdentifier: "Q&A|<7>", title: "T" };
      const linked = buildTaskCard({ ...special, linkUrl: issueUrl }, []);
      assert.equal(heading(linked), `*<${issueUrl}|[service-a] Q&amp;A｜&lt;7&gt;: T>*`);
      assert.equal(heading(buildTaskCard(special, [])), "*[service-a] Q&amp;A|&lt;7&gt;: T*");
    });

    it("shows the identifier only once when it is also the title", () => {
      const untitled = { ...task, title: task.issueIdentifier };
      const plain = buildTaskCard(untitled, []);
      const linked = buildTaskCard({ ...untitled, linkUrl: issueUrl }, []);
      assert.equal(heading(plain), "*[service-a] ENG-62*");
      assert.equal(heading(linked), `*<${issueUrl}|[service-a] ENG-62>*`);
      assert.equal(plain.text, "[service-a]");
      assert.equal(linked.text, "[service-a]");
    });

    it("omits the identifier for both kinds of Symphony connection cards", () => {
      const normal = { ...issue, title: "Example" };
      assert.equal(heading(buildTaskCard(normal, [])), "*[service-a] ENG-65: Example*");
      for (const connection of [
        { ...normal, issueIdentifier: "watcher:service-a", status: "available" },
        { ...normal, status: "unavailable" },
      ]) {
        const card = buildTaskCard(connection, []);
        assert.equal(heading(card), "*[service-a] Symphony connection*");
        assert.equal(card.text, "[service-a] Symphony connection");
      }
    });

    it("replaces pipes in a linked heading and preserves them in notification text", () => {
      const linked = { ...issue, linkUrl: issueUrl };
      const expected = `*<${issueUrl}|[service-a] ENG-65: Merge ｜ &lt;deploy&gt; &amp; _verify_>*`;
      const card = buildTaskCard(linked, []);
      assert.equal(heading(card), expected);
      assert.equal(card.text, "[service-a] Merge | &lt;deploy&gt; &amp; _verify_");

      const assigned = buildTaskCard(linked, [], undefined, ["@Tom | Jerry"]);
      assert.equal(heading(assigned), expected);
      assert.equal(
        assigned.text,
        "[service-a] Merge | &lt;deploy&gt; &amp; _verify_. Assigned to @Tom | Jerry",
      );
    });

    it("escapes every pipe in the prefix, service and title for an event link", () => {
      const card = buildTaskCard(
        { ...issue, serviceName: "ops|a", title: "A|B|C" },
        [],
        { type: "started", service: "ops|a", issueIdentifier: issue.issueIdentifier, issueUrl },
        [],
        { titlePrefix: "Replay|1" },
      );
      assert.equal(heading(card), `*<${issueUrl}|Replay｜1 [ops｜a] ENG-65: A｜B｜C>*`);
    });

    it("keeps pipes in an unlinked heading while escaping Slack markup", () => {
      const card = buildTaskCard({ ...issue, title: "A | B & <C>" }, []);
      assert.equal(heading(card), "*[service-a] ENG-65: A | B &amp; &lt;C&gt;*");
    });

    it("escapes the PR title once on the task card", () => {
      const card = buildTaskCard(issue, [], {
        type: "updated",
        service: issue.serviceName,
        issueIdentifier: issue.issueIdentifier,
        pullRequest: { url: prUrl, number: 42, title: "Fix | <@U999> & >" },
      });
      const expected = `*PR#42*\n<${prUrl}|Fix ｜ &lt;@U999&gt; &amp; &gt;>`;
      assert.deepEqual(prFields(card.blocks), [expected]);
    });

    it("escapes repeated pipes in the status card PR title", () => {
      const blocks = buildStatusCard({
        events: [
          {
            fromStatus: "Todo",
            toStatus: "In Progress",
            occurredAt: issue.updatedAt,
            source: { type: "automatic", label: "Started" },
          },
        ],
        facts: { pullRequest: { url: prUrl, number: 42, title: "a|b|c & <d>" } },
      });
      assert.deepEqual(prFields(blocks), [`*PR#42*\n<${prUrl}|a｜b｜c &amp; &lt;d&gt;>`]);
    });

    it("trims PR titles and preserves the number and title fallbacks", () => {
      assert.equal(
        formatParentPullRequestField({ url: prUrl, title: "  Fix | deploy  " }),
        `*PR#42*\n<${prUrl}|Fix ｜ deploy>`,
      );
      const url = "https://github.com/acme/example";
      assert.equal(
        formatParentPullRequestField({ url, title: "  " }),
        `*PR*\n<${url}|View pull request>`,
      );
    });
  });

  describe("task card assignees", () => {
    const started = {
      type: "started",
      service: task.serviceName,
      issueIdentifier: task.issueIdentifier,
      state: task.status,
    } as const;
    const label = "*Assignees*\n";

    function assigneesField(card: TaskCard): string {
      const fields = card.blocks
        .filter((block): block is SectionBlock => block.type === "section")
        .flatMap((block) => [block.text, ...(block.fields ?? [])])
        .filter((field) => field?.text.startsWith(label));
      assert.equal(fields.length, 1);
      assert.ok(fields[0]);
      return fields[0].text;
    }

    it("escapes display names in order and escapes the fallback only once", () => {
      const card = buildTaskCard(task, [], undefined, ["@Tom & Jerry", "@R&D <ops>"]);
      assert.equal(assigneesField(card), "*Assignees*\n@Tom &amp; Jerry @R&amp;D &lt;ops&gt;");

      const single = buildTaskCard(task, [], undefined, ["@Tom & Jerry"]);
      assert.equal(assigneesField(single), "*Assignees*\n@Tom &amp; Jerry");
      assert.equal(
        single.text,
        "[service-a] Build the Slack control plane. Assigned to @Tom &amp; Jerry",
      );

      const literal = buildTaskCard(task, [], undefined, ["@Tom &amp; Jerry"]);
      assert.equal(assigneesField(literal), "*Assignees*\n@Tom &amp;amp; Jerry");
    });

    it("converts user and group mentions before escaping the field beside the event", () => {
      const names = ["<@UHIROPPY>", "<!subteam^SXXXXXXXX>", "@A<B"];
      const card = buildTaskCard(task, [], started, names);
      assert.equal(assigneesField(card), "*Assignees*\n@UHIROPPY @SXXXXXXXX @A&lt;B");

      const plain = buildTaskCard(task, [], undefined, ["<@UCREATOR>", "@hiroppy"]);
      assert.equal(assigneesField(plain), "*Assignees*\n@UCREATOR @hiroppy");
    });

    it("renders broadcast and labeled user mentions as literal text", () => {
      const card = buildTaskCard(task, [], undefined, ["<!channel>", "<@UHIROPPY|hiroppy>"]);
      assert.equal(assigneesField(card), "*Assignees*\n&lt;!channel&gt; &lt;@UHIROPPY|hiroppy&gt;");
      assert.doesNotMatch(JSON.stringify(card.blocks), /<!channel>|<@UHIROPPY/);
    });

    it("fits the longest prefix of whole escaped names into 2,000 characters", () => {
      const ids = Array.from({ length: 200 }, (_, index) => String(index).padStart(4, "0"));
      const names = ids.map((id) => `@<&>${id}`);
      const escaped = ids.map((id) => `@&lt;&amp;&gt;${id}`);
      const card = buildTaskCard(task, [], started, names);
      const field = assigneesField(card);
      const shown = field.slice(label.length).split(" ");

      assert.ok(field.length <= 2_000);
      assert.deepEqual(shown, escaped.slice(0, shown.length));
      assert.ok(shown.length < names.length);
      assert.ok(field.length + 1 + escaped[shown.length].length > 2_000);
      const original = buildTaskCard(task, [], started, ["@old"]);
      assert.equal(assigneesField(replaceTaskCardAssignees(original, names)), field);
    });

    it("counts the separator and stops at the first name that would overflow", () => {
      const padding = "x".repeat(2_000 - label.length - " &amp;".length);
      const exact = buildTaskCard(task, [], undefined, [padding, "&"]);
      assert.equal(assigneesField(exact), `${label}${padding} &amp;`);
      const over = replaceTaskCardAssignees(exact, [padding, "&x", "a"]);
      assert.equal(assigneesField(over), label + padding);
    });

    it("inserts, replaces and removes escaped names without changing the rest of the card", () => {
      const card = buildTaskCard(task, ["In Progress"], started);
      const inserted = replaceTaskCardAssignees(card, ["@Tom & Jerry"]);
      assert.equal(assigneesField(inserted), "*Assignees*\n@Tom &amp; Jerry");
      const updated = replaceTaskCardAssignees(inserted, ["<@UHIROPPY>", "@R&D <ops>"]);
      assert.equal(assigneesField(updated), "*Assignees*\n@UHIROPPY @R&amp;D &lt;ops&gt;");
      assert.equal(updated.text, card.text);
      assert.deepEqual(replaceTaskCardAssignees(updated, []), card);
    });
  });

  it("escapes literal entities and preserves pipes and underscores in the fallback", () => {
    const entity = buildTaskCard({ ...task, title: "Tom &amp; Jerry" }, []);
    const merge = buildTaskCard({ ...task, title: "Merge | <deploy> & _verify_" }, []);

    assert.equal(entity.text, "[service-a] Tom &amp;amp; Jerry");
    assert.equal(merge.text, "[service-a] Merge | &lt;deploy&gt; &amp; _verify_");
  });

  it("does not pretend an externally observed status is a configured select option", () => {
    const card = buildTaskCard({ ...task, status: "Awaiting Customer" }, [
      "Todo",
      "In Progress",
      "Done",
    ]);
    const select = (
      card.blocks.find((block) => block.type === "actions") as {
        elements: Array<Record<string, unknown>>;
      }
    ).elements[0];

    assert.equal(select.initial_option, undefined);
    assert.doesNotMatch(card.text, /Awaiting Customer/);
  });

  it("does not render activity", () => {
    const card = buildTaskCard(task, ["In Progress"], {
      type: "updated",
      service: "service-a",
      issueIdentifier: "ENG-62",
      activity: `<unsafe> & ${"x".repeat(200)}`,
    });
    assert.doesNotMatch(JSON.stringify(card.blocks), /Activity|unsafe/);
  });

  it("keeps an error visible while omitting activity", () => {
    const event = {
      type: "blocked" as const,
      service: "service-a",
      issueIdentifier: "ENG-62",
      activity: `Running tests ${"x".repeat(200)}`,
      error: "Test command failed",
    };
    const card = buildTaskCard(task, ["In Progress"], event);
    const blocks = buildThreadMessageBlocks(event);

    assert.doesNotMatch(JSON.stringify(card.blocks), /Running tests/);
    assert.doesNotMatch(JSON.stringify(blocks), /Running tests/);
    assert.match(JSON.stringify(card.blocks), /\*Error\*\\nTest command failed/);
    assert.match(JSON.stringify(blocks), /\*Error\*\\nTest command failed/);
  });

  describe("Codex quota resume time", () => {
    const retry = {
      type: "retrying" as const,
      service: task.serviceName,
      issueIdentifier: task.issueIdentifier,
    };
    const prefix = "codex account quota exhausted (usageLimitExceeded); dispatch paused until ";
    const error = `${prefix}2024-02-29T23:59:59Z`;

    const originalTimeZone = process.env.TZ;
    afterEach(() => {
      if (originalTimeZone === undefined) delete process.env.TZ;
      else process.env.TZ = originalTimeZone;
    });

    it("appends only the local minute and preserves the original error and card", () => {
      process.env.TZ = "Asia/Tokyo";
      const pullRequest = {
        url: "https://github.com/acme/example/pull/42",
        number: 42,
        title: "Improve the Slack card",
      };
      const card = buildTaskCard(task, ["In Progress"], { ...retry, error, pullRequest });
      const original = buildTaskCard(task, ["In Progress"], { ...retry, pullRequest });
      assert.deepEqual(card, {
        ...original,
        blocks: [
          ...original.blocks.slice(0, -1),
          { type: "section", text: { type: "mrkdwn", text: `*Error*\n${error}` } },
          original.blocks.at(-1),
          {
            type: "section",
            text: { type: "mrkdwn", text: "*再開予定（ローカル）*\n2024-03-01 08:59" },
          },
        ],
      });
    });

    it("uses the offset at the deadline across midnight and daylight saving changes", () => {
      process.env.TZ = "America/New_York";
      for (const [utc, attempt, local] of [
        ["2025-01-01T00:00:00Z", 0, "2024-12-31 19:00"],
        ["2025-03-09T06:59:59Z", 1, "2025-03-09 01:59"],
        ["2025-03-09T07:00:00Z", 5, "2025-03-09 03:00"],
      ] as const) {
        const card = buildTaskCard(task, [], { ...retry, attempt, error: prefix + utc });
        assert.deepEqual(card.blocks.at(-1), {
          type: "section",
          text: { type: "mrkdwn", text: `*再開予定（ローカル）*\n${local}` },
        });
      }
    });

    it("pads early years without mapping them to the 1900s", () => {
      process.env.TZ = "UTC";
      const card = buildTaskCard(task, [], { ...retry, error: prefix + "0099-01-02T03:04:59Z" });
      assert.deepEqual(card.blocks.at(-1), {
        type: "section",
        text: { type: "mrkdwn", text: "*再開予定（ローカル）*\n0099-01-02 03:04" },
      });
    });

    it("requires a retry and an exact, valid UTC quota error", () => {
      const invalid = [
        "1900-02-29T00:00:00Z",
        "2024-02-30T00:00:00Z",
        "2024-04-31T00:00:00Z",
        "2024-00-01T00:00:00Z",
        "2024-13-01T00:00:00Z",
        "2024-01-00T00:00:00Z",
        "2024-01-01T24:00:00Z",
        "2024-01-01T00:60:00Z",
        "2024-01-01T00:00:60Z",
        "2024-01-01T00:00:00.000Z",
        "2024-01-01T00:00:00+00:00",
        "2024-1-01T00:00:00Z",
        "２０２４-01-01T00:00:00Z",
      ];
      const blocked = buildTaskCard(task, [], { ...retry, type: "blocked", error });
      assert.doesNotMatch(JSON.stringify(blocked), /再開予定/);
      assert.doesNotMatch(JSON.stringify(buildTaskCard(task, [], retry)), /再開予定/);
      for (const message of [
        "",
        "fetch failed",
        " " + error,
        error + " ",
        error + "\n",
        error + "\r\n",
        error.replace("codex", "Codex"),
        error.replace("paused ", "paused  "),
        ...invalid.map((utc) => prefix + utc),
      ]) {
        const card = buildTaskCard(task, [], { ...retry, error: message });
        assert.doesNotMatch(JSON.stringify(card), /再開予定/, JSON.stringify(message));
      }
    });
  });

  it("does not render a status select for watcher fetch errors", () => {
    const card = buildTaskCard(
      {
        ...task,
        id: "service-a:watcher:service-a",
        issueIdentifier: "watcher:service-a",
        title: "watcher:service-a",
        status: "unavailable",
      },
      ["Todo", "In Progress", "Done"],
      {
        type: "retrying",
        service: "service-a",
        issueIdentifier: "watcher:service-a",
        state: "unavailable",
        error: "fetch failed",
      },
    );

    assert.equal(
      card.blocks.some((block) => block.type === "actions"),
      false,
    );
    assert.equal(card.text, "[service-a] Symphony connection");
    assert.equal(
      (card.blocks[0].text as { text: string }).text,
      "*[service-a] Symphony connection*",
    );
    const overview = card.blocks.find((block) => block.type === "section" && "fields" in block) as {
      fields: Array<{ text: string }>;
    };
    assert.deepEqual(
      overview.fields.map(({ text }) => text),
      ["*Status*\nUnavailable", "*Event*\nRetrying"],
    );
    assert.match(JSON.stringify(card.blocks), /\*Error\*\\nfetch failed/);
    assert.equal(
      card.blocks.some((block) => block.type === "context"),
      false,
    );
  });

  it("makes a recovered Symphony connection understandable without opening its thread", () => {
    const card = buildTaskCard(
      {
        ...task,
        id: "service-a:watcher:service-a",
        issueIdentifier: "watcher:service-a",
        title: "watcher:service-a",
        status: "available",
      },
      ["Todo", "In Progress", "Done"],
      {
        type: "recovered",
        service: "service-a",
        issueIdentifier: "watcher:service-a",
        state: "available",
      },
    );
    const overview = card.blocks.find((block) => block.type === "section" && "fields" in block) as {
      fields: Array<{ text: string }>;
    };

    assert.equal(card.text, "[service-a] Symphony connection");
    assert.deepEqual(
      overview.fields.map(({ text }) => text),
      ["*Status*\nAvailable", "*Event*\nRecovered"],
    );
  });

  it("keeps thread output bounded and records Slack status actors", () => {
    const body = buildThreadMessage({
      type: "blocked",
      service: "service-a",
      issueIdentifier: "ENG-62",
      error: "x".repeat(4_000),
    });

    assert.ok(body.length <= 2_500);
    assert.equal(
      buildStatusChangedMessage("Example User", "In Review", "Rework"),
      "*In Review* → *Rework* by Example User",
    );
  });

  it("renders watcher status changes like the parent event summary", () => {
    const body = buildThreadMessage(
      {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        startedAt: "2026-07-29T05:00:00.000Z",
        pullRequest: {
          url: "https://github.com/acme/example/pull/4",
          number: 4,
        },
        turnCount: 1,
        attempt: 1,
        dueAt: "2026-07-29T05:14:49Z",
      },
      {
        fromStatus: "In Progress",
        toStatus: "In Review",
        assignees: ["<@UHIROPPY>"],
      },
    );

    assert.match(
      body,
      /^\*In Progress\* → \*In Review\*\nEvent: Started \| Assignees: <@UHIROPPY>$/,
    );
    assert.doesNotMatch(body, /Attempt:|Due:/);

    assert.deepEqual(
      buildThreadMessageBlocks(
        {
          type: "started",
          service: "service-a",
          issueIdentifier: "ENG-62",
          pullRequest: {
            url: "https://github.com/acme/example/pull/4",
            number: 4,
          },
          turnCount: 1,
        },
        {
          fromStatus: "In Progress",
          assignees: ["<@UHIROPPY>"],
          toStatus: "In Review",
        },
      )?.map(({ type }) => type),
      ["section", "section"],
    );
  });

  it("renders a precomputed attention mention in cards and threads", () => {
    const creator = "<@UCREATOR>";
    const mentions = ["<!subteam^SXXXXXXXX>"];
    const card = buildTaskCard(
      { ...task, status: "In Review" },
      ["In Progress", "In Review", "Done"],
      {
        type: "ended",
        service: "service-a",
        issueIdentifier: "ENG-62",
        turnCount: 1,
        tokens: { total: 1_400_000 },
      },
      [creator, ...mentions],
    );
    const thread = buildThreadMessage(
      {
        type: "updated",
        service: "service-a",
        issueIdentifier: "ENG-62",
        resolvedState: "In Review",
      },
      { assignees: [creator, ...mentions] },
    );

    assert.equal(
      card.text,
      "[service-a] Build the Slack control plane. Assigned to @UCREATOR @SXXXXXXXX",
    );
    assert.deepEqual(card.blocks.slice(2), [
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: "*Event*\nEnded" },
          { type: "mrkdwn", text: "*Assignees*\n@UCREATOR @SXXXXXXXX" },
        ],
      },
    ]);
    assert.doesNotMatch(JSON.stringify(card.blocks), /Mentions/);
    assert.doesNotMatch(JSON.stringify(card.blocks), /Turns:|Tokens:/);
    assert.match(thread, /\*Updated\* \| Assignees: <@UCREATOR> <!subteam\^SXXXXXXXX>/);

    assert.match(
      buildStatusChangedMessage("Example User", "Rework", "In Review"),
      /\*Rework\* → \*In Review\* by Example User/,
    );
    assert.doesNotMatch(
      buildStatusChangedMessage("Example User", "In Review", "Done"),
      /SXXXXXXXX/,
    );
  });

  it("keeps the assignees field within Slack's text limit", () => {
    const mentions = Array.from(
      { length: 300 },
      (_, index) => `<@U${String(index).padStart(8, "0")}>`,
    );
    const blocks = buildThreadMessageBlocks(
      {
        type: "updated",
        service: "service-a",
        issueIdentifier: "ENG-62",
      },
      { assignees: mentions },
    );
    const assigneesField = blocks
      .flatMap((block) => {
        if ("fields" in block) return block.fields as Array<{ text: string }>;
        return "text" in block ? [block.text as { text: string }] : [];
      })
      .find(({ text }) => text.startsWith("*Assignees*\n"));

    assert.ok(assigneesField);
    assert.ok(assigneesField.text.length <= 2_000);
    assert.match(assigneesField.text, />$/);

    const card = buildTaskCard(task, ["In Progress"], undefined, mentions);
    const cardAssigneesField = card.blocks
      .flatMap((block) => {
        if ("fields" in block) return block.fields as Array<{ text: string }>;
        return "text" in block ? [block.text as { text: string }] : [];
      })
      .find(({ text }) => text.startsWith("*Assignees*\n"));
    assert.ok(cardAssigneesField);
    assert.ok(cardAssigneesField.text.length <= 2_000);
    assert.doesNotMatch(JSON.stringify(card), /<@U/);
  });

  it("shows an empty running service list with the watcher start time", () => {
    const summary = buildStatusSummary([], new Map(), {
      serviceNames: [],
      startedAt: new Date(2026, 7, 12, 11, 0),
    });

    assert.match(summary, /^\*Running services \(Started at 08\/12 11:00\)\*\n• None/);
    assert.match(summary, /\*Todo \(0\)\*\n• None/);
  });

  it("keeps large service lists and names within Slack's section limit", () => {
    const blocks = buildStatusSummaryBlocks([], new Map(), {
      serviceNames: [
        ...Array.from({ length: 100 }, (_, index) => `service-${index}-${"x".repeat(40)}`),
        "<&>".repeat(2_000),
      ],
      startedAt: new Date(2026, 7, 12, 11, 0),
    });
    const serviceBlocks = blocks.slice(0, -STATUS_SUMMARY_STATUSES.length);
    const serviceText = serviceBlocks.map((block) => block.text?.text ?? "").join("\n");

    assert.ok(serviceBlocks.length > 1);
    assert.equal(
      serviceBlocks.every((block) => (block.text?.text.length ?? 0) <= 3_000),
      true,
    );
    assert.match(serviceText, /^\*Running services \(Started at 08\/12 11:00\)\*/);
    assert.match(serviceText, /…/);
  });

  it("keeps the status summary within Slack's message block limit", () => {
    const blocks = buildStatusSummaryBlocks([], new Map(), {
      serviceNames: Array.from(
        { length: 100 },
        (_, index) => `service-${index}-${"x".repeat(3_000)}`,
      ),
      startedAt: new Date(2026, 7, 12, 11, 0),
    });
    const serviceBlocks = blocks.slice(0, -STATUS_SUMMARY_STATUSES.length);
    const serviceText = serviceBlocks.map((block) => block.text?.text ?? "").join("\n");

    assert.equal(blocks.length, 50);
    assert.equal(
      serviceBlocks.every((block) => (block.text?.text.length ?? 0) <= 3_000),
      true,
    );
    assert.match(serviceText, /• … \d+ more/);
    assert.match(serviceText, /^\*Running services \(Started at 08\/12 11:00\)/);
  });

  it("keeps fallback text within Slack's message text limit", () => {
    const summary = buildStatusSummary([], new Map(), {
      serviceNames: Array.from(
        { length: 100 },
        (_, index) => `service-${index}-${"x".repeat(3_000)}`,
      ),
      startedAt: new Date(2026, 7, 12, 11, 0),
    });

    assert.ok(summary.length <= 40_000);
    assert.match(summary, /• … \d+ more/);
    assert.match(summary, /^\*Running services \(Started at 08\/12 11:00\)/);
    assert.match(summary, /\*Todo \(0\)\*\n• None/);
    assert.match(summary, /\*In Review \(0\)\*\n• None$/);
  });

  it("bounds long task lists in fallback text and section blocks", () => {
    const tasks = Array.from({ length: 90 }, (_, index) => ({
      ...task,
      id: `service-a:ENG-${index}`,
      issueIdentifier: `ENG-${index}`,
      title: `Task ${index} ${"x".repeat(2_000)}`,
      status: STATUS_SUMMARY_STATUSES[index % STATUS_SUMMARY_STATUSES.length],
    }));
    const context = {
      serviceNames: ["service-a"],
      startedAt: new Date(2026, 7, 12, 11, 0),
    };
    const summary = buildStatusSummary(tasks, new Map(), context);
    const blocks = buildStatusSummaryBlocks(tasks, new Map(), context);

    assert.ok(summary.length <= 40_000);
    assert.equal(
      blocks.every((block) => (block.text?.text.length ?? 0) <= 3_000),
      true,
    );
    for (const status of STATUS_SUMMARY_STATUSES) {
      assert.match(summary, new RegExp(`\\*${status} \\(30\\)\\*`));
    }
    assert.equal(summary.match(/• … \d+ more/g)?.length, STATUS_SUMMARY_STATUSES.length);
  });
});

describe("Task card status start time", () => {
  const task = {
    id: "service-a:ENG-62",
    serviceName: "service-a",
    issueIdentifier: "ENG-62",
    title: "Build the Slack control plane",
    status: "GitLab Merged",
    createdAt: new Date(2023, 0, 1).toISOString(),
    updatedAt: new Date(2025, 0, 1).toISOString(),
  };
  const statusChangedAt = new Date(2024, 0, 1, 3, 4, 59, 999).toISOString();
  const start = {
    type: "section",
    text: { type: "mrkdwn", text: "*現状態の開始（ローカル）*\n2024-01-01 03:04" },
  };

  it("appends only the local minute even without a matching status, event or controls", () => {
    for (const interactive of [true, false]) {
      const original = buildTaskCard(task, ["Todo"], undefined, [], { interactive });
      assert.equal(original.blocks.length, interactive ? 2 : 1);
      const card = buildTaskCard({ ...task, statusChangedAt }, ["Todo"], undefined, [], {
        interactive,
      });
      assert.deepEqual(card, { ...original, blocks: [...original.blocks, start] });
    }
  });

  it("accepts whole seconds on leap day and follows the quota resume section", () => {
    const leapDay = new Date(2024, 1, 29, 12, 59, 59).toISOString().replace(".000Z", "Z");
    const event = {
      type: "retrying" as const,
      service: task.serviceName,
      issueIdentifier: task.issueIdentifier,
      error: "codex account quota exhausted (usageLimitExceeded); dispatch paused until " + leapDay,
    };
    const original = buildTaskCard(task, [task.status], event);
    assert.deepEqual(original.blocks.at(-1), {
      type: "section",
      text: { type: "mrkdwn", text: "*再開予定（ローカル）*\n2024-02-29 12:59" },
    });
    const card = buildTaskCard({ ...task, statusChangedAt: leapDay }, [task.status], event);
    assert.deepEqual(card, {
      ...original,
      blocks: [
        ...original.blocks,
        {
          type: "section",
          text: { type: "mrkdwn", text: "*現状態の開始（ローカル）*\n2024-02-29 12:59" },
        },
      ],
    });
  });

  it("pads early local years and midnight", () => {
    const date = new Date(2000, 0, 2, 0, 0);
    date.setFullYear(99);
    const card = buildTaskCard({ ...task, statusChangedAt: date.toISOString() }, []);
    assert.deepEqual(card.blocks.at(-1), {
      type: "section",
      text: { type: "mrkdwn", text: "*現状態の開始（ローカル）*\n0099-01-02 00:00" },
    });
  });

  it("keeps the start section last when adding, updating and removing assignees", () => {
    let card = buildTaskCard({ ...task, statusChangedAt }, [task.status]);
    for (const assignees of [["Alice"], ["Bob"], []]) {
      card = replaceTaskCardAssignees(card, assignees);
      assert.deepEqual(card.blocks.at(-1), start);
    }
  });

  it("leaves both kinds of watcher connection cards unchanged", () => {
    for (const connection of [
      { ...task, issueIdentifier: "watcher:service-a" },
      { ...task, status: " Unavailable " },
    ]) {
      assert.deepEqual(
        buildTaskCard({ ...connection, statusChangedAt }, []),
        buildTaskCard(connection, []),
      );
    }
  });

  it("ignores invalid dates, normalized times and noncanonical UTC strings", () => {
    const original = buildTaskCard(task, []);
    for (const invalid of [
      "",
      "invalid",
      "2023-02-29T00:00:00Z",
      "1900-02-29T00:00:00.000Z",
      "2024-04-31T00:00:00Z",
      "2024-13-01T00:00:00Z",
      "2024-01-00T00:00:00Z",
      "2024-01-01T24:00:00.000Z",
      "2024-01-01T23:60:00Z",
      "2024-01-01T23:59:60Z",
      "2024-01-01T00:00:00.1Z",
      "2024-01-01T00:00:00.0000Z",
      "2024-01-01T00:00:00+00:00",
      "2024-01-01T00:00:00",
      "2024-01-01t00:00:00z",
      "2024-01-01T00:00:00Z\n",
    ]) {
      assert.deepEqual(buildTaskCard({ ...task, statusChangedAt: invalid }, []), original, invalid);
    }
  });
});
