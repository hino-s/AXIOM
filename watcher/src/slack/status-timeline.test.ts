import assert from "node:assert/strict";
import { it } from "node:test";

import {
  gitLabIntentEvent,
  gitLabObservationEvent,
  gitLabRequirementEvent,
  gitLabVerificationEvent,
  type GitLabReceipt,
} from "../domain/gitlab-reconciliation.ts";
import type { TaskEvent } from "../domain/task.ts";
import type { WatcherStore } from "../persistence/store.ts";
import type { SlackClient } from "./client-types.ts";
import {
  buildStatusCard,
  deliverPendingStatusTimelines,
  publishStatusTimeline,
  reloadStatusTimeline,
  type StatusCardEvent,
} from "./status-timeline.ts";
import { buildTaskCard, buildThreadMessage, buildThreadMessageBlocks } from "./views.ts";

function transition(fromStatus: string, toStatus: string, occurredAt: string): StatusCardEvent {
  return { fromStatus, toStatus, occurredAt, source: { type: "automatic", label: "Updated" } };
}

function timelineText(...events: [StatusCardEvent, ...StatusCardEvent[]]) {
  const timeline = buildStatusCard({ events, facts: {} }).at(-1);
  assert.ok(timeline?.type === "section" && timeline.text?.type === "mrkdwn");
  return timeline.text.text;
}

function localTime(year: number, month: number, day: number, hour: number, minute: number) {
  return new Date(year, month - 1, day, hour, minute).toISOString();
}

function expectedBlocks(heading: string, label: string, updatedAt: string, rows: string[]) {
  return [
    { type: "section", text: { type: "mrkdwn", text: heading } },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*Event*\n${label}` },
        { type: "mrkdwn", text: `*Updated at*\n\`${updatedAt}\`` },
      ],
    },
    { type: "divider" },
    { type: "section", text: { type: "mrkdwn", text: ["*Timeline*", ...rows].join("\n") } },
  ];
}

it("dates yesterday's transition and keeps Updated at time-only", () => {
  const blocks = buildStatusCard({
    events: [
      transition("Todo", "In Progress", localTime(2026, 8, 16, 9, 30)),
      transition("Backlog", "Todo", localTime(2026, 8, 15, 18, 0)),
    ],
    facts: {},
  });
  assert.deepEqual(
    blocks,
    expectedBlocks("*Todo → In Progress*", "Updated", "09:30", [
      "09:30\u2003Todo → In Progress（Todo で 15 時間）",
      "08/15 18:00\u2003Backlog → Todo",
    ]),
  );
});

it("omits dates throughout the latest local day and pads the previous month and day", () => {
  assert.equal(
    timelineText(
      transition("In Progress", "In Review", localTime(2026, 3, 6, 11, 0)),
      transition("Todo", "In Progress", localTime(2026, 3, 6, 9, 30)),
      transition("Backlog", "Todo", localTime(2026, 3, 5, 23, 59)),
    ),
    "*Timeline*\n11:00\u2003In Progress → In Review（In Progress で 1 時間）" +
      "\n09:30\u2003Todo → In Progress（Todo で 9 時間）\n03/05 23:59\u2003Backlog → Todo",
  );
});

it("includes the year across local New Year even when only minutes elapsed", () => {
  assert.equal(
    timelineText(
      transition("Todo", "In Progress", localTime(2027, 1, 1, 0, 10)),
      transition("Backlog", "Todo", localTime(2026, 12, 31, 23, 50)),
    ),
    "*Timeline*\n00:10\u2003Todo → In Progress（Todo で 20 分）\n2026/12/31 23:50\u2003Backlog → Todo",
  );
});

it("dates the first visible transition relative to the latest unchanged event", () => {
  const blocks = buildStatusCard({
    events: [
      {
        ...transition("Todo", "Todo", localTime(2026, 8, 17, 8, 0)),
        source: { type: "automatic", label: "Running" },
      },
      transition("Backlog", "Todo", localTime(2026, 8, 16, 10, 0)),
    ],
    facts: {},
  });
  assert.deepEqual(
    blocks,
    expectedBlocks("*Todo*", "Running", "08:00", ["08/16 10:00\u2003Backlog → Todo"]),
  );
});

it("dates the recording start only when it falls on another local day", () => {
  const start = transition("Todo", "Todo", localTime(2026, 8, 16, 7, 0));
  assert.equal(
    timelineText(transition("In Progress", "In Progress", localTime(2026, 8, 16, 8, 0)), start),
    "*Timeline*\n07:00\u2003Todo（記録開始）",
  );
  assert.equal(
    timelineText(transition("In Progress", "In Progress", localTime(2026, 8, 17, 8, 0)), start),
    "*Timeline*\n08/16 07:00\u2003Todo（記録開始）",
  );
});

it("omits dates only where the row or reference time is invalid", () => {
  const latest = transition("Todo", "Done", localTime(2026, 8, 16, 12, 0));
  const earlier = localTime(2026, 8, 15, 9, 0);
  const oldest = transition("New", "Backlog", earlier);
  assert.equal(
    timelineText(latest, oldest),
    "*Timeline*\n12:00\u2003Todo → Done\n08/15 09:00\u2003New → Backlog",
  );
  assert.equal(
    timelineText(latest, transition("Backlog", "Todo", "invalid"), oldest),
    "*Timeline*\n12:00\u2003Todo → Done\nNaN:NaN\u2003Backlog → Todo\n08/15 09:00\u2003New → Backlog",
  );
  assert.equal(
    timelineText(transition("Todo", "Done", "invalid"), transition("Backlog", "Todo", earlier)),
    "*Timeline*\nNaN:NaN\u2003Todo → Done\n09:00\u2003Backlog → Todo",
  );
});

it("counts the date prefix toward the 2,900 character limit", () => {
  const latest = localTime(2026, 8, 16, 12, 0);
  const older = transition("Backlog", "Todo", localTime(2026, 8, 15, 11, 0));
  const prefix = "12:00\u2003Todo → ";
  const suffix = "（Todo で 1 日）";
  const lastRow = "08/15 11:00\u2003Backlog → Todo";
  const status = "x".repeat(2_900 - `${prefix}${suffix}\n${lastRow}\n`.length);
  assert.equal(
    timelineText(transition("Todo", status, latest), older),
    `*Timeline*\n${prefix}${status}${suffix}\n${lastRow}`,
  );
  assert.equal(
    timelineText(transition("Todo", status + "x", latest), older),
    `*Timeline*\n${prefix}${status}x${suffix}\n…`,
  );
});

it("escapes an unchanged status once in the heading and the recording start", () => {
  const blocks = buildStatusCard({
    events: [transition("A&B <x>", "A&B <x>", "2026-08-15T09:05")],
    facts: {},
  });
  assert.deepEqual(blocks[0], {
    type: "section",
    text: { type: "mrkdwn", text: "*A&amp;B &lt;x&gt;*" },
  });
  assert.deepEqual(blocks.at(-1), {
    type: "section",
    text: { type: "mrkdwn", text: "*Timeline*\n09:05\u2003A&amp;B &lt;x&gt;（記録開始）" },
  });
});

it("uses the last supplied event for the start and the first for the heading and fields", () => {
  const blocks = buildStatusCard({
    events: [
      {
        ...transition("In Progress", "In Progress", "2026-08-15T11:00"),
        source: { type: "automatic", label: "Running" },
      },
      transition("Todo", "Todo", "2026-08-15T09:00"),
      transition("Backlog", "Backlog", "2026-08-15T09:45"),
    ],
    facts: {},
  });
  assert.deepEqual(blocks, [
    { type: "section", text: { type: "mrkdwn", text: "*In Progress*" } },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: "*Event*\nRunning" },
        { type: "mrkdwn", text: "*Updated at*\n`11:00`" },
      ],
    },
    { type: "divider" },
    {
      type: "section",
      text: { type: "mrkdwn", text: "*Timeline*\n09:45\u2003Backlog（記録開始）" },
    },
  ]);
});

it("keeps only real transitions in the timeline under an unchanged heading", () => {
  const blocks = buildStatusCard({
    events: [
      transition("Todo", "Todo", "2026-08-15T12:00"),
      transition("Backlog", "Todo", "2026-08-15T11:00"),
      transition("Backlog", "Backlog", "2026-08-15T10:00"),
    ],
    facts: {},
  });
  assert.deepEqual(blocks[0], { type: "section", text: { type: "mrkdwn", text: "*Todo*" } });
  assert.deepEqual(blocks.at(-1), {
    type: "section",
    text: { type: "mrkdwn", text: "*Timeline*\n11:00\u2003Backlog → Todo" },
  });
});

it("compares status names exactly, including case, whitespace and empty strings", () => {
  for (const [from, to, heading, row] of [
    ["A&B", "<QA>", "*A&amp;B → &lt;QA&gt;*", "A&amp;B → &lt;QA&gt;"],
    ["Todo", "todo", "*Todo → todo*", "Todo → todo"],
    ["Todo", "Todo ", "*Todo → Todo *", "Todo → Todo "],
    ["", "", "**", "（記録開始）"],
  ] as const) {
    const blocks = buildStatusCard({
      events: [transition(from, to, "2026-08-15T09:12")],
      facts: {},
    });
    assert.deepEqual(blocks[0], { type: "section", text: { type: "mrkdwn", text: heading } });
    assert.deepEqual(blocks.at(-1), {
      type: "section",
      text: { type: "mrkdwn", text: `*Timeline*\n09:12\u2003${row}` },
    });
  }
});

it("counts the recording start and newline toward the 2,900 character limit", () => {
  const status = "x".repeat(2_900 - "09:05\u2003（記録開始）\n".length);
  assert.equal(
    timelineText(transition(status, status, "2026-08-15T09:05")),
    `*Timeline*\n09:05\u2003${status}（記録開始）`,
  );
  assert.equal(
    timelineText(transition(status + "x", status + "x", "2026-08-15T09:05")),
    "*Timeline*\n\n…",
  );
});

it("times consecutive transitions across unchanged events and leaves the oldest row bare", () => {
  const timeline = timelineText(
    transition("In Progress", "In Review", "2026-08-15T09:30"),
    transition("In Progress", "In Progress", "2026-08-15T09:20"),
    transition("Todo", "In Progress", "2026-08-15T09:12"),
    transition("Backlog", "Todo", "2026-08-15T09:00"),
  );
  assert.equal(
    timeline,
    [
      "*Timeline*",
      "09:30\u2003In Progress → In Review（In Progress で 18 分）",
      "09:12\u2003Todo → In Progress（Todo で 12 分）",
      "09:00\u2003Backlog → Todo",
    ].join("\n"),
  );
});

it("rounds down at minute, hour and day boundaries", () => {
  const latest = transition("Todo", "In Progress", "2026-08-15T12:00");
  for (const [elapsed, expected] of [
    [0, "1 分未満"],
    [59_999, "1 分未満"],
    [60_000, "1 分"],
    [3_599_999, "59 分"],
    [3_600_000, "1 時間"],
    [86_399_999, "23 時間"],
    [86_400_000, "1 日"],
    [49 * 3_600_000, "2 日"],
  ] as const) {
    const enteredAt = new Date(Date.parse(latest.occurredAt) - elapsed).toISOString();
    const timeline = timelineText(latest, transition("Backlog", "Todo", enteredAt));
    assert.equal(timeline.split("\n")[1], `12:00\u2003Todo → In Progress（Todo で ${expected}）`);
  }
});

it("appends the escaped status and duration after manual attribution", () => {
  const status = "Ready <QA> & Test";
  const timeline = timelineText(
    {
      ...transition(status, "In Review", "2026-08-15T11:45"),
      source: { type: "manual", actor: { id: "U123", label: "Example User" } },
    },
    transition("In Progress", status, "2026-08-15T09:15"),
  );
  assert.equal(
    timeline.split("\n")[1],
    "11:45\u2003Ready &lt;QA&gt; &amp; Test → In Review by Example User（Ready &lt;QA&gt; &amp; Test で 2 時間）",
  );
});

it("keeps input order and omits durations only for gaps, negative or invalid intervals", () => {
  const timeline = timelineText(
    transition("In Review", "Done", "2026-08-15T12:00"),
    transition("Todo", "In Progress", "2026-08-15T11:00"),
    transition("Backlog", "Todo", "2026-08-15T10:00"),
    transition("Open", "Backlog", "2026-08-15T10:01"),
    transition("Draft", "Open", "invalid"),
    transition("New", "Draft", "2026-08-15T09:00"),
  );
  assert.equal(
    timeline,
    [
      "*Timeline*",
      "12:00\u2003In Review → Done",
      "11:00\u2003Todo → In Progress（Todo で 1 時間）",
      "10:00\u2003Backlog → Todo",
      "10:01\u2003Open → Backlog",
      "NaN:NaN\u2003Draft → Open",
      "09:00\u2003New → Draft",
    ].join("\n"),
  );
});

it("shows the current transition and ten newest history entries", () => {
  const generatedEvents = Array.from({ length: 12 }, (_, index): StatusCardEvent => ({
    fromStatus: `Status ${index}`,
    toStatus: `Status ${index + 1}`,
    occurredAt: new Date(2026, 7, 15, index).toISOString(),
    source: { type: "automatic", label: "Updated" },
  })).reverse();
  const [latest, ...history] = generatedEvents;
  assert.ok(latest);

  const lines = timelineText(latest, ...history).split("\n");
  assert.equal(lines.length, 13);
  assert.equal(lines[1], "11:00\u2003Status 11 → Status 12（Status 11 で 1 時間）");
  assert.equal(lines[11], "01:00\u2003Status 1 → Status 2（Status 1 で 1 時間）");
  assert.equal(lines[12], "…");
});

it("counts duration text and newlines toward the 2,900 character limit", () => {
  const older = transition("Backlog", "Todo", "2026-08-15T11:00");
  const prefix = "12:00\u2003Todo → ";
  const suffix = "（Todo で 1 時間）";
  const lastRow = "11:00\u2003Backlog → Todo";
  const status = "x".repeat(2_900 - `${prefix}${suffix}\n${lastRow}\n`.length);
  assert.equal(
    timelineText(transition("Todo", status, "2026-08-15T12:00"), older),
    `*Timeline*\n${prefix}${status}${suffix}\n${lastRow}`,
  );
  assert.equal(
    timelineText(transition("Todo", status + "x", "2026-08-15T12:00"), older),
    `*Timeline*\n${prefix}${status}x${suffix}\n…`,
  );
});

it("includes the current status in the timeline when there is no history", () => {
  const occurredAt = new Date(2026, 7, 15, 12).toISOString();
  const blocks = buildStatusCard({
    events: [
      {
        fromStatus: "Todo",
        toStatus: "In Progress",
        occurredAt,
        source: { type: "automatic", label: "Started" },
      },
    ],
    facts: {},
  });
  const rendered = JSON.stringify(blocks);

  assert.match(rendered, /\*Event\*\\nStarted/);
  assert.match(rendered, /\*Updated at\*\\n`12:00`/);
  assert.match(rendered, /\*Timeline\*\\n12:00.*Todo → In Progress/);
  assert.doesNotMatch(rendered, /Assignees/);
});

it("omits events that do not change the status from the timeline", () => {
  const blocks = buildStatusCard({
    events: [
      {
        fromStatus: "Todo",
        toStatus: "Todo",
        occurredAt: "2026-08-15T12:00:00.000Z",
        source: { type: "automatic", label: "Updated" },
      },
      {
        fromStatus: "Backlog",
        toStatus: "Todo",
        occurredAt: "2026-08-15T11:00:00.000Z",
        source: { type: "automatic", label: "Queued" },
      },
      {
        fromStatus: "Backlog",
        toStatus: "Backlog",
        occurredAt: "2026-08-15T10:00:00.000Z",
        source: { type: "automatic", label: "Observed" },
      },
    ],
    facts: {},
  });
  const timeline = JSON.stringify(blocks.at(-1));

  assert.match(timeline, /Backlog → Todo/);
  assert.doesNotMatch(timeline, /Todo → Todo/);
  assert.doesNotMatch(timeline, /Backlog → Backlog/);
});

it("shows concise current activity and truncates the changed-file list upstream", () => {
  const blocks = buildStatusCard({
    events: [
      {
        fromStatus: "Todo",
        toStatus: "In Progress",
        occurredAt: "2026-08-16T01:00:00.000Z",
        source: { type: "automatic", label: "Started" },
      },
    ],
    facts: {
      pullRequest: {
        url: "https://github.com/example/app/pull/42",
        number: 42,
        title: "Show live activity",
      },
      activity: {
        message: "Running tests",
        changedFiles: ["views.ts", "views.test.ts", "runner.ts"],
        changedFileCount: 5,
        additions: 42,
        deletions: 8,
      },
    },
  });
  const rendered = JSON.stringify(blocks);

  assert.match(rendered, /\*Current activity\*\\nRunning tests/);
  assert.match(rendered, /views\.ts.*views\.test\.ts.*runner\.ts.*\+2 more/);
  assert.ok(rendered.indexOf("Current activity") < rendered.indexOf("PR#42"));
});

it("uses the PR section for an MR only when there is no PR", () => {
  const event: StatusCardEvent = {
    fromStatus: "In Progress",
    toStatus: "In Review",
    occurredAt: "2026-08-16T01:00:00.000Z",
    source: { type: "automatic", label: "Updated", error: "Check failed" },
  };
  const mergeRequest = {
    iid: 3,
    verification: { passed: true, head: "a".repeat(40) },
    durationMs: 300_000,
    url: "https://gitlab.example/p/-/merge_requests/3",
    proofUrl: "https://dashboard.example/#ev-ENG-62",
  };
  const pullRequest = { number: 42, url: "https://github.com/example/app/pull/42" };
  const blocks = buildStatusCard({ events: [event], facts: { mergeRequest } });
  assert.deepEqual(blocks[2], {
    type: "section",
    text: {
      type: "mrkdwn",
      text: `*MR !3*\n検証: 合格（\`aaaaaaaaaaaa\`）\n所要: 5 分\n<${mergeRequest.url}|Open merge request>\n<${mergeRequest.proofUrl}|完了の証拠>`,
    },
  });
  assert.match(JSON.stringify(blocks[3]), /Check failed/);

  const both = buildStatusCard({ events: [event], facts: { pullRequest, mergeRequest } });
  assert.match(JSON.stringify(both[2]), /PR#42/);
  assert.deepEqual(both, buildStatusCard({ events: [event], facts: { pullRequest } }));
});

const agentFailurePrefix =
  'agent exited: {%RuntimeError{message: "Agent run failed for issue_id=684c8137-bfac-4372-8715-de14986554a6 issue_identifier=AXL-24: ';

function agentFailure(reason: string) {
  return `${agentFailurePrefix}${reason}"}, [{Mod, :f, 1, []}]}`;
}

const endedEvent = { type: "ended", service: "axiom-lab", issueIdentifier: "AXL-24" } as const;
const statusChange = { fromStatus: "Todo", toStatus: "Backlog" };

function assertErrorDisplays(error: string, expected: string) {
  const event = { ...endedEvent, error };
  const task = {
    id: "axiom-lab:AXL-24",
    serviceName: event.service,
    issueIdentifier: event.issueIdentifier,
    title: "Example task",
    status: "Backlog",
    updatedAt: "2026-12-16T01:00:00Z",
  };
  const card = buildTaskCard(task, ["Todo", "Backlog"], event);
  assert.equal(card.text, "[axiom-lab] Example task");
  const status = buildStatusCard({
    events: [
      {
        ...statusChange,
        occurredAt: task.updatedAt,
        source: { type: "automatic", label: "Ended", error },
      },
    ],
    facts: {},
  });
  for (const blocks of [card.blocks, status, buildThreadMessageBlocks(event)]) {
    assert.partialDeepStrictEqual(blocks, [
      { type: "section", text: { type: "mrkdwn", text: `*Error*\n${expected}` } },
    ]);
  }
  assert.equal(
    buildThreadMessage(event, statusChange),
    `*Todo* → *Backlog*\nEvent: Ended\nError: ${expected}`,
  );
}

it("shows the workspace hook failure before the error limit on all compact Slack views", () => {
  const held =
    "No authorized GitLab launch slot: slot held; processes may be working in the workspace: 825885 (cwd unreadable (EACCES), uid 0, started after the holder's Symphony)\\\\n";
  const unreadable =
    "No authorized GitLab launch slot: slot held; GitLab heads could not be read\\\\n";
  const reason =
    String.raw`{:workspace_hook_failed, \"before_run\", 1, \"` +
    held.repeat(6) +
    unreadable.repeat(35) +
    String.raw`\"}`;
  assertErrorDisplays(
    agentFailure(reason),
    'agent exited: {:workspace_hook_failed, "before_run", 1, "No authorized GitLab launch slot: slot held; processes may be working in the workspace: 825885 (cwd unreadable (EACCES), u…',
  );
});

it("removes the stack only from compact errors and keeps the original retry text", () => {
  const error = agentFailure("{:port_exit, 137}");
  assertErrorDisplays(error, "agent exited: {:port_exit, 137}");
  assert.equal(
    buildThreadMessage({ ...endedEvent, type: "retrying", error, attempt: 1 }),
    `*Retrying* | Error: ${error} | Attempt: 1`,
  );
});

it("accepts incomplete agent errors and splits at the last stack delimiter", () => {
  const prefix =
    'agent exited: {%RuntimeError{message: "Agent run failed for issue_id=a1 issue_identifier=ENG-7: ';
  assertErrorDisplays(`${prefix}{:port_exit, 137}`, "agent exited: {:port_exit, 137}");
  assertErrorDisplays(
    String.raw`${prefix}{:bad, \"x\"}, [1]}"}, [{Mod, :f, 1, []}]}`,
    'agent exited: {:bad, "x"}, [1]}',
  );
});

it("undoes one layer of quote and backslash escaping before escaping Slack markup", () => {
  assertErrorDisplays(agentFailure(String.raw`  \\\"  `), String.raw`agent exited:   \"  `);
  assertErrorDisplays(
    agentFailure(String.raw`{:hook, \"a\\b\", \"c\\nd\", \t, <x> & y}`),
    String.raw`agent exited: {:hook, "a\b", "c\nd", \t, &lt;x&gt; &amp; y}`,
  );
  assertErrorDisplays(
    agentFailure(String.raw`{:response_error, %{\"code\" => -32603, \"message\" => \"failed\"}}`),
    'agent exited: {:response_error, %{"code" =&gt; -32603, "message" =&gt; "failed"}}',
  );
});

it("preserves unrelated errors, malformed prefixes and empty agent reasons", () => {
  for (const error of [
    "agent exited: :boom",
    "codex account quota exhausted (usageLimitExceeded); dispatch paused until 2026-12-27T10:17:59Z",
    'agent exited: {%RuntimeError{message: "Agent run failed: x"}, []}',
    "Agent run failed for issue_id=a issue_identifier=B-1: {:port_exit, 137}",
    agentFailure("x").replace("AXL-24", ""),
    agentFailure("x").replace("AXL-24", "AXL 24"),
    ` ${agentFailure("x")}`,
    agentFailure(""),
    agentFailure("   "),
  ]) {
    assertErrorDisplays(error, error);
  }
  assertErrorDisplays("fetch <failed> & retried", "fetch &lt;failed&gt; &amp; retried");
  assertErrorDisplays("x".repeat(181), `${"x".repeat(179)}…`);
});

it("counts the unwrapped error up to 180 characters before Slack escaping", () => {
  const prefix = `agent exited: ${"y".repeat(165)}`;
  assertErrorDisplays(agentFailure("y".repeat(165) + "&"), `${prefix}&amp;`);
  assertErrorDisplays(agentFailure("y".repeat(167)), `${prefix}…`);
  assertErrorDisplays(agentFailure("y".repeat(300)), `${prefix}…`);
});

const recovery = {
  ...transition("unavailable", "available", localTime(2026, 12, 24, 22, 54)),
  source: { type: "automatic", label: "Recovered" },
} as const;
const outage = {
  ...transition("available", "unavailable", localTime(2026, 12, 24, 22, 53)),
  source: { type: "automatic", label: "Disconnected", error: "timeout" },
} as const;

it("shows the previous connection error once just before the Timeline divider", () => {
  const base = expectedBlocks("*unavailable → available*", "Recovered", "22:54", [
    "22:54\u2003unavailable → available（unavailable で 1 分）",
    "22:53\u2003available → unavailable",
  ]);
  const reason = `<>&${"x".repeat(162)}`;
  const escaped = `agent exited: &lt;&gt;&amp;${"x".repeat(162)}`;
  for (const [error, expected] of [
    ["  <host> & timeout  ", "  &lt;host&gt; &amp; timeout  "],
    [agentFailure(`${reason}!`), `${escaped}!`],
    [agentFailure(`${reason}!!`), `${escaped}…`],
  ]) {
    const events = [recovery, { ...outage, source: { ...outage.source, error } }] as const;
    const original = structuredClone(events);
    assert.deepEqual(buildStatusCard({ events, facts: {} }), [
      ...base.slice(0, 2),
      { type: "section", text: { type: "mrkdwn", text: `*直前の接続エラー*\n${expected}` } },
      ...base.slice(2),
    ]);
    assert.deepEqual(events, original);
  }
});

it("gives any truthy current error priority over the previous connection error", () => {
  for (const error of ["current", " ", ""]) {
    const latest = { ...recovery, source: { ...recovery.source, error } };
    const blocks = buildStatusCard({ events: [latest, outage], facts: {} });
    assert.deepEqual(blocks.slice(2, -2), [
      {
        type: "section",
        text: { type: "mrkdwn", text: error ? `*Error*\n${error}` : "*直前の接続エラー*\ntimeout" },
      },
    ]);
  }
});

it("requires an exact automatic recovery and never searches past the preceding event", () => {
  const manual = { type: "manual", actor: { id: "U1", label: "Recovered" } } as const;
  const cases: [StatusCardEvent, ...StatusCardEvent[]][] = [
    [recovery],
    [{ ...recovery, fromStatus: "Unavailable" }, outage],
    [{ ...recovery, toStatus: "available " }, outage],
    [{ ...recovery, source: { ...recovery.source, label: "recovered" } }, outage],
    [{ ...recovery, source: manual }, outage],
    [recovery, { ...outage, fromStatus: "Available" }, outage],
    [recovery, { ...outage, toStatus: "Unavailable" }, outage],
    [recovery, { ...outage, fromStatus: "unavailable" }, outage],
    [recovery, { ...outage, source: manual }, outage],
    [recovery, { ...outage, source: { type: "automatic", label: "Retrying" } }, outage],
    [recovery, { ...outage, source: { ...outage.source, error: "" } }, outage],
    [recovery, { ...outage, source: { ...outage.source, error: " \t\n" } }, outage],
  ];
  for (const events of cases) {
    const blocks = buildStatusCard({ events, facts: {} });
    assert.equal(blocks.length, 4, JSON.stringify(events));
    assert.doesNotMatch(JSON.stringify(blocks), /直前の接続エラー|timeout/);
  }
});

const gitLabBinding = {
  instance: "https://gitlab.example",
  projectId: 1,
  target: "main",
  policyVersion: "test-v1",
};

function requirementEvent(id: number, mrIid: number, generation = 1): TaskEvent {
  const { taskId, createdAt } = storedTimelineEvent();
  return {
    id,
    taskId,
    createdAt,
    type: gitLabRequirementEvent,
    body: JSON.stringify({
      kind: "requirement",
      generation,
      ...gitLabBinding,
      mrIid,
      taskId,
    }),
  };
}

function verificationEvent(
  id: number,
  mrIid: number,
  verification: "passed" | "failed",
  attempt?: number,
  failure?: GitLabReceipt["failure"],
  generation = 1,
): TaskEvent {
  const { taskId, createdAt } = storedTimelineEvent();
  return {
    id,
    taskId,
    createdAt,
    type: gitLabVerificationEvent,
    body: JSON.stringify({
      ...gitLabBinding,
      mrIid,
      taskId,
      head: id.toString(16).padEnd(40, "a"),
      base: "b".repeat(40),
      verificationId: `verification-${id}`,
      verification,
      failure,
      ...(attempt === undefined ? {} : { generation, attempt }),
    }),
  };
}

function latestStart(createdAt: string): WatcherStore["getLatestEvent"] {
  const { taskId } = storedTimelineEvent();
  return (id, type) =>
    id === taskId && type === "started" ? { id: 1, taskId, type, createdAt } : undefined;
}

async function reloadBlocks(
  gitLabEvents: TaskEvent[],
  dashboardUrl?: string,
  getLatestEvent?: WatcherStore["getLatestEvent"],
) {
  const anchor = { ...storedTimelineEvent(), slackThreadTs: "20.000" };
  const store = {
    getTask: () => ({ id: anchor.taskId, issueIdentifier: "ENG-62", parentChannelId: "C123" }),
    getLatestDeliveredEventsByType: () => [anchor],
    getLatestDeliveredStatusChanges: () => [anchor],
    getGitLabTaskEvents: (taskId: string) => (taskId === anchor.taskId ? gitLabEvents : []),
    getLatestEvent,
  } as unknown as WatcherStore;
  let updated: unknown[] | undefined;
  const client = {
    chat: {
      update: async ({ blocks }: { blocks: unknown[] }) => {
        updated = blocks;
        return { ok: true };
      },
    },
  } as unknown as SlackClient;

  const previous = process.env.WATCHER_DASHBOARD_URL;
  try {
    if (dashboardUrl === undefined) delete process.env.WATCHER_DASHBOARD_URL;
    else process.env.WATCHER_DASHBOARD_URL = dashboardUrl;
    assert.equal(await reloadStatusTimeline(client, store, anchor.taskId), true);
    assert.ok(updated);
    return updated;
  } finally {
    if (previous === undefined) delete process.env.WATCHER_DASHBOARD_URL;
    else process.env.WATCHER_DASHBOARD_URL = previous;
  }
}

it("reloads a connection card with a date on every transition from the previous day", async () => {
  const recovered = {
    ...storedTimelineEvent(),
    slackThreadTs: "20.000",
    fromStatus: "unavailable",
    toStatus: "available",
    statusEventLabel: "Recovered",
    body: "Symphony connection restored",
    createdAt: localTime(2026, 12, 24, 22, 54),
  };
  const retrying = {
    ...recovered,
    id: 41,
    fromStatus: "available",
    toStatus: "unavailable",
    statusEventLabel: "Retrying",
    body: "Retrying Symphony connection",
    createdAt: localTime(2026, 12, 24, 22, 53),
  };
  const store = {
    getTask: () => ({ id: recovered.taskId, parentChannelId: "C123" }),
    getLatestDeliveredEventsByType: () => [recovered],
    getLatestDeliveredStatusChanges: () => [
      recovered,
      retrying,
      { ...recovered, id: 40, createdAt: localTime(2026, 12, 23, 15, 21) },
      { ...retrying, id: 39, createdAt: localTime(2026, 12, 23, 15, 20) },
    ],
    getGitLabTaskEvents: () => [],
    getLatestEvent: () => undefined,
  } as unknown as WatcherStore;
  const updates: unknown[] = [];
  const client = {
    chat: { update: async (message: unknown) => updates.push(message) },
  } as unknown as SlackClient;

  assert.equal(await reloadStatusTimeline(client, store, recovered.taskId), true);
  assert.deepEqual(updates, [
    {
      channel: "C123",
      ts: "20.000",
      text: "Symphony connection restored",
      blocks: expectedBlocks("*unavailable → available*", "Recovered", "22:54", [
        "22:54\u2003unavailable → available（unavailable で 1 分）",
        "22:53\u2003available → unavailable（available で 1 日）",
        "12/23 15:21\u2003unavailable → available（unavailable で 1 分）",
        "12/23 15:20\u2003available → unavailable",
      ]),
    },
  ]);
});

it("reloads the recording start without changing the stored fallback text", async () => {
  const anchor = {
    ...storedTimelineEvent(),
    fromStatus: "In Progress",
    createdAt: "2026-08-15T09:30",
    slackThreadTs: "20.000",
    body: "*Started*",
  };
  const store = {
    getTask: () => ({ id: anchor.taskId, parentChannelId: "C123" }),
    getLatestDeliveredEventsByType: () => [anchor],
    getLatestDeliveredStatusChanges: () => [],
    getGitLabTaskEvents: () => [],
  } as unknown as WatcherStore;
  const updates: unknown[] = [];
  const client = {
    chat: { update: async (message: unknown) => updates.push(message) },
  } as unknown as SlackClient;

  assert.equal(await reloadStatusTimeline(client, store, anchor.taskId), true);
  assert.deepEqual(updates, [
    {
      channel: "C123",
      ts: "20.000",
      text: "*Started*",
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: "*In Progress*" } },
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: "*Event*\nStarted" },
            { type: "mrkdwn", text: "*Updated at*\n`09:30`" },
          ],
        },
        { type: "divider" },
        {
          type: "section",
          text: { type: "mrkdwn", text: "*Timeline*\n09:30\u2003In Progress（記録開始）" },
        },
      ],
    },
  ]);
});

it("reloads durations while preserving the latest heading, fields and fallback text", async () => {
  const anchor = {
    ...storedTimelineEvent(),
    slackThreadTs: "20.000",
    createdAt: "2026-08-15T09:12",
    body: "Work started",
  };
  const older = {
    ...storedTimelineEvent(),
    id: 41,
    fromStatus: "Backlog",
    toStatus: "Todo",
    createdAt: "2026-08-15T09:00",
  };
  const store = {
    getTask: () => ({ id: anchor.taskId, parentChannelId: "C123" }),
    getLatestDeliveredEventsByType: () => [anchor],
    getLatestDeliveredStatusChanges: () => [anchor, older],
    getGitLabTaskEvents: () => [],
  } as unknown as WatcherStore;
  const updates: unknown[] = [];
  const client = {
    chat: { update: async (message: unknown) => updates.push(message) },
  } as unknown as SlackClient;

  assert.equal(await reloadStatusTimeline(client, store, anchor.taskId), true);
  assert.deepEqual(updates, [
    {
      channel: "C123",
      ts: "20.000",
      text: "Work started",
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: "*Todo → In Progress*" } },
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: "*Event*\nStarted" },
            { type: "mrkdwn", text: "*Updated at*\n`09:12`" },
          ],
        },
        { type: "divider" },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: "*Timeline*\n09:12\u2003Todo → In Progress（Todo で 12 分）\n09:00\u2003Backlog → Todo",
          },
        },
      ],
    },
  ]);
});

it("reads the dashboard URL on each reload and links the task's issue identifier", async () => {
  const events = [requirementEvent(1, 5)];
  const linked = await reloadBlocks(events, "http://h:8090/dashboard///");
  assert.deepEqual(linked[2], {
    type: "section",
    text: { type: "mrkdwn", text: "*MR !5*\n<http://h:8090/dashboard/#ev-ENG-62|完了の証拠>" },
  });
  for (const base of [undefined, "", "https://h/?query", "https://h|label"]) {
    const blocks = await reloadBlocks(events, base);
    assert.deepEqual(blocks[2], { type: "section", text: { type: "mrkdwn", text: "*MR !5*" } });
  }
});

it("loads only the MR number from the requirement with the greatest event id", async () => {
  const blocks = await reloadBlocks([
    requirementEvent(1, 8),
    requirementEvent(3, 5),
    { ...requirementEvent(4, 9), type: "gitlab_verification" },
    requirementEvent(2, 7),
  ]);
  assert.deepEqual(blocks[2], { type: "section", text: { type: "mrkdwn", text: "*MR !5*" } });
});

const failure = { expected: "pass", observed: "old reason", reproduce: "npm test" };

function mergeEvents(pass: TaskEvent) {
  const intent = { ...pass, id: pass.id + 1, type: gitLabIntentEvent };
  const confirmation = {
    intentEventId: intent.id,
    state: "confirmed",
    mergedHead: JSON.parse(pass.body!).head,
  };
  const observed = {
    ...intent,
    id: intent.id + 1,
    type: gitLabObservationEvent,
    body: JSON.stringify(confirmation),
  };
  return { intent, confirmation, observed };
}

it("shows the confirmed first pass after the duration and before the proof link", async () => {
  const pass = verificationEvent(3, 5, "passed", 1);
  const { intent, observed } = mergeEvents(pass);
  const blocks = await reloadBlocks(
    [requirementEvent(2, 5), pass, intent, observed],
    "https://h",
    latestStart("2026-08-15T11:55:00Z"),
  );
  assert.deepEqual(blocks[2], {
    type: "section",
    text: {
      type: "mrkdwn",
      text: "*MR !5*\n検証: 合格（1 回目、`3aaaaaaaaaaa`）\n所要: 5 分\nマージ: 確認済み（`3aaaaaaaaaaa`）\n<https://h/#ev-ENG-62|完了の証拠>",
    },
  });
});

it("shows the merged revision of the successful retry", async () => {
  const pass = verificationEvent(4, 5, "passed", 2);
  const { intent, observed } = mergeEvents(pass);
  const blocks = await reloadBlocks([
    requirementEvent(2, 5),
    verificationEvent(3, 5, "failed", 1, failure),
    pass,
    intent,
    observed,
  ]);
  assert.deepEqual(blocks[2], {
    type: "section",
    text: {
      type: "mrkdwn",
      text: "*MR !5*\n検証: 合格（2 回目、`4aaaaaaaaaaa`）\nマージ: 確認済み（`4aaaaaaaaaaa`）",
    },
  });
});

it("keeps the verdict, duration and proof when the merge cannot be confirmed", async () => {
  const pass = verificationEvent(3, 5, "passed", 1);
  const { intent, confirmation, observed } = mergeEvents(pass);
  const events = [requirementEvent(2, 5), pass];
  const observe = (body: object) => [intent, { ...observed, body: JSON.stringify(body) }];
  for (const tail of [
    [],
    [observed],
    [intent],
    observe({ intentEventId: intent.id, state: "unconfirmed", reason: "unavailable" }),
    observe({ intentEventId: intent.id, state: "exhausted" }),
    observe({ ...confirmation, mergedHead: "a".repeat(40) }),
    observe({ ...confirmation, intentEventId: 99 }),
    [{ ...intent, body: undefined }, observed],
    [{ ...intent, body: "{" }, observed],
    [{ ...intent, body: "{}" }, observed],
  ]) {
    const blocks = await reloadBlocks(
      [...events, ...tail],
      "https://h",
      latestStart("2026-08-15T11:55:00Z"),
    );
    assert.deepEqual(blocks[2], {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*MR !5*\n検証: 合格（1 回目、`3aaaaaaaaaaa`）\n所要: 5 分\n<https://h/#ev-ENG-62|完了の証拠>",
      },
    });
  }
});

it("does not attach a confirmed merge to a different MR selected by event id", async () => {
  const pass = verificationEvent(3, 5, "passed", 1, undefined, 2);
  const { intent, observed } = mergeEvents(pass);
  const blocks = await reloadBlocks([
    requirementEvent(2, 5, 2),
    pass,
    intent,
    observed,
    requirementEvent(6, 8),
  ]);
  assert.deepEqual(blocks[2], { type: "section", text: { type: "mrkdwn", text: "*MR !8*" } });
});

it("times the highest-id matching pass from the latest start even after a failure", async () => {
  const blocks = await reloadBlocks(
    [
      requirementEvent(2, 5),
      requirementEvent(1, 8),
      verificationEvent(3, 5, "passed"),
      { ...verificationEvent(5, 5, "passed"), createdAt: "2026-08-15T12:17:00Z" },
      { ...verificationEvent(4, 5, "passed"), createdAt: "2026-08-15T12:30:00Z" },
      verificationEvent(6, 8, "passed"),
      { ...verificationEvent(7, 5, "passed"), body: "{" },
      verificationEvent(8, 5, "failed", 2, failure),
    ],
    "https://h",
    latestStart("2026-08-15T12:05:00Z"),
  );
  assert.deepEqual(blocks[2], {
    type: "section",
    text: {
      type: "mrkdwn",
      text: "*MR !5*\n検証: 不合格（2 回目、`8aaaaaaaaaaa`）\n理由: old reason\n所要: 12 分\n<https://h/#ev-ENG-62|完了の証拠>",
    },
  });
});

it("shows zero duration even when the latest receipt hides the verdict", async () => {
  const pass = verificationEvent(2, 5, "passed");
  const other = verificationEvent(3, 8, "passed");
  for (const latest of [other, { ...other, body: "{" }]) {
    const blocks = await reloadBlocks(
      [requirementEvent(1, 5), latest, pass],
      undefined,
      latestStart(pass.createdAt),
    );
    assert.deepEqual(blocks[2], {
      type: "section",
      text: { type: "mrkdwn", text: "*MR !5*\n所要: 1 分未満" },
    });
  }
});

it("omits duration without a readable passing verification for this MR", async () => {
  const pass = verificationEvent(2, 5, "passed");
  for (const receipts of [
    [],
    [verificationEvent(2, 5, "failed")],
    [verificationEvent(2, 8, "passed")],
    [{ ...pass, type: "gitlab_merge_intent" }],
    [{ ...pass, body: "{" }],
    [{ ...pass, body: '{"mrIid":5,"verification":"passed"}' }],
  ]) {
    const events = [requirementEvent(1, 5), ...receipts];
    const blocks = await reloadBlocks(events, undefined, latestStart(pass.createdAt));
    assert.doesNotMatch(JSON.stringify(blocks), /所要:/);
  }
});

it("keeps the verdict when timing is unavailable, invalid or negative", async () => {
  const pass = verificationEvent(3, 5, "passed");
  const events = [requirementEvent(1, 5), verificationEvent(2, 5, "passed"), pass];
  const started = latestStart("2026-08-15T11:55:00Z");
  const timed = await reloadBlocks(events, "https://h", started);
  assert.deepEqual(timed[2], {
    type: "section",
    text: {
      type: "mrkdwn",
      text: "*MR !5*\n検証: 合格（`3aaaaaaaaaaa`）\n所要: 5 分\n<https://h/#ev-ENG-62|完了の証拠>",
    },
  });
  const expected = await reloadBlocks(events, "https://h");
  assert.match(JSON.stringify(expected), /検証: 合格/);
  assert.doesNotMatch(JSON.stringify(expected), /所要:/);
  for (const lookup of [
    () => undefined,
    () => {
      throw new Error("unavailable");
    },
    latestStart("invalid"),
    latestStart("2026-08-15T12:00:01Z"),
  ]) {
    assert.deepEqual(await reloadBlocks(events, "https://h", lookup), expected);
  }
  const invalid = [...events.slice(0, 2), { ...pass, createdAt: "invalid" }];
  assert.deepEqual(await reloadBlocks(invalid, "https://h", started), expected);
});

it("shows only the first nonblank observation from the latest failure", async () => {
  const observed = "\r\n \t\n  Acceptance: 7/8 & *failed*  \r\nmore details".padEnd(1000, "x");
  const blocks = await reloadBlocks([
    requirementEvent(1, 5),
    verificationEvent(3, 5, "failed", 2, { ...failure, observed }),
    verificationEvent(2, 5, "failed", 1, failure),
  ]);
  assert.deepEqual(blocks[2], {
    type: "section",
    text: {
      type: "mrkdwn",
      text: "*MR !5*\n検証: 不合格（2 回目、`3aaaaaaaaaaa`）\n理由: Acceptance: 7/8 &amp; ＊failed＊",
    },
  });
});

it("shows the first failing stage after skipping only exact passing summaries", async () => {
  const passed = "Acceptance: 8/8 passed\nCandidate tests exit 0";
  const format = "Format: 1 changeable file(s) not formatted";
  const regression = "Regression: 2 failing tests in 52 protected regression test files";
  const reasonAtLimit = "Regression: ".padEnd(80, "x");
  for (const [observed, reason] of [
    [`${passed}\n${format}\n- watcher/src/integrations/linear/issues.test.ts`, format],
    ["Acceptance: 8/8 passed\nCandidate tests exit 1\nFormat: error", "Candidate tests exit 1"],
    ["Acceptance: 6/7 passed\n- services are marked: error", "Acceptance: 6/7 passed"],
    [
      "Acceptance: 0/12 passed (0 reported)\nCandidate tests exit 1",
      "Acceptance: 0/12 passed (0 reported)",
    ],
    [
      "Acceptance: 8/8 passed (9 reported)\nCandidate tests exit 0",
      "Acceptance: 8/8 passed (9 reported)",
    ],
    ["Acceptance: 08/8 passed", "Acceptance: 08/8 passed"],
    ["Candidate tests exit 00", "Candidate tests exit 00"],
    [
      `\r\n  Acceptance: 10/10 passed  \r\n\t\r\n Candidate tests exit 0 \r\n  ${regression}  \r\n- a test`,
      regression,
    ],
    [`${passed}\n${reasonAtLimit}`, reasonAtLimit],
    [`${passed}\n${reasonAtLimit}x\n- missing: x`, `${reasonAtLimit}…`],
    [passed + "\nFormat: `a&b` <x> *y* _z_ ~w~", "Format: 'a&amp;b' &lt;x&gt; ＊y＊ ＿z＿ ～w～"],
  ] as const) {
    const blocks = await reloadBlocks([
      requirementEvent(1, 13),
      verificationEvent(858, 13, "failed", 1, { ...failure, observed }),
    ]);
    assert.deepEqual(blocks[2], {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*MR !13*\n検証: 不合格（1 回目、\`35aaaaaaaaaa\`）\n理由: ${reason}`,
      },
    });
  }
});

it("keeps the failed verdict without a reason when only passing summaries remain", async () => {
  for (const observed of [
    "Acceptance: 8/8 passed\nCandidate tests exit 0",
    "  Acceptance: 3/3 passed \r\n\r\nCandidate tests exit 0\r\n",
    "Acceptance: 8/8 passed",
    "Candidate tests exit 0",
  ]) {
    const blocks = await reloadBlocks([
      requirementEvent(1, 13),
      verificationEvent(858, 13, "failed", 1, { ...failure, observed }),
    ]);
    assert.deepEqual(blocks[2], {
      type: "section",
      text: { type: "mrkdwn", text: "*MR !13*\n検証: 不合格（1 回目、`35aaaaaaaaaa`）" },
    });
  }
});

it("shows the latest failing stage before the proof link in either receipt order", async () => {
  const passed = "Acceptance: 8/8 passed\nCandidate tests exit 0";
  const format = verificationEvent(858, 13, "failed", 1, {
    ...failure,
    observed: `${passed}\nFormat: 1 changeable file(s) not formatted`,
  });
  const reason = "Regression: results differ from main (169 results, expected 163)";
  const regression = verificationEvent(888, 13, "failed", 2, {
    ...failure,
    observed: `${passed}\n${reason}\n- unexpected: compares status names exactly`,
  });
  for (const receipts of [
    [format, regression],
    [regression, format],
  ]) {
    const blocks = await reloadBlocks([requirementEvent(1, 13), ...receipts], "https://h");
    assert.deepEqual(blocks[2], {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*MR !13*\n検証: 不合格（2 回目、\`378aaaaaaaaa\`）\n理由: ${reason}\n<https://h/#ev-ENG-62|完了の証拠>`,
      },
    });
  }
});

it("shows the latest pass before the proof link without an older failure reason", async () => {
  const blocks = await reloadBlocks(
    [
      requirementEvent(1, 5),
      verificationEvent(2, 5, "failed", 1),
      verificationEvent(4, 5, "passed", 2),
      verificationEvent(3, 5, "failed", 1, failure),
      { ...verificationEvent(5, 5, "failed"), type: "gitlab_merge_intent" },
    ],
    "https://h",
  );
  assert.deepEqual(blocks[2], {
    type: "section",
    text: {
      type: "mrkdwn",
      text: "*MR !5*\n検証: 合格（2 回目、`4aaaaaaaaaaa`）\n<https://h/#ev-ENG-62|完了の証拠>",
    },
  });
});

it("omits an older reason when the latest failure has no details", async () => {
  for (const [attempt, text] of [
    [1, "*MR !5*\n検証: 不合格（1 回目、`3aaaaaaaaaaa`）"],
    [undefined, "*MR !5*\n検証: 不合格（`3aaaaaaaaaaa`）"],
  ] as const) {
    const receipt = verificationEvent(3, 5, "failed", attempt);
    const older = verificationEvent(2, 5, "failed", 1, failure);
    const blocks = await reloadBlocks([requirementEvent(1, 5), older, receipt]);
    assert.deepEqual(blocks[2], {
      type: "section",
      text: { type: "mrkdwn", text },
    });
  }
});

it("ignores older receipts when the latest is unreadable or for another MR", async () => {
  const requirement = requirementEvent(1, 5);
  const unverified = await reloadBlocks([requirement], "https://h");
  const older = verificationEvent(2, 5, "failed", 1, failure);
  const latest = verificationEvent(3, 5, "failed", 2);
  const incomplete = { mrIid: 5, head: "a".repeat(40), verification: "passed" };
  for (const event of [
    verificationEvent(3, 8, "failed", 2, failure),
    verificationEvent(3, 5, "failed", 2, { ...failure, expected: "" }),
    verificationEvent(3, 5, "failed", 2, { ...failure, observed: " \r\n" }),
    verificationEvent(3, 5, "failed", 2, { ...failure, observed: "x".repeat(1001) }),
    verificationEvent(3, 5, "failed", 2, { ...failure, reproduce: " " }),
    { ...latest, body: undefined },
    { ...latest, body: "{" },
    { ...latest, body: JSON.stringify(incomplete) },
  ]) {
    assert.deepEqual(await reloadBlocks([requirement, event, older], "https://h"), unverified);
  }
});

it("reloads the card without an MR when no requirement exists", async () => {
  const blocks = await reloadBlocks([verificationEvent(1, 8, "passed", 1)], "https://h");
  assert.match(JSON.stringify(blocks), /Todo → In Progress/);
  assert.doesNotMatch(JSON.stringify(blocks), /MR !|検証:|完了の証拠/);
});

it("does not fall back to an older MR when the latest requirement is unreadable", async () => {
  const receipt = verificationEvent(3, 8, "passed");
  for (const body of ["{", '{"mrIid":6}', undefined]) {
    const latest = { ...requirementEvent(2, 6), body };
    const blocks = await reloadBlocks([requirementEvent(1, 8), latest, receipt], "https://h");
    assert.match(JSON.stringify(blocks), /Todo → In Progress/);
    assert.doesNotMatch(JSON.stringify(blocks), /MR !|検証:|完了の証拠/);
  }
});

it("rejects a new timeline card when Slack omits its timestamp", async () => {
  let eventStored = false;
  const store = {
    getTask: () => ({
      id: "service-a:ENG-62",
      parentChannelId: "C123",
      parentMessageTs: "10.000",
    }),
    getLatestDeliveredEventsByType: () => [],
    getLatestDeliveredStatusChanges: () => [],
    getGitLabTaskEvents: () => [],
    addEvent: () => {
      eventStored = true;
      return storedTimelineEvent();
    },
  } as unknown as WatcherStore;
  const client = {
    chat: { postMessage: async () => ({ ok: true }) },
  } as unknown as SlackClient;

  await assert.rejects(
    publishStatusTimeline(client, store, {
      taskId: "service-a:ENG-62",
      fallbackText: "Todo → In Progress",
      event: {
        fromStatus: "Todo",
        toStatus: "In Progress",
        occurredAt: "2026-08-15T12:00:00Z",
        source: { type: "automatic", label: "Started" },
      },
    }),
    /Slack did not return ts/,
  );
  assert.equal(eventStored, true);
});

it("recovers after Slack succeeds but recording its timestamp fails", async () => {
  const event = storedTimelineEvent();
  const clientMessageIds: string[] = [];
  let failPersistence = true;
  let delivered = false;
  const store = {
    getTask: () => ({
      id: event.taskId,
      parentChannelId: "C123",
      parentMessageTs: "10.000",
    }),
    getLatestDeliveredEventsByType: () => [],
    getLatestDeliveredStatusChanges: () => [],
    getGitLabTaskEvents: () => [],
    addEvent: () => event,
    getUndeliveredStatusTimelineEvents: () => (delivered ? [] : [event]),
    setTaskEventSlackThreadTs: () => {
      if (failPersistence) {
        failPersistence = false;
        throw new Error("simulated persistence failure");
      }
      delivered = true;
    },
  } as unknown as WatcherStore;
  const client = {
    chat: {
      postMessage: async ({ client_msg_id }: { client_msg_id?: string }) => {
        clientMessageIds.push(String(client_msg_id));
        return { ok: true, ts: "20.000" };
      },
    },
  } as unknown as SlackClient;

  await assert.rejects(
    publishStatusTimeline(client, store, {
      taskId: event.taskId,
      fallbackText: event.body!,
      event: {
        fromStatus: event.fromStatus!,
        toStatus: event.toStatus!,
        occurredAt: event.createdAt,
        source: { type: "automatic", label: event.statusEventLabel! },
      },
    }),
    /simulated persistence failure/,
  );
  await deliverPendingStatusTimelines(client, store);

  assert.equal(delivered, true);
  assert.equal(clientMessageIds.length, 2);
  assert.equal(clientMessageIds[0], clientMessageIds[1]);
  assert.match(
    clientMessageIds[0]!,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

it("reuses the delivered anchor when newer pending events exceed the history limit", async () => {
  const event = storedTimelineEvent();
  const pendingEvents = Array.from({ length: 11 }, (_, index): TaskEvent => ({
    ...storedTimelineEvent(),
    id: event.id + index + 1,
    createdAt: new Date(Date.parse(event.createdAt) + (index + 1) * 1_000).toISOString(),
  }));
  const deliveredEvent = {
    ...storedTimelineEvent(),
    id: 1,
    slackThreadTs: "20.000",
    createdAt: "2026-08-15T11:00:00Z",
  };
  let updates = 0;
  let posts = 0;
  const store = {
    getTask: () => ({
      id: event.taskId,
      parentChannelId: "C123",
      parentMessageTs: "10.000",
    }),
    getLatestEventsByType: () => [event, ...pendingEvents],
    getLatestDeliveredEventsByType: () => [deliveredEvent],
    getLatestDeliveredStatusChanges: () => [deliveredEvent],
    getGitLabTaskEvents: () => [],
    addEvent: () => event,
    setTaskEventSlackThreadTs: () => undefined,
  } as unknown as WatcherStore;
  const client = {
    chat: {
      update: async ({ ts }: { ts: string }) => {
        assert.equal(ts, deliveredEvent.slackThreadTs);
        updates += 1;
        return { ok: true };
      },
      postMessage: async () => {
        posts += 1;
        return { ok: true, ts: "duplicate.000" };
      },
    },
  } as unknown as SlackClient;

  await publishStatusTimeline(client, store, {
    taskId: event.taskId,
    fallbackText: event.body!,
    event: {
      fromStatus: event.fromStatus!,
      toStatus: event.toStatus!,
      occurredAt: event.createdAt,
      source: { type: "automatic", label: event.statusEventLabel! },
    },
  });

  assert.equal(updates, 1);
  assert.equal(posts, 0);
});

function storedTimelineEvent(): TaskEvent {
  return {
    id: 42,
    taskId: "service-a:ENG-62",
    type: "status_timeline",
    actor: "watcher",
    statusEventType: "automatic",
    statusEventLabel: "Started",
    fromStatus: "Todo",
    toStatus: "In Progress",
    body: "Todo → In Progress",
    createdAt: "2026-08-15T12:00:00Z",
  };
}
